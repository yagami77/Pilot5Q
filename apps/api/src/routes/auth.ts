/**
 * Connexion : responsable national (identifiant + mot de passe) et directeur de jeu (email + code
 * à 6 chiffres de son tournoi). Les deux sont limitées en nombre d'essais (`ratelimit.ts`).
 *
 * Coût : aucune requête ne fait plus d'une dérivation PBKDF2 (environ 6 ms dans workerd, pour
 * 10 ms de calcul permises par requête sur l'offre gratuite). Le changement de mot de passe se
 * fait donc en deux requêtes.
 */
import { Hono } from "hono";

import {
  burnVerification,
  configuredIterations,
  hashSecret,
  randomToken,
  sameText,
  sha256Hex,
  verifySecret,
} from "../crypto";
import { ApiError, badRequest } from "../errors";
import { clientIp, readJsonObject, requiredString, SMALL_BODY_BYTES } from "../http";
import { assertNotBlocked, attemptKeys, clearAttempts, recordFailure } from "../ratelimit";
import type { AppEnv } from "../session";
import {
  closeSession,
  DJ_SESSION_MS,
  openSession,
  requireResponsable,
  requireSession,
  RESPONSABLE_SESSION_MS,
  sessionBody,
} from "../session";

import { newPassword } from "./setup";

interface ResponsableRow {
  id: string;
  login: string;
  display_name: string;
  password_hash: string | null;
  password_salt: string | null;
  password_iterations: number | null;
  is_admin: number;
  disabled_at: string | null;
}

interface DjAccessRow {
  tournament_id: string;
  dj_code_hash: string;
  dj_code_salt: string;
  dj_code_iterations: number;
  dj_code_expires_at: string;
  user_id: string;
  login: string;
  display_name: string;
}

/**
 * Nombre de tournois essayés pour un même email : un seul, le plus récent encore ouvert (chaque
 * essai coûte une dérivation PBKDF2, et une requête n'en fait jamais plus d'une). Un directeur de
 * jeu qui aurait deux tournois ouverts à la fois désigne l'autre par `tournamentId`.
 */
const MAX_DJ_CANDIDATES = 1;

/** Durée du jeton de changement de mot de passe (ancien mot de passe vérifié). */
export const PASSWORD_GRANT_MS = 5 * 60 * 1000;

const invalidCredentials = (message: string) => new ApiError(401, "invalid_credentials", message);

export const accountDisabled = () =>
  new ApiError(
    403,
    "account_disabled",
    "Ce compte est désactivé : demandez à un administrateur de le réactiver.",
  );

const grantExpired = () =>
  new ApiError(
    403,
    "password_grant_invalid",
    "La vérification du mot de passe actuel a expiré (5 minutes) : recommencez.",
  );

export const auth = new Hono<AppEnv>();

const RESPONSABLE_COLUMNS = `id, login, display_name, password_hash, password_salt,
  password_iterations, is_admin, disabled_at`;

auth.post("/login", async (c) => {
  const body = await readJsonObject(c, SMALL_BODY_BYTES);
  const login = requiredString(body, "login").toLowerCase();
  const password = body.password;
  if (typeof password !== "string" || password === "" || password.length > 1024)
    throw badRequest("Le champ « password » est obligatoire.");
  const db = c.env.DB;
  const now = Date.now();
  const keys = attemptKeys("login", login, clientIp(c));
  await assertNotBlocked(db, keys, now);
  const user = await db
    .prepare(`SELECT ${RESPONSABLE_COLUMNS} FROM users WHERE role = 'responsable' AND login = ?1`)
    .bind(login)
    .first<ResponsableRow>();
  let ok = false;
  if (user?.password_hash && user.password_salt && user.password_iterations) {
    ok = await verifySecret(password, {
      hash: user.password_hash,
      salt: user.password_salt,
      iterations: user.password_iterations,
    });
  } else {
    await burnVerification(password, configuredIterations(c.env.PBKDF2_ITERATIONS));
  }
  if (!user || !ok) {
    await recordFailure(db, keys, now);
    throw invalidCredentials("Identifiant ou mot de passe incorrect.");
  }
  // Dit seulement à qui connaît le mot de passe : le compte existe mais ne sert plus.
  if (user.disabled_at) throw accountDisabled();
  const session = await openSession(
    c,
    {
      id: user.id,
      role: "responsable",
      login: user.login,
      name: user.display_name,
      admin: user.is_admin === 1,
    },
    null,
    RESPONSABLE_SESSION_MS,
    [clearAttempts(db, keys[0]!, now)],
  );
  return c.json(sessionBody(session));
});

auth.post("/dj", async (c) => {
  const body = await readJsonObject(c, SMALL_BODY_BYTES);
  const email = requiredString(body, "email").toLowerCase();
  const code = typeof body.code === "string" ? body.code.trim() : "";
  if (!/^\d{6}$/.test(code)) throw badRequest("Le code est composé de 6 chiffres.");
  const tournamentId = typeof body.tournamentId === "string" ? body.tournamentId : null;
  const db = c.env.DB;
  const now = Date.now();
  const keys = attemptKeys("dj", email, clientIp(c));
  await assertNotBlocked(db, keys, now);
  // Accès encore valide pour cet email : le tournoi le plus récent (ou celui demandé).
  const { results } = await db
    .prepare(
      `SELECT t.id AS tournament_id, t.dj_code_hash, t.dj_code_salt, t.dj_code_iterations,
              t.dj_code_expires_at, u.id AS user_id, u.login, u.display_name
       FROM tournaments t JOIN users u ON u.role = 'dj' AND u.login = t.dj_email
       WHERE t.dj_email = ?1 AND t.dj_code_hash IS NOT NULL AND t.dj_code_expires_at > ?2
         AND (?3 IS NULL OR t.id = ?3)
       ORDER BY t.created_at DESC LIMIT ${MAX_DJ_CANDIDATES}`,
    )
    .bind(email, new Date(now).toISOString(), tournamentId)
    .all<DjAccessRow>();
  let access: DjAccessRow | null = null;
  for (const row of results) {
    const ok = await verifySecret(code, {
      hash: row.dj_code_hash,
      salt: row.dj_code_salt,
      iterations: row.dj_code_iterations,
    });
    if (ok) {
      access = row;
      break;
    }
  }
  if (results.length === 0)
    await burnVerification(code, configuredIterations(c.env.PBKDF2_ITERATIONS));
  if (!access) {
    await recordFailure(db, keys, now);
    throw invalidCredentials("Email ou code incorrect, ou accès expiré.");
  }
  // La session ne survit pas au code : elle expire au plus tard avec lui.
  const duration = Math.min(DJ_SESSION_MS, Date.parse(access.dj_code_expires_at) - now);
  const session = await openSession(
    c,
    {
      id: access.user_id,
      role: "dj",
      login: access.login,
      name: access.display_name,
      admin: false,
    },
    access.tournament_id,
    duration,
    [clearAttempts(db, keys[0]!, now)],
  );
  return c.json(sessionBody(session));
});

/**
 * Changement de mot de passe du responsable connecté, première requête : `{ currentPassword }`.
 * L'ancien mot de passe vérifié (limite d'essais) donne un jeton valable 5 minutes, lié à cette
 * session et à usage unique.
 */
auth.post("/password/verify", async (c) => {
  const session = await requireResponsable(c);
  const body = await readJsonObject(c, SMALL_BODY_BYTES);
  const current = body.currentPassword;
  if (typeof current !== "string" || current === "" || current.length > 1024)
    throw badRequest("Le champ « currentPassword » est obligatoire.");
  const db = c.env.DB;
  const now = Date.now();
  const keys = attemptKeys("password", session.user.login, clientIp(c));
  await assertNotBlocked(db, keys, now);
  const user = await db
    .prepare(`SELECT ${RESPONSABLE_COLUMNS} FROM users WHERE id = ?1 AND role = 'responsable'`)
    .bind(session.user.id)
    .first<ResponsableRow>();
  const ok =
    user?.password_hash && user.password_salt && user.password_iterations
      ? await verifySecret(current, {
          hash: user.password_hash,
          salt: user.password_salt,
          iterations: user.password_iterations,
        })
      : false;
  if (!ok) {
    await recordFailure(db, keys, now);
    throw invalidCredentials("Mot de passe actuel incorrect.");
  }
  const token = randomToken();
  const at = new Date(now).toISOString();
  const expiresAt = new Date(now + PASSWORD_GRANT_MS).toISOString();
  await db.batch([
    db
      .prepare("DELETE FROM password_grants WHERE user_id = ?1 OR expires_at <= ?2")
      .bind(session.user.id, at),
    db
      .prepare(
        `INSERT INTO password_grants (token_hash, user_id, session_hash, expires_at)
         VALUES (?1, ?2, ?3, ?4)`,
      )
      .bind(await sha256Hex(token), session.user.id, session.tokenHash, expiresAt),
    clearAttempts(db, keys[0]!, now),
  ]);
  return c.json({ token, expiresAt });
});

/**
 * Seconde requête : `{ token, newPassword }` (12 caractères au moins). Les autres sessions du
 * compte sont fermées ; celle qui fait la demande reste ouverte.
 */
auth.post("/password", async (c) => {
  const session = await requireResponsable(c);
  const body = await readJsonObject(c, SMALL_BODY_BYTES);
  if (body.currentPassword !== undefined && body.token === undefined)
    throw badRequest(
      "Le changement de mot de passe se fait désormais en deux temps : rechargez la page, puis recommencez.",
    );
  const token = typeof body.token === "string" ? body.token : "";
  if (token === "" || token.length > 128) throw badRequest("Le champ « token » est obligatoire.");
  const next = newPassword(body.newPassword, "newPassword");
  const db = c.env.DB;
  const now = new Date().toISOString();
  const tokenHash = await sha256Hex(token);
  const grant = await db
    .prepare(
      `SELECT token_hash, user_id, session_hash FROM password_grants
       WHERE token_hash = ?1 AND expires_at > ?2`,
    )
    .bind(tokenHash, now)
    .first<{ token_hash: string; user_id: string; session_hash: string }>();
  if (
    !grant ||
    !sameText(grant.token_hash, tokenHash) ||
    grant.user_id !== session.user.id ||
    grant.session_hash !== session.tokenHash
  )
    throw grantExpired();
  const secret = await hashSecret(next, configuredIterations(c.env.PBKDF2_ITERATIONS));
  const results = await db.batch([
    // Le jeton ne sert qu'une fois : la mise à jour n'a lieu que s'il est encore là, et il est
    // retiré dans la même transaction (deux envois simultanés : un seul passe).
    db
      .prepare(
        `UPDATE users SET password_hash = ?2, password_salt = ?3, password_iterations = ?4,
                updated_at = ?5
         WHERE id = ?1 AND EXISTS (SELECT 1 FROM password_grants
                                   WHERE token_hash = ?6 AND user_id = ?1 AND expires_at > ?5)`,
      )
      .bind(session.user.id, secret.hash, secret.salt, secret.iterations, now, tokenHash),
    db.prepare("DELETE FROM password_grants WHERE token_hash = ?1").bind(tokenHash),
    db
      .prepare(
        `DELETE FROM sessions WHERE user_id = ?1 AND token_hash <> ?2
           AND (SELECT updated_at FROM users WHERE id = ?1) = ?3`,
      )
      .bind(session.user.id, session.tokenHash, now),
  ]);
  if (results[0]?.meta.changes !== 1) throw grantExpired();
  return c.json({ ok: true });
});

auth.post("/logout", async (c) => {
  await closeSession(c);
  return c.json({ ok: true });
});

auth.get("/me", async (c) => c.json(sessionBody(await requireSession(c))));
