/**
 * Règle de résolution des conflits du journal, en fonctions pures (testées sans React ni réseau).
 *
 * Situation : cet appareil a des saisies en attente d'envoi, et le serveur lui apprend qu'un autre
 * appareil a écrit entre-temps. Trois journaux sont en présence :
 * - `known`  : le journal du serveur tel que cet appareil le connaissait ;
 * - `local`  : `known` + les saisies locales en attente (ce que l'écran affiche) ;
 * - `server` : le journal du serveur aujourd'hui.
 *
 * LA RÈGLE. Les saisies locales sont rejouées par-dessus le journal du serveur seulement si
 * toutes ces conditions sont réunies :
 *  1. le serveur n'a fait qu'ajouter des événements derrière `known` (aucune annulation ailleurs) ;
 *  2. les saisies locales ne font qu'ajouter des événements derrière `known` (aucune annulation ici) ;
 *  3. des deux côtés, ces événements ne sont que des scores (`score.entered`) ou des arbitres
 *     (`arbitre.set`) : ni tirage, ni classement, ni forfait, ni billards, ni clôture ;
 *  4. aucun match n'est touché des deux côtés ;
 *  5. chaque match saisi ici oppose toujours les deux mêmes joueurs dans le journal du serveur
 *     (une correction faite ailleurs peut changer les joueurs d'un tour suivant) ;
 *  6. le journal obtenu se rejoue sans erreur avec le moteur de règles.
 * Sinon, la version du serveur est gardée telle quelle et les saisies locales non appliquées sont
 * MISES DE CÔTÉ : conservées sur l'appareil, consultables (« Saisies non envoyées »), jamais
 * supprimées en silence. À l'utilisateur de les ressaisir ou de les écarter.
 *
 * La même règle est écrite dans docs/SERVEUR.md (« Règle de conflit »).
 */
import type { PhaseId, TournamentEvent, TournamentState } from "@pilot5q/domain";
import { initialState, reduce } from "@pilot5q/domain";

/** Opération en attente d'envoi : `baseSeq` est la longueur du journal avant elle. */
export interface PendingOp {
  /** Identifiant propre à l'opération, renvoyé par le serveur une fois qu'elle est passée. */
  id: string;
  baseSeq: number;
  /** Annulation : seuls les `truncateTo` premiers événements sont gardés avant l'ajout. */
  truncateTo?: number;
  events: TournamentEvent[];
  /** Date de la saisie sur cet appareil (ISO 8601). */
  at: string;
}

/** Deux événements sont-ils le même (type, horodatage et contenu) ? */
export function sameEvent(a: TournamentEvent, b: TournamentEvent): boolean {
  if (a === b) return true;
  return (
    a.type === b.type && a.at === b.at && JSON.stringify(a.payload) === JSON.stringify(b.payload)
  );
}

/** Nombre d'événements identiques au début des deux journaux. */
export function commonPrefix(a: TournamentEvent[], b: TournamentEvent[]): number {
  const max = Math.min(a.length, b.length);
  let i = 0;
  while (i < max && sameEvent(a[i]!, b[i]!)) i++;
  return i;
}

export function isPrefix(prefix: TournamentEvent[], journal: TournamentEvent[]): boolean {
  return prefix.length <= journal.length && commonPrefix(prefix, journal) === prefix.length;
}

/** Journal après une opération. */
export function applyOp(journal: TournamentEvent[], op: PendingOp): TournamentEvent[] {
  const kept = op.truncateTo === undefined ? journal : journal.slice(0, op.truncateTo);
  return op.events.length === 0 && kept === journal ? journal : [...kept, ...op.events];
}

export function applyQueue(journal: TournamentEvent[], queue: PendingOp[]): TournamentEvent[] {
  return queue.reduce(applyOp, journal);
}

/** La file s'enchaîne-t-elle proprement derrière un journal de `length` événements ? */
export function queueFits(length: number, queue: PendingOp[]): boolean {
  let len = length;
  for (const op of queue) {
    if (op.baseSeq !== len || (op.truncateTo !== undefined && op.truncateTo > len)) return false;
    len = (op.truncateTo ?? len) + op.events.length;
  }
  return true;
}

/**
 * Opération qui fait passer du journal `prev` au journal `next` : ajout (saisie, « Rétablir »),
 * troncature (« Annuler »), ou les deux (correction d'un événement ancien). Null si rien ne change.
 */
export function diffOp(
  prev: TournamentEvent[],
  next: TournamentEvent[],
): Pick<PendingOp, "baseSeq" | "truncateTo" | "events"> | null {
  const kept = commonPrefix(prev, next);
  if (kept === prev.length && kept === next.length) return null;
  return {
    baseSeq: prev.length,
    ...(kept < prev.length ? { truncateTo: kept } : {}),
    events: next.slice(kept),
  };
}

/**
 * Nombre de saisies que représentent des événements, pour l'affichage (« 3 en attente ») : le
 * score d'un match compte pour une saisie, même s'il a été tapé en deux temps (un joueur, puis
 * l'autre) et occupe donc deux événements.
 */
export function countEntries(events: TournamentEvent[]): number {
  const matches = new Set<string>();
  let others = 0;
  for (const e of events) {
    if (e.type === "score.entered") matches.add(`${e.payload.phase}|${e.payload.matchId}`);
    else others++;
  }
  return matches.size + others;
}

/** Saisies en attente dans une file : chaque annulation compte pour une. */
export function pendingEntries(queue: PendingOp[]): number {
  return (
    countEntries(queue.flatMap((op) => op.events)) +
    queue.filter((op) => op.truncateTo !== undefined).length
  );
}

/* ---------- Règle de conflit ---------- */

type MatchEvent = Extract<TournamentEvent, { type: "score.entered" | "arbitre.set" }>;

const isMatchEvent = (e: TournamentEvent): e is MatchEvent =>
  e.type === "score.entered" || e.type === "arbitre.set";

const matchKey = (e: MatchEvent) => `${e.payload.phase}|${e.payload.matchId}`;

/** Les deux joueurs d'un match dans un état du tournoi (null : match inconnu). */
export function matchPlayers(
  state: TournamentState,
  phase: PhaseId,
  matchId: string,
): [string, string] | null {
  const pick = (matches: { id: string; a: string; b: string }[]) => {
    const m = matches.find((x) => x.id === matchId);
    return m ? ([m.a, m.b] as [string, string]) : null;
  };
  if (phase === "PREQ" || phase === "QN" || phase === "QM") {
    for (const poule of state.poules[phase]) {
      const found = pick(poule.matches);
      if (found) return found;
    }
    return null;
  }
  if (phase === "B") return pick(state.barrages);
  return pick(state.brackets[phase]);
}

export type RebaseOutcome =
  /** Le serveur n'a rien de nouveau : la file reste valable telle quelle. */
  | { kind: "unchanged" }
  /** Saisies locales rejouées par-dessus le journal du serveur. */
  | { kind: "rebased"; local: TournamentEvent[]; events: TournamentEvent[] }
  /** Version du serveur gardée ; saisies locales mises de côté. */
  | { kind: "parked"; reason: string; events: TournamentEvent[]; undone: number };

export const PARK_REASONS = {
  remoteUndo: "Une annulation a été faite sur un autre appareil pendant que vous saisissiez.",
  localUndo:
    "Vos saisies en attente comprenaient une annulation, alors que le tournoi avait été modifié sur un autre appareil.",
  remoteStructure:
    "Le tournoi a été modifié sur un autre appareil (tirage, classement, forfait, billards ou clôture).",
  localStructure:
    "Vos saisies en attente ne se limitaient pas à des scores (tirage, classement, forfait, billards ou clôture), alors que le tournoi avait été modifié sur un autre appareil.",
  sameMatch: "Un même match a été saisi sur un autre appareil.",
  players: "Les joueurs d'un match que vous avez saisi ont changé entre-temps.",
  replay: "Vos saisies ne s'appliquent plus au tournoi tel qu'il est sur le serveur.",
} as const;

/**
 * Applique la règle de conflit (voir l'en-tête). `known` doit être le journal du serveur connu de
 * cet appareil, opérations déjà passées comprises.
 */
export function rebase(
  known: TournamentEvent[],
  local: TournamentEvent[],
  server: TournamentEvent[],
): RebaseOutcome {
  const kept = commonPrefix(known, local);
  const mine = local.slice(kept);
  const undone = known.length - kept;
  const parked = (reason: string): RebaseOutcome => ({
    kind: "parked",
    reason,
    events: mine,
    undone,
  });

  // 1. Le serveur n'a fait qu'ajouter.
  if (!isPrefix(known, server)) return parked(PARK_REASONS.remoteUndo);
  const theirs = server.slice(known.length);
  if (theirs.length === 0) return { kind: "unchanged" };
  // 2. Cet appareil n'a fait qu'ajouter.
  if (undone > 0) return parked(PARK_REASONS.localUndo);
  // 3. Uniquement des scores et des arbitres, des deux côtés.
  if (!theirs.every(isMatchEvent)) return parked(PARK_REASONS.remoteStructure);
  if (!mine.every(isMatchEvent)) return parked(PARK_REASONS.localStructure);
  // 4. Aucun match touché des deux côtés.
  const touched = new Set(theirs.filter(isMatchEvent).map(matchKey));
  if (mine.filter(isMatchEvent).some((e) => touched.has(matchKey(e))))
    return parked(PARK_REASONS.sameMatch);
  // 5 et 6. Mêmes joueurs pour chaque match saisi ici, et journal rejouable.
  try {
    let before = known.reduce(reduce, initialState());
    let after = server.reduce(reduce, initialState());
    for (const event of mine) {
      if (!isMatchEvent(event)) return parked(PARK_REASONS.localStructure);
      const { phase, matchId } = event.payload;
      const was = matchPlayers(before, phase, matchId);
      const now = matchPlayers(after, phase, matchId);
      if (!was || !now || was[0] !== now[0] || was[1] !== now[1])
        return parked(PARK_REASONS.players);
      before = reduce(before, event);
      after = reduce(after, event);
    }
  } catch {
    return parked(PARK_REASONS.replay);
  }
  return { kind: "rebased", local: [...server, ...mine], events: mine };
}
