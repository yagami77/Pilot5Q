/**
 * Synchronisation du journal avec un faux serveur : file d'envoi, hors ligne puis retour,
 * fermeture et réouverture, conflits (rejeu réussi, mise de côté), annulation faite ailleurs,
 * session expirée, refus du serveur, réponse perdue en route, rythme des lectures.
 */
import type { TournamentEvent } from "@pilot5q/domain";
import { describe, expect, it } from "vitest";

import { ApiError } from "@/server/api";
import { BASE, PLAYED } from "@/test/weekend";

import { cloningStore, FakeEnv, FakeJournalServer } from "./fakeServer";
import {
  freshRecord,
  JournalSync,
  loadRecord,
  NOTICE_MS,
  POLL_MS,
  type SyncSnapshot,
} from "./journalSync";
import { PARK_REASONS } from "./rebase";

const ID = "tn2-test";
const KEY = "pilot5q:srv:sync:tn2-test";

/** Journal de départ : tournoi d'exemple, poules du vendredi tirées. */
const START: TournamentEvent[] = [...BASE, PLAYED[0]!];
/** Scores réels du vendredi, sur des matchs tous différents. */
const SCORES = PLAYED.slice(1, 30).filter((e) => e.type === "score.entered");
const score = (i: number) => SCORES[i]!;
/** Autre score sur le même match (saisi sur un autre appareil). */
const otherScoreOn = (i: number): TournamentEvent => {
  const e = score(i);
  if (e.type !== "score.entered") throw new Error("score attendu");
  return { ...e, at: "2026-10-30T11:11:11.000Z", payload: { ...e.payload, sa: 12, sb: 100 } };
};
const closedPreq: TournamentEvent = {
  type: "phase.closed",
  at: "2026-10-30T12:00:00.000Z",
  payload: { phase: "PREQ" },
};

interface Device {
  sync: JournalSync;
  env: FakeEnv;
  /** Journal affiché par l'appareil. */
  journal: () => TournamentEvent[];
  last: () => SyncSnapshot;
  remoteUpdates: string[];
  /** Saisie locale : ajoute des événements au journal affiché. */
  enter: (...events: TournamentEvent[]) => void;
  /** Annulation locale des `n` dernières actions. */
  undo: (n?: number) => void;
}

function device(
  server: FakeJournalServer,
  storage = cloningStore(),
  record = freshRecord(ID, [...server.events], { rev: server.rev }),
): Device & { storage: ReturnType<typeof cloningStore> } {
  const env = new FakeEnv();
  let shown: TournamentEvent[] = [];
  let snapshot: SyncSnapshot | null = null;
  const remoteUpdates: string[] = [];
  const sync = new JournalSync(
    {
      tournamentId: ID,
      transport: server,
      storage,
      key: KEY,
      env,
      onJournal: (events, cause) => {
        shown = events;
        remoteUpdates.push(cause);
      },
      onChange: (s) => (snapshot = s),
    },
    record,
  );
  shown = sync.events();
  return {
    sync,
    env,
    storage,
    journal: () => shown,
    last: () => snapshot ?? sync.snapshot(),
    remoteUpdates,
    enter: (...events) => {
      shown = [...shown, ...events];
      sync.localChanged(shown);
    },
    undo: (n = 1) => {
      shown = shown.slice(0, -n);
      sync.localChanged(shown);
    },
  };
}

describe("file d'envoi", () => {
  it("chaque changement local devient une opération, envoyée dans l'ordre", async () => {
    const server = new FakeJournalServer(START);
    const d = device(server);
    d.enter(score(0));
    d.enter(score(1));
    d.undo();
    d.enter(score(2));
    expect(d.last()).toMatchObject({ state: "sending", pending: 4 });
    await d.sync.syncNow();

    const n = START.length;
    expect(server.writes.map((w) => [w.baseSeq, w.truncateTo, w.events.length])).toEqual([
      [n, undefined, 1],
      [n + 1, undefined, 1],
      [n + 2, n + 1, 0], // annulation = troncature
      [n + 1, undefined, 1],
    ]);
    // Chaque envoi part de la révision laissée par le précédent, avec son identifiant.
    expect(server.writes.map((w) => w.baseRev)).toEqual([1, 2, 3, 4]);
    expect(new Set(server.writes.map((w) => w.opId)).size).toBe(4);
    expect(server.events).toEqual([...START, score(0), score(2)]);
    expect(d.last()).toMatchObject({ state: "synced", pending: 0, parkedCount: 0 });
    expect(d.remoteUpdates).toEqual([]);
  });

  it("« Rétablir » est un ajout comme un autre ; une correction ancienne tronque puis rajoute", async () => {
    const server = new FakeJournalServer(START);
    const d = device(server);
    d.enter(score(0), score(1));
    await d.sync.syncNow();
    d.undo(2);
    d.enter(score(0), score(1)); // rétablir
    await d.sync.syncNow();
    expect(server.events).toEqual([...START, score(0), score(1)]);

    // Correction des billards le jeudi : le premier événement change, tout le journal est renvoyé.
    const created = START[0]!;
    if (created.type !== "tournament.created") throw new Error("création attendue");
    const amended: TournamentEvent = {
      ...created,
      payload: { ...created.payload, billards: created.payload.billards.slice(0, -1) },
    };
    d.sync.localChanged([amended, ...d.journal().slice(1)]);
    await d.sync.syncNow();
    const last = server.writes[server.writes.length - 1]!;
    expect(last.truncateTo).toBe(0);
    expect(server.events[0]).toEqual(amended);
    expect(server.events).toHaveLength(START.length + 2);
  });
});

describe("hors ligne", () => {
  it("la file grossit hors ligne, puis tout part au retour du réseau", async () => {
    const server = new FakeJournalServer(START);
    const d = device(server);
    d.sync.start();
    await d.sync.settled();
    d.env.online = false;
    server.down = true;

    d.enter(score(0));
    d.enter(score(1));
    d.enter(score(2));
    await d.sync.settled();
    expect(d.last()).toMatchObject({ state: "offline", pending: 3 });
    expect(server.writes).toHaveLength(0);
    // Le cockpit continue : le journal affiché porte bien les trois scores.
    expect(d.journal()).toHaveLength(START.length + 3);

    server.down = false;
    d.env.setOnline(true);
    await d.sync.settled();
    expect(server.events).toEqual([...START, score(0), score(1), score(2)]);
    expect(d.last()).toMatchObject({ state: "synced", pending: 0 });
    d.sync.stop();
  });

  it("serveur injoignable alors que le navigateur se croit en ligne : nouvelles tentatives espacées", async () => {
    const server = new FakeJournalServer(START);
    const d = device(server);
    d.sync.start();
    await d.sync.settled();
    server.down = true;
    d.enter(score(0));
    await d.sync.settled();
    expect(d.last()).toMatchObject({ state: "offline", pending: 1 });

    d.env.advance(1000); // première nouvelle tentative : toujours en panne
    await d.sync.settled();
    expect(d.last().state).toBe("offline");
    server.down = false;
    d.env.advance(2000); // deuxième tentative
    await d.sync.settled();
    expect(server.events).toEqual([...START, score(0)]);
    expect(d.last()).toMatchObject({ state: "synced", pending: 0 });
    d.sync.stop();
  });

  it("onglet fermé hors ligne puis rouvert : rien n'est perdu, tout part au retour", async () => {
    const server = new FakeJournalServer(START);
    const first = device(server);
    first.env.online = false;
    first.sync.start();
    first.enter(score(0));
    first.enter(score(1));
    first.enter(score(2));
    await first.sync.settled();
    first.sync.stop(); // l'onglet se ferme

    // Réouverture : l'enregistrement relu sur l'appareil redonne le journal et la file.
    const record = await loadRecord(first.storage, KEY);
    expect(record?.queue).toHaveLength(3);
    const second = device(server, first.storage, record!);
    expect(second.journal()).toEqual([...START, score(0), score(1), score(2)]);
    expect(second.last()).toMatchObject({ pending: 3 });

    second.env.online = false;
    second.sync.start();
    await second.sync.settled();
    expect(server.writes).toHaveLength(0);
    second.env.setOnline(true);
    await second.sync.settled();
    expect(server.events).toEqual([...START, score(0), score(1), score(2)]);
    expect((await loadRecord(second.storage, KEY))?.queue).toEqual([]);
    second.sync.stop();
  });
});

describe("conflit (409)", () => {
  it("rejeu réussi : des scores sur d'autres matchs passent par-dessus ceux de l'autre appareil", async () => {
    const server = new FakeJournalServer(START);
    const d = device(server);
    d.enter(score(0));
    d.enter(score(1));
    server.remote({ events: [score(5), score(6)] }); // un autre appareil a écrit entre-temps
    await d.sync.syncNow();

    expect(server.events).toEqual([...START, score(5), score(6), score(0), score(1)]);
    expect(d.journal()).toEqual(server.events);
    expect(d.remoteUpdates).toEqual(["rebased"]);
    expect(d.last()).toMatchObject({ state: "synced", pending: 0, parkedCount: 0 });
    expect(d.last().notice).toMatchObject({ kind: "rebased" });
    // L'information « Conflit résolu » s'efface d'elle-même.
    d.env.advance(NOTICE_MS);
    expect(d.last().notice).toBeNull();
  });

  it("deux écritures au même instant : la seconde retombe sur ses pieds", async () => {
    const server = new FakeJournalServer(START);
    const d = device(server);
    d.enter(score(0));
    let once = true;
    server.beforeWrite = () => {
      if (once) server.remote({ events: [score(7)] });
      once = false;
    };
    await d.sync.syncNow();
    expect(server.events).toEqual([...START, score(7), score(0)]);
    expect(d.last()).toMatchObject({ state: "synced", pending: 0 });
  });

  it("même match saisi ailleurs : version du serveur gardée, saisie locale mise de côté", async () => {
    const server = new FakeJournalServer(START);
    const d = device(server);
    d.enter(score(0));
    d.enter(score(1));
    server.remote({ events: [otherScoreOn(1)] });
    await d.sync.syncNow();

    expect(server.events).toEqual([...START, otherScoreOn(1)]);
    expect(d.journal()).toEqual(server.events);
    const snap = d.last();
    expect(snap).toMatchObject({ state: "synced", pending: 0, parkedCount: 2 });
    expect(snap.parked[0]).toMatchObject({ reason: PARK_REASONS.sameMatch, undone: 0 });
    expect(snap.parked[0]!.events).toEqual([score(0), score(1)]);
    expect(snap.notice).toMatchObject({ kind: "parked" });
    // Les saisies mises de côté survivent à la fermeture de l'onglet…
    await d.sync.saved();
    expect((await loadRecord(d.storage, KEY))?.parked[0]?.events).toEqual([score(0), score(1)]);
    // … et ne disparaissent que sur décision explicite.
    d.sync.dismissParked(snap.parked[0]!.id);
    expect(d.last().parkedCount).toBe(0);
  });

  it("classement fait ailleurs, ou annulation locale en attente : mise de côté", async () => {
    const server = new FakeJournalServer(START);
    const a = device(server);
    a.enter(score(0));
    server.remote({ events: [closedPreq] });
    await a.sync.syncNow();
    expect(a.last().parked[0]).toMatchObject({ reason: PARK_REASONS.remoteStructure });
    expect(a.journal()).toEqual([...START, closedPreq]);

    const server2 = new FakeJournalServer([...START, score(0), score(1)]);
    const b = device(server2);
    b.undo(); // annule score(1), pas encore envoyé
    b.enter(score(2));
    server2.remote({ events: [score(5)] });
    await b.sync.syncNow();
    expect(b.last().parked[0]).toMatchObject({ reason: PARK_REASONS.localUndo, undone: 1 });
    expect(b.last().parked[0]!.events).toEqual([score(2)]);
    expect(b.journal()).toEqual([...START, score(0), score(1), score(5)]);
    expect(server2.events).toEqual(b.journal());
  });

  it("saisie locale qui n'est pas un score (classement) : mise de côté", async () => {
    const server = new FakeJournalServer(START);
    const d = device(server);
    d.enter(closedPreq);
    server.remote({ events: [score(5)] });
    await d.sync.syncNow();
    expect(d.last().parked[0]).toMatchObject({ reason: PARK_REASONS.localStructure });
    expect(d.journal()).toEqual([...START, score(5)]);
  });

  it("annulation faite ailleurs pendant une saisie locale : mise de côté", async () => {
    const server = new FakeJournalServer([...START, score(0), score(1)]);
    const d = device(server);
    d.enter(score(2));
    server.remote({ truncateTo: START.length + 1 });
    await d.sync.syncNow();
    expect(d.last().parked[0]).toMatchObject({ reason: PARK_REASONS.remoteUndo });
    expect(d.last().parked[0]!.events).toEqual([score(2)]);
    expect(d.journal()).toEqual([...START, score(0)]);
  });

  it("réponse perdue en route : l'opération déjà passée n'est ni renvoyée ni mise de côté", async () => {
    const server = new FakeJournalServer(START);
    const d = device(server);
    d.sync.start();
    await d.sync.settled();
    server.loseNextResponse = true;
    d.enter(score(0));
    await d.sync.settled();
    expect(server.events).toEqual([...START, score(0)]); // passée, mais l'appareil ne le sait pas
    expect(d.last()).toMatchObject({ state: "offline", pending: 1 });

    // Saisie suivante : nouvel essai, 409, relecture — le serveur nomme l'opération déjà passée.
    d.enter(score(1));
    await d.sync.settled();
    expect(server.events).toEqual([...START, score(0), score(1)]);
    expect(server.writes).toHaveLength(2);
    expect(d.last()).toMatchObject({ state: "synced", pending: 0, parkedCount: 0 });
    expect(d.journal()).toEqual(server.events);
    expect(d.remoteUpdates).toEqual([]);
    d.sync.stop();
  });
});

describe("lecture des changements des autres appareils", () => {
  it("toutes les 5 secondes onglet visible, suspendue onglet masqué, immédiate au retour", async () => {
    const server = new FakeJournalServer(START);
    const d = device(server);
    d.sync.start();
    await d.sync.settled();
    expect(server.reads).toBe(1);

    server.remote({ events: [score(0)] });
    d.env.advance(POLL_MS - 1);
    await d.sync.settled();
    expect(d.journal()).toHaveLength(START.length);
    d.env.advance(1);
    await d.sync.settled();
    expect(d.journal()).toEqual([...START, score(0)]);
    expect(d.remoteUpdates).toEqual(["remote"]);

    // Onglet masqué : plus aucune lecture.
    d.env.visible = false;
    const before = server.reads;
    server.remote({ events: [score(1)] });
    d.env.advance(POLL_MS * 6);
    await d.sync.settled();
    expect(server.reads).toBe(before);
    expect(d.journal()).toHaveLength(START.length + 1);

    // Retour au premier plan : lecture immédiate, puis le rythme reprend.
    d.env.setVisible(true);
    await d.sync.settled();
    expect(d.journal()).toEqual([...START, score(0), score(1)]);
    server.remote({ events: [score(2)] });
    d.env.advance(POLL_MS);
    await d.sync.settled();
    expect(d.journal()).toHaveLength(START.length + 3);
    d.sync.stop();
    expect(d.env.pendingTimers).toBe(0);
  });

  it("annulation faite ailleurs (troncature) : le journal local est ramené au point de coupe", async () => {
    const server = new FakeJournalServer([...START, score(0), score(1)]);
    const d = device(server);
    // Annulation puis ressaisie : même longueur qu'avant, contenu différent.
    server.remote({ truncateTo: START.length + 1, events: [score(2)] });
    await d.sync.refresh();
    expect(d.journal()).toEqual([...START, score(0), score(2)]);
    expect(d.remoteUpdates).toEqual(["remote-undo"]);
    expect(d.last().notice).toMatchObject({ kind: "remote-undo" });

    // Annulation seule.
    server.remote({ truncateTo: START.length });
    await d.sync.refresh();
    expect(d.journal()).toEqual(START);
    expect(d.last()).toMatchObject({ state: "synced", pending: 0, parkedCount: 0 });
  });

  it("clôture de l'étape par le responsable : l'appareil du directeur de jeu l'apprend", async () => {
    const server = new FakeJournalServer(START);
    const d = device(server);
    server.djLockedAt = "2026-11-02T10:00:00.000Z";
    await d.sync.refresh();
    expect(d.last().djLockedAt).toBe("2026-11-02T10:00:00.000Z");
  });
});

describe("refus du serveur", () => {
  it("401 (session expirée) : l'envoi s'arrête, les saisies en attente sont conservées", async () => {
    const server = new FakeJournalServer(START);
    const d = device(server);
    d.sync.start();
    await d.sync.settled();
    server.refusal = new ApiError(
      401,
      "unauthorized",
      "Connexion requise : la session est absente ou expirée.",
    );
    d.enter(score(0));
    d.enter(score(1));
    await d.sync.settled();
    expect(d.last()).toMatchObject({
      state: "blocked",
      pending: 2,
      block: { kind: "auth", message: "Connexion requise : la session est absente ou expirée." },
    });
    expect(d.journal()).toHaveLength(START.length + 2);
    // Plus aucune requête tant que la session n'est pas rétablie.
    const reads = server.reads;
    d.env.advance(POLL_MS * 3);
    await d.sync.settled();
    expect(server.reads).toBe(reads);
    expect(server.writes).toHaveLength(0);
    await d.sync.saved();
    expect((await loadRecord(d.storage, KEY))?.queue).toHaveLength(2);

    // Reconnexion : tout part.
    server.refusal = null;
    await d.sync.resume();
    expect(server.events).toEqual([...START, score(0), score(1)]);
    expect(d.last()).toMatchObject({ state: "synced", pending: 0, block: null });
    d.sync.stop();
  });

  it("403 (tournoi clôturé pour le directeur de jeu) : envoi arrêté, saisies gardées, puis reprise si la clôture est levée", async () => {
    const server = new FakeJournalServer(START);
    const d = device(server);
    d.sync.start();
    await d.sync.settled();
    server.djLockedAt = "2026-11-02T10:00:00.000Z";
    server.writeRefusal = new ApiError(
      403,
      "tournament_closed",
      "Le responsable national a clôturé l'étape.",
    );
    d.enter(score(0));
    await d.sync.settled();
    expect(d.last()).toMatchObject({
      state: "blocked",
      pending: 1,
      block: { kind: "refused", code: "tournament_closed" },
    });
    expect(server.events).toEqual(START);

    // Le responsable annule la clôture de l'étape : à la lecture suivante, l'envoi reprend.
    server.djLockedAt = null;
    server.writeRefusal = null;
    d.env.advance(POLL_MS);
    await d.sync.settled();
    expect(server.events).toEqual([...START, score(0)]);
    expect(d.last()).toMatchObject({ state: "synced", pending: 0, block: null });
    d.sync.stop();
  });

  it("envoi refusé pour de bon : l'utilisateur peut revenir à la version du serveur, ses saisies sont mises de côté", async () => {
    const server = new FakeJournalServer(START);
    const d = device(server);
    server.writeRefusal = new ApiError(403, "tournament_closed", "Tournoi clôturé.");
    d.enter(score(0));
    await d.sync.syncNow();
    expect(d.last()).toMatchObject({ state: "blocked", pending: 1 });
    d.sync.parkPending("Envoi refusé par le serveur : Tournoi clôturé.");
    expect(d.journal()).toEqual(START);
    expect(d.last()).toMatchObject({ pending: 0, parkedCount: 1 });
    expect(d.last().parked[0]!.events).toEqual([score(0)]);
  });

  it("422 (opération refusée par le moteur de règles) : version du serveur, saisies mises de côté", async () => {
    const server = new FakeJournalServer(START);
    const d = device(server);
    server.writeRefusal = new ApiError(422, "invalid_journal", "Le journal ne se rejoue pas.");
    d.enter(score(0));
    await d.sync.syncNow();
    expect(d.journal()).toEqual(START);
    expect(d.last()).toMatchObject({ state: "synced", pending: 0, parkedCount: 1 });
    expect(d.last().parked[0]!.reason).toContain("Le journal ne se rejoue pas.");
  });

  it("erreur passagère du serveur (500) : nouvelle tentative, rien n'est mis de côté", async () => {
    const server = new FakeJournalServer(START);
    const d = device(server);
    d.sync.start();
    await d.sync.settled();
    server.refusal = new ApiError(500, "internal_error", "Erreur interne du serveur.");
    d.enter(score(0));
    await d.sync.settled();
    expect(d.last()).toMatchObject({
      state: "error",
      pending: 1,
      error: "Erreur interne du serveur.",
    });
    server.refusal = null;
    d.env.advance(1000);
    await d.sync.settled();
    expect(d.last()).toMatchObject({ state: "synced", pending: 0, parkedCount: 0 });
    d.sync.stop();
  });
});

describe("enregistrement sur l'appareil", () => {
  it("une file illisible n'est jamais jetée : ses saisies sont mises de côté", () => {
    const server = new FakeJournalServer(START);
    const record = freshRecord(ID, [...START], { rev: 1 });
    record.queue.push({
      id: "op-cassee-01",
      baseSeq: 999,
      events: [score(0)],
      at: "2026-10-30T10:00:00.000Z",
    });
    const d = device(server, cloningStore(), record);
    expect(d.journal()).toEqual(START);
    expect(d.last()).toMatchObject({ pending: 0, parkedCount: 1 });
  });
});
