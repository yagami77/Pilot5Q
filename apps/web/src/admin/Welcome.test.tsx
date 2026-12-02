/**
 * Accueil du responsable connecté au serveur : saison réelle (choix principal), saison d'essai,
 * saison vide ; une seule saison par identifiant ; bandeau permanent d'une saison d'essai.
 */
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { MemoryRouter, Route, Routes } from "react-router";
import { beforeEach, describe, expect, it, vi } from "vitest";

import type { ApiClient } from "@/server/api";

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

/** Faux serveur : session de responsable ouverte et saisons à verrou de version. */
const server = {
  seasons: new Map<string, { version: number; doc: { id: string } }>(),
  puts: [] as { path: string; body: { version: number; doc: Record<string, unknown> } }[],
};
const fakeApi: ApiClient = {
  async get<T>(path: string): Promise<T> {
    await Promise.resolve();
    const { ApiError } = await import("@/server/api");
    if (path === "/auth/me")
      return {
        user: { id: "u1", role: "responsable", login: "alberto", name: "Alberto", admin: true },
        tournamentId: null,
        expiresAt: "2026-12-08T10:00:00.000Z",
      } as T;
    if (path === "/seasons")
      return {
        seasons: [...server.seasons].map(([id, r]) => ({ id, version: r.version })),
      } as T;
    if (path.startsWith("/seasons/")) {
      const row = server.seasons.get(decodeURIComponent(path.slice(9)));
      if (!row) throw new ApiError(404, "not_found", "Saison introuvable.");
      return { id: row.doc.id, ...structuredClone(row) } as T;
    }
    if (path.startsWith("/tournaments")) return { tournaments: [] } as T;
    throw new ApiError(404, "not_found", "Cette adresse n'existe pas.");
  },
  async put<T>(path: string, body: unknown): Promise<T> {
    const b = body as { version: number; doc: Record<string, unknown> & { id: string } };
    server.puts.push({ path, body: b });
    server.seasons.set(b.doc.id, { version: b.version + 1, doc: b.doc });
    return { id: b.doc.id, version: b.version + 1 } as T;
  },
  post: <T,>() => Promise.resolve({ ok: true } as T),
  del: <T,>() => Promise.resolve({ ok: true } as T),
  patch: <T,>() => Promise.reject<T>(new Error("inutilisé")),
};

vi.mock("@/server/api", async (original) => ({
  ...(await original<Record<string, unknown>>()),
  api: fakeApi,
}));

const { SessionProvider } = await import("@/auth/context");
const { LocalAuthProvider, memoryStore } = await import("@/auth/local");
const { memorySessionCache, ServerAuthProvider } = await import("@/auth/server");
const { ToastProvider } = await import("@/components/Toast");
const { setStorageScope } = await import("@/lib/storageScope");
const { AdminLayout } = await import("./AdminLayout");
const { testSeason } = await import("./demo");

function mount() {
  const wrapper = ({ children }: { children: ReactNode }) => (
    <SessionProvider
      provider={new LocalAuthProvider(memoryStore())}
      serverProvider={new ServerAuthProvider(fakeApi, memorySessionCache())}
      detect={async () => "server"}
    >
      <ToastProvider>{children}</ToastProvider>
    </SessionProvider>
  );
  return render(
    <MemoryRouter initialEntries={["/responsable"]}>
      <Routes>
        <Route path="/responsable" element={<AdminLayout />}>
          <Route index element={<p>Tableau de bord ouvert</p>} />
        </Route>
      </Routes>
    </MemoryRouter>,
    { wrapper },
  );
}

beforeEach(() => {
  idb.clear();
  server.seasons.clear();
  server.puts = [];
  window.localStorage.clear();
  setStorageScope("local");
});

// Rendu de tout l'espace du responsable avec une saison réelle : lent sur une machine chargée.
describe("accueil du responsable sur le serveur", { timeout: 30_000 }, () => {
  it("trois choix ; « Démarrer la saison 2026-2027 » crée la saison réelle sur le serveur", async () => {
    mount();
    await screen.findByRole(
      "heading",
      { name: "Démarrer la saison 2026-2027 (état réel après le TN 2)" },
      { timeout: 15_000 },
    );
    expect(screen.getByRole("heading", { name: "Saison d'essai : rejouer le TN 2 de Ronchin" }));
    expect(screen.getByRole("heading", { name: "Créer une saison vide" }));
    expect(screen.queryByText("Charger la démonstration")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Démarrer la saison 2026-2027" }));
    await screen.findByText("Tableau de bord ouvert", {}, { timeout: 15_000 });
    await waitFor(() => expect(server.puts).toHaveLength(1), { timeout: 15_000 });
    const { body } = server.puts[0]!;
    expect(body.version).toBe(0);
    expect(body.doc.kind).toBeUndefined();
    expect((body.doc.ranking as unknown[]).length).toBe(129);
    // Saison réelle : pas de bandeau de saison d'essai.
    expect(document.querySelector("[data-test-season]")).toBeNull();
  });

  it("la saison d'essai porte son marqueur et un bandeau permanent « rien n'est publié »", async () => {
    mount();
    fireEvent.click(await screen.findByRole("button", { name: "Charger la saison d'essai" }));
    await screen.findByText("Tableau de bord ouvert", {}, { timeout: 15_000 });
    await waitFor(() => expect(server.puts).toHaveLength(1), { timeout: 15_000 });
    expect(server.puts[0]!.body.doc.kind).toBe("test");
    expect(screen.getByRole("note").textContent).toContain("Saison d'essai : rien n'est publié.");
  });

  it("une saison d'essai déjà sur le serveur est reconnue (bandeau) ; une seule saison par identifiant", async () => {
    server.seasons.set("2026-2027", { version: 3, doc: testSeason([]) });
    mount();
    await screen.findByText("Tableau de bord ouvert", {}, { timeout: 15_000 });
    expect(screen.getByRole("note").textContent).toContain("supprimez d'abord celle-ci");
  });

  it("démarrer une saison dont l'identifiant existe déjà sur le serveur : refusé, avec la marche à suivre", async () => {
    mount();
    const start = await screen.findByRole("button", { name: "Démarrer la saison 2026-2027" });
    // Créée entre-temps depuis un autre appareil.
    server.seasons.set("2026-2027", { version: 1, doc: testSeason([]) });
    fireEvent.click(start);
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain("existe déjà sur le serveur");
    expect(alert.textContent).toContain("Supprimez-la d'abord");
    expect(server.puts).toHaveLength(0);
  });
});
