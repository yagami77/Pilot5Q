/**
 * Synchronisation du document de saison avec le serveur (hors React).
 *
 * - Chargement : `GET /api/seasons` (liste) puis `GET /api/seasons/:id`.
 * - Enregistrement : `PUT /api/seasons/:id` avec verrou de version, EN ENVOI REGROUPÉ — les
 *   modifications sont d'abord gardées sur l'appareil, puis une seule requête part quand la saisie
 *   marque une pause (jamais une requête par frappe), et une seule à la fois.
 * - Copie locale (IndexedDB, clés de la portée serveur) : la saison se consulte et se modifie hors
 *   ligne ; les modifications partent au retour du réseau.
 * - Conflit (409, la saison a été modifiée depuis un autre appareil) : la version du serveur est
 *   rechargée, rien n'est écrasé sur le serveur, et l'utilisateur est prévenu. Sa propre version
 *   est gardée de côté sur l'appareil (`conflict.mine`), téléchargeable.
 */
import type { KeyValueStore } from "@/auth/local";
import { storageKey } from "@/lib/storageScope";
import { ApiError, type ApiClient } from "@/server/api";

import type { SeasonDocument } from "./persistence";

/** Pause de saisie après laquelle les modifications sont envoyées. */
export const SEASON_PUSH_DELAY_MS = 1500;
/** Attentes successives avant un nouvel essai d'envoi (la dernière se répète). */
export const SEASON_RETRY_MS = [2000, 5000, 15_000, 30_000];

const CURRENT = () => storageKey("season:current", "server");
const DOC = (id: string) => storageKey(`season:${id}`, "server");
const META = (id: string) => storageKey(`season:meta:${id}`, "server");
const CONFLICT = (id: string) => storageKey(`season:conflict:${id}`, "server");

interface SeasonMeta {
  /** Version du serveur dont part la copie locale (0 : saison pas encore créée sur le serveur). */
  version: number;
  /** La copie locale porte des modifications pas encore enregistrées sur le serveur. */
  dirty: boolean;
}

export type SeasonRemoteState = "synced" | "pending" | "saving" | "offline" | "blocked" | "error";

/** Version locale écartée par un conflit, gardée pour que rien ne se perde en silence. */
export interface SeasonConflict {
  at: string;
  /** Ce que cet appareil n'a pas pu enregistrer. */
  mine: SeasonDocument;
  /** Nom de la personne qui a modifié la saison sur le serveur, quand il est connu. */
  by?: string | null;
}

export interface SeasonSyncSnapshot {
  state: SeasonRemoteState;
  version: number;
  /** Message du serveur ou du réseau, quand l'enregistrement n'aboutit pas. */
  message: string | null;
  savedAt: number | null;
  conflict: SeasonConflict | null;
  /** La saison vient d'être mise à jour depuis un autre appareil (sans conflit). */
  refreshedAt: number | null;
  /** Auteur de cette mise à jour, quand le serveur le connaît. */
  refreshedBy: string | null;
}

export interface SeasonSyncEnv {
  setTimeout(fn: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
  now(): number;
}

const browserEnv: SeasonSyncEnv = {
  setTimeout: (fn, ms) => globalThis.setTimeout(fn, ms),
  clearTimeout: (handle) => globalThis.clearTimeout(handle as number),
  now: () => Date.now(),
};

export interface SeasonSyncOptions {
  api: ApiClient;
  storage: KeyValueStore;
  env?: SeasonSyncEnv;
  /** Le document change du fait du serveur (chargement, conflit, autre appareil, suppression). */
  onDoc: (doc: SeasonDocument | null) => void;
  onChange: (snapshot: SeasonSyncSnapshot) => void;
}

interface ServerSeason {
  id: string;
  version: number;
  doc: SeasonDocument;
  /** Nom affiché de l'auteur de la dernière écriture (null : inconnu). */
  updatedByName?: string | null;
}

const seasonPath = (id: string) => `/seasons/${encodeURIComponent(id)}`;

export class SeasonSync {
  private readonly env: SeasonSyncEnv;
  private doc: SeasonDocument | null = null;
  private meta: SeasonMeta = { version: 0, dirty: false };
  private state: SeasonRemoteState = "synced";
  private message: string | null = null;
  private savedAt: number | null = null;
  private conflict: SeasonConflict | null = null;
  private refreshedAt: number | null = null;
  private refreshedBy: string | null = null;
  private pushing: Promise<void> | null = null;
  private pushTimer: unknown = null;
  private retries = 0;
  private stopped = false;
  private storing: Promise<void> = Promise.resolve();
  private storingNow = false;
  private unstored = false;

  constructor(private readonly opts: SeasonSyncOptions) {
    this.env = opts.env ?? browserEnv;
  }

  snapshot(): SeasonSyncSnapshot {
    return {
      state: this.state,
      version: this.meta.version,
      message: this.message,
      savedAt: this.savedAt,
      conflict: this.conflict,
      refreshedAt: this.refreshedAt,
      refreshedBy: this.refreshedBy,
    };
  }

  stop(): void {
    this.stopped = true;
    if (this.pushTimer !== null) this.env.clearTimeout(this.pushTimer);
    this.pushTimer = null;
  }

  /** Fin des écritures sur l'appareil et de l'envoi en cours (pour les tests). */
  async settled(): Promise<void> {
    while (this.pushing) await this.pushing;
    while (this.storingNow) await this.storing;
  }

  /**
   * Charge la saison : celle du serveur, ou la copie de l'appareil si le serveur est injoignable.
   * Des modifications locales en attente sont gardées si le serveur n'a pas bougé entre-temps ;
   * sinon c'est un conflit.
   */
  async load(): Promise<SeasonDocument | null> {
    const { storage, api } = this.opts;
    const current = (await storage.get<string>(CURRENT()).catch(() => undefined)) ?? null;
    const cached = current
      ? ((await storage.get<SeasonDocument>(DOC(current)).catch(() => undefined)) ?? null)
      : null;
    const meta = current
      ? ((await storage.get<SeasonMeta>(META(current)).catch(() => undefined)) ?? null)
      : null;
    this.conflict = current
      ? ((await storage.get<SeasonConflict>(CONFLICT(current)).catch(() => undefined)) ?? null)
      : null;
    const offline = (message: string | null, state: SeasonRemoteState) => {
      this.doc = cached;
      this.meta = meta ?? { version: 0, dirty: false };
      this.setState(state, message);
      return cached;
    };
    try {
      const { seasons } = await api.get<{ seasons: { id: string; version: number }[] }>("/seasons");
      // Saison créée hors ligne sur cet appareil, pas encore connue du serveur : elle y part.
      const unsent = cached && meta?.dirty && meta.version === 0;
      const id =
        current && (seasons.some((s) => s.id === current) || unsent)
          ? current
          : (seasons[0]?.id ?? null);
      if (!id) {
        this.doc = null;
        this.meta = { version: 0, dirty: false };
        this.setState("synced", null);
        return null;
      }
      const remote = seasons.some((s) => s.id === id)
        ? await api.get<ServerSeason>(seasonPath(id))
        : null;
      if (cached && meta?.dirty && id === current && (!remote || remote.version === meta.version)) {
        // Modifications locales en attente, serveur inchangé : elles sont gardées et envoyées.
        this.doc = cached;
        this.meta = meta;
        this.setState("pending", null);
        this.schedulePush(0);
        return cached;
      }
      if (!remote) return offline(null, "synced");
      if (cached && meta?.dirty && id === current)
        this.raiseConflict(cached, remote.updatedByName ?? null);
      this.adopt(remote);
      return remote.doc;
    } catch (error) {
      if (error instanceof ApiError && (error.status === 401 || error.status === 403))
        return offline(error.message, "blocked");
      return offline(error instanceof ApiError ? error.message : null, "offline");
    }
  }

  /** Modification locale : gardée sur l'appareil tout de suite, envoyée à la prochaine pause. */
  edit(doc: SeasonDocument): void {
    if (doc === this.doc) return;
    this.doc = doc;
    this.meta = { ...this.meta, dirty: true };
    this.store();
    if (this.state !== "blocked")
      this.setState(this.state === "offline" ? "offline" : "pending", null);
    this.schedulePush(SEASON_PUSH_DELAY_MS);
  }

  /** Nouvelle saison (démonstration, saison vide) : créée sur le serveur sans attendre. */
  create(doc: SeasonDocument): void {
    this.doc = doc;
    this.meta = { version: 0, dirty: true };
    this.conflict = null;
    this.store();
    void this.opts.storage.set(CURRENT(), doc.id).catch(() => undefined);
    this.setState("pending", null);
    this.schedulePush(0);
  }

  /** Envoi immédiat de ce qui attend (bouton « Réessayer », retour du réseau). */
  flush(): Promise<void> {
    this.retries = 0;
    if (this.state === "blocked") this.state = "pending";
    if (!this.meta.dirty) return this.refresh();
    if (this.pushTimer !== null) this.env.clearTimeout(this.pushTimer);
    this.pushTimer = null;
    return this.push();
  }

  /**
   * La saison a-t-elle changé sur le serveur (autre appareil) ? Sans modification locale en
   * attente, la nouvelle version est chargée ; avec, c'est l'envoi qui révélera le conflit.
   */
  async refresh(): Promise<void> {
    const doc = this.doc;
    if (!doc || this.meta.dirty || this.pushing || this.stopped) return;
    try {
      const { seasons } = await this.opts.api.get<{ seasons: { id: string; version: number }[] }>(
        "/seasons",
      );
      if (this.doc !== doc || this.meta.dirty || this.stopped) return;
      const head = seasons.find((s) => s.id === doc.id);
      if (!head) {
        // Supprimée depuis un autre appareil.
        await this.forget(doc.id);
        this.doc = null;
        this.opts.onDoc(null);
        this.setState("synced", null);
        return;
      }
      if (head.version !== this.meta.version) {
        const remote = await this.opts.api.get<ServerSeason>(seasonPath(doc.id));
        if (this.doc !== doc || this.meta.dirty || this.stopped) return;
        this.adopt(remote);
        this.refreshedAt = this.env.now();
        this.refreshedBy = remote.updatedByName ?? null;
        this.opts.onDoc(remote.doc);
      }
      this.setState("synced", null);
    } catch (error) {
      if (error instanceof ApiError && (error.status === 401 || error.status === 403))
        this.setState("blocked", error.message);
      else if (!(error instanceof ApiError)) this.setState("offline", null);
    }
  }

  /** Supprime la saison du serveur (avec ses tournois), puis sa copie locale. Message si refus. */
  async remove(): Promise<string | null> {
    const doc = this.doc;
    if (!doc) return null;
    if (this.pushTimer !== null) this.env.clearTimeout(this.pushTimer);
    this.pushTimer = null;
    while (this.pushing) await this.pushing;
    try {
      await this.opts.api.del(seasonPath(doc.id));
    } catch (error) {
      // Jamais créée sur le serveur (404) : il n'y a que la copie locale à supprimer.
      if (!(error instanceof ApiError && error.status === 404)) {
        return error instanceof ApiError
          ? error.message
          : "Serveur injoignable : la saison ne peut être supprimée qu'en ligne.";
      }
    }
    await this.forget(doc.id, true);
    this.doc = null;
    this.meta = { version: 0, dirty: false };
    this.conflict = null;
    this.setState("synced", null);
    return null;
  }

  dismissConflict(): void {
    if (!this.conflict) return;
    const id = this.doc?.id ?? this.conflict.mine.id;
    this.conflict = null;
    void this.opts.storage.del(CONFLICT(id)).catch(() => undefined);
    this.emit();
  }

  /* ---------- Interne ---------- */

  private setState(state: SeasonRemoteState, message: string | null): void {
    this.state = state;
    this.message = message;
    this.emit();
  }

  private emit(): void {
    if (!this.stopped) this.opts.onChange(this.snapshot());
  }

  /** Adopte la version du serveur comme copie locale. */
  private adopt(remote: ServerSeason): void {
    this.doc = remote.doc;
    this.meta = { version: remote.version, dirty: false };
    this.store();
    void this.opts.storage.set(CURRENT(), remote.id).catch(() => undefined);
    this.setState("synced", null);
  }

  private raiseConflict(mine: SeasonDocument, by: string | null = null): void {
    this.conflict = { at: new Date(this.env.now()).toISOString(), mine, by };
    void this.opts.storage.set(CONFLICT(mine.id), this.conflict).catch(() => undefined);
  }

  /** Oublie la copie locale d'une saison (la version mise de côté par un conflit est gardée). */
  private async forget(id: string, withConflict = false): Promise<void> {
    const { storage } = this.opts;
    this.unstored = false;
    await this.storing;
    const keys = [DOC(id), META(id), CURRENT(), ...(withConflict ? [CONFLICT(id)] : [])];
    for (const key of keys) await storage.del(key).catch(() => undefined);
  }

  /**
   * Écrit la copie locale (document et version). Une seule écriture à la fois : des modifications
   * rapprochées (une frappe après l'autre) n'en font qu'une, avec le dernier état.
   */
  private store(): void {
    this.unstored = true;
    if (this.storingNow) return;
    this.storingNow = true;
    this.storing = (async () => {
      while (this.unstored) {
        this.unstored = false;
        const { doc, meta } = this;
        if (!doc) break;
        try {
          await this.opts.storage.set(DOC(doc.id), doc);
          await this.opts.storage.set(META(doc.id), meta);
        } catch {
          /* stockage indisponible : l'état reste en mémoire */
        }
      }
      this.storingNow = false;
    })();
  }

  private schedulePush(delay: number): void {
    if (this.stopped) return;
    if (this.pushTimer !== null) this.env.clearTimeout(this.pushTimer);
    this.pushTimer = this.env.setTimeout(() => {
      this.pushTimer = null;
      void this.push();
    }, delay);
  }

  /** Un seul envoi à la fois ; ce qui change pendant l'envoi part dans le suivant. */
  private push(): Promise<void> {
    if (this.pushing) return this.pushing;
    this.pushing = this.pushOnce().finally(() => {
      this.pushing = null;
    });
    return this.pushing;
  }

  private async pushOnce(): Promise<void> {
    const doc = this.doc;
    if (!doc || !this.meta.dirty || this.stopped) return;
    const version = this.meta.version;
    this.setState("saving", null);
    try {
      const saved = await this.opts.api.put<{ version: number }>(seasonPath(doc.id), {
        version,
        doc,
      });
      this.retries = 0;
      this.savedAt = this.env.now();
      if (this.doc === doc) {
        this.meta = { version: saved.version, dirty: false };
        this.store();
        this.setState("synced", null);
      } else if (this.doc && this.doc.id === doc.id) {
        // Modifié pendant l'envoi : la suite part de la nouvelle version.
        this.meta = { version: saved.version, dirty: true };
        this.store();
        this.setState("pending", null);
        this.schedulePush(SEASON_PUSH_DELAY_MS);
      }
    } catch (error) {
      if (this.doc?.id !== doc.id) return;
      if (error instanceof ApiError && error.status === 409) return this.resolveConflict(doc.id);
      if (error instanceof ApiError && (error.status === 401 || error.status === 403)) {
        this.setState("blocked", error.message);
        return;
      }
      if (error instanceof ApiError && error.status !== 429 && error.status < 500) {
        // Refus définitif (document trop volumineux, mal formé) : inutile d'insister.
        this.setState("error", error.message);
        return;
      }
      this.setState(
        error instanceof ApiError ? "error" : "offline",
        error instanceof ApiError ? error.message : null,
      );
      const delay = SEASON_RETRY_MS[Math.min(this.retries, SEASON_RETRY_MS.length - 1)]!;
      this.retries++;
      this.schedulePush(delay);
    }
  }

  /**
   * 409 : la saison a été modifiée depuis un autre appareil. La version du serveur est rechargée ;
   * celle de cet appareil est gardée de côté et l'utilisateur est prévenu.
   */
  private async resolveConflict(id: string): Promise<void> {
    const mine = this.doc;
    try {
      const remote = await this.opts.api.get<ServerSeason>(seasonPath(id));
      if (mine) this.raiseConflict(mine, remote.updatedByName ?? null);
      this.adopt(remote);
      this.opts.onDoc(remote.doc);
    } catch (error) {
      if (error instanceof ApiError && error.status === 404) {
        // Supprimée depuis un autre appareil pendant que celui-ci la modifiait.
        if (mine) this.raiseConflict(mine);
        await this.forget(id);
        this.doc = null;
        this.meta = { version: 0, dirty: false };
        this.opts.onDoc(null);
        this.setState("synced", null);
        return;
      }
      this.setState(
        error instanceof ApiError ? "error" : "offline",
        error instanceof ApiError ? error.message : null,
      );
      this.schedulePush(SEASON_RETRY_MS[0]!);
    }
  }
}
