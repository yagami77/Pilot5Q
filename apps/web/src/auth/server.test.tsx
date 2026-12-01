/**
 * Mode serveur : détection, fournisseur d'authentification du serveur, et aiguillage des
 * connexions — le compte et les accès de démonstration restent locaux, tout le reste passe par
 * le serveur ; hors ligne, la session connue de l'appareil est gardée.
 */
import { act, renderHook, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { setStorageScope, storageKey, storageScope } from "@/lib/storageScope";
import { ApiError, NetworkError, type ApiClient } from "@/server/api";
import { detectMode, rememberedMode } from "@/server/mode";

import { SessionProvider, useAuth } from "./context";
import { LocalAuthProvider, memoryStore } from "./local";
import { DEMO_ACCOUNT } from "./provider";
import { memorySessionCache, ServerAuthProvider } from "./server";

const ADMIN = { id: "u1", role: "responsable" as const, login: "a.casal", name: "Alberto Casal" };
const DJ = { id: "u2", role: "dj" as const, login: "dj@club.example", name: "DUPONT JEAN" };
const TOURNAMENT = {
  id: "tn2-2026-2027-abc",
  seasonId: "2026-2027",
  stage: 2,
  name: "TN 2",
  city: "Ronchin",
  headSeq: 9,
  rev: 1,
  closureStatus: "open",
  djEmail: DJ.login,
  djCodeExpiresAt: "2026-11-02T23:59:59.999Z",
  djAccess: true,
  djLockedAt: null,
  createdAt: "2026-10-01T10:00:00.000Z",
  updatedAt: "2026-10-01T10:00:00.000Z",
};

/** Faux serveur d'authentification, avec le journal de ses appels. */
class FakeAuthApi implements ApiClient {
  calls: { method: string; path: string; body?: unknown }[] = [];
  down = false;
  session: { user: typeof ADMIN | typeof DJ; tournamentId: string | null } | null = null;
  needsSetup = false;
  djCode = "123456";

  private enter(method: string, path: string, body?: unknown) {
    this.calls.push({ method, path, body });
    if (this.down) throw new NetworkError();
  }
  private me() {
    if (!this.session) throw new ApiError(401, "unauthorized", "Connexion requise.");
    return { ...this.session, expiresAt: "2026-12-08T10:00:00.000Z" };
  }
  async get<T>(path: string): Promise<T> {
    await Promise.resolve();
    this.enter("GET", path);
    if (path === "/auth/me") return this.me() as T;
    if (path === "/setup/status") return { needsSetup: this.needsSetup, available: true } as T;
    if (path.startsWith("/tournaments/")) return { tournament: TOURNAMENT } as T;
    throw new ApiError(404, "not_found", "Cette adresse n'existe pas.");
  }
  async post<T>(path: string, body?: unknown): Promise<T> {
    await Promise.resolve();
    this.enter("POST", path, body);
    const b = (body ?? {}) as Record<string, string>;
    if (path === "/auth/login") {
      if (b.login !== ADMIN.login || b.password !== "le bon mot de passe")
        throw new ApiError(401, "invalid_credentials", "Identifiant ou mot de passe incorrect.");
      this.session = { user: ADMIN, tournamentId: null };
      return this.me() as T;
    }
    if (path === "/auth/dj") {
      if (b.code !== this.djCode)
        throw new ApiError(
          429,
          "too_many_attempts",
          "Trop d'essais de connexion. Réessayez dans quelques minutes.",
        );
      this.session = { user: DJ, tournamentId: TOURNAMENT.id };
      return this.me() as T;
    }
    if (path === "/auth/logout") {
      this.session = null;
      return { ok: true } as T;
    }
    if (path === "/setup") {
      if (b.code !== "le-code-de-mise-en-service")
        throw new ApiError(403, "invalid_setup_code", "Code de mise en service incorrect.");
      this.needsSetup = false;
      this.session = {
        user: { ...ADMIN, login: b.login!, name: b.displayName! },
        tournamentId: null,
      };
      return this.me() as T;
    }
    if (path === "/auth/password/verify") {
      if (b.currentPassword !== "le bon mot de passe")
        throw new ApiError(401, "invalid_credentials", "Mot de passe actuel incorrect.");
      return { token: "jeton-de-changement", expiresAt: "" } as T;
    }
    if (path === "/auth/password") {
      if (b.token !== "jeton-de-changement")
        throw new ApiError(403, "password_grant_invalid", "Vérification expirée.");
      return { ok: true } as T;
    }
    if (path === "/tournaments")
      return {
        tournament: { ...TOURNAMENT, id: b.id },
        djAccess: { email: DJ.login, code: this.djCode, expiresAt: TOURNAMENT.djCodeExpiresAt },
      } as T;
    if (path.endsWith("/dj-access"))
      return { djAccess: { email: DJ.login, code: "654321", expiresAt: "" } } as T;
    if (path.endsWith("/dj-lock")) return { tournament: TOURNAMENT } as T;
    throw new ApiError(404, "not_found", "Cette adresse n'existe pas.");
  }
  put<T>(): Promise<T> {
    return Promise.reject(new Error("inutilisé"));
  }
  async del<T>(path: string): Promise<T> {
    await Promise.resolve();
    this.enter("DELETE", path);
    return { ok: true } as T;
  }
  patch<T>(): Promise<T> {
    return Promise.reject(new Error("inutilisé"));
  }
  paths(prefix: string) {
    return this.calls.filter((c) => c.path.startsWith(prefix)).map((c) => `${c.method} ${c.path}`);
  }
}

beforeEach(() => {
  window.localStorage.clear();
  setStorageScope("local");
});

describe("détection du mode", () => {
  const answering = (body: string, status = 200) =>
    vi.fn(async () => new Response(body, { status })) as unknown as typeof fetch;

  it("l'API répond : mode serveur, mémorisé pour les démarrages hors ligne", async () => {
    expect(
      await detectMode("https://pilot5q.example", answering('{"status":"ok","db":true}')),
    ).toBe("server");
    expect(rememberedMode()).toBe("server");
    const offline = vi.fn(async () => {
      throw new TypeError("Failed to fetch");
    }) as unknown as typeof fetch;
    expect(await detectMode("https://pilot5q.example", offline)).toBe("server");
  });

  it("pas d'API à cette adresse (page HTML, 404) : mode local", async () => {
    expect(await detectMode("https://pages.example", answering("<!doctype html>", 200))).toBe(
      "local",
    );
    expect(await detectMode("https://pages.example", answering("Not Found", 404))).toBe("local");
    expect(rememberedMode()).toBe("local");
  });

  it("hors ligne au tout premier chargement : mode local", async () => {
    const offline = vi.fn(async () => {
      throw new TypeError("Failed to fetch");
    }) as unknown as typeof fetch;
    expect(await detectMode("https://pilot5q.example", offline)).toBe("local");
  });

  it("une adresse déjà connue comme serveur le reste malgré une réponse étrangère", async () => {
    await detectMode("https://pilot5q.example", answering('{"status":"ok","db":true}'));
    expect(
      await detectMode("https://pilot5q.example", answering("<html>portail wifi</html>")),
    ).toBe("server");
  });
});

describe("fournisseur d'authentification du serveur", () => {
  it("responsable : connexion, session relue, déconnexion ; les refus du serveur sont rendus tels quels", async () => {
    const api = new FakeAuthApi();
    const auth = new ServerAuthProvider(api, memorySessionCache());
    expect(await auth.currentSession()).toBeNull();
    const wrong = await auth.loginResponsable("a.casal", "faux");
    expect(wrong).toMatchObject({ ok: false, message: "Identifiant ou mot de passe incorrect." });
    const ok = await auth.loginResponsable("a.casal", "le bon mot de passe");
    expect(ok).toMatchObject({
      ok: true,
      session: {
        role: "responsable",
        username: "a.casal",
        displayName: "Alberto Casal",
        server: true,
      },
    });
    expect(await auth.currentSession()).toMatchObject({ role: "responsable", server: true });
    await auth.logout();
    expect(await auth.currentSession()).toBeNull();
  });

  it("directeur de jeu : email + code, session limitée à son tournoi ; « trop d'essais » tel quel", async () => {
    const api = new FakeAuthApi();
    const auth = new ServerAuthProvider(api, memorySessionCache());
    const blocked = await auth.loginDj(DJ.login, "000 000");
    expect(blocked).toMatchObject({
      ok: false,
      error: "verrouille",
      message: "Trop d'essais de connexion. Réessayez dans quelques minutes.",
    });
    const ok = await auth.loginDj(" DJ@Club.Example ", "123 456");
    expect(ok).toMatchObject({
      ok: true,
      session: {
        role: "dj",
        email: DJ.login,
        tournamentId: TOURNAMENT.id,
        stageName: "TN 2 2026-2027",
        readOnly: false,
        server: true,
      },
    });
    expect(api.calls.filter((c) => c.path === "/auth/dj").at(-1)?.body).toEqual({
      email: DJ.login,
      code: "123456",
    });
  });

  it("hors ligne avec une session déjà connue : elle est gardée, marquée hors ligne", async () => {
    const api = new FakeAuthApi();
    const cache = memorySessionCache();
    const auth = new ServerAuthProvider(api, cache);
    await auth.loginDj(DJ.login, "123456");
    api.down = true;
    // Nouvelle visite, serveur injoignable.
    const later = new ServerAuthProvider(api, cache);
    expect(await later.currentSession()).toMatchObject({
      role: "dj",
      tournamentId: TOURNAMENT.id,
      offline: true,
    });
    // Sans session connue, personne n'entre.
    expect(await new ServerAuthProvider(api, memorySessionCache()).currentSession()).toBeNull();
    // Le réseau revient et la session a expiré : elle est oubliée.
    api.down = false;
    api.session = null;
    expect(await later.currentSession()).toBeNull();
    expect(cache.read()).toBeNull();
  });

  it("déconnexion hors ligne : refaite auprès du serveur dès qu'il répond", async () => {
    const api = new FakeAuthApi();
    const cache = memorySessionCache();
    const auth = new ServerAuthProvider(api, cache);
    await auth.loginResponsable("a.casal", "le bon mot de passe");
    api.down = true;
    await auth.logout();
    expect(await auth.currentSession()).toBeNull();
    api.down = false;
    expect(api.session).not.toBeNull(); // le cookie vit encore côté serveur
    expect(await auth.currentSession()).toBeNull();
    expect(api.session).toBeNull();
  });

  it("ouverture d'un TN : le code vient du serveur et n'est connu que pendant la visite", async () => {
    const api = new FakeAuthApi();
    const cache = memorySessionCache();
    const auth = new ServerAuthProvider(api, cache);
    const issued = await auth.issueDjAccess({
      stageId: "tn2-2026-2027",
      stageName: "TN 2 2026-2027",
      city: "Ronchin",
      seasonId: "2026-2027",
      tournamentId: TOURNAMENT.id,
      dj: { name: "DUPONT JEAN", email: "DJ@club.example", licence: "", phone: "" },
      stage: 2,
      events: [],
    });
    expect(issued.code).toBe("123456");
    expect((await auth.getDjAccess("tn2-2026-2027", TOURNAMENT.id))?.code).toBe("123456");
    // Autre visite (page rechargée) : le serveur ne redonne pas le code.
    const later = new ServerAuthProvider(api, cache);
    expect((await later.getDjAccess("tn2-2026-2027", TOURNAMENT.id))?.code).toBe("");
    expect((await later.regenerateDjCode("tn2-2026-2027", TOURNAMENT.id))?.code).toBe("654321");
    await later.revokeDjAccess("tn2-2026-2027", TOURNAMENT.id);
    await later.setStageClosed("tn2-2026-2027", "2026-11-02T10:00:00.000Z", TOURNAMENT.id);
    expect(api.paths("/tournaments/")).toEqual(
      expect.arrayContaining([
        `POST /tournaments/${TOURNAMENT.id}/dj-access`,
        `DELETE /tournaments/${TOURNAMENT.id}/dj-access`,
        `POST /tournaments/${TOURNAMENT.id}/dj-lock`,
      ]),
    );
  });

  it("changement de mot de passe en deux requêtes ; le refus du serveur remonte tel quel", async () => {
    const api = new FakeAuthApi();
    const auth = new ServerAuthProvider(api, memorySessionCache());
    await expect(auth.changePassword("a.casal", "nouveau mot de passe", "faux")).rejects.toThrow(
      "Mot de passe actuel incorrect.",
    );
    expect(api.paths("/auth/password")).toEqual(["POST /auth/password/verify"]);
    await expect(
      auth.changePassword("a.casal", "nouveau mot de passe", "le bon mot de passe"),
    ).resolves.toBeUndefined();
    expect(api.paths("/auth/password").slice(1)).toEqual([
      "POST /auth/password/verify",
      "POST /auth/password",
    ]);
    const last = api.calls.at(-1)?.body as Record<string, unknown>;
    // Le nouveau mot de passe part avec le jeton, sans l'ancien.
    expect(last).toEqual({ token: "jeton-de-changement", newPassword: "nouveau mot de passe" });
  });
});

describe("aiguillage des sessions en mode serveur", () => {
  function setup(api = new FakeAuthApi()) {
    const local = new LocalAuthProvider(memoryStore());
    const server = new ServerAuthProvider(api, memorySessionCache());
    const wrapper = ({ children }: { children: ReactNode }) => (
      <SessionProvider provider={local} serverProvider={server} detect={async () => "server"}>
        {children}
      </SessionProvider>
    );
    const view = renderHook(() => useAuth(), { wrapper });
    return { api, local, server, ...view };
  }

  it("le compte de démonstration reste local : rien n'est envoyé au serveur", async () => {
    const { api, result } = setup();
    await waitFor(() => expect(result.current.ready).toBe(true));
    expect(result.current.mode).toBe("server");
    await act(async () => {
      const r = await result.current.loginResponsable(DEMO_ACCOUNT.username, DEMO_ACCOUNT.password);
      expect(r.ok).toBe(true);
    });
    expect(result.current.session).toMatchObject({ role: "responsable", username: "responsable" });
    expect(result.current.session).not.toHaveProperty("server");
    expect(api.paths("/auth/login")).toEqual([]);
    // Ses données vont sous les clés locales, distinctes de celles d'une session serveur.
    expect(storageScope()).toBe("local");
    expect(storageKey("season:2026-2027")).toBe("pilot5q:season:2026-2027");
  });

  it("un autre identifiant ouvre une session sur le serveur, sous ses propres clés", async () => {
    const { api, result } = setup();
    await waitFor(() => expect(result.current.ready).toBe(true));
    await act(async () => {
      await result.current.loginResponsable("a.casal", "le bon mot de passe");
    });
    expect(result.current.session).toMatchObject({ role: "responsable", server: true });
    expect(api.paths("/auth/login")).toEqual(["POST /auth/login"]);
    expect(storageScope()).toBe("server");
    expect(storageKey("season:2026-2027")).toBe("pilot5q:srv:season:2026-2027");
    await act(async () => {
      await result.current.logout();
    });
    expect(result.current.session).toBeNull();
    expect(storageScope()).toBe("local");
    expect(api.session).toBeNull();
  });

  it("la démonstration et un accès de DJ ouvert par elle restent locaux", async () => {
    const { api, local, result } = setup();
    await waitFor(() => expect(result.current.ready).toBe(true));
    const access = await local.issueDjAccess({
      stageId: "tn2-2026-2027",
      stageName: "TN 2 2026-2027",
      city: "Ronchin",
      seasonId: "2026-2027",
      tournamentId: "tn2-local",
      dj: { name: "DEMO DJ", email: "demo@club.example", licence: "", phone: "" },
    });
    await act(async () => {
      const r = await result.current.loginDj("demo@club.example", access.code);
      expect(r.ok).toBe(true);
    });
    expect(result.current.session).toMatchObject({ role: "dj", tournamentId: "tn2-local" });
    expect(api.paths("/auth/dj")).toEqual([]);
    await act(async () => {
      await result.current.startDemo();
    });
    expect(result.current.session).toMatchObject({ role: "demo" });
    // Seule la lecture de session du démarrage a touché le serveur : aucune connexion.
    expect(api.calls.filter((c) => c.method !== "GET")).toEqual([]);
    expect(storageScope()).toBe("local");
  });

  it("un DJ inconnu de ce navigateur se connecte sur le serveur", async () => {
    const { api, result } = setup();
    await waitFor(() => expect(result.current.ready).toBe(true));
    await act(async () => {
      const r = await result.current.loginDj(DJ.login, "123456");
      expect(r.ok).toBe(true);
    });
    expect(result.current.session).toMatchObject({ role: "dj", server: true });
    expect(api.paths("/auth/dj")).toEqual(["POST /auth/dj"]);
  });

  it("première mise en service : proposée tant qu'aucun responsable n'existe, puis session ouverte", async () => {
    const api = new FakeAuthApi();
    api.needsSetup = true;
    const { result } = setup(api);
    await waitFor(() => expect(result.current.ready).toBe(true));
    expect(result.current.setup).toEqual({ needsSetup: true, available: true });
    const input = {
      login: "a.casal",
      displayName: "Alberto Casal",
      password: "un mot de passe long",
    };
    await act(async () => {
      const wrong = await result.current.completeSetup({ ...input, code: "mauvais" });
      expect(wrong).toMatchObject({ ok: false, message: "Code de mise en service incorrect." });
    });
    expect(result.current.session).toBeNull();
    await act(async () => {
      const r = await result.current.completeSetup({
        ...input,
        code: "le-code-de-mise-en-service",
      });
      expect(r.ok).toBe(true);
    });
    expect(result.current.session).toMatchObject({ role: "responsable", server: true });
    expect(result.current.setup?.needsSetup).toBe(false);
  });

  it("en mode local, rien ne part vers le serveur", async () => {
    const api = new FakeAuthApi();
    const local = new LocalAuthProvider(memoryStore());
    const server = new ServerAuthProvider(api, memorySessionCache());
    const wrapper = ({ children }: { children: ReactNode }) => (
      <SessionProvider provider={local} serverProvider={server}>
        {children}
      </SessionProvider>
    );
    const { result } = renderHook(() => useAuth(), { wrapper });
    await waitFor(() => expect(result.current.ready).toBe(true));
    expect(result.current.mode).toBe("local");
    await act(async () => {
      await result.current.loginResponsable("a.casal", "le bon mot de passe");
      await result.current.loginDj(DJ.login, "123456");
    });
    expect(result.current.session).toBeNull();
    expect(api.calls).toEqual([]);
  });
});
