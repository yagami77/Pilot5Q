/** Lecture publique pour l'application 5 Quilles : tournoi en direct et classement glissant. */
import type { RankingEntry } from "@pilot5q/domain";
import { appRanking, latestStage, rankingRows, replay, toLiveJson } from "@pilot5q/domain";
import { env } from "cloudflare:workers";
import { beforeEach, describe, expect, it } from "vitest";

import season from "../../../packages/domain/test/fixtures/season-exemple.json";

import {
  call,
  createTournament,
  errorCode,
  loginResponsable,
  resetDatabase,
  score,
  seedResponsable,
} from "./support/api";
import { weekendJournal } from "./support/weekend";

/** Fenêtres glissantes réelles d'avant le TN 2 2026-2027 (121 joueurs). */
const ranking = (season as unknown as { windowBefore: RankingEntry[] }).windowBefore;

let admin: string;

beforeEach(async () => {
  await resetDatabase();
  await seedResponsable();
  admin = await loginResponsable();
});

describe("GET /api/public/tournaments/:id/tn.json", () => {
  it("sert sans connexion le tournoi au format de l'application 5 Quilles", async () => {
    const weekend = weekendJournal();
    const tournament = await createTournament(admin, { events: weekend });
    const response = await call("GET", `/api/public/tournaments/${tournament.id}/tn.json`);
    expect(response.status).toBe(200);
    expect(response.headers.get("Content-Type")).toContain("application/json");
    expect(response.headers.get("Cache-Control")).toBe("public, max-age=15");
    expect(response.headers.get("Set-Cookie")).toBeNull();
    const expected = JSON.parse(JSON.stringify(toLiveJson(replay(weekend))));
    expect(response.body).toEqual(expected);
    expect(response.body).toMatchObject({ lieu: "Ronchin" });
    // Les emails des joueurs, présents dans le journal, ne sortent pas par cette route.
    expect(JSON.stringify(response.body)).not.toContain("@");
  });

  it("répond 304 tant que le journal n'a pas changé, puis sert la nouvelle version", async () => {
    const tournament = await createTournament(admin, { events: weekendJournal().slice(0, 30) });
    const path = `/api/public/tournaments/${tournament.id}/tn.json`;
    const first = await call("GET", path);
    const etag = first.headers.get("ETag") ?? "";
    expect(etag).toMatch(/^"tn-1-/);
    const same = await call("GET", path, { headers: { "If-None-Match": etag } });
    expect(same.status).toBe(304);
    expect(same.headers.get("Cache-Control")).toBe("public, max-age=15");

    await call("POST", `/api/tournaments/${tournament.id}/journal`, {
      session: admin,
      body: { baseSeq: 30, events: [score("P1-M1", 60, 7)] },
    });
    const changed = await call("GET", path, { headers: { "If-None-Match": etag } });
    expect(changed.status).toBe(200);
    expect(changed.headers.get("ETag")).not.toBe(etag);
  });

  it("recalcule l'état s'il manque (rejeu complet), sans changer la réponse", async () => {
    const weekend = weekendJournal().slice(0, 60);
    const tournament = await createTournament(admin, { events: weekend });
    const path = `/api/public/tournaments/${tournament.id}/tn.json`;
    const before = await call("GET", path);
    await env.DB.prepare("DELETE FROM tournament_states WHERE tournament_id = ?1")
      .bind(tournament.id)
      .run();
    const after = await call("GET", path);
    expect(after.status).toBe(200);
    expect(after.body).toEqual(before.body);
    const kept = await env.DB.prepare("SELECT seq FROM tournament_states WHERE tournament_id = ?1")
      .bind(tournament.id)
      .first<{ seq: number }>();
    expect(kept?.seq).toBe(60);
  });

  it("404 pour un tournoi inconnu", async () => {
    const response = await call("GET", "/api/public/tournaments/inconnu/tn.json");
    expect(response.status).toBe(404);
    expect(errorCode(response)).toBe("not_found");
  });
});

describe("GET /api/public/ranking.json", () => {
  const putSeason = (id: string, entries: RankingEntry[], version = 0) =>
    call("PUT", `/api/seasons/${id}`, {
      session: admin,
      body: { version, doc: { id, ranking: entries, players: [], stages: [] } },
    });

  it("404 propre tant qu'aucune saison n'a de classement", async () => {
    const none = await call("GET", "/api/public/ranking.json");
    expect(none.status).toBe(404);
    expect(errorCode(none)).toBe("ranking_unavailable");
    await putSeason("2026-2027", []);
    const empty = await call("GET", "/api/public/ranking.json");
    expect(empty.status).toBe(404);
    expect(errorCode(empty)).toBe("ranking_unavailable");
  });

  it("sert sans connexion le classement de la saison courante au format RANKING.json", async () => {
    await putSeason("2026-2027", ranking);
    const response = await call("GET", "/api/public/ranking.json");
    expect(response.status).toBe(200);
    expect(response.headers.get("Cache-Control")).toBe("public, max-age=300");
    const last = latestStage(ranking);
    expect(last).toEqual({ season: "2026-2027", tn: 1 });
    expect(response.body).toEqual(appRanking(rankingRows(ranking), last!));
    expect(response.body).toMatchObject({ saison: "2026-2027", type: "TN1" });
    expect((response.body as { joueurs: unknown[] }).joueurs).toHaveLength(121);

    const etag = response.headers.get("ETag") ?? "";
    const same = await call("GET", "/api/public/ranking.json", {
      headers: { "If-None-Match": etag },
    });
    expect(same.status).toBe(304);
  });

  it("la saison courante est la plus récente qui a un classement", async () => {
    await putSeason("2025-2026", ranking.slice(0, 10));
    await putSeason("2026-2027", ranking.slice(0, 20));
    // La saison suivante existe déjà (calendrier préparé) mais n'a pas encore de classement.
    await putSeason("2027-2028", []);
    const current = await call<{ joueurs: unknown[] }>("GET", "/api/public/ranking.json");
    expect(current.body.joueurs).toHaveLength(20);
    const previous = await call<{ joueurs: unknown[] }>(
      "GET",
      "/api/public/ranking.json?season=2025-2026",
    );
    expect(previous.body.joueurs).toHaveLength(10);
  });
});
