/** Lecture publique pour l'application 5 Quilles : tournoi en direct et classement glissant. */
import type { RankingEntry } from "@pilot5q/domain";
import { appRanking, latestStage, rankingRows, replay, toLiveJson } from "@pilot5q/domain";
import { env } from "cloudflare:workers";
import { beforeEach, describe, expect, it } from "vitest";

import realRanking from "../../../packages/domain/test/fixtures/RANKING-apres-tn2-2026-2027.json";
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

describe("saison d'essai : jamais publiée", () => {
  const put = (doc: Record<string, unknown>) =>
    call("PUT", `/api/seasons/${String(doc.id)}`, { session: admin, body: { version: 0, doc } });
  const base = (id: string, extra: Record<string, unknown> = {}) => ({
    id,
    ranking,
    players: [],
    stages: [],
    registrations: {},
    ...extra,
  });
  /** Signatures de l'ancienne « Charger la démonstration », sans marqueur. */
  const legacyUrl = {
    stages: [{ id: "tn1", registrationUrl: "https://inscriptions.exemple.fr/5-quilles/x/tn1" }],
  };
  const legacyFile = {
    registrations: { "tn2-2026-2027": { fileName: "inscriptions-tn2-exemple.csv" } },
  };

  it("ranking.json ne sert jamais une saison d'essai, avec ou sans marqueur", async () => {
    for (const extra of [{ kind: "test" }, legacyUrl, legacyFile]) {
      await resetDatabase();
      await seedResponsable();
      admin = await loginResponsable();
      expect((await put(base("2026-2027", extra))).status).toBe(200);
      const current = await call("GET", "/api/public/ranking.json");
      expect(current.status, JSON.stringify(extra)).toBe(404);
      expect(errorCode(current)).toBe("ranking_unavailable");
      const named = await call("GET", "/api/public/ranking.json?season=2026-2027");
      expect(named.status).toBe(404);
      // Une saison réelle plus ancienne reste publiée ; la saison d'essai ne la masque pas.
      expect((await put(base("2025-2026", { ranking: ranking.slice(0, 5) }))).status).toBe(200);
      const older = await call<{ saison: string; joueurs: unknown[] }>(
        "GET",
        "/api/public/ranking.json",
      );
      expect(older.status).toBe(200);
      expect(older.body.joueurs).toHaveLength(5);
    }
  });

  it("tn.json ne sert pas un tournoi d'une saison d'essai ; servi une fois la saison réelle en place", async () => {
    const tournament = await createTournament(admin, { events: weekendJournal().slice(0, 40) });
    const path = `/api/public/tournaments/${tournament.id}/tn.json`;
    expect((await call("GET", path)).status).toBe(200);
    await put(base("2026-2027", { kind: "test" }));
    const hidden = await call("GET", path);
    expect(hidden.status).toBe(404);
    expect(JSON.stringify(hidden.body)).not.toContain("Ronchin");
    await call("DELETE", "/api/seasons/2026-2027", { session: admin });
    const again = await createTournament(admin, { events: weekendJournal().slice(0, 40) });
    await put(base("2026-2027", legacyFile));
    expect((await call("GET", `/api/public/tournaments/${again.id}/tn.json`)).status).toBe(404);
    await env.DB.prepare(
      "UPDATE seasons SET doc = json_set(doc, '$.registrations', json('{}'))",
    ).run();
    expect((await call("GET", `/api/public/tournaments/${again.id}/tn.json`)).status).toBe(200);
  });

  it("la saison réelle après le TN 2 est publiée : RANKING.json identique au fichier réel", async () => {
    const fx = season as unknown as {
      windowBefore: RankingEntry[];
      expectedAfter: {
        licence: string;
        name: string;
        club: string;
        tn2: RankingEntry["results"][number] | null;
      }[];
    };
    const entries = fx.windowBefore.map((e) => ({ ...e, results: [...e.results] }));
    for (const row of fx.expectedAfter) {
      if (!row.tn2) continue;
      let entry = entries.find((e) => e.licence === row.licence);
      if (!entry) {
        entry = { licence: row.licence, name: row.name, club: row.club, results: [] };
        entries.push(entry);
      }
      entry.results.push(row.tn2);
    }
    await put(base("2026-2027", { ranking: entries }));
    const published = await call("GET", "/api/public/ranking.json");
    expect(published.status).toBe(200);
    expect(published.body).toEqual(realRanking);
  });
});
