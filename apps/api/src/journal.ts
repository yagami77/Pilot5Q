/**
 * Journal d'un tournoi côté serveur : lecture, et opération atomique « tronquer puis ajouter ».
 *
 * Une opération `{ baseSeq, truncateTo?, events[] }` :
 * 1. n'est acceptée que si `baseSeq` est la tête du journal (409 sinon, avec la tête courante) ;
 * 2. retire les événements de séquence > `truncateTo` (annulation), puis ajoute `events` ;
 * 3. respecte les droits : le responsable peut tout ; le directeur de jeu n'écrit que tant que
 *    le tournoi n'a jamais été clôturé. D'après `closureStatus` du domaine : tournoi clôturé,
 *    plus personne n'écrit (seul le responsable peut le rouvrir par `tournament.reopened`) ;
 *    tournoi rouvert, seul le responsable écrit ;
 * 4. est contrôlée par le moteur du domaine : le journal résultant doit se rejouer sans erreur
 *    (422 sinon).
 *
 * Coût du contrôle (voir la mesure dans docs/SERVEUR.md) : rejouer tout le journal à chaque
 * score prend plusieurs millisecondes de calcul, pour 10 ms permises par requête sur l'offre
 * gratuite. Le serveur garde donc l'état à la tête du journal (`tournament_states`) : pour un
 * ajout, il repart de cet état et n'applique que les nouveaux événements avec `reduce` — ce qui
 * revient exactement à rejouer le journal entier, le réducteur étant pur. Le rejeu complet
 * (`replay`) reste utilisé quand il le faut : annulation (troncature), état absent, ou état
 * calculé par un autre déploiement (le moteur a pu changer).
 *
 * Atomicité : toutes les écritures partent dans un seul lot D1 (une transaction), et chacune
 * est conditionnée à la révision lue (`rev`) : si une autre opération est passée entre-temps,
 * rien n'est écrit et l'appelant reçoit 409.
 */
import type { ClosureStatus, TournamentEvent, TournamentState } from "@pilot5q/domain";
import { closureStatus, initialState, reduce } from "@pilot5q/domain";

import { ApiError, badRequest, forbidden, notFound } from "./errors";
import { eventProblem } from "./events";
import type { Role, Session } from "./session";

/** Nombre maximal d'événements dans une opération. */
export const MAX_EVENTS_PER_OPERATION = 2000;

/** Ligne d'un tournoi (sans l'accès du directeur de jeu), avec l'état gardé s'il est demandé. */
export interface TournamentHead {
  id: string;
  season_id: string;
  stage: number;
  name: string;
  city: string;
  head_seq: number;
  rev: number;
  closure_status: ClosureStatus;
  dj_email: string | null;
  dj_code_expires_at: string | null;
  /** 1 si un code de directeur de jeu est enregistré (jamais le code ni son hachage). */
  has_dj_code: number;
  /** Clôture de l'étape par le responsable : le directeur de jeu ne fait plus que consulter. */
  dj_locked_at: string | null;
  created_at: string;
  updated_at: string;
  state_seq: number | null;
  state_engine: string | null;
  state: string | null;
}

/** Événement stocké : la charge utile reste du texte JSON tant qu'on n'en a pas besoin. */
export interface StoredEvent {
  seq: number;
  type: string;
  at: string;
  payload: string;
}

/** Opération demandée sur un journal, après contrôle de forme. */
export interface JournalOperation {
  baseSeq: number;
  /** Révision attendue (facultative) : distingue deux journaux de même longueur. */
  baseRev?: number;
  truncateTo?: number;
  events: TournamentEvent[];
  /**
   * Identifiant donné par le poste (facultatif) : la lecture du journal le renvoie, pour qu'un
   * poste dont la réponse s'est perdue sache que son opération est passée.
   */
  opId?: string;
}

const OP_ID = /^[A-Za-z0-9_-]{8,64}$/;

export interface OperationResult {
  headSeq: number;
  rev: number;
  closureStatus: ClosureStatus;
  added: number;
  removed: number;
}

/** Identifiant du moteur qui calcule les états gardés : celui du déploiement en cours. */
export function engineId(env: Cloudflare.Env): string {
  return env.CF_VERSION_METADATA?.id || "local";
}

const HEAD_COLUMNS = `t.id, t.season_id, t.stage, t.name, t.city, t.head_seq, t.rev,
  t.closure_status, t.dj_email, t.dj_code_expires_at, (t.dj_code_hash IS NOT NULL) AS has_dj_code,
  t.dj_locked_at, t.created_at, t.updated_at`;

/** Lit un tournoi (404 s'il n'existe pas), avec son état gardé si `withState`. */
export async function loadHead(
  db: D1Database,
  id: string,
  withState: boolean,
): Promise<TournamentHead> {
  const sql = withState
    ? `SELECT ${HEAD_COLUMNS}, s.seq AS state_seq, s.engine AS state_engine, s.state
       FROM tournaments t LEFT JOIN tournament_states s ON s.tournament_id = t.id
       WHERE t.id = ?1`
    : `SELECT ${HEAD_COLUMNS}, NULL AS state_seq, NULL AS state_engine, NULL AS state
       FROM tournaments t WHERE t.id = ?1`;
  const row = await db.prepare(sql).bind(id).first<TournamentHead>();
  if (!row) throw notFound("Tournoi introuvable.");
  return row;
}

/** Événements d'un journal, dans l'ordre, pour `after < seq <= upTo`. */
export async function loadEvents(
  db: D1Database,
  id: string,
  after: number,
  upTo: number,
): Promise<StoredEvent[]> {
  const { results } = await db
    .prepare(
      `SELECT seq, type, at, payload FROM tournament_events
       WHERE tournament_id = ?1 AND seq > ?2 AND seq <= ?3 ORDER BY seq`,
    )
    .bind(id, after, upTo)
    .all<StoredEvent>();
  return results;
}

const toEvent = (e: StoredEvent): TournamentEvent =>
  ({ type: e.type, at: e.at, payload: JSON.parse(e.payload) }) as TournamentEvent;

/** Événements fictifs qui résument un état de clôture, pour interroger `closureStatus`. */
function closureMarkers(status: ClosureStatus): TournamentEvent[] {
  const closed: TournamentEvent = { type: "tournament.closed", at: "", payload: {} };
  const reopened: TournamentEvent = { type: "tournament.reopened", at: "", payload: {} };
  if (status === "closed") return [closed];
  if (status === "reopened") return [closed, reopened];
  return [];
}

const isClosureEvent = (e: TournamentEvent) =>
  e.type === "tournament.closed" || e.type === "tournament.reopened";

const invalidJournal = (message: string, details?: Record<string, unknown>) =>
  new ApiError(422, "invalid_journal", message, details);

const CLOSED_MESSAGE =
  "Le tournoi est clôturé : plus aucune modification n'est possible tant que le responsable national ne l'a pas rouvert.";
const DJ_AFTER_CLOSURE_MESSAGE =
  "Le tournoi a été clôturé : seul le responsable national peut encore le modifier.";
const DJ_LOCKED_MESSAGE =
  "Le responsable national a clôturé l'étape : le tournoi reste consultable, sans modification.";

/** Contrôle de forme du corps d'une opération (400 ou 422). */
export function parseOperation(body: Record<string, unknown>): JournalOperation {
  const { baseSeq, baseRev, truncateTo, events, opId } = body;
  const isSeq = (v: unknown): v is number => typeof v === "number" && Number.isInteger(v) && v >= 0;
  if (!isSeq(baseSeq)) throw badRequest("« baseSeq » doit être un entier positif ou nul.");
  if (baseRev !== undefined && !isSeq(baseRev))
    throw badRequest("« baseRev » doit être un entier positif ou nul.");
  if (truncateTo !== undefined && (!isSeq(truncateTo) || truncateTo > baseSeq))
    throw badRequest("« truncateTo » doit être un entier compris entre 0 et « baseSeq ».");
  if (opId !== undefined && (typeof opId !== "string" || !OP_ID.test(opId)))
    throw badRequest("« opId » doit être un identifiant de 8 à 64 caractères.");
  if (!Array.isArray(events)) throw badRequest("« events » doit être une liste d'événements.");
  if (events.length > MAX_EVENTS_PER_OPERATION)
    throw new ApiError(
      413,
      "too_many_events",
      `Une opération ne peut pas dépasser ${MAX_EVENTS_PER_OPERATION} événements.`,
    );
  return {
    baseSeq,
    ...(baseRev !== undefined ? { baseRev } : {}),
    ...(truncateTo !== undefined ? { truncateTo } : {}),
    events: parseEvents(events),
    ...(typeof opId === "string" ? { opId } : {}),
  };
}

/** Contrôle de forme d'une liste d'événements (422 au premier événement mal formé). */
export function parseEvents(values: unknown[]): TournamentEvent[] {
  return values.map((value, index) => {
    const problem = eventProblem(value);
    if (problem) throw invalidJournal(`Événement n° ${index + 1} refusé : ${problem}.`, { index });
    const { type, at, payload } = value as TournamentEvent;
    // Seuls les trois champs du contrat sont gardés.
    return { type, at, payload } as TournamentEvent;
  });
}

/**
 * Droits d'écriture, événement par événement, à partir de l'état de clôture du journal conservé.
 * Renvoie l'état de clôture du journal résultant.
 */
function checkRights(role: Role, status: ClosureStatus, events: TournamentEvent[]): ClosureStatus {
  const markers = closureMarkers(status);
  let current = status;
  for (const event of events) {
    if (role === "dj") {
      if (current !== "open") throw forbidden(DJ_AFTER_CLOSURE_MESSAGE, "tournament_closed");
      if (event.type === "tournament.reopened")
        throw forbidden("Seul le responsable national peut rouvrir un tournoi.");
    } else if (current === "closed" && event.type !== "tournament.reopened") {
      throw forbidden(CLOSED_MESSAGE, "tournament_closed");
    }
    if (isClosureEvent(event)) {
      markers.push(event);
      current = closureStatus(markers);
    }
  }
  return current;
}

/** Applique des événements à un état ; 422 si le moteur du domaine lève une erreur. */
function reduceAll(state: TournamentState, events: TournamentEvent[]): TournamentState {
  let next = state;
  for (const [index, event] of events.entries()) {
    try {
      next = reduce(next, event);
    } catch {
      throw invalidJournal(
        `Le journal ne se rejoue pas : l'événement n° ${index + 1} est refusé par le moteur de règles.`,
        { index },
      );
    }
  }
  return next;
}

/** Rejeu complet d'événements stockés (ceux-ci ont déjà été acceptés par le serveur). */
function replayStored(stored: StoredEvent[]): {
  state: TournamentState;
  events: TournamentEvent[];
} {
  try {
    const events = stored.map(toEvent);
    return { state: events.reduce(reduce, initialState()), events };
  } catch {
    throw invalidJournal(
      "Le journal enregistré ne se rejoue plus avec le moteur de règles en service.",
    );
  }
}

/** L'état gardé est-il celui de la tête du journal, calculé par le moteur en service ? */
function freshState(head: TournamentHead, engine: string): TournamentState | null {
  if (head.state === null || head.state_seq !== head.head_seq || head.state_engine !== engine)
    return null;
  try {
    return JSON.parse(head.state) as TournamentState;
  } catch {
    return null;
  }
}

/**
 * État du tournoi à la tête du journal : l'état gardé s'il est à jour, sinon un rejeu complet
 * (l'état gardé est alors rafraîchi, sans effet si une opération est passée entre-temps).
 */
export async function currentState(
  env: Cloudflare.Env,
  head: TournamentHead,
): Promise<TournamentState> {
  const engine = engineId(env);
  const kept = freshState(head, engine);
  if (kept) return kept;
  const { state } = replayStored(await loadEvents(env.DB, head.id, 0, head.head_seq));
  await env.DB.prepare(
    `INSERT INTO tournament_states (tournament_id, seq, engine, state)
     SELECT ?1, ?3, ?4, ?5 WHERE (SELECT rev FROM tournaments WHERE id = ?1) = ?2
     ON CONFLICT (tournament_id) DO UPDATE SET
       seq = excluded.seq, engine = excluded.engine, state = excluded.state`,
  )
    .bind(head.id, head.rev, head.head_seq, engine, JSON.stringify(state))
    .run();
  return state;
}

/** Instructions SQL d'ajout d'événements (une seule requête, quel que soit leur nombre). */
function insertEvents(
  db: D1Database,
  tournamentId: string,
  rev: number,
  firstSeq: number,
  events: TournamentEvent[],
  authorId: string,
): D1PreparedStatement {
  // La charge utile voyage comme un texte JSON dans le tableau : elle est stockée telle quelle.
  const rows = events.map((e) => ({ type: e.type, at: e.at, payload: JSON.stringify(e.payload) }));
  return db
    .prepare(
      `INSERT INTO tournament_events (tournament_id, seq, type, payload, at, author_id)
       SELECT ?1, ?3 + j.key, json_extract(j.value, '$.type'), json_extract(j.value, '$.payload'),
              json_extract(j.value, '$.at'), ?5
       FROM json_each(?4) AS j
       WHERE (SELECT rev FROM tournaments WHERE id = ?1) = ?2`,
    )
    .bind(tournamentId, rev, firstSeq, JSON.stringify(rows), authorId);
}

function upsertState(
  db: D1Database,
  tournamentId: string,
  rev: number,
  seq: number,
  engine: string,
  state: TournamentState,
): D1PreparedStatement {
  return db
    .prepare(
      `INSERT INTO tournament_states (tournament_id, seq, engine, state)
       SELECT ?1, ?3, ?4, ?5 WHERE (SELECT rev FROM tournaments WHERE id = ?1) = ?2
       ON CONFLICT (tournament_id) DO UPDATE SET
         seq = excluded.seq, engine = excluded.engine, state = excluded.state`,
    )
    .bind(tournamentId, rev, seq, engine, JSON.stringify(state));
}

/** Applique une opération au journal d'un tournoi. */
export async function applyOperation(
  env: Cloudflare.Env,
  session: Session,
  tournamentId: string,
  op: JournalOperation,
): Promise<OperationResult> {
  const db = env.DB;
  const role = session.user.role;
  const head = await loadHead(db, tournamentId, true);
  const conflict = (current: { head_seq: number; rev: number }) =>
    new ApiError(
      409,
      "journal_conflict",
      "Le journal a changé depuis votre dernière lecture : rechargez-le avant de réessayer.",
      { headSeq: current.head_seq, rev: current.rev },
    );
  if (op.baseSeq !== head.head_seq || (op.baseRev !== undefined && op.baseRev !== head.rev))
    throw conflict(head);

  const keepSeq = op.truncateTo ?? op.baseSeq;
  const removed = op.baseSeq - keepSeq;
  if (removed === 0 && op.events.length === 0)
    throw badRequest("L'opération ne retire ni n'ajoute aucun événement.");

  // Droits d'après l'état de clôture du journal tel qu'il est en base.
  if (role === "dj" && head.closure_status !== "open")
    throw forbidden(DJ_AFTER_CLOSURE_MESSAGE, "tournament_closed");
  if (role === "dj" && head.dj_locked_at) throw forbidden(DJ_LOCKED_MESSAGE, "tournament_closed");
  if (head.closure_status === "closed" && removed > 0)
    throw forbidden(CLOSED_MESSAGE, "tournament_closed");

  // État et clôture du journal conservé : l'état gardé pour un ajout, un rejeu complet sinon.
  const engine = engineId(env);
  const kept = removed === 0 ? freshState(head, engine) : null;
  let state: TournamentState;
  let keptStatus: ClosureStatus;
  if (kept) {
    state = kept;
    keptStatus = head.closure_status;
  } else {
    const replayed = replayStored(await loadEvents(db, tournamentId, 0, keepSeq));
    state = replayed.state;
    keptStatus = closureStatus(replayed.events);
  }

  const first = keepSeq === 0 ? op.events[0] : undefined;
  if (keepSeq === 0 && first?.type !== "tournament.created")
    throw invalidJournal("Un journal commence toujours par la création du tournoi.");

  const status = checkRights(role, keptStatus, op.events);
  state = reduceAll(state, op.events);

  const headSeq = keepSeq + op.events.length;
  const now = new Date().toISOString();
  const guard = "(SELECT rev FROM tournaments WHERE id = ?1) = ?2";
  const statements: D1PreparedStatement[] = [
    // Trace de l'opération ; les événements retirés y sont recopiés avant d'être supprimés.
    db
      .prepare(
        `INSERT INTO journal_ops (tournament_id, user_id, role, at, base_seq, truncate_to, added,
                                  removed, removed_events, head_seq, rev, op_id)
         SELECT ?1, ?3, ?4, ?5, ?6, ?7, ?8, ?9,
           (SELECT CASE WHEN count(*) = 0 OR sum(length(payload)) > 1500000 THEN NULL
                   ELSE json_group_array(json_object('seq', seq, 'type', type, 'at', at,
                                                     'payload', json(payload))) END
            FROM (SELECT seq, type, at, payload FROM tournament_events
                  WHERE tournament_id = ?1 AND seq > ?10 ORDER BY seq)),
           ?11, ?2 + 1, ?12
         WHERE ${guard}`,
      )
      .bind(
        tournamentId,
        head.rev,
        session.user.id,
        role,
        now,
        op.baseSeq,
        // Seule une vraie annulation est tracée comme telle : c'est elle que la lecture signale.
        removed > 0 ? keepSeq : null,
        op.events.length,
        removed,
        keepSeq,
        headSeq,
        op.opId ?? null,
      ),
  ];
  if (removed > 0)
    statements.push(
      db
        .prepare(`DELETE FROM tournament_events WHERE tournament_id = ?1 AND seq > ?3 AND ${guard}`)
        .bind(tournamentId, head.rev, keepSeq),
    );
  if (op.events.length > 0)
    statements.push(
      insertEvents(db, tournamentId, head.rev, keepSeq + 1, op.events, session.user.id),
    );
  statements.push(upsertState(db, tournamentId, head.rev, headSeq, engine, state));
  // En dernier : c'est cette mise à jour qui fait avancer la révision.
  statements.push(
    db
      .prepare(
        `UPDATE tournaments SET head_seq = ?3, rev = rev + 1, closure_status = ?4, updated_at = ?5
         WHERE id = ?1 AND rev = ?2`,
      )
      .bind(tournamentId, head.rev, headSeq, status, now),
  );
  const results = await db.batch(statements);
  if (results[results.length - 1]?.meta.changes !== 1)
    throw conflict(await loadHead(db, tournamentId, false));
  return {
    headSeq,
    rev: head.rev + 1,
    closureStatus: status,
    added: op.events.length,
    removed,
  };
}

export interface NewTournament {
  id: string;
  seasonId: string;
  stage: number;
  name: string;
  city: string;
  events: TournamentEvent[];
  djUserId: string;
  djEmail: string;
  djName: string;
  djCode: { hash: string; salt: string; iterations: number };
  djCodeExpiresAt: string;
}

const alreadyExists = () =>
  new ApiError(409, "tournament_exists", "Un tournoi porte déjà cet identifiant.");

/** Crée un tournoi avec son journal initial et l'accès de son directeur de jeu. */
export async function createTournament(
  env: Cloudflare.Env,
  session: Session,
  input: NewTournament,
): Promise<OperationResult> {
  const db = env.DB;
  if (input.events[0]?.type !== "tournament.created")
    throw invalidJournal("Un journal commence toujours par la création du tournoi.");
  const state = reduceAll(initialState(), input.events);
  const status = closureStatus(input.events);
  const exists = await db
    .prepare("SELECT 1 AS found FROM tournaments WHERE id = ?1")
    .bind(input.id)
    .first();
  if (exists) throw alreadyExists();
  const now = new Date().toISOString();
  const headSeq = input.events.length;
  const statements = [
    // Le directeur de jeu a un compte sans mot de passe : il se connecte avec le code du tournoi.
    db
      .prepare(
        `INSERT INTO users (id, role, login, display_name, created_at, updated_at)
         VALUES (?1, 'dj', ?2, ?3, ?4, ?4)
         ON CONFLICT (role, login) DO UPDATE SET
           display_name = excluded.display_name, updated_at = excluded.updated_at`,
      )
      .bind(input.djUserId, input.djEmail, input.djName, now),
    db
      .prepare(
        `INSERT INTO tournaments (id, season_id, stage, name, city, dj_email, dj_code_hash,
                                  dj_code_salt, dj_code_iterations, dj_code_expires_at, head_seq,
                                  rev, closure_status, created_at, created_by, updated_at)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, 1, ?12, ?13, ?14, ?13)`,
      )
      .bind(
        input.id,
        input.seasonId,
        input.stage,
        input.name,
        input.city,
        input.djEmail,
        input.djCode.hash,
        input.djCode.salt,
        input.djCode.iterations,
        input.djCodeExpiresAt,
        headSeq,
        status,
        now,
        session.user.id,
      ),
    insertEvents(db, input.id, 1, 1, input.events, session.user.id),
    upsertState(db, input.id, 1, headSeq, engineId(env), state),
    db
      .prepare(
        `INSERT INTO journal_ops (tournament_id, user_id, role, at, base_seq, truncate_to, added,
                                  removed, removed_events, head_seq, rev)
         VALUES (?1, ?2, ?3, ?4, 0, NULL, ?5, 0, NULL, ?5, 1)`,
      )
      .bind(input.id, session.user.id, session.user.role, now, headSeq),
  ];
  try {
    await db.batch(statements);
  } catch (error) {
    // Deux créations simultanées du même identifiant : la seconde échoue sur la clé primaire.
    if (String(error).includes("tournaments.id")) throw alreadyExists();
    throw error;
  }
  return { headSeq, rev: 1, closureStatus: status, added: headSeq, removed: 0 };
}
