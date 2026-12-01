/**
 * Comptes des responsables : liste, invitations, acceptation d'un lien, désactivation, rôle
 * d'administrateur, réinitialisation. Chaque route et chaque refus.
 */
import { env } from "cloudflare:workers";
import { beforeEach, describe, expect, it } from "vitest";

import { sha256Hex } from "../src/crypto";
import { MAX_INVITATION_ATTEMPTS_PER_IP } from "../src/ratelimit";

import {
  ADMIN_PASSWORD,
  call,
  createTournament,
  errorCode,
  loginDj,
  loginResponsable,
  ORIGIN,
  resetDatabase,
  seedResponsable,
} from "./support/api";

const PASSWORD = "mot de passe de Thierry";
let adminId: string;
let admin: string;

interface UserBody {
  id: string;
  login: string;
  name: string;
  admin: boolean;
  disabledAt: string | null;
  lastLoginAt: string | null;
  createdAt: string;
  me: boolean;
}
interface LinkBody {
  invitation: { id: string; kind: string; displayName: string; expiresAt: string };
  link: string;
}

const invite = (session: string | null, displayName: unknown = "Thierry Martin") =>
  call<LinkBody>("POST", "/api/users/invitations", { session, body: { displayName } });
const tokenOf = (link: string) => link.split("/invitation/")[1] ?? "";
const accept = (token: string, body: Record<string, unknown>, ip = "203.0.113.7") =>
  call("POST", `/api/invitations/${token}/accept`, {
    body,
    headers: { "CF-Connecting-IP": ip },
  });
const listUsers = (session: string) =>
  call<{ users: UserBody[] }>("GET", "/api/users", { session });
const patch = (session: string, id: string, body: Record<string, unknown>) =>
  call<{ user: UserBody }>("PATCH", `/api/users/${id}`, { session, body });

/** Invite Thierry et accepte le lien : rend son identifiant et sa session. */
async function inviteThierry(): Promise<{ id: string; session: string }> {
  const created = await invite(admin);
  const accepted = await accept(tokenOf(created.body.link), {
    login: "thierry",
    password: PASSWORD,
  });
  if (accepted.status !== 201 || !accepted.cookie) throw new Error(`refus ${accepted.status}`);
  return { id: (accepted.body as { user: { id: string } }).user.id, session: accepted.cookie };
}

beforeEach(async () => {
  await resetDatabase();
  adminId = await seedResponsable("alberto", ADMIN_PASSWORD, { name: "Alberto Casal" });
  admin = await loginResponsable("alberto");
});

describe("administrateur", () => {
  it("GET /api/auth/me dit si l'utilisateur est administrateur", async () => {
    const me = await call("GET", "/api/auth/me", { session: admin });
    expect(me.body).toMatchObject({ user: { login: "alberto", admin: true } });
    await seedResponsable("simple", "mot de passe du simple", { admin: false });
    const simple = await loginResponsable("simple", "mot de passe du simple");
    const other = await call("GET", "/api/auth/me", { session: simple });
    expect(other.body).toMatchObject({ user: { login: "simple", admin: false } });
  });

  it("les routes des comptes exigent un administrateur", async () => {
    await seedResponsable("simple", "mot de passe du simple", { admin: false });
    const simple = await loginResponsable("simple", "mot de passe du simple");
    const tournament = await createTournament(admin);
    const dj = await loginDj(tournament.email, tournament.code);
    const routes: [string, string, unknown?][] = [
      ["GET", "/api/users"],
      ["GET", "/api/users/invitations"],
      ["POST", "/api/users/invitations", { displayName: "X" }],
      ["DELETE", "/api/users/invitations/inconnue"],
      ["PATCH", `/api/users/${adminId}`, { admin: false }],
      ["POST", `/api/users/${adminId}/reset`, {}],
    ];
    for (const [method, path, body] of routes) {
      expect((await call(method, path, { body })).status, `${method} ${path}`).toBe(401);
      const refused = await call(method, path, { session: simple, body });
      expect(refused.status, `${method} ${path}`).toBe(403);
      expect(errorCode(refused)).toBe("not_admin");
      expect((await call(method, path, { session: dj, body })).status).toBe(403);
    }
  });
});

describe("GET /api/users", () => {
  it("liste les responsables sans aucun hachage", async () => {
    await inviteThierry();
    const response = await listUsers(admin);
    expect(response.status).toBe(200);
    expect(response.body.users.map((u) => [u.login, u.name, u.admin, u.me])).toEqual([
      ["alberto", "Alberto Casal", true, true],
      ["thierry", "Thierry Martin", false, false],
    ]);
    expect(response.body.users[0]?.lastLoginAt).toBeTruthy();
    const text = JSON.stringify(response.body);
    for (const word of ["hash", "salt", "iterations", "password"]) expect(text).not.toContain(word);
    // Les directeurs de jeu n'y figurent pas.
    await createTournament(admin);
    expect((await listUsers(admin)).body.users).toHaveLength(2);
  });
});

describe("invitations", () => {
  it("crée un lien à usage unique, valable 7 jours, donné une seule fois", async () => {
    const created = await invite(admin);
    expect(created.status).toBe(201);
    expect(created.body.link).toMatch(new RegExp(`^${ORIGIN}/invitation/[A-Za-z0-9_-]{43}$`));
    const left = Date.parse(created.body.invitation.expiresAt) - Date.now();
    expect(left).toBeGreaterThan(6.9 * 24 * 3600 * 1000);
    expect(left).toBeLessThanOrEqual(7 * 24 * 3600 * 1000);
    // En base : l'empreinte du jeton, jamais le jeton.
    const token = tokenOf(created.body.link);
    const row = await env.DB.prepare("SELECT * FROM invitations").first<Record<string, unknown>>();
    expect(row?.token_hash).toBe(await sha256Hex(token));
    expect(JSON.stringify(row)).not.toContain(token);
    // La liste des invitations en attente ne redonne pas le lien.
    const pending = await call<{ invitations: Record<string, unknown>[] }>(
      "GET",
      "/api/users/invitations",
      { session: admin },
    );
    expect(pending.body.invitations).toHaveLength(1);
    expect(pending.body.invitations[0]).toMatchObject({
      kind: "invite",
      displayName: "Thierry Martin",
      createdBy: "Alberto Casal",
    });
    expect(JSON.stringify(pending.body)).not.toContain(token);
  });

  it("exige le nom prévu", async () => {
    expect((await invite(admin, "")).status).toBe(400);
    expect((await invite(admin, 42)).status).toBe(400);
  });

  it("GET /api/invitations/:jeton : public, dit si le lien est valable", async () => {
    const created = await invite(admin);
    const read = await call("GET", `/api/invitations/${tokenOf(created.body.link)}`);
    expect(read.status).toBe(200);
    expect(read.body).toMatchObject({ kind: "invite", displayName: "Thierry Martin", login: null });
    const bogus = await call("GET", `/api/invitations/${"A".repeat(43)}`);
    expect(bogus.status).toBe(404);
    expect(errorCode(bogus)).toBe("invitation_not_found");
    expect((await call("GET", "/api/invitations/xxx")).status).toBe(404);
  });

  it("accepter : crée le compte (non administrateur), ouvre la session, puis le lien ne sert plus", async () => {
    const created = await invite(admin);
    const token = tokenOf(created.body.link);
    const accepted = await accept(token, { login: "Thierry", password: PASSWORD });
    expect(accepted.status).toBe(201);
    expect(accepted.body).toMatchObject({
      user: { role: "responsable", login: "thierry", name: "Thierry Martin", admin: false },
      kind: "invite",
    });
    expect(accepted.cookie).toBeTruthy();
    const me = await call("GET", "/api/auth/me", { session: accepted.cookie });
    expect(me.body).toMatchObject({ user: { login: "thierry", admin: false } });
    // Connexion ordinaire ensuite.
    expect((await loginResponsable("thierry", PASSWORD)).length).toBeGreaterThan(20);
    // Le lien a servi.
    const again = await call("GET", `/api/invitations/${token}`);
    expect(again.status).toBe(410);
    expect(errorCode(again)).toBe("invitation_used");
    const twice = await accept(token, { login: "autre", password: PASSWORD });
    expect(twice.status).toBe(410);
    expect(errorCode(twice)).toBe("invitation_used");
    // Plus en attente.
    const pending = await call<{ invitations: unknown[] }>("GET", "/api/users/invitations", {
      session: admin,
    });
    expect(pending.body.invitations).toHaveLength(0);
  });

  it("refuse un mot de passe court, un identifiant invalide, réservé ou déjà pris", async () => {
    const token = tokenOf((await invite(admin)).body.link);
    const short = await accept(token, { login: "thierry", password: "onze-caract" });
    expect(short.status).toBe(400);
    expect((await accept(token, { login: "é", password: PASSWORD })).status).toBe(400);
    const reserved = await accept(token, { login: "responsable", password: PASSWORD });
    expect(reserved.status).toBe(400);
    expect(JSON.stringify(reserved.body)).toContain("démonstration");
    const taken = await accept(token, { login: "alberto", password: PASSWORD });
    expect(taken.status).toBe(409);
    expect(errorCode(taken)).toBe("login_taken");
    expect((await accept(token, { password: PASSWORD })).status).toBe(400);
    // Aucun de ces refus n'a consommé le lien.
    expect((await accept(token, { login: "thierry", password: PASSWORD })).status).toBe(201);
  });

  it("un lien expiré est refusé avec un message clair", async () => {
    const token = tokenOf((await invite(admin)).body.link);
    await env.DB.prepare("UPDATE invitations SET expires_at = '2026-01-01T00:00:00.000Z'").run();
    const read = await call("GET", `/api/invitations/${token}`);
    expect(read.status).toBe(410);
    expect(errorCode(read)).toBe("invitation_expired");
    expect(JSON.stringify(read.body)).toContain("7 jours");
    const accepted = await accept(token, { login: "thierry", password: PASSWORD });
    expect(accepted.status).toBe(410);
    expect(errorCode(accepted)).toBe("invitation_expired");
  });

  it("deux acceptations simultanées du même lien : un seul compte", async () => {
    const token = tokenOf((await invite(admin)).body.link);
    const [a, b] = await Promise.all([
      accept(token, { login: "thierry", password: PASSWORD }),
      accept(token, { login: "thierry.bis", password: PASSWORD }),
    ]);
    expect([a.status, b.status].sort()).toEqual([201, 410]);
    expect((await listUsers(admin)).body.users).toHaveLength(2);
  });

  it("limite les essais par adresse IP", async () => {
    for (let i = 0; i < MAX_INVITATION_ATTEMPTS_PER_IP; i++)
      expect((await accept("B".repeat(43), { password: PASSWORD }, "198.51.100.9")).status).toBe(
        404,
      );
    const blocked = await accept("B".repeat(43), { password: PASSWORD }, "198.51.100.9");
    expect(blocked.status).toBe(429);
    expect(blocked.headers.get("Retry-After")).toBeTruthy();
    // Même un lien valable est refusé depuis cette adresse ; une autre adresse passe.
    const token = tokenOf((await invite(admin)).body.link);
    expect(
      (await accept(token, { login: "thierry", password: PASSWORD }, "198.51.100.9")).status,
    ).toBe(429);
    expect((await accept(token, { login: "thierry", password: PASSWORD })).status).toBe(201);
  });

  it("DELETE /api/users/invitations/:id annule un lien en attente", async () => {
    const created = await invite(admin);
    const token = tokenOf(created.body.link);
    const id = created.body.invitation.id;
    expect((await call("DELETE", `/api/users/invitations/${id}`, { session: admin })).status).toBe(
      200,
    );
    expect((await call("GET", `/api/invitations/${token}`)).status).toBe(404);
    expect((await accept(token, { login: "thierry", password: PASSWORD })).status).toBe(404);
    expect((await call("DELETE", `/api/users/invitations/${id}`, { session: admin })).status).toBe(
      404,
    );
    // Un lien déjà utilisé ne s'annule plus.
    const used = await invite(admin, "Autre");
    await accept(tokenOf(used.body.link), { login: "autre", password: PASSWORD });
    const late = await call("DELETE", `/api/users/invitations/${used.body.invitation.id}`, {
      session: admin,
    });
    expect(late.status).toBe(404);
  });
});

describe("PATCH /api/users/:id", () => {
  it("désactiver ferme les sessions du compte et refuse ses connexions ; réactiver les rend", async () => {
    const thierry = await inviteThierry();
    expect((await call("GET", "/api/auth/me", { session: thierry.session })).status).toBe(200);
    const disabled = await patch(admin, thierry.id, { disabled: true });
    expect(disabled.status).toBe(200);
    expect(disabled.body.user.disabledAt).toBeTruthy();
    expect((await call("GET", "/api/auth/me", { session: thierry.session })).status).toBe(401);
    const login = await call("POST", "/api/auth/login", {
      body: { login: "thierry", password: PASSWORD },
    });
    expect(login.status).toBe(403);
    expect(errorCode(login)).toBe("account_disabled");
    // Une session qui aurait subsisté en base est refusée elle aussi.
    await env.DB.prepare(
      "INSERT INTO sessions (token_hash, user_id, created_at, expires_at) VALUES (?1, ?2, '2026-12-01', '2099-01-01')",
    )
      .bind(await sha256Hex("jeton-reste"), thierry.id)
      .run();
    expect((await call("GET", "/api/auth/me", { session: "jeton-reste" })).status).toBe(401);

    const enabled = await patch(admin, thierry.id, { disabled: false });
    expect(enabled.body.user.disabledAt).toBeNull();
    expect((await loginResponsable("thierry", PASSWORD)).length).toBeGreaterThan(20);
  });

  it("personne ne se désactive soi-même", async () => {
    const self = await patch(admin, adminId, { disabled: true });
    expect(self.status).toBe(409);
    expect(errorCode(self)).toBe("cannot_disable_self");
  });

  it("donner et retirer le rôle d'administrateur, sans jamais retirer le dernier", async () => {
    const thierry = await inviteThierry();
    const last = await patch(admin, adminId, { admin: false });
    expect(last.status).toBe(409);
    expect(errorCode(last)).toBe("last_admin");
    expect((await patch(admin, thierry.id, { admin: true })).body.user.admin).toBe(true);
    const me = await call("GET", "/api/auth/me", { session: thierry.session });
    expect(me.body).toMatchObject({ user: { admin: true } });
    // Thierry, administrateur, retire le rôle à Alberto ; il est alors le dernier.
    expect((await patch(thierry.session, adminId, { admin: false })).status).toBe(200);
    expect((await call("GET", "/api/users", { session: admin })).status).toBe(403);
    expect((await patch(thierry.session, thierry.id, { admin: false })).status).toBe(409);
    // Un administrateur désactivé ne compte pas : désactiver Alberto puis lui rendre le rôle.
    expect((await patch(thierry.session, adminId, { disabled: true })).status).toBe(200);
    expect((await patch(thierry.session, thierry.id, { admin: false })).status).toBe(409);
  });

  it("refuse une demande vide ou mal formée, un compte inconnu ou de directeur de jeu", async () => {
    expect((await patch(admin, adminId, {})).status).toBe(400);
    expect((await patch(admin, adminId, { admin: "oui" })).status).toBe(400);
    expect((await patch(admin, adminId, { disabled: 1 })).status).toBe(400);
    expect((await patch(admin, "inconnu", { disabled: true })).status).toBe(404);
    const tournament = await createTournament(admin);
    const dj = await env.DB.prepare("SELECT id FROM users WHERE role = 'dj'").first<{
      id: string;
    }>();
    expect(tournament.id).toBeTruthy();
    expect((await patch(admin, dj?.id ?? "", { disabled: true })).status).toBe(404);
  });
});

describe("réinitialisation par lien", () => {
  it("lien à usage unique : nouveau mot de passe, sessions du compte fermées, session ouverte", async () => {
    const thierry = await inviteThierry();
    const created = await call<LinkBody & { invitation: { login: string } }>(
      "POST",
      `/api/users/${thierry.id}/reset`,
      { session: admin, body: {} },
    );
    expect(created.status).toBe(201);
    expect(created.body.invitation).toMatchObject({ kind: "reset", login: "thierry" });
    const token = tokenOf(created.body.link);
    const read = await call("GET", `/api/invitations/${token}`);
    expect(read.body).toMatchObject({
      kind: "reset",
      displayName: "Thierry Martin",
      login: "thierry",
    });
    const NEW = "nouveau mot de passe de Thierry";
    const done = await accept(token, { password: NEW });
    expect(done.status).toBe(200);
    expect(done.body).toMatchObject({ user: { login: "thierry" }, kind: "reset" });
    expect((await call("GET", "/api/auth/me", { session: thierry.session })).status).toBe(401);
    expect((await call("GET", "/api/auth/me", { session: done.cookie })).status).toBe(200);
    expect(
      (await call("POST", "/api/auth/login", { body: { login: "thierry", password: PASSWORD } }))
        .status,
    ).toBe(401);
    expect((await loginResponsable("thierry", NEW)).length).toBeGreaterThan(20);
    expect((await accept(token, { password: "encore un mot de passe" })).status).toBe(410);
  });

  it("un nouveau lien remplace le précédent ; refusé pour un compte désactivé", async () => {
    const thierry = await inviteThierry();
    const first = await call<LinkBody>("POST", `/api/users/${thierry.id}/reset`, {
      session: admin,
      body: {},
    });
    const second = await call<LinkBody>("POST", `/api/users/${thierry.id}/reset`, {
      session: admin,
      body: {},
    });
    expect((await call("GET", `/api/invitations/${tokenOf(first.body.link)}`)).status).toBe(404);
    expect((await call("GET", `/api/invitations/${tokenOf(second.body.link)}`)).status).toBe(200);
    await patch(admin, thierry.id, { disabled: true });
    // La désactivation retire le lien en attente.
    expect((await call("GET", `/api/invitations/${tokenOf(second.body.link)}`)).status).toBe(404);
    const refused = await call("POST", `/api/users/${thierry.id}/reset`, {
      session: admin,
      body: {},
    });
    expect(refused.status).toBe(409);
    expect(errorCode(refused)).toBe("account_disabled");
    expect(
      (await call("POST", "/api/users/inconnu/reset", { session: admin, body: {} })).status,
    ).toBe(404);
  });
});
