/**
 * Connexion : responsable national (identifiant + mot de passe) et directeur de jeu (email + code
 * à 6 chiffres de son tournoi). Les deux sont limitées en nombre d'essais (`ratelimit.ts`).
 */
import { Hono } from "hono";

import { burnVerification, configuredIterations, hashSecret, verifySecret } from "../crypto";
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

/** Nombre de tournois essayés au plus pour un même email (chaque essai coûte un hachage). */
const MAX_DJ_CANDIDATES = 3;

const invalidCredentials = (message: string) => new ApiError(401, "invalid_credentials", message);

export const auth = new Hono<AppEnv>();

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
    .prepare(
      `SELECT id, login, display_name, password_hash, password_salt, password_iterations
       FROM users WHERE role = 'responsable' AND login = ?1`,
    )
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
  const session = await openSession(
    c,
    { id: user.id, role: "responsable", login: user.login, name: user.display_name },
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
  // Accès encore valides pour cet email, du tournoi le plus récent au plus ancien.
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
    { id: access.user_id, role: "dj", login: access.login, name: access.display_name },
    access.tournament_id,
    duration,
    [clearAttempts(db, keys[0]!, now)],
  );
  return c.json(sessionBody(session));
});

/**
 * Changement de mot de passe du responsable connecté : ancien + nouveau. Les autres sessions du
 * compte sont fermées ; celle qui fait la demande reste ouverte. Deux hachages PBKDF2 dans la même
 * requête (vérifier l'ancien, hacher le nouveau) : opération rare, la plus coûteuse de l'API.
 */
auth.post("/password", async (c) => {
  const session = await requireResponsable(c);
  const body = await readJsonObject(c, SMALL_BODY_BYTES);
  const current = body.currentPassword;
  if (typeof current !== "string" || current === "" || current.length > 1024)
    throw badRequest("Le champ « currentPassword » est obligatoire.");
  const next = newPassword(body.newPassword, "newPassword");
  if (next === current)
    throw badRequest("Le nouveau mot de passe doit être différent de l'ancien.");
  const db = c.env.DB;
  const now = Date.now();
  const keys = attemptKeys("password", session.user.login, clientIp(c));
  await assertNotBlocked(db, keys, now);
  const user = await db
    .prepare(
      `SELECT id, login, display_name, password_hash, password_salt, password_iterations
       FROM users WHERE id = ?1 AND role = 'responsable'`,
    )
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
  const secret = await hashSecret(next, configuredIterations(c.env.PBKDF2_ITERATIONS));
  await db.batch([
    db
      .prepare(
        `UPDATE users SET password_hash = ?2, password_salt = ?3, password_iterations = ?4,
                updated_at = ?5 WHERE id = ?1`,
      )
      .bind(
        session.user.id,
        secret.hash,
        secret.salt,
        secret.iterations,
        new Date(now).toISOString(),
      ),
    db
      .prepare("DELETE FROM sessions WHERE user_id = ?1 AND token_hash <> ?2")
      .bind(session.user.id, session.tokenHash),
    clearAttempts(db, keys[0]!, now),
  ]);
  return c.json({ ok: true });
});

auth.post("/logout", async (c) => {
  await closeSession(c);
  return c.json({ ok: true });
});

auth.get("/me", async (c) => c.json(sessionBody(await requireSession(c))));
