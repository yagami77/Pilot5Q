/**
 * Routes ajoutées pour la synchronisation de l'interface : liste et suppression des saisons,
 * liste des tournois, retrait de l'ouverture, clôture de l'étape pour le directeur de jeu, et
 * lecture du journal qui signale une annulation faite depuis un autre poste.
 */
import { env } from "cloudflare:workers";
import { beforeEach, describe, expect, it } from "vitest";

import type { CreatedTournament } from "./support/api";
import {
  call,
  createTournament,
  errorCode,
  loginDj,
  loginResponsable,
  resetDatabase,
  score,
  seedResponsable,
} from "./support/api";

interface ReadBody {
  headSeq: number;
  rev: number;
  closureStatus: string;
  djLockedAt: string | null;
  after: number;
  reset: boolean;
  events: { seq: number; type: string; payload: { matchId?: string } }[];
}

let admin: string;
let tournament: CreatedTournament;
let dj: string;

const seasonDoc = (id: string) => ({ id, stages: [], ranking: [] });
const putSeason = (id: string) =>
  call("PUT", `/api/seasons/${id}`, { session: admin, body: { version: 0, doc: seasonDoc(id) } });

const operate = (session: string, body: Record<string, unknown>, id = tournament.id) =>
  call<{ headSeq: number; rev: number }>("POST", `/api/tournaments/${id}/journal`, {
    session,
    body,
  });

const read = (session: string, query: string, id = tournament.id) =>
  call<ReadBody>("GET", `/api/tournaments/${id}/journal?${query}`, { session });

beforeEach(async () => {
  await resetDatabase();
  await seedResponsable();
  admin = await loginResponsable();
  tournament = await createTournament(admin);
  dj = await loginDj(tournament.email, tournament.code);
});

describe("saisons : liste et suppression", () => {
  it("GET /api/seasons liste les saisons sans leur document, la plus récente d'abord", async () => {
    expect((await call("GET", "/api/seasons")).status).toBe(401);
    expect((await call("GET", "/api/seasons", { session: dj })).status).toBe(403);
    const empty = await call<{ seasons: unknown[] }>("GET", "/api/seasons", { session: admin });
    expect(empty.body.seasons).toEqual([]);
    await putSeason("2025-2026");
    await putSeason("2026-2027");
    const list = await call<{ seasons: { id: string; version: number }[] }>("GET", "/api/seasons", {
      session: admin,
    });
    expect(list.status).toBe(200);
    expect(list.body.seasons.map((s) => s.id)).toEqual(["2026-2027", "2025-2026"]);
    expect(list.body.seasons[0]).toMatchObject({ version: 1 });
    expect(JSON.stringify(list.body)).not.toContain("ranking");
  });

  it("DELETE /api/seasons/:id supprime la saison, ses tournois, leurs journaux et leurs sessions", async () => {
    await putSeason("2026-2027");
    await putSeason("2025-2026");
    const other = await createTournament(admin, { id: "autre-saison-tn1" });
    await env.DB.prepare("UPDATE tournaments SET season_id = '2025-2026' WHERE id = ?1")
      .bind(other.id)
      .run();
    expect((await call("DELETE", "/api/seasons/2026-2027", { session: dj })).status).toBe(403);
    expect((await call("DELETE", "/api/seasons/2026-2027")).status).toBe(401);

    const deleted = await call("DELETE", "/api/seasons/2026-2027", { session: admin });
    expect(deleted.status).toBe(200);
    expect(deleted.body).toEqual({ ok: true, tournaments: 1 });
    expect((await call("GET", "/api/seasons/2026-2027", { session: admin })).status).toBe(404);
    expect(
      (await call("GET", `/api/tournaments/${tournament.id}`, { session: admin })).status,
    ).toBe(404);
    // La session du directeur de jeu tombe avec son tournoi, et rien ne reste du journal.
    expect((await call("GET", "/api/auth/me", { session: dj })).status).toBe(401);
    for (const table of ["tournament_events", "tournament_states", "journal_ops"]) {
      const left = await env.DB.prepare(
        `SELECT count(*) AS n FROM ${table} WHERE tournament_id = ?1`,
      )
        .bind(tournament.id)
        .first<{ n: number }>();
      expect(left?.n).toBe(0);
    }
    // L'autre saison et son tournoi ne sont pas touchés.
    expect((await call("GET", "/api/seasons/2025-2026", { session: admin })).status).toBe(200);
    expect((await call("GET", `/api/tournaments/${other.id}`, { session: admin })).status).toBe(
      200,
    );
    expect((await call("DELETE", "/api/seasons/2026-2027", { session: admin })).status).toBe(404);
  });
});

describe("tournois : liste, retrait de l'ouverture, clôture de l'étape", () => {
  it("GET /api/tournaments liste les tournois d'une saison, sans le code du directeur de jeu", async () => {
    expect((await call("GET", "/api/tournaments", { session: dj })).status).toBe(403);
    const list = await call<{ tournaments: Record<string, unknown>[] }>(
      "GET",
      "/api/tournaments?seasonId=2026-2027",
      { session: admin },
    );
    expect(list.status).toBe(200);
    expect(list.body.tournaments).toHaveLength(1);
    expect(list.body.tournaments[0]).toMatchObject({
      id: tournament.id,
      seasonId: "2026-2027",
      stage: 2,
      djEmail: tournament.email,
      djAccess: true,
      djLockedAt: null,
    });
    expect(JSON.stringify(list.body)).not.toContain(tournament.code);
    expect(JSON.stringify(list.body)).not.toContain("hash");
    const none = await call<{ tournaments: unknown[] }>("GET", "/api/tournaments?seasonId=1999", {
      session: admin,
    });
    expect(none.body.tournaments).toEqual([]);
  });

  it("DELETE …/dj-access : le code ne vaut plus, la session du DJ tombe, le journal reste", async () => {
    expect(
      (await call("DELETE", `/api/tournaments/${tournament.id}/dj-access`, { session: dj })).status,
    ).toBe(403);
    const revoked = await call("DELETE", `/api/tournaments/${tournament.id}/dj-access`, {
      session: admin,
    });
    expect(revoked.status).toBe(200);
    expect((await call("GET", "/api/auth/me", { session: dj })).status).toBe(401);
    const login = await call("POST", "/api/auth/dj", {
      body: { email: tournament.email, code: tournament.code },
    });
    expect(login.status).toBe(401);
    const kept = await call<{ tournament: { djAccess: boolean; headSeq: number } }>(
      "GET",
      `/api/tournaments/${tournament.id}`,
      { session: admin },
    );
    expect(kept.body.tournament).toMatchObject({ djAccess: false, headSeq: tournament.headSeq });
    expect(
      (await call("DELETE", "/api/tournaments/inconnu-000/dj-access", { session: admin })).status,
    ).toBe(404);
  });

  it("POST …/dj-lock : après la clôture de l'étape, le DJ lit mais n'écrit plus ; le responsable écrit", async () => {
    const lock = (session: string, locked: unknown) =>
      call<{ tournament: { djLockedAt: string | null } }>(
        "POST",
        `/api/tournaments/${tournament.id}/dj-lock`,
        { session, body: { locked } },
      );
    expect((await lock(dj, true)).status).toBe(403);
    expect((await lock(admin, "oui")).status).toBe(400);
    const locked = await lock(admin, true);
    expect(locked.status).toBe(200);
    expect(locked.body.tournament.djLockedAt).toBeTruthy();

    const refused = await operate(dj, { baseSeq: tournament.headSeq, events: [score("P1-M1")] });
    expect(refused.status).toBe(403);
    expect(errorCode(refused)).toBe("tournament_closed");
    const seen = await read(dj, `after=${tournament.headSeq}`);
    expect(seen.status).toBe(200);
    expect(seen.body.djLockedAt).toBe(locked.body.tournament.djLockedAt);
    const byAdmin = await operate(admin, { baseSeq: tournament.headSeq, events: [score("P1-M1")] });
    expect(byAdmin.status).toBe(200);

    // Clôture annulée : le directeur de jeu retrouve la saisie.
    const unlocked = await lock(admin, false);
    expect(unlocked.body.tournament.djLockedAt).toBeNull();
    const again = await operate(dj, { baseSeq: tournament.headSeq + 1, events: [score("P1-M2")] });
    expect(again.status).toBe(200);
    expect(
      (
        await call("POST", "/api/tournaments/inconnu-000/dj-lock", {
          session: admin,
          body: { locked: true },
        })
      ).status,
    ).toBe(404);
  });
});

describe("lecture du journal : annulation faite ailleurs", () => {
  const base = () => tournament.headSeq;

  it("sans annulation : la suite de ce que le poste connaît, sans remise à zéro", async () => {
    const first = await operate(dj, { baseSeq: base(), events: [score("P1-M1"), score("P1-M2")] });
    const next = await read(admin, `after=${base()}&rev=1`);
    expect(next.body).toMatchObject({ after: base(), reset: false, headSeq: base() + 2 });
    expect(next.body.events.map((e) => e.seq)).toEqual([base() + 1, base() + 2]);
    const upToDate = await read(admin, `after=${base() + 2}&rev=${first.body.rev}`);
    expect(upToDate.body).toMatchObject({ after: base() + 2, reset: false, events: [] });
  });

  it("annulation puis ressaisie à longueur égale : le poste est renvoyé au point de coupe", async () => {
    const first = await operate(dj, { baseSeq: base(), events: [score("P1-M1"), score("P1-M2")] });
    // Le responsable connaît les deux scores (révision `first.body.rev`).
    const undone = await operate(dj, {
      baseSeq: base() + 2,
      truncateTo: base() + 1,
      events: [score("P1-M3")],
    });
    expect(undone.body.headSeq).toBe(base() + 2);
    const seen = await read(admin, `after=${base() + 2}&rev=${first.body.rev}`);
    expect(seen.body).toMatchObject({ after: base() + 1, reset: true, headSeq: base() + 2 });
    expect(seen.body.events.map((e) => e.payload.matchId)).toEqual(["P1-M3"]);
  });

  it("plusieurs annulations : le point de coupe le plus bas l'emporte", async () => {
    const first = await operate(dj, {
      baseSeq: base(),
      events: [score("P1-M1"), score("P1-M2"), score("P1-M3")],
    });
    await operate(dj, { baseSeq: base() + 3, truncateTo: base() + 2, events: [] });
    await operate(dj, { baseSeq: base() + 2, truncateTo: base(), events: [score("P1-M4")] });
    await operate(dj, { baseSeq: base() + 1, events: [score("P1-M5")] });
    const seen = await read(admin, `after=${base() + 3}&rev=${first.body.rev}`);
    expect(seen.body).toMatchObject({ after: base(), reset: true, headSeq: base() + 2 });
    expect(seen.body.events.map((e) => e.payload.matchId)).toEqual(["P1-M4", "P1-M5"]);
    // Un poste resté en deçà du point de coupe n'a rien à oublier.
    const behind = await read(admin, `after=${base() - 1}&rev=1`);
    expect(behind.body).toMatchObject({ after: base() - 1, reset: false });
    expect(behind.body.events).toHaveLength(3);
  });

  it("une annulation antérieure à la révision connue n'est pas signalée", async () => {
    await operate(dj, { baseSeq: base(), events: [score("P1-M1"), score("P1-M2")] });
    const undone = await operate(dj, { baseSeq: base() + 2, truncateTo: base(), events: [] });
    const later = await operate(dj, { baseSeq: base(), events: [score("P1-M3")] });
    const seen = await read(admin, `after=${base()}&rev=${undone.body.rev}`);
    expect(seen.body).toMatchObject({ after: base(), reset: false, rev: later.body.rev });
    expect(seen.body.events).toHaveLength(1);
  });

  it("révision inconnue du serveur, ou poste plus loin que la tête : tout le journal", async () => {
    const unknown = await read(admin, `after=${base()}&rev=999`);
    expect(unknown.body).toMatchObject({ after: 0, reset: true });
    expect(unknown.body.events).toHaveLength(base());
    const ahead = await read(admin, `after=${base() + 5}`);
    expect(ahead.body).toMatchObject({ after: 0, reset: true });
    expect(ahead.body.events).toHaveLength(base());
    expect((await read(admin, "after=0&rev=abc")).status).toBe(400);
  });

  it("une opération identifiée se retrouve à la lecture (réponse perdue en route)", async () => {
    const first = await operate(dj, {
      baseSeq: base(),
      events: [score("P1-M1")],
      opId: "op-aaaaaaaa",
    });
    await operate(admin, { baseSeq: base() + 1, events: [score("P1-M2")] });
    await operate(dj, { baseSeq: base() + 2, events: [score("P1-M3")], opId: "op-bbbbbbbb" });
    const all = await call<{ ops: string[] }>(
      "GET",
      `/api/tournaments/${tournament.id}/journal?after=${base()}&rev=1`,
      { session: dj },
    );
    expect(all.body.ops).toEqual(["op-aaaaaaaa", "op-bbbbbbbb"]);
    const later = await call<{ ops: string[] }>(
      "GET",
      `/api/tournaments/${tournament.id}/journal?after=${base() + 1}&rev=${first.body.rev}`,
      { session: dj },
    );
    expect(later.body.ops).toEqual(["op-bbbbbbbb"]);
    const without = await call<{ ops: string[] }>(
      "GET",
      `/api/tournaments/${tournament.id}/journal?after=0`,
      { session: dj },
    );
    expect(without.body.ops).toEqual([]);
    const bad = await operate(dj, { baseSeq: base() + 3, events: [score("P1-M4")], opId: "x" });
    expect(bad.status).toBe(400);
  });

  it("chaque opération porte sa révision dans la trace", async () => {
    await operate(dj, { baseSeq: base(), events: [score("P1-M1")] });
    await operate(dj, { baseSeq: base() + 1, truncateTo: base(), events: [] });
    const { results } = await env.DB.prepare(
      "SELECT rev, truncate_to FROM journal_ops WHERE tournament_id = ?1 ORDER BY id",
    )
      .bind(tournament.id)
      .all();
    expect(results).toEqual([
      { rev: 1, truncate_to: null },
      { rev: 2, truncate_to: null },
      { rev: 3, truncate_to: base() },
    ]);
  });
});
