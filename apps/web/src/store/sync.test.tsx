/**
 * Store du tournoi branché sur le serveur (faux serveur de journal) : ouverture d'un tournoi du
 * serveur, saisies envoyées, saisies des autres appareils reçues, pile « Rétablir » locale,
 * reprise après fermeture de l'onglet, et retour au mode local à la déconnexion.
 */
import { act, renderHook, waitFor } from "@testing-library/react";
import type { TournamentEvent } from "@pilot5q/domain";
import type { ReactNode } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { ApiError, type ApiClient } from "@/server/api";
import { FakeJournalServer } from "@/sync/fakeServer";
import { BASE, PLAYED } from "@/test/weekend";

const idb = new Map<string, unknown>();
vi.mock("idb-keyval", () => ({
  get: vi.fn(async (k: string) => structuredClone(idb.get(k))),
  set: vi.fn(async (k: string, v: unknown) => {
    idb.set(k, structuredClone(v));
  }),
  del: vi.fn(async (k: string) => {
    idb.delete(k);
  }),
  keys: vi.fn(async () => [...idb.keys()]),
  delMany: vi.fn(async (ks: string[]) => {
    for (const k of ks) idb.delete(k);
  }),
}));

const { SessionProvider, useAuth } = await import("@/auth/context");
const { LocalAuthProvider, memoryStore } = await import("@/auth/local");
const { memorySessionCache, ServerAuthProvider } = await import("@/auth/server");
const { setStorageScope } = await import("@/lib/storageScope");
const { TournamentProvider, useTournament } = await import("./tournament");

const ID = "tn2-test";
const START: TournamentEvent[] = [...BASE, PLAYED[0]!];
const SCORES = PLAYED.slice(1, 20).filter((e) => e.type === "score.entered");
const input = (e: TournamentEvent) => ({ type: e.type, payload: e.payload }) as never;

/** Serveur d'authentification réduit à une session de responsable déjà ouverte. */
function loggedInApi(): ApiClient & { open: boolean } {
  const api = {
    open: true,
    async get<T>(path: string): Promise<T> {
      if (path === "/auth/me" && api.open)
        return {
          user: { id: "u1", role: "responsable", login: "a.casal", name: "Alberto Casal" },
          tournamentId: null,
          expiresAt: "2026-12-08T10:00:00.000Z",
        } as T;
      if (path === "/setup/status") return { needsSetup: false, available: false } as T;
      throw new ApiError(401, "unauthorized", "Connexion requise.");
    },
    async post<T>(): Promise<T> {
      api.open = false;
      return { ok: true } as T;
    },
    put: <T,>() => Promise.reject<T>(new Error("inutilisé")),
    del: <T,>() => Promise.reject<T>(new Error("inutilisé")),
    patch: <T,>() => Promise.reject<T>(new Error("inutilisé")),
  };
  return api;
}

function mount(server: FakeJournalServer, api = loggedInApi()) {
  const local = new LocalAuthProvider(memoryStore());
  const auth = new ServerAuthProvider(api, memorySessionCache());
  const wrapper = ({ children }: { children: ReactNode }) => (
    <SessionProvider provider={local} serverProvider={auth} detect={async () => "server"}>
      <TournamentProvider transport={server}>{children}</TournamentProvider>
    </SessionProvider>
  );
  return renderHook(() => ({ cockpit: useTournament(), auth: useAuth() }), { wrapper });
}

beforeEach(() => {
  idb.clear();
  window.localStorage.clear();
  setStorageScope("local");
});

describe("store du tournoi synchronisé avec le serveur", () => {
  it("ouvre un tournoi du serveur, envoie les saisies, reçoit celles des autres appareils", async () => {
    const server = new FakeJournalServer(START);
    const { result, unmount } = mount(server);
    await waitFor(() => expect(result.current.cockpit.ready).toBe(true));
    expect(result.current.cockpit.sync).toBeNull();

    await act(() => result.current.cockpit.openRemote(ID));
    expect(result.current.cockpit.id).toBe(ID);
    expect(result.current.cockpit.events).toEqual(START);
    await waitFor(() => expect(result.current.cockpit.sync?.state).toBe("synced"));

    // Saisie locale : affichée aussitôt, puis enregistrée sur le serveur.
    act(() => result.current.cockpit.dispatch(input(SCORES[0]!)));
    expect(result.current.cockpit.events).toHaveLength(START.length + 1);
    await waitFor(() => expect(server.events).toHaveLength(START.length + 1));
    await waitFor(() =>
      expect(result.current.cockpit.sync).toMatchObject({ state: "synced", pending: 0 }),
    );

    // Annulation puis « Rétablir » : la pile reste locale, le serveur suit le journal.
    act(() => result.current.cockpit.undo());
    await waitFor(() => expect(server.events).toHaveLength(START.length));
    expect(result.current.cockpit.canRedo).toBe(true);
    act(() => result.current.cockpit.redo());
    await waitFor(() => expect(server.events).toHaveLength(START.length + 1));

    // Un autre appareil saisit un score : il arrive ici, et la pile « Rétablir » est vidée.
    act(() => result.current.cockpit.undo());
    await waitFor(() => expect(server.events).toHaveLength(START.length));
    server.remote({ events: [SCORES[3]!] });
    act(() => result.current.cockpit.syncRetry());
    await waitFor(() => expect(result.current.cockpit.events).toHaveLength(START.length + 1));
    expect(result.current.cockpit.events.at(-1)).toEqual(SCORES[3]);
    expect(result.current.cockpit.redoStack).toEqual([]);
    // Tout est sous les clés de la portée serveur, rien sous les clés locales.
    await waitFor(() => expect(idb.has(`pilot5q:srv:sync:${ID}`)).toBe(true));
    expect(idb.get("pilot5q:srv:current")).toBe(ID);
    expect([...idb.keys()].filter((k) => !k.startsWith("pilot5q:srv:"))).toEqual([]);
    unmount();
  });

  it("hors ligne puis onglet rouvert : le tournoi revient avec ses saisies en attente, qui partent", async () => {
    const server = new FakeJournalServer(START);
    const first = mount(server);
    await waitFor(() => expect(first.result.current.cockpit.ready).toBe(true));
    await act(() => first.result.current.cockpit.openRemote(ID));
    await waitFor(() => expect(first.result.current.cockpit.sync?.state).toBe("synced"));

    server.down = true;
    act(() => first.result.current.cockpit.dispatch(input(SCORES[0]!)));
    act(() => first.result.current.cockpit.dispatch(input(SCORES[1]!)));
    await waitFor(() =>
      expect(first.result.current.cockpit.sync).toMatchObject({ state: "offline", pending: 2 }),
    );
    await waitFor(() =>
      expect((idb.get(`pilot5q:srv:sync:${ID}`) as { queue: unknown[] }).queue).toHaveLength(2),
    );
    first.unmount();

    // Réouverture, toujours sans serveur : le journal affiché porte les deux saisies.
    const second = mount(server);
    await waitFor(() => expect(second.result.current.cockpit.ready).toBe(true));
    expect(second.result.current.cockpit.id).toBe(ID);
    expect(second.result.current.cockpit.events).toHaveLength(START.length + 2);
    expect(second.result.current.cockpit.sync?.pending).toBe(2);
    expect(server.events).toHaveLength(START.length);

    server.down = false;
    act(() => second.result.current.cockpit.syncRetry());
    await waitFor(() => expect(server.events).toHaveLength(START.length + 2));
    await waitFor(() =>
      expect(second.result.current.cockpit.sync).toMatchObject({ state: "synced", pending: 0 }),
    );
    second.unmount();
  });

  it("à la déconnexion, le cockpit lâche le tournoi du serveur et revient aux clés locales", async () => {
    const server = new FakeJournalServer(START);
    const { result, unmount } = mount(server);
    await waitFor(() => expect(result.current.cockpit.ready).toBe(true));
    await act(() => result.current.cockpit.openRemote(ID));
    await act(() => result.current.auth.logout());
    await waitFor(() => expect(result.current.cockpit.ready).toBe(true));
    expect(result.current.cockpit.id).toBeNull();
    expect(result.current.cockpit.sync).toBeNull();
    expect(result.current.cockpit.events).toEqual([]);
    // Sans rien d'inédit, la copie locale de la session serveur est retirée de l'appareil.
    await waitFor(() => expect(idb.has(`pilot5q:srv:sync:${ID}`)).toBe(false), { timeout: 3000 });
    unmount();
  });
});
