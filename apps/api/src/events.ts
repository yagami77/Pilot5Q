/**
 * Contrôle de forme des événements reçus (`TournamentEvent` du domaine) : type connu,
 * horodatage lisible, charge utile ayant les champs que le réducteur lit. Le réducteur du
 * domaine est tolérant (match ou phase inconnus : événement ignoré) mais suppose des événements
 * bien formés ; ce contrôle passe donc avant lui.
 */
import type { PhaseId, TournamentEvent } from "@pilot5q/domain";

const PHASES: readonly PhaseId[] = ["PREQ", "B", "QN", "QM", "N", "M", "CLS"];
const POULE_PHASES: readonly string[] = ["PREQ", "QN", "QM"];
const DISTANCES = ["preq", "barrage", "qn", "qm", "huitiemes", "cls", "final"] as const;
const RULE_NUMBERS = [
  "mastersPrequalified",
  "barrageSize",
  "nationalSize",
  "consolanteMax",
  "consolanteMinSmallTables",
  "maxPoulesOf3",
  "inscriptionFee",
] as const;

type Json = Record<string, unknown>;

const isObject = (v: unknown): v is Json =>
  typeof v === "object" && v !== null && !Array.isArray(v);
const isString = (v: unknown): v is string => typeof v === "string";
const isNumber = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);
const isScore = (v: unknown) => v === null || isNumber(v);
const isPhase = (v: unknown) => isString(v) && (PHASES as readonly string[]).includes(v);
const isArrayOf = <T>(v: unknown, item: (x: unknown) => x is T): v is T[] =>
  Array.isArray(v) && v.every(item);
const optional = (v: unknown, check: (x: unknown) => boolean) => v === undefined || check(v);

function isMatch(v: unknown): boolean {
  return isObject(v) && isString(v.id) && isString(v.a) && isString(v.b);
}

function isPoule(v: unknown): boolean {
  return (
    isObject(v) &&
    isNumber(v.num) &&
    isArrayOf(v.players, isString) &&
    isArrayOf(v.billards, isNumber) &&
    Array.isArray(v.matches) &&
    v.matches.every(isMatch)
  );
}

function isRules(v: unknown): boolean {
  if (!isObject(v) || !isObject(v.distances)) return false;
  const distances = v.distances;
  return (
    DISTANCES.every((k) => {
      const d = distances[k];
      return isObject(d) && isNumber(d.pointsParSet) && isNumber(d.setsGagnants);
    }) && RULE_NUMBERS.every((k) => isNumber(v[k]))
  );
}

/** Contrôles de la charge utile, par type d'événement. */
const PAYLOADS: Record<TournamentEvent["type"], (p: Json) => boolean> = {
  "tournament.created": (p) =>
    isString(p.name) &&
    isString(p.season) &&
    isString(p.city) &&
    isString(p.club) &&
    isArrayOf(p.dates, isString) &&
    p.dates.length === 2 &&
    Array.isArray(p.billards) &&
    p.billards.every((b) => isObject(b) && isNumber(b.num) && isString(b.type)) &&
    isRules(p.rules),
  "players.imported": (p) =>
    Array.isArray(p.players) &&
    p.players.every(
      (x) =>
        isObject(x) &&
        isString(x.licence) &&
        isString(x.name) &&
        isString(x.club) &&
        isNumber(x.seed),
    ),
  "billards.assigned": (p) =>
    isPhase(p.phase) &&
    isObject(p.assignments) &&
    Object.values(p.assignments).every((v) => isArrayOf(v, isNumber)),
  "poules.drawn": (p) =>
    isString(p.phase) &&
    POULE_PHASES.includes(p.phase) &&
    Array.isArray(p.poules) &&
    p.poules.every(isPoule),
  "score.entered": (p) =>
    isPhase(p.phase) &&
    isString(p.matchId) &&
    isScore(p.sa) &&
    isScore(p.sb) &&
    optional(p.setsA, (v) => isArrayOf(v, isNumber)) &&
    optional(p.setsB, (v) => isArrayOf(v, isNumber)),
  "forfait.declared": (p) =>
    isPhase(p.phase) && isString(p.player) && (p.kind === "forfait" || p.kind === "abandon"),
  "phase.closed": (p) => isPhase(p.phase),
  "phase.reopened": (p) => isPhase(p.phase),
  "consolante.created": (p) => isArrayOf(p.players, isString),
  "arbitre.set": (p) =>
    isPhase(p.phase) &&
    isString(p.matchId) &&
    isString(p.licence) &&
    optional(p.slot, (v) => v === 1 || v === 2),
  "tournament.closed": (p) => optional(p.by, isString),
  "tournament.reopened": (p) => optional(p.by, isString),
};

/**
 * Vérifie un événement reçu. Renvoie null s'il est bien formé, sinon la raison du refus (en
 * français, sans reprendre le contenu de l'événement).
 */
export function eventProblem(value: unknown): string | null {
  if (!isObject(value)) return "l'événement n'est pas un objet";
  const { type, at, payload } = value;
  if (!isString(type) || !Object.hasOwn(PAYLOADS, type)) return "type d'événement inconnu";
  if (!isString(at) || at.length > 40 || Number.isNaN(Date.parse(at)))
    return "horodatage « at » absent ou illisible";
  if (!isObject(payload)) return "charge utile « payload » absente";
  if (!PAYLOADS[type as TournamentEvent["type"]](payload))
    return `charge utile invalide pour « ${type} »`;
  return null;
}
