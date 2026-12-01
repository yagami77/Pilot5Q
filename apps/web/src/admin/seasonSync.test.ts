/**
 * Synchronisation de la saison avec un faux serveur : création, envoi regroupé, copie locale hors
 * ligne, conflit de version (409) signalé sans rien écraser, modification depuis un autre appareil.
 */
import { describe, expect, it } from "vitest";

import { ApiError, NetworkError, type ApiClient } from "@/server/api";
import { cloningStore } from "@/sync/fakeServer";

import type { SeasonDocument } from "./persistence";
import {
  SEASON_PUSH_DELAY_MS,
  SeasonSync,
  type SeasonSyncEnv,
  type SeasonSyncSnapshot,
} from "./seasonSync";

const ID = "2026-2027";
const season = (note: string): SeasonDocument =>
  ({ id: ID, stages: [], clubs: [], players: [], ranking: [], updatedAt: note }) as never;

/** Faux serveur des saisons : verrou de version, pannes à la demande. */
class FakeSeasons implements ApiClient {
  rows = new Map<string, { version: number; doc: SeasonDocument }>();
  down = false;
  refusal: ApiError | null = null;
  puts: { version: number; doc: SeasonDocument }[] = [];
  /** Nom de l'auteur de la dernière écriture, tel que le serveur le donne. */
  author: string | null = null;

  private check() {
    if (this.down) throw new NetworkError();
    if (this.refusal) throw this.refusal;
  }
  async get<T>(path: string): Promise<T> {
    await Promise.resolve();
    this.check();
    if (path === "/seasons")
      return {
        seasons: [...this.rows].map(([id, r]) => ({ id, version: r.version })).reverse(),
      } as T;
    const row = this.rows.get(decodeURIComponent(path.slice("/seasons/".length)));
    if (!row) throw new ApiError(404, "not_found", "Saison introuvable.");
    return structuredClone({ id: row.doc.id, ...row, updatedByName: this.author }) as T;
  }
  async put<T>(path: string, body: unknown): Promise<T> {
    await Promise.resolve();
    this.check();
    const id = decodeURIComponent(path.slice("/seasons/".length));
    const { version, doc } = body as { version: number; doc: SeasonDocument };
    const current = this.rows.get(id)?.version ?? 0;
    if (version !== current)
      throw new ApiError(409, "version_conflict", "La saison a été modifiée.", {
        currentVersion: current,
      });
    this.puts.push(structuredClone({ version, doc }));
    this.rows.set(id, { version: current + 1, doc: structuredClone(doc) });
    return { id, version: current + 1 } as T;
  }
  async del<T>(path: string): Promise<T> {
    await Promise.resolve();
    this.check();
    const id = decodeURIComponent(path.slice("/seasons/".length));
    if (!this.rows.delete(id)) throw new ApiError(404, "not_found", "Saison introuvable.");
    return { ok: true } as T;
  }
  patch<T>(): Promise<T> {
    return Promise.reject(new Error("inutilisé"));
  }
  post<T>(): Promise<T> {
    return Promise.reject(new Error("inutilisé"));
  }
  /** Écriture faite depuis un autre appareil. */
  remote(doc: SeasonDocument) {
    const current = this.rows.get(doc.id)?.version ?? 0;
    this.rows.set(doc.id, { version: current + 1, doc });
  }
}

class Clock implements SeasonSyncEnv {
  time = 1_000_000;
  private timers: { id: number; at: number; fn: () => void }[] = [];
  private next = 1;
  now = () => this.time;
  setTimeout = (fn: () => void, ms: number) => {
    const id = this.next++;
    this.timers.push({ id, at: this.time + ms, fn });
    return id;
  };
  clearTimeout = (handle: unknown) => {
    this.timers = this.timers.filter((t) => t.id !== handle);
  };
  advance(ms: number) {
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
}

function device(server: FakeSeasons, storage = cloningStore()) {
  const env = new Clock();
  const seen: (SeasonDocument | null)[] = [];
  let last: SeasonSyncSnapshot | null = null;
  const sync = new SeasonSync({
    api: server,
    storage,
    env,
    onDoc: (doc) => seen.push(doc),
    onChange: (s) => (last = s),
  });
  return { sync, env, storage, seen, last: () => last ?? sync.snapshot() };
}

describe("saison sur le serveur", () => {
  it("aucune saison : rien à charger ; « Charger la démonstration » la crée en version 1", async () => {
    const server = new FakeSeasons();
    const d = device(server);
    expect(await d.sync.load()).toBeNull();
    d.sync.create(season("démo"));
    d.env.advance(0);
    await d.sync.settled();
    expect(server.rows.get(ID)).toMatchObject({ version: 1, doc: { updatedAt: "démo" } });
    expect(d.last()).toMatchObject({ state: "synced", version: 1, conflict: null });
  });

  it("envoi regroupé : dix frappes ne font qu'une requête, à la pause de saisie", async () => {
    const server = new FakeSeasons();
    server.remote(season("v1"));
    const d = device(server);
    expect((await d.sync.load())?.updatedAt).toBe("v1");
    for (let i = 0; i < 10; i++) {
      d.sync.edit(season(`frappe ${i}`));
      d.env.advance(100);
    }
    expect(server.puts).toHaveLength(0);
    expect(d.last().state).toBe("pending");
    d.env.advance(SEASON_PUSH_DELAY_MS);
    await d.sync.settled();
    expect(server.puts).toHaveLength(1);
    expect(server.puts[0]).toMatchObject({ version: 1, doc: { updatedAt: "frappe 9" } });
    expect(d.last()).toMatchObject({ state: "synced", version: 2 });
  });

  it("hors ligne : la copie locale sert, les modifications partent au retour du réseau", async () => {
    const server = new FakeSeasons();
    server.remote(season("v1"));
    const first = device(server);
    await first.sync.load();
    await first.sync.settled();

    // Rechargement hors ligne : la saison vient de l'appareil.
    server.down = true;
    const offline = device(server, first.storage);
    expect((await offline.sync.load())?.updatedAt).toBe("v1");
    expect(offline.last().state).toBe("offline");
    offline.sync.edit(season("modifiée hors ligne"));
    offline.env.advance(SEASON_PUSH_DELAY_MS);
    await offline.sync.settled();
    expect(offline.last().state).toBe("offline");
    expect(server.puts).toHaveLength(0);

    // Onglet fermé puis rouvert, réseau revenu : la modification en attente est envoyée.
    offline.sync.stop();
    server.down = false;
    const back = device(server, first.storage);
    expect((await back.sync.load())?.updatedAt).toBe("modifiée hors ligne");
    back.env.advance(0);
    await back.sync.settled();
    expect(server.rows.get(ID)).toMatchObject({
      version: 2,
      doc: { updatedAt: "modifiée hors ligne" },
    });
    expect(back.last()).toMatchObject({ state: "synced", conflict: null });
  });

  it("409 : version du serveur rechargée, rien n'est écrasé, la version locale est gardée de côté", async () => {
    const server = new FakeSeasons();
    server.remote(season("v1"));
    const d = device(server);
    await d.sync.load();
    server.remote(season("modifiée sur un autre appareil"));
    d.sync.edit(season("ma modification"));
    d.env.advance(SEASON_PUSH_DELAY_MS);
    await d.sync.settled();

    // Le serveur garde la version de l'autre appareil.
    expect(server.rows.get(ID)).toMatchObject({
      version: 2,
      doc: { updatedAt: "modifiée sur un autre appareil" },
    });
    expect(server.puts).toHaveLength(0);
    // L'écran reçoit la version du serveur, et l'utilisateur est prévenu.
    expect(d.seen.map((s) => s?.updatedAt)).toEqual(["modifiée sur un autre appareil"]);
    expect(d.last()).toMatchObject({ state: "synced", version: 2 });
    expect(d.last().conflict?.mine.updatedAt).toBe("ma modification");
    // L'avertissement survit à un rechargement, jusqu'à ce que l'utilisateur le referme.
    const again = device(server, d.storage);
    await again.sync.load();
    expect(again.last().conflict?.mine.updatedAt).toBe("ma modification");
    again.sync.dismissConflict();
    expect(again.last().conflict).toBeNull();
  });

  it("modifiée hors ligne ici ET ailleurs : conflit dès le rechargement", async () => {
    const server = new FakeSeasons();
    server.remote(season("v1"));
    const first = device(server);
    await first.sync.load();
    server.down = true;
    first.sync.edit(season("hors ligne"));
    await first.sync.settled();
    first.sync.stop();
    server.down = false;
    server.remote(season("ailleurs"));
    const back = device(server, first.storage);
    expect((await back.sync.load())?.updatedAt).toBe("ailleurs");
    expect(back.last().conflict?.mine.updatedAt).toBe("hors ligne");
    expect(server.rows.get(ID)?.doc.updatedAt).toBe("ailleurs");
  });

  it("modifiée depuis un autre appareil, sans modification locale : la nouvelle version est chargée", async () => {
    const server = new FakeSeasons();
    server.remote(season("v1"));
    const d = device(server);
    await d.sync.load();
    server.remote(season("v2 d'ailleurs"));
    await d.sync.refresh();
    expect(d.seen.map((s) => s?.updatedAt)).toEqual(["v2 d'ailleurs"]);
    expect(d.last()).toMatchObject({ version: 2, conflict: null });
    expect(d.last().refreshedAt).not.toBeNull();
  });

  it("le nom de la personne qui a modifié est connu : conflit et mise à jour le disent", async () => {
    const server = new FakeSeasons();
    server.remote(season("v1"));
    const d = device(server);
    await d.sync.load();
    server.author = "Thierry Martin";
    server.remote(season("v2 de Thierry"));
    await d.sync.refresh();
    expect(d.last().refreshedBy).toBe("Thierry Martin");
    server.remote(season("v3 de Thierry"));
    d.sync.edit(season("ma modification"));
    d.env.advance(SEASON_PUSH_DELAY_MS);
    await d.sync.settled();
    expect(d.last().conflict).toMatchObject({
      by: "Thierry Martin",
      mine: { updatedAt: "ma modification" },
    });
  });

  it("session expirée (401) : les modifications restent sur l'appareil, l'envoi reprend ensuite", async () => {
    const server = new FakeSeasons();
    server.remote(season("v1"));
    const d = device(server);
    await d.sync.load();
    server.refusal = new ApiError(401, "unauthorized", "Connexion requise.");
    d.sync.edit(season("en attente"));
    d.env.advance(SEASON_PUSH_DELAY_MS);
    await d.sync.settled();
    expect(d.last()).toMatchObject({ state: "blocked", message: "Connexion requise." });
    server.refusal = null;
    await d.sync.flush();
    await d.sync.settled();
    expect(server.rows.get(ID)?.doc.updatedAt).toBe("en attente");
  });

  it("suppression : refusée hors ligne (rien n'est touché), faite sur le serveur sinon", async () => {
    const server = new FakeSeasons();
    server.remote(season("v1"));
    const d = device(server);
    await d.sync.load();
    await d.sync.settled();
    server.down = true;
    expect(await d.sync.remove()).toMatch(/Serveur injoignable/);
    expect(d.storage.raw.has("pilot5q:srv:season:2026-2027")).toBe(true);
    server.down = false;
    expect(await d.sync.remove()).toBeNull();
    expect(server.rows.has(ID)).toBe(false);
    expect(d.storage.raw.has("pilot5q:srv:season:2026-2027")).toBe(false);
    expect(await device(server, d.storage).sync.load()).toBeNull();
  });
});
