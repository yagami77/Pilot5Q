/** Connexions (responsable, directeur de jeu), cookie de session et limite d'essais. */
import { env } from "cloudflare:workers";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { sha256Hex } from "../src/crypto";
import { ATTEMPT_WINDOW_MS, MAX_ATTEMPTS_PER_ACCOUNT } from "../src/ratelimit";
import { RESPONSABLE_SESSION_MS } from "../src/session";

import {
  ADMIN_LOGIN,
  ADMIN_PASSWORD,
  call,
  createTournament,
  DJ_EMAIL,
  errorCode,
  loginDj,
  loginResponsable,
  resetDatabase,
  seedResponsable,
} from "./support/api";

beforeEach(async () => {
  await resetDatabase();
  await seedResponsable();
});

afterEach(() => {
  vi.useRealTimers();
});

const badLogin = () =>
  call("POST", "/api/auth/login", { body: { login: ADMIN_LOGIN, password: "mauvais" } });

describe("santé", () => {
  it("GET /api/health répond sans connexion", async () => {
    const response = await call("GET", "/api/health");
    expect(response.status).toBe(200);
    expect(response.body).toEqual({ status: "ok", db: true, environment: "production" });
    const staging = await call("GET", "/api/health", { env: { ENVIRONMENT: "staging" } });
    expect(staging.body).toEqual({ status: "ok", db: true, environment: "staging" });
  });

  it("une adresse inconnue de l'API répond 404 en JSON", async () => {
    const response = await call("GET", "/api/inconnu");
    expect(response.status).toBe(404);
    expect(errorCode(response)).toBe("not_found");
  });
});

describe("connexion du responsable", () => {
  it("ouvre une session par cookie HttpOnly, Secure, SameSite=Lax, Path=/", async () => {
    const response = await call("POST", "/api/auth/login", {
      body: { login: ADMIN_LOGIN, password: ADMIN_PASSWORD },
    });
    expect(response.status).toBe(200);
    expect(response.body).toMatchObject({
      user: { role: "responsable", login: ADMIN_LOGIN, name: "Responsable national" },
      tournamentId: null,
    });
    const cookie = response.headers.get("Set-Cookie") ?? "";
    expect(cookie).toMatch(/^__Host-pilot5q_session=[A-Za-z0-9_-]{43};/);
    expect(cookie).toContain("HttpOnly");
    expect(cookie).toContain("Secure");
    expect(cookie).toContain("SameSite=Lax");
    expect(cookie).toContain("Path=/");
    expect(cookie).not.toContain("Domain");
    expect(response.headers.get("Cache-Control")).toBe("no-store");
  });

  it("ne stocke que le hachage du jeton, jamais le jeton", async () => {
    const token = await loginResponsable();
    const { results } = await env.DB.prepare("SELECT token_hash, tournament_id FROM sessions").all<{
      token_hash: string;
      tournament_id: string | null;
    }>();
    expect(results).toHaveLength(1);
    expect(results[0]?.token_hash).toBe(await sha256Hex(token));
    expect(results[0]?.token_hash).not.toContain(token);
    expect(results[0]?.tournament_id).toBeNull();
  });

  it("GET /api/auth/me rend la session, 401 sans cookie ou avec un jeton inconnu", async () => {
    const token = await loginResponsable();
    const me = await call("GET", "/api/auth/me", { session: token });
    expect(me.status).toBe(200);
    expect(me.body).toMatchObject({ user: { role: "responsable" }, tournamentId: null });
    expect((await call("GET", "/api/auth/me")).status).toBe(401);
    const forged = await call("GET", "/api/auth/me", { session: "jeton-invente" });
    expect(forged.status).toBe(401);
    expect(errorCode(forged)).toBe("unauthorized");
  });

  it("refuse un mauvais mot de passe et un identifiant inconnu par la même réponse", async () => {
    const wrong = await badLogin();
    const unknown = await call("POST", "/api/auth/login", {
      body: { login: "personne", password: ADMIN_PASSWORD },
    });
    expect(wrong.status).toBe(401);
    expect(unknown.status).toBe(401);
    expect(wrong.body).toEqual(unknown.body);
    expect(errorCode(wrong)).toBe("invalid_credentials");
    expect(wrong.cookie).toBeNull();
  });

  it("l'identifiant ne dépend pas de la casse", async () => {
    const response = await call("POST", "/api/auth/login", {
      body: { login: ADMIN_LOGIN.toUpperCase(), password: ADMIN_PASSWORD },
    });
    expect(response.status).toBe(200);
  });

  it("la déconnexion ferme la session et efface le cookie", async () => {
    const token = await loginResponsable();
    const out = await call("POST", "/api/auth/logout", { session: token });
    expect(out.status).toBe(200);
    expect(out.headers.get("Set-Cookie")).toContain("Max-Age=0");
    expect((await call("GET", "/api/auth/me", { session: token })).status).toBe(401);
    const { results } = await env.DB.prepare("SELECT token_hash FROM sessions").all();
    expect(results).toHaveLength(0);
  });

  it("une session expirée ne vaut plus rien", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-12-01T10:00:00Z"));
    const token = await loginResponsable();
    vi.setSystemTime(Date.now() + RESPONSABLE_SESSION_MS - 60_000);
    expect((await call("GET", "/api/auth/me", { session: token })).status).toBe(200);
    vi.setSystemTime(Date.now() + 120_000);
    expect((await call("GET", "/api/auth/me", { session: token })).status).toBe(401);
  });

  it("refuse un corps qui n'est pas du JSON et une requête venue d'un autre site", async () => {
    const form = await call("POST", "/api/auth/login", {
      body: "login=responsable&password=x",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
    });
    expect(form.status).toBe(415);
    const invalid = await call("POST", "/api/auth/login", { body: "{pas du json" });
    expect(invalid.status).toBe(400);
    const foreign = await call("POST", "/api/auth/login", {
      body: { login: ADMIN_LOGIN, password: ADMIN_PASSWORD },
      headers: { Origin: "https://ailleurs.example" },
    });
    expect(foreign.status).toBe(403);
    expect(errorCode(foreign)).toBe("cross_origin");
    expect(foreign.cookie).toBeNull();
    expect(foreign.headers.get("Access-Control-Allow-Origin")).toBeNull();
  });
});

describe("limite d'essais du responsable", () => {
  it("bloque après trop d'échecs, même avec le bon mot de passe, puis rouvre", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    // Début d'une tranche de 15 minutes : le calcul de la fenêtre est déterministe.
    const start =
      Math.ceil(Date.parse("2026-12-01T10:00:00Z") / ATTEMPT_WINDOW_MS) * ATTEMPT_WINDOW_MS;
    vi.setSystemTime(start);
    for (let i = 0; i < MAX_ATTEMPTS_PER_ACCOUNT; i++) expect((await badLogin()).status).toBe(401);

    const blocked = await call("POST", "/api/auth/login", {
      body: { login: ADMIN_LOGIN, password: ADMIN_PASSWORD },
    });
    expect(blocked.status).toBe(429);
    expect(errorCode(blocked)).toBe("too_many_attempts");
    expect(Number(blocked.headers.get("Retry-After"))).toBeGreaterThan(0);
    expect(blocked.cookie).toBeNull();

    // Un essai bloqué n'écrit rien : le compteur n'avance plus.
    await badLogin();
    const row = await env.DB.prepare("SELECT count FROM auth_attempts WHERE key = ?1")
      .bind(`login:account:${ADMIN_LOGIN}`)
      .first<{ count: number }>();
    expect(row?.count).toBe(MAX_ATTEMPTS_PER_ACCOUNT);

    vi.setSystemTime(start + ATTEMPT_WINDOW_MS / 2);
    expect((await badLogin()).status).toBe(429);

    // Fenêtre glissante : au dixième de la tranche suivante, les 5 échecs comptent encore pour
    // 4,5 — un seul essai est rendu, et il suffit à bloquer de nouveau (une fenêtre fixe aurait
    // tout oublié au changement de tranche).
    vi.setSystemTime(start + ATTEMPT_WINDOW_MS + ATTEMPT_WINDOW_MS / 10);
    expect((await badLogin()).status).toBe(401);
    const good = () =>
      call("POST", "/api/auth/login", { body: { login: ADMIN_LOGIN, password: ADMIN_PASSWORD } });
    expect((await good()).status).toBe(429);

    // Une tranche plus tard, il ne reste que l'échec isolé : la connexion passe.
    vi.setSystemTime(start + 2 * ATTEMPT_WINDOW_MS + ATTEMPT_WINDOW_MS / 10);
    expect((await good()).status).toBe(200);
  });

  it("une connexion réussie remet le compteur à zéro", async () => {
    for (let i = 0; i < MAX_ATTEMPTS_PER_ACCOUNT - 1; i++) await badLogin();
    await loginResponsable();
    for (let i = 0; i < MAX_ATTEMPTS_PER_ACCOUNT - 1; i++)
      expect((await badLogin()).status).toBe(401);
    expect(
      (
        await call("POST", "/api/auth/login", {
          body: { login: ADMIN_LOGIN, password: ADMIN_PASSWORD },
        })
      ).status,
    ).toBe(200);
  });

  it("le blocage d'un compte ne bloque pas les autres", async () => {
    await seedResponsable("adjoint", "autre mot de passe");
    for (let i = 0; i < MAX_ATTEMPTS_PER_ACCOUNT; i++) await badLogin();
    expect((await badLogin()).status).toBe(429);
    const other = await call("POST", "/api/auth/login", {
      body: { login: "adjoint", password: "autre mot de passe" },
    });
    expect(other.status).toBe(200);
  });
});

describe("connexion du directeur de jeu", () => {
  it("le code à 6 chiffres est renvoyé une seule fois et n'est stocké que haché", async () => {
    const admin = await loginResponsable();
    const tournament = await createTournament(admin);
    expect(tournament.code).toMatch(/^\d{6}$/);
    const row = await env.DB.prepare("SELECT * FROM tournaments WHERE id = ?1")
      .bind(tournament.id)
      .first<Record<string, unknown>>();
    expect(JSON.stringify(row)).not.toContain(tournament.code);
    expect(row?.dj_code_hash).toEqual(expect.any(String));
    expect(row?.dj_code_salt).toEqual(expect.any(String));
    expect(row?.dj_code_iterations).toBe(1000);
    const read = await call("GET", `/api/tournaments/${tournament.id}`, { session: admin });
    expect(JSON.stringify(read.body)).not.toContain(tournament.code);
    expect(JSON.stringify(read.body)).not.toContain(String(row?.dj_code_hash));
  });

  it("ouvre une session limitée à son tournoi", async () => {
    const admin = await loginResponsable();
    const tournament = await createTournament(admin);
    const response = await call("POST", "/api/auth/dj", {
      body: { email: DJ_EMAIL.toUpperCase(), code: tournament.code },
    });
    expect(response.status).toBe(200);
    expect(response.body).toMatchObject({
      user: { role: "dj", login: DJ_EMAIL, name: "Directeur de jeu" },
      tournamentId: tournament.id,
    });
    expect(response.headers.get("Set-Cookie")).toContain("HttpOnly");
    const me = await call("GET", "/api/auth/me", { session: response.cookie });
    expect(me.body).toMatchObject({ tournamentId: tournament.id });
    const stored = await env.DB.prepare("SELECT tournament_id FROM sessions WHERE token_hash = ?1")
      .bind(await sha256Hex(response.cookie ?? ""))
      .first<{ tournament_id: string }>();
    expect(stored?.tournament_id).toBe(tournament.id);
  });

  it("avec deux tournois pour le même email : le plus récent, ou celui désigné", async () => {
    const admin = await loginResponsable();
    const first = await createTournament(admin, { id: "tournoi-a" });
    const second = await createTournament(admin, { id: "tournoi-b" });
    const b = await call("GET", "/api/auth/me", { session: await loginDj(DJ_EMAIL, second.code) });
    expect(b.body).toMatchObject({ tournamentId: "tournoi-b" });
    // Un seul code est essayé par requête (une dérivation PBKDF2) : l'autre tournoi se désigne.
    const plain = await call("POST", "/api/auth/dj", {
      body: { email: DJ_EMAIL, code: first.code },
    });
    expect(plain.status).toBe(401);
    const named = await call("POST", "/api/auth/dj", {
      body: { email: DJ_EMAIL, code: first.code, tournamentId: "tournoi-a" },
    });
    expect(named.status).toBe(200);
    const a = await call("GET", "/api/auth/me", { session: named.cookie });
    expect(a.body).toMatchObject({ tournamentId: "tournoi-a" });
  });

  it("refuse un mauvais code, un email inconnu et un code expiré", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-10-29T08:00:00Z"));
    const admin = await loginResponsable();
    const tournament = await createTournament(admin);
    const wrongCode = tournament.code === "000000" ? "000001" : "000000";
    const wrong = await call("POST", "/api/auth/dj", {
      body: { email: DJ_EMAIL, code: wrongCode },
    });
    expect(wrong.status).toBe(401);
    expect(errorCode(wrong)).toBe("invalid_credentials");
    const unknown = await call("POST", "/api/auth/dj", {
      body: { email: "inconnu@example.org", code: tournament.code },
    });
    expect(unknown.status).toBe(401);
    const malformed = await call("POST", "/api/auth/dj", { body: { email: DJ_EMAIL, code: "12" } });
    expect(malformed.status).toBe(400);
    // Le code expire le lendemain soir du dernier jour du tournoi (1er novembre 2026).
    vi.setSystemTime(new Date("2026-11-02T23:00:00Z"));
    expect(
      (await call("POST", "/api/auth/dj", { body: { email: DJ_EMAIL, code: tournament.code } }))
        .status,
    ).toBe(200);
    vi.setSystemTime(new Date("2026-11-03T00:30:00Z"));
    const expired = await call("POST", "/api/auth/dj", {
      body: { email: DJ_EMAIL, code: tournament.code },
    });
    expect(expired.status).toBe(401);
  });

  it("bloque après trop d'essais de code", async () => {
    const admin = await loginResponsable();
    const tournament = await createTournament(admin);
    const wrongCode = tournament.code === "000000" ? "000001" : "000000";
    for (let i = 0; i < MAX_ATTEMPTS_PER_ACCOUNT; i++) {
      const response = await call("POST", "/api/auth/dj", {
        body: { email: DJ_EMAIL, code: wrongCode },
      });
      expect(response.status).toBe(401);
    }
    const blocked = await call("POST", "/api/auth/dj", {
      body: { email: DJ_EMAIL, code: tournament.code },
    });
    expect(blocked.status).toBe(429);
    expect(errorCode(blocked)).toBe("too_many_attempts");
  });

  it("un nouveau code remplace l'ancien et ferme les sessions ouvertes avec lui", async () => {
    const admin = await loginResponsable();
    const tournament = await createTournament(admin);
    const dj = await loginDj(DJ_EMAIL, tournament.code);
    const refused = await call("POST", `/api/tournaments/${tournament.id}/dj-access`, {
      session: dj,
      body: {},
    });
    expect(refused.status).toBe(403);
    const renewed = await call<{ djAccess: { code: string; email: string } }>(
      "POST",
      `/api/tournaments/${tournament.id}/dj-access`,
      { session: admin, body: {} },
    );
    expect(renewed.status).toBe(200);
    expect(renewed.body.djAccess.email).toBe(DJ_EMAIL);
    expect(renewed.body.djAccess.code).toMatch(/^\d{6}$/);
    expect((await call("GET", "/api/auth/me", { session: dj })).status).toBe(401);
    if (renewed.body.djAccess.code !== tournament.code) {
      const old = await call("POST", "/api/auth/dj", {
        body: { email: DJ_EMAIL, code: tournament.code },
      });
      expect(old.status).toBe(401);
    }
    await loginDj(DJ_EMAIL, renewed.body.djAccess.code);
  });
});
