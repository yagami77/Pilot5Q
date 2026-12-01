/**
 * Première mise en service : création du premier responsable national depuis l'interface, pour
 * qu'aucun mot de passe ne transite ailleurs que dans ce formulaire.
 *
 * La création n'est possible que tant qu'aucun responsable n'existe, et seulement avec le code de
 * mise en service : un secret du Worker (`SETUP_CODE`), posé par le coordinateur et jamais écrit
 * dans le dépôt. Sans ce secret, la route répond 503 : personne ne peut s'approprier le site.
 */
import { Hono } from "hono";

import { configuredIterations, hashSecret, sha256Hex, timingSafeEqual } from "../crypto";
import { ApiError, badRequest } from "../errors";
import { clientIp, readJsonObject, requiredString, SMALL_BODY_BYTES } from "../http";
import { assertNotBlocked, recordFailure, setupAttemptKeys } from "../ratelimit";
import type { AppEnv } from "../session";
import { openSession, RESPONSABLE_SESSION_MS, sessionBody } from "../session";

/** Longueur minimale d'un mot de passe de responsable. */
export const MIN_PASSWORD_LENGTH = 12;
/** Longueur minimale du code de mise en service : il n'est protégé que par la limite d'essais. */
export const MIN_SETUP_CODE_LENGTH = 16;
/** Identifiant de connexion : lettres, chiffres, point, tiret, tiret bas (3 à 40 caractères). */
export const LOGIN_PATTERN = /^[a-z0-9][a-z0-9._-]{2,39}$/;
/** Identifiant du compte de démonstration de l'interface, qui ne quitte jamais le navigateur. */
export const DEMO_LOGIN = "responsable";

const encoder = new TextEncoder();

/** Contrôle d'un identifiant choisi pour un nouveau compte (400 s'il est invalide ou réservé). */
export function newLogin(body: Record<string, unknown>): string {
  const login = requiredString(body, "login", 40).toLowerCase();
  if (!LOGIN_PATTERN.test(login))
    throw badRequest(
      "Identifiant : 3 à 40 caractères, lettres sans accent, chiffres, point, tiret ou tiret bas.",
    );
  if (login === DEMO_LOGIN)
    throw badRequest(
      "L'identifiant « responsable » est réservé au compte de démonstration : choisissez-en un autre.",
    );
  return login;
}

/** Contrôle d'un nouveau mot de passe (400 s'il est trop court ou trop long). */
export function newPassword(value: unknown, field: string): string {
  if (typeof value !== "string" || value.length > 1024)
    throw badRequest(`Le champ « ${field} » est obligatoire.`);
  if (value.length < MIN_PASSWORD_LENGTH)
    throw badRequest(`Le mot de passe doit compter au moins ${MIN_PASSWORD_LENGTH} caractères.`);
  return value;
}

/** Comparaison à temps constant de deux textes, quelle que soit leur longueur. */
async function sameSecret(a: string, b: string): Promise<boolean> {
  // Les deux sont d'abord réduits à leur SHA-256 : la comparaison ne dit rien de la longueur.
  const [ha, hb] = await Promise.all([sha256Hex(a), sha256Hex(b)]);
  return timingSafeEqual(encoder.encode(ha), encoder.encode(hb));
}

async function hasResponsable(db: D1Database): Promise<boolean> {
  const row = await db
    .prepare("SELECT 1 AS found FROM users WHERE role = 'responsable' LIMIT 1")
    .first();
  return row !== null;
}

/** Le secret est-il posé, et assez long pour servir ? */
const configuredCode = (env: Cloudflare.Env): string | null => {
  const code = env.SETUP_CODE?.trim() ?? "";
  return code.length >= MIN_SETUP_CODE_LENGTH ? code : null;
};

const alreadySetup = () =>
  new ApiError(
    409,
    "already_setup",
    "La mise en service est déjà faite : un responsable national existe. Connectez-vous.",
  );

export const setup = new Hono<AppEnv>();

setup.get("/status", async (c) => {
  const needsSetup = !(await hasResponsable(c.env.DB));
  // `available` : le code de mise en service est-il posé ? (Sans valeur, rien ne peut être créé.)
  return c.json({ needsSetup, available: needsSetup && configuredCode(c.env) !== null });
});

setup.post("/", async (c) => {
  const body = await readJsonObject(c, SMALL_BODY_BYTES);
  const code = typeof body.code === "string" ? body.code.trim() : "";
  if (code === "" || code.length > 200) throw badRequest("Le champ « code » est obligatoire.");
  const login = newLogin(body);
  const displayName = requiredString(body, "displayName", 80);
  const password = newPassword(body.password, "password");

  const db = c.env.DB;
  if (await hasResponsable(db)) throw alreadySetup();
  const expected = configuredCode(c.env);
  if (!expected)
    throw new ApiError(
      503,
      "setup_unavailable",
      c.env.SETUP_CODE
        ? `La mise en service est mal configurée : le secret SETUP_CODE du Worker doit compter au moins ${MIN_SETUP_CODE_LENGTH} caractères (voir docs/SERVEUR.md).`
        : "La mise en service n'est pas encore possible : le secret SETUP_CODE du Worker n'est pas défini (voir docs/SERVEUR.md).",
    );

  const now = Date.now();
  const keys = setupAttemptKeys(clientIp(c));
  await assertNotBlocked(db, keys, now);
  if (!(await sameSecret(code, expected))) {
    await recordFailure(db, keys, now);
    throw new ApiError(403, "invalid_setup_code", "Code de mise en service incorrect.");
  }

  const secret = await hashSecret(password, configuredIterations(c.env.PBKDF2_ITERATIONS));
  const id = crypto.randomUUID();
  const at = new Date(now).toISOString();
  // Deux mises en service simultanées : une seule insère, l'autre reçoit 409. Le compte de la mise
  // en service est administrateur : c'est lui qui invitera les autres responsables.
  const inserted = await db
    .prepare(
      `INSERT INTO users (id, role, login, display_name, password_hash, password_salt,
                          password_iterations, created_at, updated_at, is_admin)
       SELECT ?1, 'responsable', ?2, ?3, ?4, ?5, ?6, ?7, ?7, 1
       WHERE NOT EXISTS (SELECT 1 FROM users WHERE role = 'responsable')`,
    )
    .bind(id, login, displayName, secret.hash, secret.salt, secret.iterations, at)
    .run();
  if (inserted.meta.changes !== 1) throw alreadySetup();
  const session = await openSession(
    c,
    { id, role: "responsable", login, name: displayName, admin: true },
    null,
    RESPONSABLE_SESSION_MS,
    [db.prepare("DELETE FROM auth_attempts WHERE key = ?1").bind(keys[0]!.key)],
  );
  return c.json(sessionBody(session), 201);
});
