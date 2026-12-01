/**
 * Lecture publique, sans connexion, pour l'application 5 Quilles :
 * - `tn.json` : un tournoi au format `getTNdata.php` (`toLiveJson` du domaine, SPEC §9) ;
 * - `ranking.json` : le classement glissant au format `RANKING.json` (`appRanking` du domaine).
 *
 * Une saison d'essai n'est jamais publiée : ni son classement, ni ses tournois (`seasonKind.ts`).
 *
 * Réponses à durée de cache courte, avec une étiquette (`ETag`) : un client qui la renvoie
 * (`If-None-Match`) reçoit 304, sans que rien ne soit recalculé, tant que rien n'a changé.
 */
import type { RankingEntry } from "@pilot5q/domain";
import { appRankingJson, latestStage, rankingRows, toLiveJson } from "@pilot5q/domain";
import { Hono } from "hono";

import { ApiError } from "../errors";
import { currentState, engineId, loadHead } from "../journal";
import { TEST_SEASON_SQL } from "../seasonKind";
import type { AppContext, AppEnv } from "../session";

/** Cache court : un score saisi apparaît au plus tard après ce délai. */
const TOURNAMENT_CACHE = "public, max-age=15";
/** Le classement ne change qu'à la clôture d'un tournoi. */
const RANKING_CACHE = "public, max-age=300";

/** Le client a-t-il déjà cette version (`If-None-Match`) ? */
function isKnown(c: AppContext, etag: string): boolean {
  return (c.req.header("If-None-Match") ?? "")
    .split(",")
    .map((v) => v.trim())
    .includes(etag);
}

/** Réponse JSON publique, ou 304 si le client a déjà cette version. */
function cached(c: AppContext, etag: string, cacheControl: string, body: () => string) {
  const headers = { ETag: etag, "Cache-Control": cacheControl };
  if (isKnown(c, etag)) return c.body(null, 304, headers);
  return c.body(body(), 200, { ...headers, "Content-Type": "application/json; charset=UTF-8" });
}

export const publicRoutes = new Hono<AppEnv>();

publicRoutes.get("/tournaments/:id/tn.json", async (c) => {
  const head = await loadHead(c.env.DB, c.req.param("id"), true);
  // Tournoi d'une saison d'essai : il n'existe pas pour le public.
  const test = await c.env.DB.prepare(
    `SELECT 1 AS test FROM seasons WHERE id = ?1 AND ${TEST_SEASON_SQL}`,
  )
    .bind(head.season_id)
    .first();
  if (test) throw new ApiError(404, "not_found", "Tournoi introuvable.");
  // La révision change à chaque opération sur le journal, le moteur à chaque déploiement.
  const etag = `"tn-${head.rev}-${engineId(c.env).slice(0, 8)}"`;
  if (isKnown(c, etag)) return c.body(null, 304, { ETag: etag, "Cache-Control": TOURNAMENT_CACHE });
  const state = await currentState(c.env, head);
  return cached(c, etag, TOURNAMENT_CACHE, () => JSON.stringify(toLiveJson(state)));
});

publicRoutes.get("/ranking.json", async (c) => {
  // Saison courante : la plus récente qui a un classement (ou celle demandée par `?season=`),
  // jamais une saison d'essai. Seul le classement est extrait du document, par la base : le
  // reste n'est pas lu ici.
  const wanted = c.req.query("season") ?? null;
  const row = await c.env.DB.prepare(
    `SELECT id, version, json_extract(doc, '$.ranking') AS ranking FROM seasons
     WHERE (?1 IS NULL OR id = ?1) AND json_array_length(doc, '$.ranking') > 0
       AND NOT ${TEST_SEASON_SQL}
     ORDER BY id DESC LIMIT 1`,
  )
    .bind(wanted)
    .first<{ id: string; version: number; ranking: string }>();
  const unavailable = () =>
    new ApiError(404, "ranking_unavailable", "Aucun classement n'est encore disponible.");
  if (!row) throw unavailable();
  const etag = `"ranking-${row.id}-${row.version}-${engineId(c.env).slice(0, 8)}"`;
  return cached(c, etag, RANKING_CACHE, () => {
    const entries = JSON.parse(row.ranking) as RankingEntry[];
    const last = latestStage(entries);
    if (!last) throw unavailable();
    return appRankingJson(rankingRows(entries), last);
  });
});
