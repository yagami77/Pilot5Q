/**
 * Saison réelle 2026-2027, dans l'état où elle est après le TN 2 : c'est le point de départ de la
 * production (pilot5q.com), où le TN 3 (Laxou) est le prochain tournoi.
 *
 * Tout vient des données réelles déjà dans le dépôt (`data/season-exemple.json`), sans rien
 * simuler :
 * - le calendrier réel des 5 TN et la base des 142 clubs ;
 * - la base des 329 joueurs telle que transmise par le responsable national le 11 novembre 2026
 *   (`currentPlace` = POS_ACTUELLE, `lastPlace` = POS_PASSEE) ;
 * - le classement glissant APRÈS le TN 2 : pour chaque joueur, ses résultats de la fenêtre (TN 3
 *   à 5 2025-2026 et TN 1 2026-2027, classeur de référence) et son résultat du TN 2 2026-2027 ;
 *   `rankingRows` redonne exactement le classement officiel publié (129 joueurs) ;
 * - TN 1 (Saint-Raphaël) et TN 2 (Ronchin) terminés et joués hors Pilot5Q : ni journal, ni
 *   inscriptions, et ils ne se rejouent pas. TN 3, 4 et 5 à venir (dates d'inscription à saisir).
 */
import type { PlayerRecord, RankingEntry, Stage } from "@pilot5q/domain";
import { DEFAULT_SEASON_SETTINGS } from "@pilot5q/domain";

import { SEASON_FIXTURE, stageId } from "./demo";
import type { SeasonDocument } from "./persistence";

/** Étapes déjà jouées (hors Pilot5Q) au moment de la mise en production. */
export const REAL_PLAYED_STAGES = [1, 2] as const;

const keyOf = (e: { licence: string; name: string }) => e.licence || e.name;

/** Classement glissant après le TN 2 : fenêtre d'avant le TN 2, plus le résultat du TN 2. */
export function realRanking(): RankingEntry[] {
  const out: RankingEntry[] = SEASON_FIXTURE.windowBefore.map((e) => ({
    licence: e.licence,
    name: e.name,
    club: e.club,
    results: e.results.map((r) => ({ ...r })),
  }));
  const byKey = new Map(out.map((e) => [keyOf(e), e]));
  for (const row of SEASON_FIXTURE.expectedAfter) {
    if (!row.tn2) continue;
    let entry = byKey.get(keyOf(row));
    if (!entry) {
      // Joueur sans résultat dans la fenêtre d'avant : il entre au classement avec le TN 2.
      entry = { licence: row.licence, name: row.name, club: row.club, results: [] };
      byKey.set(keyOf(row), entry);
      out.push(entry);
    }
    entry.results.push({ ...row.tn2 });
  }
  return out;
}

/** Base joueurs du 11 novembre 2026 (places après le TN 2). */
export function realPlayers(): PlayerRecord[] {
  return SEASON_FIXTURE.players.map((p) => ({
    licence: p.licence,
    name: p.name,
    club: p.club,
    lastSeason: p.lastSeason,
    currentPlace: p.posThis,
    lastPlace: p.posLast,
  }));
}

function realStage(season: string, c: (typeof SEASON_FIXTURE.calendar)[number]): Stage {
  const played = (REAL_PLAYED_STAGES as readonly number[]).includes(c.number);
  return {
    id: stageId(season, c.number),
    season,
    number: c.number,
    kind: "TN",
    name: c.name,
    clubId: c.clubId,
    city: c.city,
    start: c.start,
    end: c.end,
    // Dates et adresse d'inscription : à saisir dans le calendrier (rien d'inventé ici).
    registrationOpen: null,
    registrationClose: null,
    registrationUrl: "",
    big: c.big,
    small: c.small,
    djLicence: null,
    tournamentId: null,
    openedAt: null,
    closedAt: played ? `${c.end}T20:00` : null,
    ...(played ? { playedOutside: true } : {}),
  };
}

/** Document de la saison réelle 2026-2027 après le TN 2. */
export function realSeason(now = new Date().toISOString()): SeasonDocument {
  const season = SEASON_FIXTURE.season;
  return {
    id: season,
    settings: { ...DEFAULT_SEASON_SETTINGS },
    clubs: SEASON_FIXTURE.clubs.map((c) => ({ ...c })),
    stages: SEASON_FIXTURE.calendar.map((c) => realStage(season, c)),
    players: realPlayers(),
    ranking: realRanking(),
    registrations: {},
    closures: {},
    juniors: [],
    updatedAt: now,
  };
}
