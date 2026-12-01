/**
 * Comptes des responsables nationaux : liste, invitations, désactivation, rôle d'administrateur
 * et liens de réinitialisation (réservés à un administrateur), puis acceptation d'un lien (public).
 *
 * Un lien d'invitation ou de réinitialisation porte un jeton de 32 octets aléatoires. Seul son
 * SHA-256 est en base ; il n'est donné qu'une fois, dans la réponse qui le crée, et c'est à
 * l'administrateur de le transmettre lui-même. Il sert une seule fois et expire au bout de 7 jours.
 *
 * Une requête ne fait jamais plus d'une dérivation PBKDF2 (accepter un lien : une seule, pour le
 * nouveau mot de passe ; les jetons, à forte entropie, sont comparés par SHA-256).
 */
import { Hono } from "hono";

import { configuredIterations, hashSecret, randomToken, sameText, sha256Hex } from "../crypto";
import { ApiError, badRequest, notFound } from "../errors";
import { clientIp, readJsonObject, requiredString, SMALL_BODY_BYTES } from "../http";
import { assertNotBlocked, invitationAttemptKeys, recordFailure } from "../ratelimit";
import type { AppEnv, Session } from "../session";
import { openSession, requireAdmin, RESPONSABLE_SESSION_MS, sessionBody } from "../session";

import { newLogin, newPassword } from "./setup";

/** Durée de validité d'un lien : 7 jours. */
export const INVITATION_MS = 7 * 24 * 60 * 60 * 1000;
/** Liens utilisés ou expirés : gardés 30 jours pour la trace, puis effacés. */
const INVITATION_KEEP_MS = 30 * 24 * 60 * 60 * 1000;
/** Forme d'un jeton : 32 octets en base64url. */
const TOKEN = /^[A-Za-z0-9_-]{43}$/;

type InvitationKind = "invite" | "reset";

interface UserRow {
  id: string;
  login: string;
  display_name: string;
  is_admin: number;
  disabled_at: string | null;
  last_login_at: string | null;
  created_at: string;
}

interface InvitationRow {
  id: string;
  token_hash: string;
  kind: InvitationKind;
  display_name: string;
  user_id: string | null;
  created_by: string | null;
  created_at: string;
  expires_at: string;
  used_at: string | null;
  target_login: string | null;
  target_disabled_at: string | null;
  creator_name: string | null;
}

const USER_COLUMNS = "id, login, display_name, is_admin, disabled_at, last_login_at, created_at";

/** Ce que l'API renvoie d'un compte : jamais de hachage ni de sel. */
function userBody(row: UserRow, me: Session) {
  return {
    id: row.id,
    login: row.login,
    name: row.display_name,
    admin: row.is_admin === 1,
    disabledAt: row.disabled_at,
    lastLoginAt: row.last_login_at,
    createdAt: row.created_at,
    me: row.id === me.user.id,
  };
}

/** Ce que l'API renvoie d'un lien (jamais le jeton ni son empreinte). */
function invitationBody(row: InvitationRow) {
  return {
    id: row.id,
    kind: row.kind,
    displayName: row.display_name,
    userId: row.user_id,
    login: row.target_login,
    createdAt: row.created_at,
    createdBy: row.creator_name,
    expiresAt: row.expires_at,
  };
}

const INVITATION_SELECT = `SELECT i.id, i.token_hash, i.kind, i.display_name, i.user_id,
    i.created_by, i.created_at, i.expires_at, i.used_at, u.login AS target_login,
    u.disabled_at AS target_disabled_at, c.display_name AS creator_name
  FROM invitations i
  LEFT JOIN users u ON u.id = i.user_id
  LEFT JOIN users c ON c.id = i.created_by`;

/** Adresse publique du lien, sur le site qui a reçu la requête. */
const linkOf = (requestUrl: string, token: string) =>
  `${new URL(requestUrl).origin}/invitation/${token}`;

async function loadUser(db: D1Database, id: string): Promise<UserRow> {
  const row = await db
    .prepare(`SELECT ${USER_COLUMNS} FROM users WHERE id = ?1 AND role = 'responsable'`)
    .bind(id)
    .first<UserRow>();
  if (!row) throw notFound("Compte introuvable.");
  return row;
}

/** Crée un lien et rend la réponse qui le donne, une seule fois. */
async function createLink(
  db: D1Database,
  session: Session,
  requestUrl: string,
  kind: InvitationKind,
  displayName: string,
  userId: string | null,
) {
  const now = Date.now();
  const token = randomToken();
  const id = crypto.randomUUID();
  const at = new Date(now).toISOString();
  const expiresAt = new Date(now + INVITATION_MS).toISOString();
  await db.batch([
    db
      .prepare("DELETE FROM invitations WHERE expires_at <= ?1")
      .bind(new Date(now - INVITATION_KEEP_MS).toISOString()),
    // Un seul lien de réinitialisation en service par compte : le précédent ne vaut plus.
    ...(userId
      ? [db.prepare("DELETE FROM invitations WHERE user_id = ?1 AND used_at IS NULL").bind(userId)]
      : []),
    db
      .prepare(
        `INSERT INTO invitations (id, token_hash, kind, display_name, user_id, created_by,
                                  created_at, expires_at)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)`,
      )
      .bind(id, await sha256Hex(token), kind, displayName, userId, session.user.id, at, expiresAt),
  ]);
  return {
    invitation: {
      id,
      kind,
      displayName,
      userId,
      login: null as string | null,
      createdAt: at,
      createdBy: session.user.name,
      expiresAt,
    },
    link: linkOf(requestUrl, token),
  };
}

/* ---------- Administration (`/api/users`) ---------- */

export const users = new Hono<AppEnv>();

users.get("/", async (c) => {
  const session = await requireAdmin(c);
  const { results } = await c.env.DB.prepare(
    `SELECT ${USER_COLUMNS} FROM users WHERE role = 'responsable' ORDER BY created_at, login`,
  ).all<UserRow>();
  return c.json({ users: results.map((row) => userBody(row, session)) });
});

users.get("/invitations", async (c) => {
  await requireAdmin(c);
  const { results } = await c.env.DB.prepare(
    `${INVITATION_SELECT} WHERE i.used_at IS NULL AND i.expires_at > ?1 ORDER BY i.created_at DESC`,
  )
    .bind(new Date().toISOString())
    .all<InvitationRow>();
  return c.json({ invitations: results.map(invitationBody) });
});

users.post("/invitations", async (c) => {
  const session = await requireAdmin(c);
  const body = await readJsonObject(c, SMALL_BODY_BYTES);
  const displayName = requiredString(body, "displayName", 80);
  return c.json(await createLink(c.env.DB, session, c.req.url, "invite", displayName, null), 201);
});

users.delete("/invitations/:id", async (c) => {
  await requireAdmin(c);
  const result = await c.env.DB.prepare("DELETE FROM invitations WHERE id = ?1 AND used_at IS NULL")
    .bind(c.req.param("id"))
    .run();
  if (result.meta.changes !== 1) throw notFound("Lien introuvable, ou déjà utilisé.");
  return c.json({ ok: true });
});

/**
 * `{ disabled?, admin? }` : désactiver ou réactiver un compte, donner ou retirer le rôle
 * d'administrateur. Personne ne se désactive soi-même, et il reste toujours au moins un
 * administrateur actif. Désactiver ferme aussitôt les sessions du compte et retire ses liens.
 */
users.patch("/:id", async (c) => {
  const session = await requireAdmin(c);
  const id = c.req.param("id");
  const body = await readJsonObject(c, SMALL_BODY_BYTES);
  const { disabled, admin } = body;
  if (disabled !== undefined && typeof disabled !== "boolean")
    throw badRequest("« disabled » doit valoir true ou false.");
  if (admin !== undefined && typeof admin !== "boolean")
    throw badRequest("« admin » doit valoir true ou false.");
  if (disabled === undefined && admin === undefined)
    throw badRequest("Rien à modifier : donnez « disabled » ou « admin ».");
  const db = c.env.DB;
  const target = await loadUser(db, id);
  if (disabled === true && id === session.user.id)
    throw new ApiError(
      409,
      "cannot_disable_self",
      "Vous ne pouvez pas désactiver votre propre compte.",
    );
  const now = new Date().toISOString();
  const adminFlag = admin === undefined ? null : admin ? 1 : 0;
  const disabledFlag = disabled === undefined ? null : disabled ? 1 : 0;
  // La condition est vérifiée dans la même instruction que la modification : deux
  // administrateurs qui se retirent le rôle en même temps ne peuvent pas tous deux réussir.
  const statements = [
    db
      .prepare(
        `UPDATE users SET
           is_admin = coalesce(?2, is_admin),
           disabled_at = CASE ?3 WHEN 1 THEN coalesce(disabled_at, ?4) WHEN 0 THEN NULL
                         ELSE disabled_at END,
           updated_at = ?4
         WHERE id = ?1 AND role = 'responsable'
           AND (SELECT count(*) FROM users o
                WHERE o.role = 'responsable' AND o.is_admin = 1 AND o.disabled_at IS NULL
                  AND o.id <> ?1)
             + (CASE WHEN coalesce(?2, is_admin) = 1
                      AND (CASE ?3 WHEN 1 THEN 1 WHEN 0 THEN 0
                           ELSE disabled_at IS NOT NULL END) = 0
                     THEN 1 ELSE 0 END) >= 1`,
      )
      .bind(id, adminFlag, disabledFlag, now),
  ];
  if (disabled === true)
    statements.push(
      db
        .prepare(
          "DELETE FROM sessions WHERE user_id = ?1 AND (SELECT disabled_at FROM users WHERE id = ?1) IS NOT NULL",
        )
        .bind(id),
      db
        .prepare(
          "DELETE FROM invitations WHERE user_id = ?1 AND used_at IS NULL AND (SELECT disabled_at FROM users WHERE id = ?1) IS NOT NULL",
        )
        .bind(id),
      db.prepare("DELETE FROM password_grants WHERE user_id = ?1").bind(id),
    );
  const results = await db.batch(statements);
  if (results[0]?.meta.changes !== 1)
    throw new ApiError(
      409,
      "last_admin",
      target.is_admin === 1 && admin === false
        ? "Impossible de retirer le rôle d'administrateur : il doit rester au moins un administrateur actif."
        : "Impossible : il doit rester au moins un administrateur actif.",
    );
  return c.json({ user: userBody(await loadUser(db, id), session) });
});

/** Lien de réinitialisation du mot de passe d'un compte (à usage unique, 7 jours). */
users.post("/:id/reset", async (c) => {
  const session = await requireAdmin(c);
  const db = c.env.DB;
  const target = await loadUser(db, c.req.param("id"));
  if (target.disabled_at)
    throw new ApiError(
      409,
      "account_disabled",
      "Ce compte est désactivé : réactivez-le avant de produire un lien de réinitialisation.",
    );
  const created = await createLink(db, session, c.req.url, "reset", target.display_name, target.id);
  created.invitation.login = target.login;
  return c.json(created, 201);
});

/* ---------- Liens reçus (`/api/invitations`, public) ---------- */

export const invitations = new Hono<AppEnv>();

const unknownLink = () =>
  new ApiError(
    404,
    "invitation_not_found",
    "Ce lien n'est pas (ou plus) valable : vérifiez qu'il a été copié en entier, ou demandez-en un nouveau à un administrateur.",
  );

/** Lien en service d'après son jeton ; sinon l'erreur qui dit pourquoi. */
async function findLink(db: D1Database, token: string, now: string): Promise<InvitationRow> {
  if (!TOKEN.test(token)) throw unknownLink();
  const tokenHash = await sha256Hex(token);
  const row = await db
    .prepare(`${INVITATION_SELECT} WHERE i.token_hash = ?1`)
    .bind(tokenHash)
    .first<InvitationRow>();
  if (!row || !sameText(row.token_hash, tokenHash)) throw unknownLink();
  if (row.used_at)
    throw new ApiError(
      410,
      "invitation_used",
      "Ce lien a déjà servi : il n'est valable qu'une fois. Connectez-vous, ou demandez un nouveau lien à un administrateur.",
    );
  if (row.expires_at <= now)
    throw new ApiError(
      410,
      "invitation_expired",
      "Ce lien a expiré (il était valable 7 jours) : demandez-en un nouveau à un administrateur.",
    );
  if (row.kind === "reset" && (!row.user_id || row.target_disabled_at)) throw unknownLink();
  return row;
}

invitations.get("/:token", async (c) => {
  const row = await findLink(c.env.DB, c.req.param("token"), new Date().toISOString());
  return c.json({
    kind: row.kind,
    displayName: row.display_name,
    login: row.kind === "reset" ? row.target_login : null,
    expiresAt: row.expires_at,
  });
});

/**
 * Acceptation d'un lien. Invitation : `{ login, password }`, le compte est créé ; réinitialisation :
 * `{ password }`, le mot de passe est remplacé et les autres sessions du compte sont fermées. Dans
 * les deux cas une session est ouverte. Limité en essais (lien inconnu, expiré ou déjà utilisé).
 */
invitations.post("/:token/accept", async (c) => {
  const db = c.env.DB;
  const now = Date.now();
  const at = new Date(now).toISOString();
  const keys = invitationAttemptKeys(clientIp(c));
  await assertNotBlocked(db, keys, now);
  const body = await readJsonObject(c, SMALL_BODY_BYTES);
  let row: InvitationRow;
  try {
    row = await findLink(db, c.req.param("token"), at);
  } catch (error) {
    await recordFailure(db, keys, now);
    throw error;
  }
  const login = row.kind === "invite" ? newLogin(body) : null;
  const password = newPassword(body.password, "password");
  const taken = () =>
    new ApiError(
      409,
      "login_taken",
      "Cet identifiant est déjà pris par un autre compte : choisissez-en un autre.",
    );
  if (login) {
    const exists = await db
      .prepare("SELECT 1 AS found FROM users WHERE role = 'responsable' AND login = ?1")
      .bind(login)
      .first();
    if (exists) throw taken();
  }
  const secret = await hashSecret(password, configuredIterations(c.env.PBKDF2_ITERATIONS));
  const usedAlready = () =>
    new ApiError(410, "invitation_used", "Ce lien vient de servir : il n'est valable qu'une fois.");
  // Tout part dans une seule transaction, et chaque écriture est conditionnée au lien encore
  // inutilisé : deux acceptations simultanées du même lien, une seule passe.
  const userId = row.kind === "invite" ? crypto.randomUUID() : row.user_id!;
  const markUsed = db
    .prepare(
      `UPDATE invitations SET used_at = ?2, used_by = ?3
       WHERE id = ?1 AND used_at IS NULL AND expires_at > ?2
         AND EXISTS (SELECT 1 FROM users WHERE id = ?3)`,
    )
    .bind(row.id, at, userId);
  let results: D1Result[];
  try {
    results = await db.batch(
      row.kind === "invite"
        ? [
            // Invitation : le compte est créé si le lien n'a pas servi, puis le lien est marqué.
            db
              .prepare(
                `INSERT INTO users (id, role, login, display_name, password_hash, password_salt,
                                    password_iterations, created_at, updated_at, is_admin)
                 SELECT ?1, 'responsable', ?2, ?3, ?4, ?5, ?6, ?7, ?7, 0
                 WHERE EXISTS (SELECT 1 FROM invitations
                               WHERE id = ?8 AND used_at IS NULL AND expires_at > ?7)`,
              )
              .bind(
                userId,
                login,
                row.display_name,
                secret.hash,
                secret.salt,
                secret.iterations,
                at,
                row.id,
              ),
            markUsed,
          ]
        : [
            // Réinitialisation : le lien est d'abord marqué, puis le mot de passe n'est remplacé
            // que si c'est cette requête qui l'a marqué.
            markUsed,
            db
              .prepare(
                `UPDATE users SET password_hash = ?2, password_salt = ?3, password_iterations = ?4,
                        updated_at = ?5
                 WHERE id = ?1 AND role = 'responsable' AND disabled_at IS NULL
                   AND EXISTS (SELECT 1 FROM invitations
                               WHERE id = ?6 AND used_at = ?5 AND used_by = ?1)`,
              )
              .bind(userId, secret.hash, secret.salt, secret.iterations, at, row.id),
            db
              .prepare(
                "DELETE FROM sessions WHERE user_id = ?1 AND (SELECT updated_at FROM users WHERE id = ?1) = ?2",
              )
              .bind(userId, at),
            db.prepare("DELETE FROM password_grants WHERE user_id = ?1").bind(userId),
          ],
    );
  } catch (error) {
    // Identifiant pris entre la vérification et l'écriture : rien n'a été écrit.
    if (String(error).includes("UNIQUE")) throw taken();
    throw error;
  }
  if (results[1]?.meta.changes !== 1) throw usedAlready();
  const user = await db
    .prepare(`SELECT ${USER_COLUMNS} FROM users WHERE id = ?1`)
    .bind(userId)
    .first<UserRow>();
  if (!user) throw usedAlready();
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
  );
  return c.json({ ...sessionBody(session), kind: row.kind }, row.kind === "invite" ? 201 : 200);
});
