/**
 * Tournois : création par le responsable (journal initial + accès du directeur de jeu), lecture
 * et écriture du journal. Les règles du journal sont dans `journal.ts`.
 */
import type { TournamentEvent } from "@pilot5q/domain";
import { Hono } from "hono";

import { configuredIterations, hashSecret, randomCode } from "../crypto";
import { ApiError, badRequest } from "../errors";
import { LARGE_BODY_BYTES, readJsonObject, requiredString, SMALL_BODY_BYTES } from "../http";
import type { TournamentHead } from "../journal";
import {
  applyOperation,
  createTournament,
  loadHead,
  parseEvents,
  parseOperation,
} from "../journal";
import type { AppEnv } from "../session";
import { requireResponsable, requireTournamentAccess } from "../session";

const TOURNAMENT_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{5,63}$/;
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const DAY_MS = 24 * 60 * 60 * 1000;

/** Ce que l'API renvoie d'un tournoi (jamais le hachage du code). */
function tournamentBody(head: TournamentHead) {
  return {
    id: head.id,
    seasonId: head.season_id,
    stage: head.stage,
    name: head.name,
    city: head.city,
    headSeq: head.head_seq,
    rev: head.rev,
    closureStatus: head.closure_status,
    djEmail: head.dj_email,
    djCodeExpiresAt: head.dj_code_expires_at,
    /** Un code de directeur de jeu est-il en service (enregistré et pas expiré) ? */
    djAccess:
      head.has_dj_code === 1 &&
      head.dj_code_expires_at !== null &&
      Date.parse(head.dj_code_expires_at) > Date.now(),
    djLockedAt: head.dj_locked_at,
    createdAt: head.created_at,
    updatedAt: head.updated_at,
  };
}

/** Coordonnées du directeur de jeu dans une requête : `{ email, name?, expiresAt? }`. */
function parseDj(value: unknown): { email: string; name: string; expiresAt: string | null } {
  if (typeof value !== "object" || value === null || Array.isArray(value))
    throw badRequest("« dj » doit donner l'email du directeur de jeu.");
  const dj = value as Record<string, unknown>;
  const email = requiredString(dj, "email").toLowerCase();
  if (!EMAIL.test(email)) throw badRequest("L'email du directeur de jeu est invalide.");
  const name = typeof dj.name === "string" && dj.name.trim() !== "" ? dj.name.trim() : email;
  let expiresAt: string | null = null;
  if (dj.expiresAt !== undefined) {
    const time = typeof dj.expiresAt === "string" ? Date.parse(dj.expiresAt) : Number.NaN;
    if (Number.isNaN(time) || time <= Date.now())
      throw badRequest("« dj.expiresAt » doit être une date à venir (ISO 8601).");
    expiresAt = new Date(time).toISOString();
  }
  return { email, name: name.slice(0, 200), expiresAt };
}

/**
 * Expiration par défaut du code : le lendemain soir du dernier jour du tournoi, d'après
 * l'événement de création ; à défaut, dans dix jours.
 */
function defaultCodeExpiry(events: TournamentEvent[], now: number): string {
  const created = events[0];
  const lastDay = created?.type === "tournament.created" ? created.payload.dates[1] : "";
  const end = Date.parse(`${lastDay}T23:59:59.999Z`) + DAY_MS;
  return new Date(Number.isNaN(end) || end <= now ? now + 10 * DAY_MS : end).toISOString();
}

export const tournaments = new Hono<AppEnv>();

tournaments.post("/", async (c) => {
  const session = await requireResponsable(c);
  const body = await readJsonObject(c, LARGE_BODY_BYTES);
  const id = body.id === undefined ? crypto.randomUUID() : body.id;
  if (typeof id !== "string" || !TOURNAMENT_ID.test(id))
    throw badRequest("Identifiant de tournoi invalide.");
  const seasonId = requiredString(body, "seasonId", 40);
  const stage = body.stage;
  if (typeof stage !== "number" || !Number.isInteger(stage) || stage < 1 || stage > 99)
    throw badRequest("« stage » doit être le numéro de l'étape.");
  if (!Array.isArray(body.events) || body.events.length === 0)
    throw badRequest("« events » doit contenir le journal initial du tournoi.");
  const events = parseEvents(body.events);
  const created = events[0];
  const info = created?.type === "tournament.created" ? created.payload : null;
  const dj = parseDj(body.dj);
  const now = Date.now();
  // Le code n'existe en clair que dans cette réponse : seul son hachage est enregistré.
  const code = randomCode();
  const expiresAt = dj.expiresAt ?? defaultCodeExpiry(events, now);
  const result = await createTournament(c.env, session, {
    id,
    seasonId,
    stage,
    name: typeof body.name === "string" && body.name.trim() ? body.name.trim() : (info?.name ?? ""),
    city: typeof body.city === "string" && body.city.trim() ? body.city.trim() : (info?.city ?? ""),
    events,
    djUserId: crypto.randomUUID(),
    djEmail: dj.email,
    djName: dj.name,
    djCode: await hashSecret(code, configuredIterations(c.env.PBKDF2_ITERATIONS)),
    djCodeExpiresAt: expiresAt,
  });
  const head = await loadHead(c.env.DB, id, false);
  return c.json(
    {
      tournament: tournamentBody(head),
      journal: result,
      djAccess: { email: dj.email, code, expiresAt },
    },
    201,
  );
});

/** Tournois enregistrés (d'une saison avec `?seasonId=`), le plus récent d'abord. */
tournaments.get("/", async (c) => {
  await requireResponsable(c);
  const seasonId = c.req.query("seasonId") ?? null;
  const { results } = await c.env.DB.prepare(
    `SELECT t.id, t.season_id, t.stage, t.name, t.city, t.head_seq, t.rev, t.closure_status,
            t.dj_email, t.dj_code_expires_at, (t.dj_code_hash IS NOT NULL) AS has_dj_code,
            t.dj_locked_at, t.created_at, t.updated_at,
            NULL AS state_seq, NULL AS state_engine, NULL AS state
     FROM tournaments t WHERE (?1 IS NULL OR t.season_id = ?1)
     ORDER BY t.created_at DESC LIMIT 200`,
  )
    .bind(seasonId)
    .all<TournamentHead>();
  return c.json({ tournaments: results.map(tournamentBody) });
});

tournaments.get("/:id", async (c) => {
  const id = c.req.param("id");
  await requireTournamentAccess(c, id);
  return c.json({ tournament: tournamentBody(await loadHead(c.env.DB, id, false)) });
});

/**
 * Nouveau code pour le directeur de jeu (code perdu, ou changement de directeur de jeu). L'ancien
 * code et les sessions ouvertes avec lui cessent de valoir.
 */
tournaments.post("/:id/dj-access", async (c) => {
  await requireResponsable(c);
  const id = c.req.param("id");
  const body = await readJsonObject(c, SMALL_BODY_BYTES);
  const db = c.env.DB;
  const head = await loadHead(db, id, false);
  const dj = parseDj(body.dj ?? { email: head.dj_email ?? "" });
  const now = Date.now();
  const code = randomCode();
  const hashed = await hashSecret(code, configuredIterations(c.env.PBKDF2_ITERATIONS));
  const stillValid =
    head.dj_code_expires_at && Date.parse(head.dj_code_expires_at) > now
      ? head.dj_code_expires_at
      : new Date(now + 10 * DAY_MS).toISOString();
  const expiresAt = dj.expiresAt ?? stillValid;
  const at = new Date(now).toISOString();
  const statements = [
    db
      .prepare(
        `UPDATE tournaments SET dj_email = ?2, dj_code_hash = ?3, dj_code_salt = ?4,
                dj_code_iterations = ?5, dj_code_expires_at = ?6, updated_at = ?7
         WHERE id = ?1`,
      )
      .bind(id, dj.email, hashed.hash, hashed.salt, hashed.iterations, expiresAt, at),
    db.prepare("DELETE FROM sessions WHERE tournament_id = ?1").bind(id),
  ];
  // Le compte du directeur de jeu est créé au besoin ; son nom n'est mis à jour que s'il est donné.
  const named = typeof (body.dj as { name?: unknown } | undefined)?.name === "string";
  statements.push(
    db
      .prepare(
        `INSERT INTO users (id, role, login, display_name, created_at, updated_at)
         VALUES (?1, 'dj', ?2, ?3, ?4, ?4)
         ON CONFLICT (role, login) DO UPDATE SET
           display_name = CASE WHEN ?5 = 1 THEN excluded.display_name ELSE display_name END,
           updated_at = excluded.updated_at`,
      )
      .bind(crypto.randomUUID(), dj.email, dj.name, at, named ? 1 : 0),
  );
  await db.batch(statements);
  return c.json({ djAccess: { email: dj.email, code, expiresAt } });
});

/**
 * Retrait de l'ouverture : le code du directeur de jeu cesse de valoir et ses sessions sont
 * fermées. Le tournoi et son journal restent enregistrés (le responsable les lit toujours).
 */
tournaments.delete("/:id/dj-access", async (c) => {
  await requireResponsable(c);
  const id = c.req.param("id");
  const db = c.env.DB;
  await loadHead(db, id, false);
  await db.batch([
    db
      .prepare(
        `UPDATE tournaments SET dj_code_hash = NULL, dj_code_salt = NULL,
                dj_code_iterations = NULL, dj_code_expires_at = NULL, updated_at = ?2
         WHERE id = ?1`,
      )
      .bind(id, new Date().toISOString()),
    db.prepare("DELETE FROM sessions WHERE tournament_id = ?1").bind(id),
  ]);
  return c.json({ ok: true });
});

/**
 * Clôture de l'étape par le responsable (`{ locked: true }`, points attribués) ou annulation de
 * cette clôture (`{ locked: false }`) : tant qu'elle vaut, le directeur de jeu consulte son
 * tournoi sans plus pouvoir écrire. Le journal n'est pas modifié.
 */
tournaments.post("/:id/dj-lock", async (c) => {
  await requireResponsable(c);
  const id = c.req.param("id");
  const body = await readJsonObject(c, SMALL_BODY_BYTES);
  if (typeof body.locked !== "boolean") throw badRequest("« locked » doit valoir true ou false.");
  const db = c.env.DB;
  const now = new Date().toISOString();
  const result = await db
    .prepare(
      `UPDATE tournaments SET updated_at = ?2,
              dj_locked_at = CASE WHEN ?3 = 0 THEN NULL ELSE coalesce(dj_locked_at, ?2) END
       WHERE id = ?1`,
    )
    .bind(id, now, body.locked ? 1 : 0)
    .run();
  if (result.meta.changes !== 1) throw new ApiError(404, "not_found", "Tournoi introuvable.");
  return c.json({ tournament: tournamentBody(await loadHead(db, id, false)) });
});

/**
 * Séquence à partir de laquelle renvoyer le journal à un poste qui connaît les événements
 * jusqu'à `?2` et la révision `?3` (NULL s'il ne la donne pas) :
 * - révision inconnue du serveur (base réinitialisée) : tout le journal ;
 * - une annulation a eu lieu depuis cette révision : depuis le point le plus bas où le journal a
 *   été coupé, si le poste était allé plus loin ;
 * - le poste est plus loin que la tête sans qu'on sache pourquoi : tout le journal ;
 * - sinon, la suite de ce qu'il connaît.
 */
const START_SQL = `(SELECT CASE
    WHEN ?3 IS NOT NULL AND ?3 > t.rev THEN 0
    WHEN f.floor IS NOT NULL THEN min(?2, f.floor)
    WHEN ?2 > t.head_seq THEN 0
    ELSE ?2 END
  FROM tournaments t,
       (SELECT min(truncate_to) AS floor FROM journal_ops
        WHERE tournament_id = ?1 AND rev > ?3 AND truncate_to IS NOT NULL) f
  WHERE t.id = ?1)`;

tournaments.get("/:id/journal", async (c) => {
  const id = c.req.param("id");
  await requireTournamentAccess(c, id);
  const afterParam = c.req.query("after") ?? "0";
  if (!/^\d{1,9}$/.test(afterParam)) throw badRequest("« after » doit être une séquence.");
  const requested = Number(afterParam);
  const revParam = c.req.query("rev");
  if (revParam !== undefined && !/^\d{1,9}$/.test(revParam))
    throw badRequest("« rev » doit être une révision.");
  const knownRev = revParam === undefined ? null : Number(revParam);
  const db = c.env.DB;
  // Tête et événements sont lus dans la même transaction : ils décrivent le même journal.
  const [headResult, eventsResult, opsResult] = await db.batch<Record<string, unknown>>([
    db
      .prepare(
        `SELECT head_seq, rev, closure_status, dj_locked_at, ${START_SQL} AS start
         FROM tournaments WHERE id = ?1`,
      )
      .bind(id, requested, knownRev),
    db
      .prepare(
        `SELECT seq, type, at, payload FROM tournament_events
         WHERE tournament_id = ?1 AND seq > ${START_SQL} ORDER BY seq`,
      )
      .bind(id, requested, knownRev),
    // Opérations passées depuis la révision connue du poste, pour celles qui portent un identifiant.
    db
      .prepare(
        `SELECT op_id FROM journal_ops
         WHERE tournament_id = ?1 AND rev > ?2 AND op_id IS NOT NULL ORDER BY rev`,
      )
      .bind(id, knownRev),
  ]);
  const head = headResult?.results[0];
  if (!head) throw new ApiError(404, "not_found", "Tournoi introuvable.");
  // Les charges utiles sont déjà du JSON : elles sont recopiées sans être relues.
  const events = (eventsResult?.results ?? [])
    .map(
      (e) =>
        `{"seq":${Number(e.seq)},"type":${JSON.stringify(e.type)},"at":${JSON.stringify(e.at)},"payload":${String(e.payload)}}`,
    )
    .join(",");
  const meta = JSON.stringify({
    tournamentId: id,
    headSeq: head.head_seq,
    rev: head.rev,
    closureStatus: head.closure_status,
    djLockedAt: head.dj_locked_at,
    // `after` est la séquence réellement retenue ; `reset` dit qu'elle est plus basse que celle
    // demandée : le poste doit alors oublier ce qu'il avait au-delà.
    after: Number(head.start),
    reset: Number(head.start) < requested,
    ops: (opsResult?.results ?? []).map((o) => String(o.op_id)),
  });
  return c.body(`${meta.slice(0, -1)},"events":[${events}]}`, 200, {
    "Content-Type": "application/json; charset=UTF-8",
  });
});

tournaments.post("/:id/journal", async (c) => {
  const id = c.req.param("id");
  const session = await requireTournamentAccess(c, id);
  const op = parseOperation(await readJsonObject(c, LARGE_BODY_BYTES));
  return c.json(await applyOperation(c.env, session, id, op));
});
