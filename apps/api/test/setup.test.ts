/** Première mise en service et changement de mot de passe du responsable. */
import { env } from "cloudflare:workers";
import { beforeEach, describe, expect, it } from "vitest";

import { MAX_SETUP_ATTEMPTS_PER_IP } from "../src/ratelimit";

import {
  ADMIN_LOGIN,
  ADMIN_PASSWORD,
  call,
  createTournament,
  errorCode,
  loginDj,
  loginResponsable,
  resetDatabase,
  seedResponsable,
} from "./support/api";

const CODE = "code-de-mise-en-service-des-tests";
const FIRST = {
  code: CODE,
  login: "a.casal",
  displayName: "Alberto Casal",
  password: "un mot de passe assez long",
};

const setup = (
  body: Record<string, unknown>,
  options: { ip?: string; code?: string | null } = {},
) =>
  call("POST", "/api/setup", {
    body,
    headers: options.ip ? { "CF-Connecting-IP": options.ip } : {},
    ...(options.code !== undefined ? { env: { SETUP_CODE: options.code ?? undefined } } : {}),
  });

beforeEach(async () => {
  await resetDatabase();
});

describe("première mise en service", () => {
  it("GET /api/setup/status : à faire tant qu'aucun responsable n'existe", async () => {
    const before = await call("GET", "/api/setup/status");
    expect(before.status).toBe(200);
    expect(before.body).toEqual({ needsSetup: true, available: true });
    const unset = await call("GET", "/api/setup/status", { env: { SETUP_CODE: undefined } });
    expect(unset.body).toEqual({ needsSetup: true, available: false });
    await seedResponsable();
    expect((await call("GET", "/api/setup/status")).body).toEqual({
      needsSetup: false,
      available: false,
    });
  });

  it("crée le premier responsable, ouvre sa session, et ne sert qu'une fois", async () => {
    const created = await setup(FIRST);
    expect(created.status).toBe(201);
    expect(created.body).toMatchObject({
      user: { role: "responsable", login: "a.casal", name: "Alberto Casal" },
      tournamentId: null,
    });
    expect(created.cookie).toBeTruthy();
    const me = await call("GET", "/api/auth/me", { session: created.cookie });
    expect(me.body).toMatchObject({ user: { login: "a.casal" } });

    // Le mot de passe n'est stocké que haché, avec les réglages PBKDF2 du Worker.
    const row = await env.DB.prepare(
      "SELECT password_hash, password_salt, password_iterations FROM users WHERE login = 'a.casal'",
    ).first<{ password_hash: string; password_salt: string; password_iterations: number }>();
    expect(row?.password_iterations).toBe(1000);
    expect(JSON.stringify(row)).not.toContain(FIRST.password);

    // Il se connecte ensuite normalement.
    const login = await call("POST", "/api/auth/login", {
      body: { login: "A.Casal", password: FIRST.password },
    });
    expect(login.status).toBe(200);

    // Une seconde mise en service est refusée, même avec le bon code.
    const again = await setup({ ...FIRST, login: "autre.compte" });
    expect(again.status).toBe(409);
    expect(errorCode(again)).toBe("already_setup");
    const count = await env.DB.prepare(
      "SELECT count(*) AS n FROM users WHERE role = 'responsable'",
    ).first<{ n: number }>();
    expect(count?.n).toBe(1);
  });

  it("503 avec un message clair tant que le secret SETUP_CODE n'est pas défini, ou trop court", async () => {
    const unset = await setup(FIRST, { code: null });
    expect(unset.status).toBe(503);
    expect(errorCode(unset)).toBe("setup_unavailable");
    expect(JSON.stringify(unset.body)).toContain("SETUP_CODE");
    const short = await setup({ ...FIRST, code: "court" }, { code: "court" });
    expect(short.status).toBe(503);
    const none = await env.DB.prepare("SELECT count(*) AS n FROM users").first<{ n: number }>();
    expect(none?.n).toBe(0);
  });

  it("refuse un mauvais code, puis bloque l'adresse après trop d'essais", async () => {
    for (let i = 0; i < MAX_SETUP_ATTEMPTS_PER_IP; i++) {
      const wrong = await setup(
        { ...FIRST, code: `mauvais-code-numero-${i}` },
        { ip: "203.0.113.9" },
      );
      expect(wrong.status).toBe(403);
      expect(errorCode(wrong)).toBe("invalid_setup_code");
    }
    // Même le bon code est refusé depuis cette adresse…
    const blocked = await setup(FIRST, { ip: "203.0.113.9" });
    expect(blocked.status).toBe(429);
    expect(errorCode(blocked)).toBe("too_many_attempts");
    expect(blocked.headers.get("Retry-After")).toBeTruthy();
    // … mais pas depuis une autre : personne ne peut bloquer la mise en service pour tous.
    expect((await setup(FIRST, { ip: "198.51.100.4" })).status).toBe(201);
  });

  it("refuse un mot de passe de moins de 12 caractères et un identifiant invalide ou réservé", async () => {
    const short = await setup({ ...FIRST, password: "onze-caract" });
    expect(short.status).toBe(400);
    expect(JSON.stringify(short.body)).toContain("12");
    expect((await setup({ ...FIRST, login: "a b" })).status).toBe(400);
    const demo = await setup({ ...FIRST, login: "responsable" });
    expect(demo.status).toBe(400);
    expect(JSON.stringify(demo.body)).toContain("démonstration");
    expect((await setup({ ...FIRST, displayName: " " })).status).toBe(400);
    expect((await setup({ ...FIRST, code: "" })).status).toBe(400);
    const none = await env.DB.prepare("SELECT count(*) AS n FROM users").first<{ n: number }>();
    expect(none?.n).toBe(0);
  });

  it("deux mises en service simultanées : un seul responsable est créé", async () => {
    const [a, b] = await Promise.all([setup(FIRST), setup({ ...FIRST, login: "second.compte" })]);
    expect([a.status, b.status].sort()).toEqual([201, 409]);
  });
});

describe("changement de mot de passe", () => {
  const NEW = "nouveau mot de passe long";
  let admin: string;

  beforeEach(async () => {
    await seedResponsable();
    admin = await loginResponsable();
  });

  const change = (session: string | null, body: Record<string, unknown>) =>
    call("POST", "/api/auth/password", { session, body });

  it("est réservé au responsable connecté", async () => {
    const body = { currentPassword: ADMIN_PASSWORD, newPassword: NEW };
    expect((await change(null, body)).status).toBe(401);
    const tournament = await createTournament(admin);
    const dj = await loginDj(tournament.email, tournament.code);
    expect((await change(dj, body)).status).toBe(403);
  });

  it("change le mot de passe, ferme les autres sessions et garde celle en cours", async () => {
    const other = await loginResponsable();
    const done = await change(admin, { currentPassword: ADMIN_PASSWORD, newPassword: NEW });
    expect(done.status).toBe(200);
    expect((await call("GET", "/api/auth/me", { session: admin })).status).toBe(200);
    expect((await call("GET", "/api/auth/me", { session: other })).status).toBe(401);
    const old = await call("POST", "/api/auth/login", {
      body: { login: ADMIN_LOGIN, password: ADMIN_PASSWORD },
    });
    expect(old.status).toBe(401);
    const fresh = await call("POST", "/api/auth/login", {
      body: { login: ADMIN_LOGIN, password: NEW },
    });
    expect(fresh.status).toBe(200);
  });

  it("refuse un mauvais mot de passe actuel, un nouveau trop court ou identique", async () => {
    const wrong = await change(admin, { currentPassword: "pas le bon", newPassword: NEW });
    expect(wrong.status).toBe(401);
    expect(errorCode(wrong)).toBe("invalid_credentials");
    const short = await change(admin, { currentPassword: ADMIN_PASSWORD, newPassword: "court" });
    expect(short.status).toBe(400);
    const same = await change(admin, {
      currentPassword: ADMIN_PASSWORD,
      newPassword: ADMIN_PASSWORD,
    });
    expect(same.status).toBe(400);
    // Rien n'a changé.
    await loginResponsable();
  });

  it("bloque après trop d'essais ratés sur le mot de passe actuel", async () => {
    for (let i = 0; i < 5; i++)
      expect((await change(admin, { currentPassword: `faux ${i}`, newPassword: NEW })).status).toBe(
        401,
      );
    const blocked = await change(admin, { currentPassword: ADMIN_PASSWORD, newPassword: NEW });
    expect(blocked.status).toBe(429);
  });
});
