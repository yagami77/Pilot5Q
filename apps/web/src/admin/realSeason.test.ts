/** Saison réelle 2026-2027 après le TN 2 : point de départ de la production. */
import type { Registration } from "@pilot5q/domain";
import { appRanking, rankingRows } from "@pilot5q/domain";
import { describe, expect, it } from "vitest";

import inscriptions from "@/data/tn-exemple-inscriptions.json";

import rankingFile from "../../../../packages/domain/test/fixtures/RANKING-apres-tn2-2026-2027.json?raw";

import { SEASON_FIXTURE, demoSeason, testSeason, type DemoInscription } from "./demo";
import { realSeason } from "./realSeason";
import { isTestSeason, LEGACY_DEMO_FILE } from "./seasonKind";
import { stageAcceptance } from "./stage";

const order = (inscriptions as { registrations: DemoInscription[] }).registrations;

describe("saison réelle 2026-2027 après le TN 2", () => {
  const doc = realSeason("2026-12-01T10:00:00.000Z");
  const rows = rankingRows(doc.ranking);

  it("rankingRows redonne exactement le classement après le TN 2 : 129 joueurs, mêmes points, même ordre", () => {
    const expected = SEASON_FIXTURE.expectedAfter;
    expect(expected).toHaveLength(129);
    expect(rows).toHaveLength(expected.length);
    rows.forEach((row, i) => {
      const e = expected[i]!;
      expect(row.position, `ligne ${i + 1}`).toBe(e.position);
      expect(row.name, `position ${e.position}`).toBe(e.name);
      expect(row.licence).toBe(e.licence);
      expect(row.club).toBe(e.club);
      expect(row.pts, `${e.name} points`).toBeCloseTo(e.pts, 9);
      expect(row.moy, `${e.name} moyenne`).toBeCloseTo(e.moy, 9);
      expect(row.count, `${e.name} nombre de TN`).toBe(e.count);
      const tn2 = row.results.find((r) => r.season === "2026-2027" && r.tn === 2);
      expect(tn2 ?? null).toEqual(e.tn2);
    });
  });

  it("RANKING.json de cette saison : identique au fichier réel publié après le TN 2", () => {
    const real = JSON.parse(rankingFile) as unknown;
    expect(appRanking(rows, { season: "2026-2027", tn: 2 })).toEqual(real);
  });

  it("la base joueurs est celle du 11 novembre (329 joueurs, places en cours et passées)", () => {
    expect(doc.players).toHaveLength(329);
    expect(doc.players).toEqual(
      SEASON_FIXTURE.players.map((p) => ({
        licence: p.licence,
        name: p.name,
        club: p.club,
        lastSeason: p.lastSeason,
        currentPlace: p.posThis,
        lastPlace: p.posLast,
      })),
    );
    // Les places en cours sont celles du classement après le TN 2.
    const position = new Map(rows.map((r) => [r.licence, r.position]));
    for (const p of doc.players)
      expect(p.currentPlace, p.name).toBe(position.get(p.licence) ?? null);
  });

  it("calendrier réel, 142 clubs ; TN 1 et TN 2 joués hors Pilot5Q, TN 3 à 5 à venir", () => {
    expect(doc.clubs).toHaveLength(142);
    expect(doc.stages.map((s) => [s.number, s.city, s.start, s.end])).toEqual(
      SEASON_FIXTURE.calendar.map((c) => [c.number, c.city, c.start, c.end]),
    );
    const [tn1, tn2, tn3, tn4, tn5] = doc.stages;
    for (const s of [tn1, tn2]) {
      expect(s?.closedAt).toBeTruthy();
      expect(s?.playedOutside).toBe(true);
      expect(s?.tournamentId).toBeNull();
    }
    for (const s of [tn3, tn4, tn5]) {
      expect(s?.closedAt).toBeNull();
      expect(s?.playedOutside).toBeUndefined();
    }
    expect(tn3?.city).toBe("Laxou");
    // Ni journal, ni inscriptions, ni clôture enregistrée, rien de simulé.
    expect(doc.registrations).toEqual({});
    expect(doc.closures).toEqual({});
    expect(
      doc.ranking.flatMap((e) => e.results).some((r) => r.season === "2025-2026" && r.tn === 2),
    ).toBe(false);
    expect(doc.stages.every((s) => s.registrationUrl === "")).toBe(true);
    expect(isTestSeason(doc)).toBe(false);
    expect(doc.kind).toBeUndefined();
  });

  it("un inscrit au TN 3 reçoit sa place (liste ordonnée) à partir de ce classement", () => {
    const tn3 = doc.stages.find((s) => s.number === 3)!;
    const pick = [rows[40]!, rows[2]!, rows[0]!, rows[100]!];
    const unranked = doc.players.find((p) => p.currentPlace === null && p.lastPlace !== null)!;
    const registrations: Registration[] = [...pick, unranked].map((p, i) => ({
      licence: p.licence,
      name: p.name,
      club: p.club,
      email: "",
      order: i + 1,
      registeredAt: `2026-12-0${i + 1}T10:00`,
      junior: false,
      forfait: false,
    }));
    const withRegs = {
      ...doc,
      registrations: {
        [tn3.id]: {
          stageId: tn3.id,
          importedAt: "2026-12-05T10:00:00.000Z",
          fileName: "inscriptions-tn3.csv",
          registrations,
          manualWaitlist: true,
        },
      },
    };
    const accepted = stageAcceptance(withRegs, tn3).accepted;
    // Chaque classé reçoit sa place au classement glissant après le TN 2 ; un joueur sans point
    // sur la fenêtre est placé d'après son dernier classement connu (SPEC §2).
    const placeOf = new Map(accepted.map((p) => [p.name, p.place]));
    for (const r of pick) expect(placeOf.get(r.name), r.name).toBe(r.position);
    expect(placeOf.get(unranked.name)).toBe(unranked.lastPlace! + 0.5);
    const sorted = [...accepted].sort((a, b) => (a.place ?? 999) - (b.place ?? 999));
    expect(accepted.map((p) => p.name)).toEqual(sorted.map((p) => p.name));
    expect(accepted.slice(0, 3).map((p) => p.name)).toEqual([
      rows[0]!.name,
      rows[2]!.name,
      rows[40]!.name,
    ]);
  });
});

describe("saison d'essai", () => {
  it("la saison d'essai porte le marqueur ; l'ancienne démonstration, sans marqueur, est reconnue", () => {
    const test = testSeason(order);
    expect(test.kind).toBe("test");
    expect(isTestSeason(test)).toBe(true);
    // Document créé par l'ancienne « Charger la démonstration » (pas de marqueur).
    const legacy = demoSeason(order);
    expect(legacy.kind).toBeUndefined();
    expect(isTestSeason(legacy)).toBe(true);
    // Une seule des deux signatures suffit.
    const urlsOnly = { ...legacy, registrations: {} };
    expect(isTestSeason(urlsOnly)).toBe(true);
    const fileOnly = {
      ...legacy,
      stages: legacy.stages.map((s) => ({ ...s, registrationUrl: "" })),
    };
    expect(Object.values(fileOnly.registrations)[0]?.fileName).toBe(LEGACY_DEMO_FILE);
    expect(isTestSeason(fileOnly)).toBe(true);
    expect(isTestSeason({ ...fileOnly, registrations: {} })).toBe(false);
  });
});
