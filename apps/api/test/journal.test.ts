/** Journal d'un tournoi : ajout, conflit, annulation, droits, clôture et contrôle par le moteur. */
import type { TournamentEvent } from "@pilot5q/domain";
import { replay } from "@pilot5q/domain";
import { env } from "cloudflare:workers";
import { beforeEach, describe, expect, it } from "vitest";

import type { ApiResponse, CreatedTournament } from "./support/api";
import {
  call,
  createTournament,
  errorCode,
  loginDj,
  loginResponsable,
  readJournal,
  resetDatabase,
  score,
  seedResponsable,
} from "./support/api";
import { openingJournal, unreplayable, weekendJournal } from "./support/weekend";

const at = "2026-11-01T18:00:00.000Z";
const closed = (by = "DJ"): TournamentEvent => ({ type: "tournament.closed", at, payload: { by } });
const reopened = (by = "Responsable"): TournamentEvent => ({
  type: "tournament.reopened",
  at,
  payload: { by },
});

interface OperationBody {
  headSeq: number;
  rev: number;
  closureStatus: string;
  added: number;
  removed: number;
}

let admin: string;
let tournament: CreatedTournament;
let dj: string;

/** Envoie une opération sur le journal du tournoi d'essai (ou d'un autre). */
function operate(
  session: string,
  body: { baseSeq: number; baseRev?: number; truncateTo?: number; events: unknown[] },
  id = tournament.id,
): Promise<ApiResponse<OperationBody>> {
  return call<OperationBody>("POST", `/api/tournaments/${id}/journal`, { session, body });
}

/** Événements d'un journal lu, au format du domaine. */
const eventsOf = (journal: { events: { type: string; at: string; payload: unknown }[] }) =>
  journal.events.map(({ type, at, payload }) => ({ type, at, payload }));

beforeEach(async () => {
  await resetDatabase();
  await seedResponsable();
  admin = await loginResponsable();
  tournament = await createTournament(admin);
  dj = await loginDj(tournament.email, tournament.code);
});

describe("création d'un tournoi", () => {
  it("enregistre le journal initial tel quel", async () => {
    const journal = await readJournal(admin, tournament.id);
    expect(journal).toMatchObject({ headSeq: 2, rev: 1, closureStatus: "open" });
    expect(journal.events.map((e) => e.seq)).toEqual([1, 2]);
    expect(eventsOf(journal)).toEqual(openingJournal());
    const read = await call("GET", `/api/tournaments/${tournament.id}`, { session: admin });
    expect(read.body).toMatchObject({
      tournament: {
        id: tournament.id,
        seasonId: "2026-2027",
        stage: 2,
        city: "Ronchin",
        headSeq: 2,
        djEmail: tournament.email,
      },
    });
  });

  it("est réservée au responsable", async () => {
    const body = {
      seasonId: "2026-2027",
      stage: 3,
      events: openingJournal(),
      dj: { email: "autre@example.org" },
    };
    expect((await call("POST", "/api/tournaments", { body })).status).toBe(401);
    expect((await call("POST", "/api/tournaments", { session: dj, body })).status).toBe(403);
  });

  it("refuse un identifiant déjà pris, un journal vide ou qui ne commence pas par la création", async () => {
    const base = { seasonId: "2026-2027", stage: 2, dj: { email: "dj@example.org" } };
    const duplicate = await call("POST", "/api/tournaments", {
      session: admin,
      body: { ...base, id: tournament.id, events: openingJournal() },
    });
    expect(duplicate.status).toBe(409);
    expect(errorCode(duplicate)).toBe("tournament_exists");
    const empty = await call("POST", "/api/tournaments", {
      session: admin,
      body: { ...base, events: [] },
    });
    expect(empty.status).toBe(400);
    const headless = await call("POST", "/api/tournaments", {
      session: admin,
      body: { ...base, events: openingJournal().slice(1) },
    });
    expect(headless.status).toBe(422);
    expect(errorCode(headless)).toBe("invalid_journal");
    const noDj = await call("POST", "/api/tournaments", {
      session: admin,
      body: { seasonId: "2026-2027", stage: 2, events: openingJournal() },
    });
    expect(noDj.status).toBe(400);
  });
});

describe("opérations sur le journal", () => {
  it("ajout en fin de journal, puis lecture à partir d'une séquence", async () => {
    const first = score("P1-M1");
    const added = await operate(dj, { baseSeq: 2, events: [first] });
    expect(added.status).toBe(200);
    expect(added.body).toEqual({ headSeq: 3, rev: 2, closureStatus: "open", added: 1, removed: 0 });
    const more = await operate(dj, { baseSeq: 3, events: [score("P1-M2"), score("P1-M3")] });
    expect(more.body).toMatchObject({ headSeq: 5, added: 2 });

    const tail = await readJournal(dj, tournament.id, 2);
    expect(tail.headSeq).toBe(5);
    expect(tail.events.map((e) => e.seq)).toEqual([3, 4, 5]);
    expect(tail.events[0]).toMatchObject({
      type: "score.entered",
      at: first.at,
      payload: first.payload,
    });
    expect((await readJournal(dj, tournament.id, 5)).events).toEqual([]);
  });

  it("chaque événement garde son auteur, chaque opération laisse une trace", async () => {
    await operate(dj, { baseSeq: 2, events: [score("P1-M1")] });
    const authors = await env.DB.prepare(
      `SELECT e.seq, u.role FROM tournament_events e JOIN users u ON u.id = e.author_id
       WHERE e.tournament_id = ?1 ORDER BY e.seq`,
    )
      .bind(tournament.id)
      .all<{ seq: number; role: string }>();
    expect(authors.results.map((r) => r.role)).toEqual(["responsable", "responsable", "dj"]);
    const ops = await env.DB.prepare(
      `SELECT role, base_seq, truncate_to, added, removed, head_seq FROM journal_ops
       WHERE tournament_id = ?1 ORDER BY id`,
    )
      .bind(tournament.id)
      .all();
    expect(ops.results).toEqual([
      { role: "responsable", base_seq: 0, truncate_to: null, added: 2, removed: 0, head_seq: 2 },
      { role: "dj", base_seq: 2, truncate_to: null, added: 1, removed: 0, head_seq: 3 },
    ]);
  });

  it("conflit (409) si baseSeq n'est pas la tête du journal, avec la tête courante", async () => {
    await operate(dj, { baseSeq: 2, events: [score("P1-M1")] });
    // Un second poste, resté à la séquence 2, envoie sa saisie.
    const late = await operate(admin, { baseSeq: 2, events: [score("P1-M2")] });
    expect(late.status).toBe(409);
    expect(errorCode(late)).toBe("journal_conflict");
    expect(late.body).toMatchObject({ error: { details: { headSeq: 3, rev: 2 } } });
    const ahead = await operate(admin, { baseSeq: 7, events: [score("P1-M2")] });
    expect(ahead.status).toBe(409);
    expect((await readJournal(admin, tournament.id)).headSeq).toBe(3);
  });

  it("conflit (409) si la révision attendue n'est plus la bonne, à longueur égale", async () => {
    await operate(dj, { baseSeq: 2, events: [score("P1-M1")] });
    // Un autre poste annule ce score et en saisit un autre : la tête est de nouveau 3.
    await operate(admin, { baseSeq: 3, truncateTo: 2, events: [score("P1-M1", 12, 60)] });
    const stale = await operate(dj, { baseSeq: 3, baseRev: 2, events: [score("P1-M2")] });
    expect(stale.status).toBe(409);
    expect(stale.body).toMatchObject({ error: { details: { headSeq: 3, rev: 3 } } });
    expect((await operate(dj, { baseSeq: 3, baseRev: 3, events: [score("P1-M2")] })).status).toBe(
      200,
    );
  });

  it("deux ajouts simultanés sur la même tête : un seul passe", async () => {
    const results = await Promise.all([
      operate(dj, { baseSeq: 2, events: [score("P1-M1")] }),
      operate(admin, { baseSeq: 2, events: [score("P1-M2")] }),
    ]);
    expect(results.map((r) => r.status).sort()).toEqual([200, 409]);
    const journal = await readJournal(admin, tournament.id);
    expect(journal.headSeq).toBe(3);
    expect(journal.events.map((e) => e.seq)).toEqual([1, 2, 3]);
  });

  it("annulation : troncature puis ajout, en une seule opération", async () => {
    const [a, b, c, d] = [score("P1-M1"), score("P1-M2"), score("P1-M3"), score("P2-M1", 60, 0)];
    await operate(dj, { baseSeq: 2, events: [a, b, c] });
    const undone = await operate(dj, { baseSeq: 5, truncateTo: 3, events: [d] });
    expect(undone.status).toBe(200);
    expect(undone.body).toEqual({
      headSeq: 4,
      rev: 3,
      closureStatus: "open",
      added: 1,
      removed: 2,
    });
    const journal = await readJournal(dj, tournament.id);
    expect(journal.events.map((e) => e.seq)).toEqual([1, 2, 3, 4]);
    expect(eventsOf(journal)).toEqual([...openingJournal(), a, d]);

    // Les événements retirés restent dans la trace de l'opération : rien n'est perdu.
    const op = await env.DB.prepare(
      `SELECT base_seq, truncate_to, added, removed, removed_events FROM journal_ops
       WHERE tournament_id = ?1 ORDER BY id DESC LIMIT 1`,
    )
      .bind(tournament.id)
      .first<{ removed_events: string }>();
    expect(op).toMatchObject({ base_seq: 5, truncate_to: 3, added: 1, removed: 2 });
    expect(JSON.parse(op?.removed_events ?? "[]")).toEqual([
      { seq: 4, ...b },
      { seq: 5, ...c },
    ]);

    // « Rétablir » : les événements annulés se rajoutent tels quels.
    const redone = await operate(dj, { baseSeq: 4, truncateTo: 3, events: [b, c] });
    expect(redone.body).toMatchObject({ headSeq: 5, removed: 1, added: 2 });
    expect(eventsOf(await readJournal(dj, tournament.id))).toEqual([...openingJournal(), a, b, c]);
  });

  it("annulation seule, et réécriture complète du journal (correction des billards le jeudi)", async () => {
    await operate(dj, { baseSeq: 2, events: [score("P1-M1")] });
    const undone = await operate(dj, { baseSeq: 3, truncateTo: 2, events: [] });
    expect(undone.body).toMatchObject({ headSeq: 2, removed: 1, added: 0 });
    const rewritten = openingJournal();
    const created = rewritten[0] as Extract<TournamentEvent, { type: "tournament.created" }>;
    created.payload.billards = created.payload.billards.slice(0, 9);
    const rewrite = await operate(dj, { baseSeq: 2, truncateTo: 0, events: rewritten });
    expect(rewrite.status).toBe(200);
    expect(eventsOf(await readJournal(dj, tournament.id))).toEqual(rewritten);
    // Un journal ne peut ni se vider, ni commencer par autre chose que la création du tournoi.
    const emptied = await operate(dj, { baseSeq: 2, truncateTo: 0, events: [] });
    expect(emptied.status).toBe(422);
    const headless = await operate(dj, { baseSeq: 2, truncateTo: 0, events: [score("P1-M1")] });
    expect(headless.status).toBe(422);
  });

  it("refuse une opération mal formée (400)", async () => {
    const cases: Record<string, unknown>[] = [
      { events: [score("P1-M1")] },
      { baseSeq: -1, events: [] },
      { baseSeq: 2, truncateTo: 3, events: [] },
      { baseSeq: 2, events: "score" },
      { baseSeq: 2, events: [] },
    ];
    for (const body of cases) {
      const response = await call("POST", `/api/tournaments/${tournament.id}/journal`, {
        session: dj,
        body,
      });
      expect(response.status, JSON.stringify(body)).toBe(400);
    }
    expect((await readJournal(dj, tournament.id)).headSeq).toBe(2);
  });

  it("404 pour un tournoi inconnu", async () => {
    const write = await operate(admin, { baseSeq: 0, events: [score("P1-M1")] }, "tournoi-inconnu");
    expect(write.status).toBe(404);
    const read = await call("GET", "/api/tournaments/tournoi-inconnu/journal", { session: admin });
    expect(read.status).toBe(404);
  });
});

describe("droits", () => {
  it("sans session : 401 en lecture comme en écriture", async () => {
    expect((await call("GET", `/api/tournaments/${tournament.id}/journal`)).status).toBe(401);
    const write = await call("POST", `/api/tournaments/${tournament.id}/journal`, {
      body: { baseSeq: 2, events: [score("P1-M1")] },
    });
    expect(write.status).toBe(401);
  });

  it("le directeur de jeu d'un autre tournoi ne lit ni n'écrit ce journal (403)", async () => {
    const other = await createTournament(admin, {
      id: "autre-tournoi",
      email: "autre@example.org",
    });
    const otherDj = await loginDj(other.email, other.code);
    const read = await call("GET", `/api/tournaments/${tournament.id}/journal`, {
      session: otherDj,
    });
    expect(read.status).toBe(403);
    expect(errorCode(read)).toBe("forbidden");
    const write = await operate(otherDj, { baseSeq: 2, events: [score("P1-M1")] });
    expect(write.status).toBe(403);
    expect((await readJournal(admin, tournament.id)).headSeq).toBe(2);
    // Dans son propre tournoi, il écrit.
    expect(
      (await operate(otherDj, { baseSeq: 2, events: [score("P1-M1")] }, other.id)).status,
    ).toBe(200);
    // Le responsable écrit partout.
    expect((await operate(admin, { baseSeq: 3, events: [score("P1-M2")] }, other.id)).status).toBe(
      200,
    );
  });

  it("après la clôture, plus personne n'écrit ; seul le responsable rouvre, et lui seul corrige", async () => {
    const closing = await operate(dj, { baseSeq: 2, events: [score("P1-M1"), closed()] });
    expect(closing.body).toMatchObject({ headSeq: 4, closureStatus: "closed" });

    // Tournoi clôturé : ni le directeur de jeu, ni le responsable.
    for (const session of [dj, admin]) {
      const write = await operate(session, { baseSeq: 4, events: [score("P1-M2")] });
      expect(write.status).toBe(403);
      expect(errorCode(write)).toBe("tournament_closed");
      const undo = await operate(session, { baseSeq: 4, truncateTo: 3, events: [] });
      expect(undo.status).toBe(403);
    }
    // La lecture reste ouverte au directeur de jeu.
    expect((await readJournal(dj, tournament.id)).closureStatus).toBe("closed");

    // La réouverture est réservée au responsable.
    const djReopen = await operate(dj, { baseSeq: 4, events: [reopened("DJ")] });
    expect(djReopen.status).toBe(403);
    const reopen = await operate(admin, { baseSeq: 4, events: [reopened()] });
    expect(reopen.status).toBe(200);
    expect(reopen.body).toMatchObject({ headSeq: 5, closureStatus: "reopened" });

    // Tournoi rouvert : le directeur de jeu ne retrouve pas la saisie, le responsable corrige.
    const djWrite = await operate(dj, { baseSeq: 5, events: [score("P1-M2")] });
    expect(djWrite.status).toBe(403);
    expect(errorCode(djWrite)).toBe("tournament_closed");
    const fix = await operate(admin, { baseSeq: 5, events: [score("P1-M1", 60, 10)] });
    expect(fix.status).toBe(200);
    expect(fix.body).toMatchObject({ closureStatus: "reopened" });

    // Nouvelle clôture par le responsable : de nouveau plus personne.
    const again = await operate(admin, { baseSeq: 6, events: [closed("Responsable")] });
    expect(again.body).toMatchObject({ headSeq: 7, closureStatus: "closed" });
    expect((await operate(admin, { baseSeq: 7, events: [score("P1-M3")] })).status).toBe(403);
    expect((await operate(dj, { baseSeq: 7, events: [score("P1-M3")] })).status).toBe(403);
    expect((await readJournal(admin, tournament.id)).headSeq).toBe(7);
  });

  it("le directeur de jeu ne peut rien ajouter derrière sa propre clôture, ni rouvrir", async () => {
    const sneaky = await operate(dj, { baseSeq: 2, events: [closed(), score("P1-M1")] });
    expect(sneaky.status).toBe(403);
    const reopen = await operate(dj, { baseSeq: 2, events: [closed(), reopened("DJ")] });
    expect(reopen.status).toBe(403);
    const alone = await operate(dj, { baseSeq: 2, events: [reopened("DJ")] });
    expect(alone.status).toBe(403);
    expect((await readJournal(dj, tournament.id)).headSeq).toBe(2);
  });

  it("le responsable peut rouvrir et corriger dans la même opération, mais pas écrire sans rouvrir", async () => {
    await operate(dj, { baseSeq: 2, events: [closed()] });
    const direct = await operate(admin, { baseSeq: 3, events: [score("P1-M1"), reopened()] });
    expect(direct.status).toBe(403);
    const both = await operate(admin, { baseSeq: 3, events: [reopened(), score("P1-M1")] });
    expect(both.status).toBe(200);
    expect(both.body).toMatchObject({ headSeq: 5, closureStatus: "reopened" });
  });
});

describe("contrôle par le moteur de règles", () => {
  it("422 pour un événement mal formé, sans rien écrire", async () => {
    const cases: unknown[] = [
      { type: "score.deleted", at, payload: {} },
      { type: "score.entered", at, payload: { phase: "PREQ", matchId: 12, sa: 60, sb: 0 } },
      { type: "score.entered", at, payload: { phase: "ZZ", matchId: "P1-M1", sa: 60, sb: 0 } },
      {
        type: "score.entered",
        at: "hier",
        payload: { phase: "PREQ", matchId: "P1-M1", sa: 1, sb: 0 },
      },
      { type: "players.imported", at, payload: { players: "tous" } },
      { type: "phase.closed", at },
      "tournament.closed",
    ];
    for (const event of cases) {
      const response = await operate(dj, { baseSeq: 2, events: [score("P1-M1"), event] });
      expect(response.status, JSON.stringify(event)).toBe(422);
      expect(errorCode(response)).toBe("invalid_journal");
      expect(response.body).toMatchObject({ error: { details: { index: 1 } } });
    }
    expect((await readJournal(dj, tournament.id)).headSeq).toBe(2);
  });

  it("422 si le journal résultant ne se rejoue pas, à l'ajout comme à la création", async () => {
    const { journal, poison } = unreplayable();
    expect(() => replay([...journal, poison])).toThrow();
    const created = await createTournament(admin, { id: "journal-piege", events: journal });
    const refused = await operate(
      admin,
      { baseSeq: created.headSeq, events: [score("x"), poison] },
      created.id,
    );
    expect(refused.status).toBe(422);
    expect(errorCode(refused)).toBe("invalid_journal");
    expect(refused.body).toMatchObject({ error: { details: { index: 1 } } });
    expect((await readJournal(admin, created.id)).headSeq).toBe(created.headSeq);

    // Même contrôle par le rejeu complet (annulation d'un score, remplacé par l'événement
    // fautif), et à la création.
    const head = created.headSeq;
    await operate(admin, { baseSeq: head, events: [score("x")] }, created.id);
    const undo = await operate(
      admin,
      { baseSeq: head + 1, truncateTo: head, events: [poison] },
      created.id,
    );
    expect(undo.status).toBe(422);
    expect((await readJournal(admin, created.id)).headSeq).toBe(head + 1);
    const whole = await call("POST", "/api/tournaments", {
      session: admin,
      body: {
        seasonId: "2026-2027",
        stage: 2,
        events: [...journal, poison],
        dj: { email: "dj@example.org" },
      },
    });
    expect(whole.status).toBe(422);
  });
});

describe("état gardé à la tête du journal", () => {
  /** État gardé en base pour un tournoi. */
  const keptState = async (id: string) => {
    const row = await env.DB.prepare(
      "SELECT seq, state FROM tournament_states WHERE tournament_id = ?1",
    )
      .bind(id)
      .first<{ seq: number; state: string }>();
    return { seq: row?.seq, state: JSON.parse(row?.state ?? "null") as unknown };
  };
  const normalized = (events: TournamentEvent[]) => JSON.parse(JSON.stringify(replay(events)));

  it("tout le week-end de Ronchin, opération par opération : même état qu'un rejeu complet", async () => {
    const weekend = weekendJournal();
    let head = 2;
    // Des opérations de tailles variées, comme en produit la saisie (1 à 7 événements).
    for (let size = 1; head < weekend.length; size = (size % 7) + 1) {
      const events = weekend.slice(head, head + size);
      const response = await operate(dj, { baseSeq: head, events });
      expect(response.status).toBe(200);
      head += events.length;
    }
    expect(head).toBe(weekend.length);
    const kept = await keptState(tournament.id);
    expect(kept.seq).toBe(weekend.length);
    expect(kept.state).toEqual(normalized(weekend));
    expect(eventsOf(await readJournal(dj, tournament.id))).toEqual(weekend);
  });

  it("un état calculé par un autre déploiement est écarté au profit d'un rejeu complet", async () => {
    const weekend = weekendJournal().slice(0, 40);
    await operate(dj, { baseSeq: 2, events: weekend.slice(2, 39) });
    await env.DB.prepare(
      `UPDATE tournament_states SET engine = 'ancien-deploiement', state = '{"faux":true}'
       WHERE tournament_id = ?1`,
    )
      .bind(tournament.id)
      .run();
    const response = await operate(dj, { baseSeq: 39, events: [weekend[39]!] });
    expect(response.status).toBe(200);
    expect((await keptState(tournament.id)).state).toEqual(normalized(weekend));
  });

  it("après une annulation, l'état est celui du journal tronqué", async () => {
    const weekend = weekendJournal().slice(0, 30);
    await operate(dj, { baseSeq: 2, events: weekend.slice(2) });
    await operate(dj, { baseSeq: 30, truncateTo: 20, events: [] });
    const kept = await keptState(tournament.id);
    expect(kept.seq).toBe(20);
    expect(kept.state).toEqual(normalized(weekend.slice(0, 20)));
  });
});
