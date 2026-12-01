/**
 * Sessions : un jeton aléatoire de 32 octets dans un cookie `HttpOnly; Secure; SameSite=Lax;
 * Path=/`, dont seul le SHA-256 est en base. La session d'un directeur de jeu est liée à UN
 * tournoi (`tournamentId`) ; celle d'un responsable n'est liée à aucun (null) et peut tout.
 */
import type { Context } from "hono";
import { deleteCookie, getCookie, setCookie } from "hono/cookie";

import { randomToken, sha256Hex } from "./crypto";
import { forbidden, unauthorized } from "./errors";

/** Préfixe `__Host-` : le navigateur n'accepte ce cookie que `Secure`, sans domaine, sur `/`. */
export const SESSION_COOKIE = "__Host-pilot5q_session";

/** Durée d'une session de responsable : 7 jours. */
export const RESPONSABLE_SESSION_MS = 7 * 24 * 60 * 60 * 1000;
/** Durée maximale d'une session de directeur de jeu (bornée aussi par l'expiration du code). */
export const DJ_SESSION_MS = 7 * 24 * 60 * 60 * 1000;

export type Role = "responsable" | "dj";

export interface SessionUser {
  id: string;
  role: Role;
  login: string;
  name: string;
  /** Administrateur des comptes (responsable seulement) : invitations, désactivations, sauvegarde. */
  admin: boolean;
}

export interface Session {
  tokenHash: string;
  user: SessionUser;
  /** Seul tournoi autorisé (directeur de jeu), null pour un responsable. */
  tournamentId: string | null;
  expiresAt: string;
}

export type AppEnv = { Bindings: Cloudflare.Env };
export type AppContext = Context<AppEnv>;

interface SessionRow {
  token_hash: string;
  tournament_id: string | null;
  expires_at: string;
  user_id: string;
  role: Role;
  login: string;
  display_name: string;
  is_admin: number;
}

/**
 * Ouvre une session : écrit son hachage en base et pose le cookie. Les sessions expirées sont
 * purgées au passage ; `extra` part dans la même transaction.
 */
export async function openSession(
  c: AppContext,
  user: SessionUser,
  tournamentId: string | null,
  durationMs: number,
  extra: D1PreparedStatement[] = [],
): Promise<Session> {
  const now = Date.now();
  const token = randomToken();
  const tokenHash = await sha256Hex(token);
  const createdAt = new Date(now).toISOString();
  const expiresAt = new Date(now + durationMs).toISOString();
  const db = c.env.DB;
  await db.batch([
    db.prepare("DELETE FROM sessions WHERE expires_at <= ?1").bind(createdAt),
    db
      .prepare(
        `INSERT INTO sessions (token_hash, user_id, tournament_id, created_at, expires_at)
         VALUES (?1, ?2, ?3, ?4, ?5)`,
      )
      .bind(tokenHash, user.id, tournamentId, createdAt, expiresAt),
    db.prepare("UPDATE users SET last_login_at = ?2 WHERE id = ?1").bind(user.id, createdAt),
    ...extra,
  ]);
  setCookie(c, SESSION_COOKIE, token, {
    httpOnly: true,
    secure: true,
    sameSite: "Lax",
    path: "/",
    maxAge: Math.floor(durationMs / 1000),
  });
  return { tokenHash, user, tournamentId, expiresAt };
}

/** Lit la session du cookie (null : absente, inconnue ou expirée). */
export async function readSession(c: AppContext): Promise<Session | null> {
  const token = getCookie(c, SESSION_COOKIE);
  if (!token || token.length > 128) return null;
  // La recherche se fait sur le hachage du jeton : le jeton lui-même n'est jamais comparé.
  const tokenHash = await sha256Hex(token);
  const row = await c.env.DB.prepare(
    `SELECT s.token_hash, s.tournament_id, s.expires_at, u.id AS user_id, u.role, u.login,
            u.display_name, u.is_admin
     FROM sessions s JOIN users u ON u.id = s.user_id
     WHERE s.token_hash = ?1 AND s.expires_at > ?2 AND u.disabled_at IS NULL`,
  )
    .bind(tokenHash, new Date().toISOString())
    .first<SessionRow>();
  if (!row) return null;
  // Un compte désactivé n'a plus de session (condition ci-dessus), même si une ligne subsiste.
  // Une session de directeur de jeu sans tournoi n'a aucun droit : elle est tenue pour invalide.
  if (row.role === "dj" && !row.tournament_id) return null;
  return {
    tokenHash: row.token_hash,
    user: {
      id: row.user_id,
      role: row.role,
      login: row.login,
      name: row.display_name,
      admin: row.role === "responsable" && row.is_admin === 1,
    },
    tournamentId: row.role === "dj" ? row.tournament_id : null,
    expiresAt: row.expires_at,
  };
}

/** Ferme la session du cookie, s'il y en a une, et efface le cookie. */
export async function closeSession(c: AppContext): Promise<void> {
  const token = getCookie(c, SESSION_COOKIE);
  if (token && token.length <= 128) {
    await c.env.DB.prepare("DELETE FROM sessions WHERE token_hash = ?1")
      .bind(await sha256Hex(token))
      .run();
  }
  deleteCookie(c, SESSION_COOKIE, { secure: true, path: "/" });
}

/** Session exigée (401 sinon). */
export async function requireSession(c: AppContext): Promise<Session> {
  const session = await readSession(c);
  if (!session) throw unauthorized();
  return session;
}

/** Session de responsable exigée (401 sans session, 403 pour un directeur de jeu). */
export async function requireResponsable(c: AppContext): Promise<Session> {
  const session = await requireSession(c);
  if (session.user.role !== "responsable")
    throw forbidden("Cette action est réservée au responsable national.");
  return session;
}

/** Session d'un responsable administrateur exigée (401 sans session, 403 sinon). */
export async function requireAdmin(c: AppContext): Promise<Session> {
  const session = await requireResponsable(c);
  if (!session.user.admin)
    throw forbidden("Cette action est réservée à un administrateur des comptes.", "not_admin");
  return session;
}

/**
 * Accès à un tournoi : le responsable les voit tous, le directeur de jeu seulement le sien
 * (403 pour tout autre).
 */
export async function requireTournamentAccess(
  c: AppContext,
  tournamentId: string,
): Promise<Session> {
  const session = await requireSession(c);
  if (session.user.role === "responsable") return session;
  if (session.tournamentId !== tournamentId)
    throw forbidden("Votre accès de directeur de jeu ne couvre pas ce tournoi.");
  return session;
}

/** Ce que l'API renvoie d'une session. */
export function sessionBody(session: Session) {
  return {
    user: session.user,
    tournamentId: session.tournamentId,
    expiresAt: session.expiresAt,
  };
}
