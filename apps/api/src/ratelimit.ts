/**
 * Limite d'essais de connexion, contre la force brute : compteur en base (`auth_attempts`) sur
 * une fenêtre glissante. Seuls les échecs comptent ; une connexion réussie remet le compte à zéro.
 *
 * Fenêtre glissante par deux compteurs (tranche de temps en cours et tranche précédente) : le
 * nombre d'essais retenu est celui de la tranche en cours, plus celui de la précédente au prorata
 * de ce qu'il en reste dans la fenêtre. Une clé bloquée n'écrit plus rien en base : un attaquant
 * ne peut pas faire grossir la table ni consommer le quota d'écritures.
 */
import { ApiError } from "./errors";

/** Largeur de la fenêtre : 15 minutes. */
export const ATTEMPT_WINDOW_MS = 15 * 60 * 1000;
/** Échecs tolérés par compte (identifiant du responsable, email du directeur de jeu). */
export const MAX_ATTEMPTS_PER_ACCOUNT = 5;
/** Échecs tolérés par adresse IP (un club entier peut partager la même). */
export const MAX_ATTEMPTS_PER_IP = 30;

export interface AttemptKey {
  key: string;
  max: number;
}

interface AttemptRow {
  key: string;
  window_index: number;
  count: number;
  prev_count: number;
}

/** Clés surveillées pour une tentative : le compte visé et l'adresse d'où elle vient. */
export function attemptKeys(
  kind: "login" | "dj" | "password",
  account: string,
  ip: string,
): AttemptKey[] {
  return [
    { key: `${kind}:account:${account}`, max: MAX_ATTEMPTS_PER_ACCOUNT },
    { key: `${kind}:ip:${ip}`, max: MAX_ATTEMPTS_PER_IP },
  ];
}

/** Échecs tolérés par adresse IP sur le code de première mise en service. */
export const MAX_SETUP_ATTEMPTS_PER_IP = 5;

/**
 * Clé surveillée pour la première mise en service : l'adresse d'où vient la requête, seulement.
 * Un compteur commun à toutes les adresses permettrait à n'importe qui de bloquer la mise en
 * service ; le code, long et aléatoire, ne se devine pas à 5 essais par quart d'heure et par
 * adresse.
 */
export function setupAttemptKeys(ip: string): AttemptKey[] {
  return [{ key: `setup:ip:${ip}`, max: MAX_SETUP_ATTEMPTS_PER_IP }];
}

/** Échecs tolérés par adresse IP sur l'acceptation d'un lien d'invitation ou de réinitialisation. */
export const MAX_INVITATION_ATTEMPTS_PER_IP = 10;

/**
 * Clé surveillée pour l'acceptation d'un lien : l'adresse d'où vient la requête. Un jeton de
 * 32 octets aléatoires ne se devine pas ; la limite borne surtout le nombre de dérivations PBKDF2
 * qu'une adresse peut faire faire au serveur.
 */
export function invitationAttemptKeys(ip: string): AttemptKey[] {
  return [{ key: `invitation:ip:${ip}`, max: MAX_INVITATION_ATTEMPTS_PER_IP }];
}

/** Nombre d'essais retenu pour une ligne, à l'instant `now`. */
function weighted(row: AttemptRow, now: number): number {
  const index = Math.floor(now / ATTEMPT_WINDOW_MS);
  const elapsed = (now % ATTEMPT_WINDOW_MS) / ATTEMPT_WINDOW_MS;
  if (row.window_index === index) return row.count + row.prev_count * (1 - elapsed);
  if (row.window_index === index - 1) return row.count * (1 - elapsed);
  return 0;
}

/** Refuse (429) si l'une des clés a épuisé ses essais. À appeler avant tout calcul coûteux. */
export async function assertNotBlocked(
  db: D1Database,
  keys: AttemptKey[],
  now: number,
): Promise<void> {
  const marks = keys.map(() => "?").join(", ");
  const { results } = await db
    .prepare(
      `SELECT key, window_index, count, prev_count FROM auth_attempts WHERE key IN (${marks})`,
    )
    .bind(...keys.map((k) => k.key))
    .all<AttemptRow>();
  for (const row of results) {
    const max = keys.find((k) => k.key === row.key)?.max ?? 0;
    if (weighted(row, now) >= max) {
      const retryAfter = Math.ceil((ATTEMPT_WINDOW_MS - (now % ATTEMPT_WINDOW_MS)) / 1000);
      throw new ApiError(
        429,
        "too_many_attempts",
        "Trop d'essais de connexion. Réessayez dans quelques minutes.",
        { retryAfterSeconds: retryAfter },
        { "Retry-After": String(retryAfter) },
      );
    }
  }
}

/** Compte un échec sur chaque clé. */
export async function recordFailure(
  db: D1Database,
  keys: AttemptKey[],
  now: number,
): Promise<void> {
  const index = Math.floor(now / ATTEMPT_WINDOW_MS);
  // Dans un UPDATE SQLite, les expressions de SET lisent toutes l'ancienne ligne.
  const statement = db.prepare(
    `INSERT INTO auth_attempts (key, window_index, count, prev_count) VALUES (?1, ?2, 1, 0)
     ON CONFLICT (key) DO UPDATE SET
       prev_count = CASE
         WHEN window_index = ?2 THEN prev_count
         WHEN window_index = ?2 - 1 THEN count
         ELSE 0 END,
       count = CASE WHEN window_index = ?2 THEN count + 1 ELSE 1 END,
       window_index = ?2`,
  );
  await db.batch(keys.map((k) => statement.bind(k.key, index)));
}

/** Remet à zéro le compteur d'un compte après une connexion réussie, et purge les lignes périmées. */
export function clearAttempts(db: D1Database, key: AttemptKey, now: number): D1PreparedStatement {
  const index = Math.floor(now / ATTEMPT_WINDOW_MS);
  return db
    .prepare("DELETE FROM auth_attempts WHERE key = ?1 OR window_index < ?2 - 1")
    .bind(key.key, index);
}
