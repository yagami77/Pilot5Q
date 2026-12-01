/**
 * Faux serveur de journal pour les tests de la synchronisation : même contrat que
 * `/api/tournaments/:id/journal` (tête, révision, conflit 409, point de coupe signalé à la
 * lecture, identifiants d'opération), en mémoire, avec de quoi simuler les pannes.
 */
import type { ClosureStatus, TournamentEvent } from "@pilot5q/domain";
import { closureStatus } from "@pilot5q/domain";

import type { KeyValueStore } from "@/auth/local";
import { ApiError, NetworkError } from "@/server/api";

import type {
  JournalPage,
  JournalTransport,
  JournalWrite,
  JournalWriteResult,
  SyncEnv,
} from "./journalSync";

interface LoggedOp {
  rev: number;
  /** Séquence gardée par une annulation (null : simple ajout). */
  truncateTo: number | null;
  opId: string | null;
}

export class FakeJournalServer implements JournalTransport {
  events: TournamentEvent[];
  rev = 1;
  djLockedAt: string | null = null;
  /** Injoignable : toute requête échoue comme une coupure de réseau. */
  down = false;
  /** Refus opposé à toute requête (401, 403…). */
  refusal: ApiError | null = null;
  /** Refus opposé aux seules écritures (403 après clôture, 422…). */
  writeRefusal: ApiError | null = null;
  /** La prochaine écriture est appliquée, mais sa réponse se perd en route. */
  loseNextResponse = false;
  /** Appelé au début de chaque écriture (pour glisser un événement concurrent). */
  beforeWrite: (() => void) | null = null;
  readonly log: LoggedOp[] = [{ rev: 1, truncateTo: null, opId: null }];
  readonly writes: JournalWrite[] = [];
  reads = 0;

  constructor(events: TournamentEvent[]) {
    this.events = [...events];
  }

  get status(): ClosureStatus {
    return closureStatus(this.events);
  }

  /** Écriture faite par un autre appareil. */
  remote(op: { truncateTo?: number; events?: TournamentEvent[] }): void {
    const kept = op.truncateTo ?? this.events.length;
    const removed = this.events.length - kept;
    this.events = [...this.events.slice(0, kept), ...(op.events ?? [])];
    this.rev++;
    this.log.push({ rev: this.rev, truncateTo: removed > 0 ? kept : null, opId: null });
  }

  private check(): void {
    if (this.down) throw new NetworkError();
    if (this.refusal) throw this.refusal;
  }

  async read(_id: string, after: number, rev: number | null): Promise<JournalPage> {
    await Promise.resolve();
    this.check();
    this.reads++;
    const since = rev === null ? [] : this.log.filter((op) => op.rev > rev);
    const cuts = since.filter((op) => op.truncateTo !== null).map((op) => op.truncateTo!);
    let start = after;
    if (rev !== null && rev > this.rev) start = 0;
    else if (cuts.length > 0) start = Math.min(after, ...cuts);
    else if (after > this.events.length) start = 0;
    return {
      headSeq: this.events.length,
      rev: this.rev,
      closureStatus: this.status,
      djLockedAt: this.djLockedAt,
      after: start,
      reset: start < after,
      ops: since.flatMap((op) => (op.opId ? [op.opId] : [])),
      // Comme sur le réseau : l'appareil reçoit des copies, pas les objets du serveur.
      events: structuredClone(this.events.slice(start)),
    };
  }

  async write(_id: string, op: JournalWrite): Promise<JournalWriteResult> {
    await Promise.resolve();
    this.check();
    this.beforeWrite?.();
    if (this.writeRefusal) throw this.writeRefusal;
    if (op.baseSeq !== this.events.length || op.baseRev !== this.rev)
      throw new ApiError(
        409,
        "journal_conflict",
        "Le journal a changé depuis votre dernière lecture.",
        {
          headSeq: this.events.length,
          rev: this.rev,
        },
      );
    this.writes.push(structuredClone(op));
    const kept = op.truncateTo ?? op.baseSeq;
    const removed = op.baseSeq - kept;
    this.events = [...this.events.slice(0, kept), ...structuredClone(op.events)];
    this.rev++;
    this.log.push({ rev: this.rev, truncateTo: removed > 0 ? kept : null, opId: op.opId });
    if (this.loseNextResponse) {
      this.loseNextResponse = false;
      throw new NetworkError();
    }
    return { headSeq: this.events.length, rev: this.rev, closureStatus: this.status };
  }
}

/** Environnement de test : réseau, visibilité et minuteries pilotés à la main. */
export class FakeEnv implements SyncEnv {
  online = true;
  visible = true;
  time = Date.parse("2026-10-30T09:00:00.000Z");
  private ids = 0;
  private timers: { id: number; at: number; fn: () => void }[] = [];
  private nextTimer = 1;
  private onlineListeners = new Set<() => void>();
  private visibleListeners = new Set<() => void>();

  isOnline = () => this.online;
  isVisible = () => this.visible;
  now = () => this.time;
  newId = () => `op-test-${String(++this.ids).padStart(4, "0")}`;
  onOnline = (listener: () => void) => {
    this.onlineListeners.add(listener);
    return () => this.onlineListeners.delete(listener);
  };
  onVisible = (listener: () => void) => {
    this.visibleListeners.add(listener);
    return () => this.visibleListeners.delete(listener);
  };
  setTimeout = (fn: () => void, ms: number) => {
    const id = this.nextTimer++;
    this.timers.push({ id, at: this.time + ms, fn });
    return id;
  };
  clearTimeout = (handle: unknown) => {
    this.timers = this.timers.filter((t) => t.id !== handle);
  };

  /** Le réseau revient (ou tombe). */
  setOnline(online: boolean): void {
    this.online = online;
    if (online) for (const l of [...this.onlineListeners]) l();
  }

  setVisible(visible: boolean): void {
    this.visible = visible;
    if (visible) for (const l of [...this.visibleListeners]) l();
  }

  /** Avance l'horloge et déclenche les minuteries échues, dans l'ordre. */
  advance(ms: number): void {
    const end = this.time + ms;
    for (;;) {
      const due = this.timers.filter((t) => t.at <= end).sort((a, b) => a.at - b.at)[0];
      if (!due) break;
      this.timers = this.timers.filter((t) => t !== due);
      this.time = due.at;
      due.fn();
    }
    this.time = end;
  }

  get pendingTimers(): number {
    return this.timers.length;
  }
}

/** Stockage en mémoire qui recopie ce qu'on lui confie, comme IndexedDB. */
export function cloningStore(): KeyValueStore & { raw: Map<string, unknown> } {
  const raw = new Map<string, unknown>();
  return {
    raw,
    get: <T>(key: string) => Promise.resolve(structuredClone(raw.get(key)) as T | undefined),
    set: (key, value) => {
      raw.set(key, structuredClone(value));
      return Promise.resolve();
    },
    del: (key) => {
      raw.delete(key);
      return Promise.resolve();
    },
  };
}
