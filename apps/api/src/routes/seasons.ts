/**
 * Saisons : un document JSON par saison (le `SeasonDocument` de l'interface), réservé au
 * responsable national et protégé par un verrou optimiste — une écriture doit partir de la
 * version en base (0 pour créer la saison), sinon elle est refusée (409) et rien n'est écrasé.
 */
import { Hono } from "hono";

import { ApiError, badRequest, notFound } from "../errors";
import { LARGE_BODY_BYTES, readJsonObject } from "../http";
import type { AppEnv } from "../session";
import { requireResponsable } from "../session";

interface SeasonRow {
  id: string;
  doc: string;
  version: number;
  updated_at: string;
  updated_by: string | null;
  /** Nom affiché de l'auteur de la dernière écriture (null : compte supprimé ou inconnu). */
  updated_by_name: string | null;
}

const UPDATER = "(SELECT display_name FROM users WHERE id = seasons.updated_by) AS updated_by_name";

/** Identifiant de saison : « 2026-2027 » (ou tout identifiant simple, pour les essais). */
const SEASON_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,39}$/;

function seasonId(value: string): string {
  if (!SEASON_ID.test(value)) throw badRequest("Identifiant de saison invalide.");
  return value;
}

/** Instantanés gardés par saison. */
export const SNAPSHOTS_KEPT = 20;
/** Au-delà, le document d'avant n'est pas gardé : une ligne D1 ne dépasse pas 2 Mo. */
const SNAPSHOT_ROW_BYTES = 1_950_000;

/**
 * Instantané automatique : quand une écriture ajoute ou retire une clôture d'étape
 * (`closures` du document), le document d'avant (copié par la base, sans passer par le Worker) et
 * celui d'après sont gardés, avec la date et l'auteur. Rend null si l'écriture ne touche à aucune
 * clôture (ou si la version lue n'est plus celle de la base : l'écriture sera refusée).
 */
async function snapshotStatements(
  db: D1Database,
  input: {
    seasonId: string;
    version: number;
    doc: { closures?: unknown };
    text: string;
    at: string;
    authorId: string;
  },
): Promise<{ insert: D1PreparedStatement; prune: D1PreparedStatement } | null> {
  const closures = input.doc.closures;
  const next =
    typeof closures === "object" && closures !== null && !Array.isArray(closures)
      ? Object.keys(closures)
      : [];
  const row = await db
    .prepare(
      `SELECT (SELECT json_group_array(key) FROM json_each(doc, '$.closures')) AS closures
       FROM seasons WHERE id = ?1 AND version = ?2`,
    )
    .bind(input.seasonId, input.version)
    .first<{ closures: string | null }>();
  if (!row) return null;
  const before = JSON.parse(row.closures ?? "[]") as string[];
  const added = next.filter((k) => !before.includes(k));
  const removed = before.filter((k) => !next.includes(k));
  if (added.length === 0 && removed.length === 0) return null;
  const bytes = new TextEncoder().encode(input.text).byteLength;
  return {
    insert: db
      .prepare(
        `INSERT INTO snapshots (season_id, taken_at, author_id, reason, stages, version_before,
                                version_after, doc_before, doc_after)
         SELECT id, ?2, ?3, ?4, ?5, version, version + 1,
                CASE WHEN length(CAST(doc AS BLOB)) + ?6 <= ${SNAPSHOT_ROW_BYTES} THEN doc END, ?7
         FROM seasons WHERE id = ?1 AND version = ?8`,
      )
      .bind(
        input.seasonId,
        input.at,
        input.authorId,
        added.length > 0 ? "closure" : "reopen",
        JSON.stringify(added.length > 0 ? added : removed),
        bytes,
        input.text,
        input.version,
      ),
    prune: db
      .prepare(
        `DELETE FROM snapshots WHERE season_id = ?1 AND id NOT IN
           (SELECT id FROM snapshots WHERE season_id = ?1 ORDER BY id DESC LIMIT ${SNAPSHOTS_KEPT})`,
      )
      .bind(input.seasonId),
  };
}

export const seasons = new Hono<AppEnv>();

/** Instantanés d'une saison, du plus récent au plus ancien (sans les documents). */
seasons.get("/:id/snapshots", async (c) => {
  await requireResponsable(c);
  const { results } = await c.env.DB.prepare(
    `SELECT s.id, s.taken_at, s.reason, s.stages, s.version_before, s.version_after,
            s.doc_before IS NOT NULL AS has_before, u.display_name AS author
     FROM snapshots s LEFT JOIN users u ON u.id = s.author_id
     WHERE s.season_id = ?1 ORDER BY s.id DESC`,
  )
    .bind(seasonId(c.req.param("id")))
    .all<{
      id: number;
      taken_at: string;
      reason: string;
      stages: string;
      version_before: number;
      version_after: number;
      has_before: number;
      author: string | null;
    }>();
  return c.json({
    snapshots: results.map((r) => ({
      id: r.id,
      takenAt: r.taken_at,
      reason: r.reason,
      stages: JSON.parse(r.stages) as string[],
      versionBefore: r.version_before,
      versionAfter: r.version_after,
      hasBefore: r.has_before === 1,
      author: r.author,
    })),
  });
});

/** Un instantané complet : `{ id, takenAt, reason, stages, before, after }` (documents JSON). */
seasons.get("/:id/snapshots/:snapshotId", async (c) => {
  await requireResponsable(c);
  const snapshotId = Number(c.req.param("snapshotId"));
  if (!Number.isInteger(snapshotId)) throw notFound("Instantané introuvable.");
  const row = await c.env.DB.prepare(
    `SELECT s.id, s.taken_at, s.reason, s.stages, s.version_before, s.version_after,
            s.doc_before, s.doc_after, u.display_name AS author
     FROM snapshots s LEFT JOIN users u ON u.id = s.author_id
     WHERE s.season_id = ?1 AND s.id = ?2`,
  )
    .bind(seasonId(c.req.param("id")), snapshotId)
    .first<{
      id: number;
      taken_at: string;
      reason: string;
      stages: string;
      version_before: number;
      version_after: number;
      doc_before: string | null;
      doc_after: string;
      author: string | null;
    }>();
  if (!row) throw notFound("Instantané introuvable.");
  // Les documents sont recopiés tels qu'ils sont stockés, sans être relus.
  const head = JSON.stringify({
    id: row.id,
    seasonId: c.req.param("id"),
    takenAt: row.taken_at,
    reason: row.reason,
    stages: JSON.parse(row.stages) as string[],
    versionBefore: row.version_before,
    versionAfter: row.version_after,
    author: row.author,
  });
  return c.body(
    `${head.slice(0, -1)},"before":${row.doc_before ?? "null"},"after":${row.doc_after}}`,
    200,
    { "Content-Type": "application/json; charset=UTF-8" },
  );
});

/** Saisons enregistrées, la plus récente d'abord (sans leur document). */
seasons.get("/", async (c) => {
  await requireResponsable(c);
  const { results } = await c.env.DB.prepare(
    `SELECT id, version, updated_at, updated_by, ${UPDATER} FROM seasons ORDER BY id DESC`,
  ).all<Omit<SeasonRow, "doc">>();
  return c.json({
    seasons: results.map((row) => ({
      id: row.id,
      version: row.version,
      updatedAt: row.updated_at,
      updatedBy: row.updated_by,
      updatedByName: row.updated_by_name,
    })),
  });
});

/**
 * Suppression d'une saison et de tout ce qui en dépend sur le serveur : ses tournois, leur
 * journal, l'accès et les sessions de leurs directeurs de jeu. Sans retour possible.
 */
seasons.delete("/:id", async (c) => {
  await requireResponsable(c);
  const id = seasonId(c.req.param("id"));
  const db = c.env.DB;
  const mine = "tournament_id IN (SELECT id FROM tournaments WHERE season_id = ?1)";
  const results = await db.batch([
    db.prepare(`DELETE FROM sessions WHERE ${mine}`).bind(id),
    db.prepare(`DELETE FROM journal_ops WHERE ${mine}`).bind(id),
    db.prepare(`DELETE FROM tournament_states WHERE ${mine}`).bind(id),
    db.prepare(`DELETE FROM tournament_events WHERE ${mine}`).bind(id),
    db.prepare("DELETE FROM tournaments WHERE season_id = ?1").bind(id),
    db.prepare("DELETE FROM seasons WHERE id = ?1").bind(id),
  ]);
  const tournaments = results[4]?.meta.changes ?? 0;
  if (results[5]?.meta.changes !== 1 && tournaments === 0) throw notFound("Saison introuvable.");
  return c.json({ ok: true, tournaments });
});

seasons.get("/:id", async (c) => {
  await requireResponsable(c);
  const row = await c.env.DB.prepare(
    `SELECT id, doc, version, updated_at, updated_by, ${UPDATER} FROM seasons WHERE id = ?1`,
  )
    .bind(seasonId(c.req.param("id")))
    .first<SeasonRow>();
  if (!row) throw notFound("Saison introuvable.");
  // Le document est renvoyé tel qu'il est stocké, sans être relu puis réécrit par le serveur.
  const head = JSON.stringify({
    id: row.id,
    version: row.version,
    updatedAt: row.updated_at,
    updatedBy: row.updated_by,
    updatedByName: row.updated_by_name,
  });
  return c.body(`${head.slice(0, -1)},"doc":${row.doc}}`, 200, {
    "Content-Type": "application/json; charset=UTF-8",
  });
});

seasons.put("/:id", async (c) => {
  const session = await requireResponsable(c);
  const id = seasonId(c.req.param("id"));
  const body = await readJsonObject(c, LARGE_BODY_BYTES);
  const { version, doc } = body;
  if (typeof version !== "number" || !Number.isInteger(version) || version < 0)
    throw badRequest("« version » doit être la version lue (0 pour créer la saison).");
  if (typeof doc !== "object" || doc === null || Array.isArray(doc))
    throw badRequest("« doc » doit être le document de la saison.");
  if ((doc as { id?: unknown }).id !== id)
    throw new ApiError(
      422,
      "invalid_season",
      "Le document ne porte pas l'identifiant de la saison demandée.",
    );
  const db = c.env.DB;
  const now = new Date().toISOString();
  const text = JSON.stringify(doc);
  let result: D1Result;
  if (version === 0) {
    result = await db
      .prepare(
        `INSERT INTO seasons (id, doc, version, updated_at, updated_by)
         VALUES (?1, ?2, 1, ?3, ?4) ON CONFLICT (id) DO NOTHING`,
      )
      .bind(id, text, now, session.user.id)
      .run();
  } else {
    const update = db
      .prepare(
        `UPDATE seasons SET doc = ?2, version = version + 1, updated_at = ?3, updated_by = ?4
         WHERE id = ?1 AND version = ?5`,
      )
      .bind(id, text, now, session.user.id, version);
    const snapshot = await snapshotStatements(db, {
      seasonId: id,
      version,
      doc: doc as { closures?: unknown },
      text,
      at: now,
      authorId: session.user.id,
    });
    // Instantané et écriture dans la même transaction, tous deux conditionnés à la version lue.
    result = snapshot
      ? ((await db.batch([snapshot.insert, update, snapshot.prune]))[1] as D1Result)
      : await update.run();
  }
  if (result.meta.changes !== 1) {
    const current = await db
      .prepare(`SELECT version, updated_at, ${UPDATER} FROM seasons WHERE id = ?1`)
      .bind(id)
      .first<{ version: number; updated_at: string; updated_by_name: string | null }>();
    throw new ApiError(
      409,
      "version_conflict",
      current?.updated_by_name
        ? `La saison a été modifiée par ${current.updated_by_name} depuis votre dernière lecture : rechargez-la avant d'enregistrer.`
        : "La saison a été modifiée depuis votre dernière lecture : rechargez-la avant d'enregistrer.",
      {
        currentVersion: current?.version ?? 0,
        updatedAt: current?.updated_at ?? null,
        updatedByName: current?.updated_by_name ?? null,
      },
    );
  }
  return c.json({
    id,
    version: version + 1,
    updatedAt: now,
    updatedBy: session.user.id,
    updatedByName: session.user.name,
  });
});
