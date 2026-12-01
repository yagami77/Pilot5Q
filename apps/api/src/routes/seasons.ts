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

export const seasons = new Hono<AppEnv>();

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
  const result =
    version === 0
      ? await db
          .prepare(
            `INSERT INTO seasons (id, doc, version, updated_at, updated_by)
             VALUES (?1, ?2, 1, ?3, ?4) ON CONFLICT (id) DO NOTHING`,
          )
          .bind(id, text, now, session.user.id)
          .run()
      : await db
          .prepare(
            `UPDATE seasons SET doc = ?2, version = version + 1, updated_at = ?3, updated_by = ?4
             WHERE id = ?1 AND version = ?5`,
          )
          .bind(id, text, now, session.user.id, version)
          .run();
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
