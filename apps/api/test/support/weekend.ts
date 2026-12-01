/**
 * Journal réel complet d'un tournoi : le TN 2 2026-2027 de Ronchin (76 joueurs, 11 billards),
 * construit à partir de la fixture du domaine (`packages/domain/test/fixtures/tn-exemple.json`),
 * phase par phase, comme le ferait le directeur de jeu.
 *
 * Reprise, sans dépendance à l'interface, de `apps/web/src/admin/realWeekend.ts` (scores réels)
 * et du journal d'ouverture du test d'or du domaine (`packages/domain/test/golden.test.ts`).
 */
import type { Billard, Match, Player, Poule, TournamentEvent } from "@pilot5q/domain";
import { DEFAULT_RULES, pouleMatches, replay } from "@pilot5q/domain";

import fixture from "../../../../packages/domain/test/fixtures/tn-exemple.json";

interface FxMatch {
  a: string;
  b: string;
  sa: number;
  sb: number;
  setsA?: number[];
  setsB?: number[];
}
interface FxPoule {
  num: number;
  billards: number[];
  players: string[];
  matches: FxMatch[];
}
interface Fx {
  tournament: { name: string; season: string; city: string; club: string; dates: [string, string] };
  billards: Billard[];
  players: Player[];
  poules: FxPoule[];
  barrages: { m: string; a: string; b: string; sa: number; sb: number }[];
  abandons: { player: string; phase: string }[];
  saturday: Record<"QN" | "QM", { poules: FxPoule[] }>;
  brackets: Record<"N" | "M" | "CLS", { matches: FxMatch[]; players?: string[] }>;
}

const FX = fixture as unknown as Fx;

/** Horodatage fixe : le banc et les tests restent reproductibles. */
const AT = "2026-10-30T10:00:00.000Z";

type Phase = "PREQ" | "B" | "QN" | "QM" | "N" | "M" | "CLS";

function scoreEvent(phase: Phase, m: Match, r: FxMatch): TournamentEvent {
  const swap = r.a !== m.a;
  return {
    type: "score.entered",
    at: AT,
    payload: {
      phase,
      matchId: m.id,
      sa: swap ? r.sb : r.sa,
      sb: swap ? r.sa : r.sb,
      ...(r.setsA && r.setsB
        ? { setsA: swap ? r.setsB : r.setsA, setsB: swap ? r.setsA : r.setsB }
        : {}),
    },
  };
}

const same = (m: Match, r: FxMatch) => (m.a === r.a && m.b === r.b) || (m.a === r.b && m.b === r.a);

/** Journal d'ouverture : création du tournoi et import des 76 joueurs. */
export function openingJournal(): TournamentEvent[] {
  return [
    {
      type: "tournament.created",
      at: AT,
      payload: {
        name: FX.tournament.name,
        season: FX.tournament.season,
        city: FX.tournament.city,
        club: FX.tournament.club,
        dates: FX.tournament.dates,
        billards: FX.billards,
        rules: DEFAULT_RULES,
      },
    },
    { type: "players.imported", at: AT, payload: { players: FX.players } },
  ];
}

/**
 * Journal complet du week-end, de la création aux clôtures de phases (sans la clôture du
 * tournoi) : tirage du vendredi, scores, abandon, barrages, poules du samedi, consolante et
 * tableaux du dimanche.
 */
export function weekendJournal(): TournamentEvent[] {
  const events = openingJournal();
  let s = replay(events);
  const push = (...more: TournamentEvent[]) => {
    events.push(...more);
    s = replay(events);
  };
  const poulesScores = (phase: "PREQ" | "QN" | "QM", real: FxPoule[]) => {
    const evs: TournamentEvent[] = [];
    for (const fp of real) {
      const poule = s.poules[phase].find((p) => p.num === fp.num);
      if (!poule) throw new Error(`Poule ${phase} ${fp.num} absente`);
      for (const r of fp.matches) {
        const m = poule.matches.find((x) => same(x, r));
        if (!m) throw new Error(`Match ${r.a}–${r.b} absent`);
        if (m.sa === null && !m.forfait) evs.push(scoreEvent(phase, m, r));
      }
    }
    push(...evs);
  };
  const bracketScores = (phase: "N" | "M" | "CLS", real: FxMatch[]) => {
    for (let round = 0; round < 7; round++) {
      const evs: TournamentEvent[] = [];
      for (const m of s.brackets[phase]) {
        if (m.a === "" || m.b === "" || m.sa !== null || m.forfait) continue;
        const r = real.find((x) => same(m, x));
        if (r) evs.push(scoreEvent(phase, m, r));
      }
      if (evs.length === 0) break;
      push(...evs);
    }
  };
  // Vendredi : poules du tirage réel, scores, abandon, barrages.
  const poules: Poule[] = FX.poules.map((p) => ({
    num: p.num,
    players: [...p.players],
    billards: [...p.billards],
    matches: pouleMatches(p.num, p.players),
  }));
  push({ type: "poules.drawn", at: AT, payload: { phase: "PREQ", poules } });
  poulesScores("PREQ", FX.poules);
  for (const a of FX.abandons.filter((x) => x.phase === "PREQ"))
    push({
      type: "forfait.declared",
      at: AT,
      payload: { phase: "PREQ", player: a.player, kind: "abandon" },
    });
  push({ type: "phase.closed", at: AT, payload: { phase: "PREQ" } });
  const barrages: TournamentEvent[] = [];
  for (const b of FX.barrages) {
    const m = s.barrages.find((x) => same(x, b));
    if (m && m.sa === null) barrages.push(scoreEvent("B", m, b));
  }
  push(...barrages);
  push({ type: "phase.closed", at: AT, payload: { phase: "B" } });
  // Samedi : poules National et Masters.
  poulesScores("QN", FX.saturday.QN.poules);
  push({ type: "phase.closed", at: AT, payload: { phase: "QN" } });
  poulesScores("QM", FX.saturday.QM.poules);
  push({ type: "phase.closed", at: AT, payload: { phase: "QM" } });
  // Consolante (volontaires du classement de sortie, hors abandons).
  if (FX.brackets.CLS.players)
    push({ type: "consolante.created", at: AT, payload: { players: FX.brackets.CLS.players } });
  bracketScores("CLS", FX.brackets.CLS.matches);
  // Dimanche : tableaux National et Masters.
  bracketScores("N", FX.brackets.N.matches);
  bracketScores("M", FX.brackets.M.matches);
  for (const phase of ["N", "M", "CLS"] as const)
    if (s.brackets[phase].length > 0) push({ type: "phase.closed", at: AT, payload: { phase } });
  return events;
}

/**
 * Journal bien formé que le moteur de règles ne sait pourtant pas rejouer : la distance des
 * barrages y est absurde (un nombre de sets démesuré), et déclarer un forfait en barrage fait
 * alors lever une erreur au réducteur. `journal` (vendredi joué et clôturé) se rejoue ; c'est
 * l'ajout de `poison` qui casse le rejeu.
 */
export function unreplayable(): { journal: TournamentEvent[]; poison: TournamentEvent } {
  const full = weekendJournal();
  const created = structuredClone(full[0]) as Extract<
    TournamentEvent,
    { type: "tournament.created" }
  >;
  created.payload.rules.distances.barrage.setsGagnants = 1e12;
  const closedPreq = full.findIndex((e) => e.type === "phase.closed");
  const journal = [created, ...full.slice(1, closedPreq + 1)];
  const player = replay(journal).barrages[0]?.a ?? "";
  return {
    journal,
    poison: {
      type: "forfait.declared",
      at: AT,
      payload: { phase: "B", player, kind: "forfait" },
    },
  };
}
