/**
 * Synchronisation du journal d'un tournoi avec le serveur, hors React.
 *
 * - Chaque changement local (ajout, annulation = troncature, « Rétablir » = ajout) devient une
 *   opération `{ baseSeq, baseRev, truncateTo?, events }` placée dans une FILE PERSISTÉE
 *   (IndexedDB) et envoyée dans l'ordre à `POST /api/tournaments/:id/journal`.
 * - HORS LIGNE, la file grossit ; tout part au retour du réseau (événement `online`, nouvelles
 *   tentatives espacées). L'enregistrement contient le journal connu du serveur et la file : à la
 *   réouverture de l'onglet, le journal affiché est reconstruit (serveur + file), rien n'est perdu.
 * - CONFLIT (409, un autre appareil a écrit) : le journal du serveur est rechargé puis la règle de
 *   `rebase.ts` s'applique — saisies rejouées par-dessus si elles s'appliquent encore proprement,
 *   sinon version du serveur gardée et saisies locales mises de côté (`parked`), jamais supprimées
 *   en silence.
 * - LECTURE des changements des autres : `GET …/journal?after=seq&rev=rev` toutes les 5 secondes
 *   onglet visible, suspendue onglet masqué, immédiate au retour. Le serveur signale une
 *   annulation faite ailleurs (`reset`) en renvoyant le journal depuis le point de coupe.
 * - 401 / 403 : l'envoi s'arrête, le message du serveur est affiché, les saisies en attente
 *   restent dans la file.
 *
 * Le moteur ne connaît ni React ni `fetch` : le transport, le stockage et l'horloge sont fournis
 * (faux serveur et stockage en mémoire dans les tests).
 */
import type { ClosureStatus, TournamentEvent } from "@pilot5q/domain";

import type { KeyValueStore } from "@/auth/local";
import { ApiError } from "@/server/api";

import {
  applyOp,
  applyQueue,
  commonPrefix,
  countEntries,
  diffOp,
  pendingEntries,
  queueFits,
  rebase,
  type PendingOp,
} from "./rebase";

/** Intervalle de lecture des changements des autres appareils, onglet visible. */
export const POLL_MS = 5000;
/** Attentes successives avant une nouvelle tentative d'envoi (la dernière se répète). */
export const RETRY_MS = [1000, 2000, 5000, 10_000, 30_000];
/** Durée d'affichage d'une information passagère (« Conflit résolu »). */
export const NOTICE_MS = 12_000;

/** Page du journal renvoyée par le serveur. */
export interface JournalPage {
  headSeq: number;
  rev: number;
  closureStatus: ClosureStatus;
  djLockedAt: string | null;
  /** Séquence à partir de laquelle `events` remplace ce que l'appareil connaît. */
  after: number;
  /** Vrai si `after` est en deçà de ce qui était demandé (annulation faite ailleurs). */
  reset: boolean;
  /** Identifiants des opérations passées depuis la révision connue de l'appareil. */
  ops?: string[];
  events: TournamentEvent[];
}

export interface JournalWrite {
  baseSeq: number;
  baseRev: number;
  truncateTo?: number;
  events: TournamentEvent[];
  opId: string;
}

export interface JournalWriteResult {
  headSeq: number;
  rev: number;
  closureStatus: ClosureStatus;
}

/** Accès au serveur. Les refus sont des `ApiError`, toute autre erreur vaut « injoignable ». */
export interface JournalTransport {
  read(tournamentId: string, after: number, rev: number | null): Promise<JournalPage>;
  write(tournamentId: string, op: JournalWrite): Promise<JournalWriteResult>;
}

/** Saisies locales mises de côté après un conflit qui n'a pas pu être résolu. */
export interface ParkedBatch {
  id: string;
  at: string;
  reason: string;
  events: TournamentEvent[];
  /** Nombre d'événements du serveur que ces saisies annulaient (0 : aucun). */
  undone: number;
}

/** Ce qui est enregistré sur l'appareil pour un tournoi (une seule écriture, donc cohérent). */
export interface SyncRecord {
  v: 1;
  tournamentId: string;
  /** Journal du serveur tel que cet appareil le connaît, et sa révision. */
  server: TournamentEvent[];
  serverRev: number;
  closureStatus: ClosureStatus;
  djLockedAt: string | null;
  /** Opérations en attente d'envoi, dans l'ordre. */
  queue: PendingOp[];
  parked: ParkedBatch[];
}

export type SyncState = "synced" | "sending" | "offline" | "error" | "blocked";

export interface SyncNotice {
  kind: "rebased" | "parked" | "remote-undo";
  message: string;
  at: number;
}

export interface SyncBlock {
  /** `auth` : session absente ou expirée (401). `refused` : le serveur refuse (403, 404). */
  kind: "auth" | "refused";
  code: string;
  message: string;
}

/** État de la synchronisation, pour l'indicateur de la barre du haut. */
export interface SyncSnapshot {
  state: SyncState;
  /** Saisies en attente d'envoi (le score d'un match compte pour une, une annulation aussi). */
  pending: number;
  parked: ParkedBatch[];
  /** Saisies mises de côté, toutes mises de côté confondues. */
  parkedCount: number;
  block: SyncBlock | null;
  notice: SyncNotice | null;
  /** Dernière erreur du serveur ou du réseau, tant qu'elle dure. */
  error: string | null;
  lastSyncAt: number | null;
  closureStatus: ClosureStatus;
  djLockedAt: string | null;
}

/** Ce que le moteur demande à son environnement (navigateur, ou faux dans les tests). */
export interface SyncEnv {
  isOnline(): boolean;
  isVisible(): boolean;
  /** S'abonne au retour du réseau / de l'onglet au premier plan ; rend la désinscription. */
  onOnline(listener: () => void): () => void;
  onVisible(listener: () => void): () => void;
  setTimeout(fn: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
  now(): number;
  newId(): string;
}

export function browserEnv(): SyncEnv {
  const listen = (target: EventTarget, type: string, listener: () => void) => {
    target.addEventListener(type, listener);
    return () => target.removeEventListener(type, listener);
  };
  return {
    isOnline: () => typeof navigator === "undefined" || navigator.onLine !== false,
    isVisible: () => typeof document === "undefined" || document.visibilityState !== "hidden",
    onOnline: (listener) => listen(window, "online", listener),
    onVisible: (listener) =>
      listen(document, "visibilitychange", () => {
        if (document.visibilityState !== "hidden") listener();
      }),
    setTimeout: (fn, ms) => window.setTimeout(fn, ms),
    clearTimeout: (handle) => window.clearTimeout(handle as number),
    now: () => Date.now(),
    newId: () =>
      typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
        ? crypto.randomUUID()
        : `op-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 12)}`,
  };
}

export interface SyncOptions {
  tournamentId: string;
  transport: JournalTransport;
  storage: KeyValueStore;
  /** Clé de l'enregistrement dans `storage`. */
  key: string;
  env?: SyncEnv;
  /** Le journal affiché a changé du fait du serveur (autre appareil, conflit résolu). */
  onJournal?: (events: TournamentEvent[], cause: "remote" | SyncNotice["kind"]) => void;
  onChange?: (snapshot: SyncSnapshot) => void;
}

export function freshRecord(
  tournamentId: string,
  events: TournamentEvent[],
  head: { rev: number; closureStatus?: ClosureStatus; djLockedAt?: string | null },
): SyncRecord {
  return {
    v: 1,
    tournamentId,
    server: events,
    serverRev: head.rev,
    closureStatus: head.closureStatus ?? "open",
    djLockedAt: head.djLockedAt ?? null,
    queue: [],
    parked: [],
  };
}

/** Lit l'enregistrement d'un tournoi (null : inconnu de cet appareil). */
export async function loadRecord(storage: KeyValueStore, key: string): Promise<SyncRecord | null> {
  try {
    const rec = await storage.get<SyncRecord>(key);
    return rec && rec.v === 1 && Array.isArray(rec.server) && Array.isArray(rec.queue) ? rec : null;
  } catch {
    return null;
  }
}

type PushResult = "continue" | "stop" | "blocked";

export class JournalSync {
  private readonly env: SyncEnv;
  private readonly rec: SyncRecord;
  private local: TournamentEvent[];
  private running: Promise<void> | null = null;
  private again = false;
  private wantPull = true;
  /** Relire tout le journal (l'appareil et le serveur ne s'accordent plus sur ce qui est connu). */
  private resync = false;
  private stopped = false;
  private started = false;
  private transportState: "idle" | "sending" | "offline" | "error" = "idle";
  private error: string | null = null;
  private block: (SyncBlock & { closure: ClosureStatus; lock: string | null }) | null = null;
  private notice: SyncNotice | null = null;
  private lastSyncAt: number | null = null;
  private conflicts = 0;
  private retries = 0;
  private retryTimer: unknown = null;
  private pollTimer: unknown = null;
  private noticeTimer: unknown = null;
  private unsubscribe: (() => void)[] = [];
  private dirty = false;
  private writing: Promise<void> | null = null;

  constructor(
    private readonly opts: SyncOptions,
    record: SyncRecord,
  ) {
    this.env = opts.env ?? browserEnv();
    this.rec = record;
    if (!queueFits(record.server.length, record.queue)) {
      // Enregistrement incohérent (ne devrait pas arriver) : rien n'est jeté, tout est mis de côté.
      const events = record.queue.flatMap((op) => op.events);
      if (events.length > 0)
        record.parked.push({
          id: this.env.newId(),
          at: new Date(this.env.now()).toISOString(),
          reason:
            "La file d'envoi de cet appareil était illisible : ces saisies ont été mises de côté.",
          events,
          undone: 0,
        });
      record.queue = [];
    }
    this.local = applyQueue(record.server, record.queue);
  }

  /** Journal à afficher : celui du serveur, plus les saisies locales en attente. */
  events(): TournamentEvent[] {
    return this.local;
  }

  snapshot(): SyncSnapshot {
    const pending = pendingEntries(this.rec.queue);
    const state: SyncState = this.block
      ? "blocked"
      : this.transportState === "offline" || this.transportState === "error"
        ? this.transportState
        : pending > 0 || this.transportState === "sending"
          ? "sending"
          : "synced";
    return {
      state,
      pending,
      parked: this.rec.parked,
      parkedCount: this.rec.parked.reduce(
        (n, b) => n + countEntries(b.events) + (b.undone > 0 ? 1 : 0),
        0,
      ),
      block: this.block
        ? { kind: this.block.kind, code: this.block.code, message: this.block.message }
        : null,
      notice: this.notice,
      error: this.error,
      lastSyncAt: this.lastSyncAt,
      closureStatus: this.rec.closureStatus,
      djLockedAt: this.rec.djLockedAt,
    };
  }

  /** Démarre l'envoi, la lecture régulière et l'écoute du réseau. */
  start(): void {
    if (this.started || this.stopped) return;
    this.started = true;
    this.unsubscribe.push(
      this.env.onOnline(() => {
        this.retries = 0;
        this.wantPull = true;
        void this.syncNow();
      }),
      this.env.onVisible(() => {
        // Retour au premier plan : lecture immédiate, puis reprise du rythme régulier.
        this.wantPull = true;
        void this.syncNow();
        this.schedulePoll();
      }),
    );
    this.schedulePoll();
    void this.syncNow();
  }

  /** Arrête tout ; l'enregistrement reste sur l'appareil. */
  stop(): void {
    this.stopped = true;
    for (const off of this.unsubscribe) off();
    this.unsubscribe = [];
    for (const timer of [this.retryTimer, this.pollTimer, this.noticeTimer])
      if (timer !== null) this.env.clearTimeout(timer);
    this.retryTimer = this.pollTimer = this.noticeTimer = null;
  }

  /** Fin des écritures en cours sur l'appareil (pour les tests et la fermeture). */
  async saved(): Promise<void> {
    while (this.writing) await this.writing;
  }

  /** Fin du cycle en cours et des écritures (pour les tests). */
  async settled(): Promise<void> {
    while (this.running) await this.running;
    await this.saved();
  }

  /**
   * Le journal local vient de changer (saisie, annulation, « Rétablir ») : l'écart avec le journal
   * précédent devient une opération en file, enregistrée puis envoyée.
   */
  localChanged(next: TournamentEvent[]): void {
    const op = diffOp(this.local, next);
    this.local = next;
    if (!op) return;
    this.rec.queue.push({
      id: this.env.newId(),
      ...op,
      at: new Date(this.env.now()).toISOString(),
    });
    this.persist();
    this.emit();
    if (this.started) void this.syncNow();
  }

  /** Nouvelle tentative demandée par l'utilisateur, ou après une reconnexion. */
  resume(): Promise<void> {
    this.block = null;
    this.retries = 0;
    this.wantPull = true;
    this.emit();
    return this.syncNow();
  }

  /** Lecture immédiate des changements des autres appareils. */
  refresh(): Promise<void> {
    this.wantPull = true;
    return this.syncNow();
  }

  /**
   * Renonce à envoyer les saisies en attente (envoi refusé par le serveur) : elles sont mises de
   * côté et l'écran revient à la version du serveur.
   */
  parkPending(reason: string): void {
    if (this.rec.queue.length === 0) return;
    this.park(this.rec.server, reason);
    this.rec.queue = [];
    this.setLocal(this.rec.server, "parked");
    this.persist();
    this.emit();
  }

  /** Écarte définitivement une mise de côté (décision explicite de l'utilisateur). */
  dismissParked(id: string): void {
    const kept = this.rec.parked.filter((b) => b.id !== id);
    if (kept.length === this.rec.parked.length) return;
    this.rec.parked = kept;
    this.persist();
    this.emit();
  }

  /**
   * Un cycle : envoi de la file dans l'ordre, puis lecture si elle est due. Un seul cycle à la
   * fois ; une demande arrivée pendant un cycle en déclenche un autre à sa suite.
   */
  syncNow(): Promise<void> {
    if (this.stopped) return Promise.resolve();
    if (this.running) {
      this.again = true;
      return this.running;
    }
    this.running = (async () => {
      try {
        do {
          this.again = false;
          await this.cycle();
        } while (this.again && !this.stopped);
      } finally {
        this.running = null;
      }
    })();
    return this.running;
  }

  /* ---------- Cycle ---------- */

  private async cycle(): Promise<void> {
    if (!this.env.isOnline()) {
      this.transportState = "offline";
      this.emit();
      return;
    }
    if (this.block?.kind === "auth") return;
    while (this.rec.queue.length > 0 && !this.block && !this.stopped) {
      const result = await this.pushHead();
      if (result === "stop") return;
      if (result === "blocked") break;
    }
    if (this.stopped) return;
    if (this.wantPull || this.block) {
      this.wantPull = false;
      await this.pull();
    }
  }

  private async pushHead(): Promise<PushResult> {
    const op = this.rec.queue[0]!;
    this.transportState = "sending";
    this.emit();
    try {
      const result = await this.opts.transport.write(this.opts.tournamentId, {
        baseSeq: op.baseSeq,
        baseRev: this.rec.serverRev,
        ...(op.truncateTo !== undefined ? { truncateTo: op.truncateTo } : {}),
        events: op.events,
        opId: op.id,
      });
      this.rec.server = applyOp(this.rec.server, op);
      this.rec.serverRev = result.rev;
      this.rec.closureStatus = result.closureStatus;
      this.rec.queue.shift();
      // Le serveur n'a pas la longueur attendue : tout sera relu à la prochaine lecture.
      if (result.headSeq !== this.rec.server.length) {
        this.resync = true;
        this.wantPull = true;
      }
      this.succeeded();
      return "continue";
    } catch (error) {
      if (!(error instanceof ApiError)) return this.unreachable(null);
      if (error.status === 409) {
        // Un autre appareil a écrit : recharger, puis appliquer la règle de conflit.
        this.conflicts++;
        const reason =
          this.conflicts > 3
            ? "Le serveur a refusé ces saisies à plusieurs reprises : elles ont été mises de côté."
            : null;
        return (await this.pull(reason)) ? "continue" : "stop";
      }
      if (error.status === 401 || error.status === 403 || error.status === 404) {
        this.blocked(error);
        return "blocked";
      }
      if (error.status === 429 || error.status >= 500) return this.unreachable(error.message);
      // 400, 413, 422 : cette opération ne passera jamais. Version du serveur, saisies de côté.
      const done = await this.pull(`Le serveur a refusé ces saisies : ${error.message}`);
      return done ? "continue" : "stop";
    }
  }

  /**
   * Lit le journal du serveur depuis ce que l'appareil connaît et l'intègre. `forcePark` : les
   * saisies en attente sont mises de côté quoi qu'il arrive (opération refusée par le serveur).
   */
  private async pull(forcePark: string | null = null): Promise<boolean> {
    try {
      const page = await this.opts.transport.read(
        this.opts.tournamentId,
        this.resync ? 0 : this.rec.server.length,
        this.resync ? null : this.rec.serverRev,
      );
      if (this.stopped) return false;
      this.integrate(page, forcePark);
      return true;
    } catch (error) {
      if (!(error instanceof ApiError)) {
        this.unreachable(null);
      } else if (error.status === 401 || error.status === 403 || error.status === 404) {
        this.blocked(error);
      } else {
        this.unreachable(error.message);
      }
      return false;
    }
  }

  /** Intègre une page du journal du serveur : c'est ici que s'applique la règle de conflit. */
  private integrate(page: JournalPage, forcePark: string | null): void {
    const known = this.rec.server;
    const start = page.after;
    const server =
      start === known.length && page.events.length === 0
        ? known
        : [...known.slice(0, start), ...page.events];
    if (start > known.length || server.length !== page.headSeq) {
      // La page ne se raccorde pas à ce que l'appareil connaît : tout relire.
      if (this.resync)
        throw new ApiError(500, "inconsistent_journal", "Journal du serveur illisible.");
      this.resync = true;
      this.again = true;
      this.wantPull = true;
      return;
    }
    this.resync = false;
    const remoteUndo = start < known.length;
    const remoteChange = remoteUndo || page.events.length > 0;

    // Opérations de la file déjà passées (réponse perdue en route) : le serveur les nomme.
    const passed = new Set(page.ops ?? []);
    let mine = known;
    while (this.rec.queue.length > 0 && passed.has(this.rec.queue[0]!.id))
      mine = applyOp(mine, this.rec.queue.shift()!);

    let cause: "remote" | SyncNotice["kind"] = remoteUndo ? "remote-undo" : "remote";
    let next = server;
    if (this.rec.queue.length > 0) {
      const outcome = forcePark
        ? { kind: "parked" as const, reason: forcePark }
        : rebase(mine, this.local, server);
      if (outcome.kind === "unchanged") {
        next = this.local;
      } else if (outcome.kind === "rebased") {
        const shift = server.length - mine.length;
        this.rec.queue = this.rec.queue.every((op) => op.truncateTo === undefined)
          ? this.rec.queue.map((op) => ({ ...op, baseSeq: op.baseSeq + shift }))
          : [
              {
                id: this.env.newId(),
                baseSeq: server.length,
                events: outcome.events,
                at: new Date(this.env.now()).toISOString(),
              },
            ];
        next = outcome.local;
        cause = "rebased";
        this.setNotice(
          "rebased",
          "Conflit résolu : vos saisies ont été ajoutées à celles d'un autre appareil.",
        );
      } else {
        this.park(mine, outcome.reason);
        this.rec.queue = [];
        cause = "parked";
      }
    } else if (remoteUndo && commonPrefix(server, this.local) < this.local.length) {
      this.setNotice(
        "remote-undo",
        "Une annulation a été faite sur un autre appareil : le tournoi a été mis à jour.",
      );
    }

    this.rec.server = server;
    this.rec.serverRev = page.rev;
    this.rec.closureStatus = page.closureStatus;
    this.rec.djLockedAt = page.djLockedAt;
    // Le refus venait de l'état du tournoi (clôture) et cet état a changé : nouvel essai.
    if (
      this.block?.kind === "refused" &&
      (this.block.closure !== page.closureStatus || this.block.lock !== page.djLockedAt)
    ) {
      this.block = null;
      this.again = this.rec.queue.length > 0;
    }
    if (remoteChange || cause !== "remote" || next !== this.local) this.setLocal(next, cause);
    this.succeeded();
  }

  /** Met de côté les saisies locales qui ne sont pas dans `known`. */
  private park(known: TournamentEvent[], reason: string): void {
    const kept = commonPrefix(known, this.local);
    const events = this.local.slice(kept);
    const undone = known.length - kept;
    if (events.length === 0 && undone === 0) return;
    this.rec.parked.push({
      id: this.env.newId(),
      at: new Date(this.env.now()).toISOString(),
      reason,
      events,
      undone,
    });
    this.setNotice("parked", reason);
  }

  private setLocal(next: TournamentEvent[], cause: "remote" | SyncNotice["kind"]): void {
    const changed =
      next !== this.local &&
      (next.length !== this.local.length || commonPrefix(next, this.local) !== next.length);
    this.local = next;
    if (changed) this.opts.onJournal?.(next, cause);
  }

  private setNotice(kind: SyncNotice["kind"], message: string): void {
    this.notice = { kind, message, at: this.env.now() };
    if (this.noticeTimer !== null) this.env.clearTimeout(this.noticeTimer);
    this.noticeTimer = this.env.setTimeout(() => {
      this.noticeTimer = null;
      this.notice = null;
      this.emit();
    }, NOTICE_MS);
  }

  private succeeded(): void {
    this.transportState = "idle";
    this.error = null;
    this.retries = 0;
    if (this.rec.queue.length === 0) this.conflicts = 0;
    this.lastSyncAt = this.env.now();
    if (this.retryTimer !== null) {
      this.env.clearTimeout(this.retryTimer);
      this.retryTimer = null;
    }
    this.persist();
    this.emit();
  }

  private blocked(error: ApiError): void {
    this.block = {
      kind: error.status === 401 ? "auth" : "refused",
      code: error.code,
      message: error.message,
      closure: this.rec.closureStatus,
      lock: this.rec.djLockedAt,
    };
    this.transportState = "idle";
    this.emit();
  }

  /** Serveur injoignable (ou en erreur passagère) : nouvelle tentative plus tard. */
  private unreachable(message: string | null): PushResult {
    this.transportState = message ? "error" : "offline";
    this.error = message;
    this.emit();
    if (this.started && !this.stopped && this.retryTimer === null) {
      const delay = RETRY_MS[Math.min(this.retries, RETRY_MS.length - 1)]!;
      this.retries++;
      this.retryTimer = this.env.setTimeout(() => {
        this.retryTimer = null;
        this.wantPull = true;
        void this.syncNow();
      }, delay);
    }
    return "stop";
  }

  private schedulePoll(): void {
    if (this.pollTimer !== null) this.env.clearTimeout(this.pollTimer);
    this.pollTimer = this.env.setTimeout(() => {
      this.pollTimer = null;
      if (this.stopped) return;
      // Onglet masqué : lecture suspendue ; elle reprend au retour (`onVisible`).
      if (this.env.isVisible()) {
        this.wantPull = true;
        void this.syncNow();
        this.schedulePoll();
      }
    }, POLL_MS);
  }

  private emit(): void {
    this.opts.onChange?.(this.snapshot());
  }

  /** Enregistre l'état sur l'appareil ; des demandes rapprochées ne font qu'une écriture. */
  private persist(): void {
    this.dirty = true;
    if (this.writing) return;
    this.writing = (async () => {
      while (this.dirty) {
        this.dirty = false;
        try {
          await this.opts.storage.set(this.opts.key, this.rec);
        } catch {
          /* stockage indisponible (navigation privée) : l'état reste en mémoire */
        }
      }
      this.writing = null;
    })();
  }
}
