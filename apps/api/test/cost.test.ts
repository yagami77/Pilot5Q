/**
 * Limite de calcul de l'offre gratuite (10 ms de CPU par requête, une dérivation PBKDF2 en coûte
 * environ 6) : aucune route ne fait plus d'une dérivation dans la même requête.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  ADMIN_LOGIN,
  ADMIN_PASSWORD,
  call,
  createTournament,
  DJ_EMAIL,
  loginResponsable,
  resetDatabase,
  seedResponsable,
} from "./support/api";

let derivations = 0;

beforeEach(async () => {
  await resetDatabase();
  const subtle = crypto.subtle;
  const original = subtle.deriveBits.bind(subtle);
  vi.spyOn(subtle, "deriveBits").mockImplementation((...args) => {
    derivations++;
    return original(...args);
  });
});

afterEach(() => {
  vi.restoreAllMocks();
});

/** Nombre de dérivations PBKDF2 faites pendant `fn`. */
async function counted(fn: () => Promise<unknown>): Promise<number> {
  derivations = 0;
  await fn();
  return derivations;
}

describe("une seule dérivation PBKDF2 par requête", () => {
  it("toutes les routes qui hachent ou vérifient un secret", async () => {
    const setup = await call("POST", "/api/setup", {
      body: {
        code: "code-de-mise-en-service-des-tests",
        login: "premier",
        displayName: "Premier",
        password: "mot de passe du premier",
      },
    });
    expect(setup.status).toBe(201);
    await seedResponsable();
    const session = await loginResponsable();
    const costs: Record<string, number> = {};
    const measure = async (name: string, fn: () => Promise<{ status: number }>, ok: number) => {
      let status = 0;
      costs[name] = await counted(async () => {
        status = (await fn()).status;
      });
      expect(status, name).toBe(ok);
    };

    await measure(
      "connexion",
      () =>
        call("POST", "/api/auth/login", { body: { login: ADMIN_LOGIN, password: ADMIN_PASSWORD } }),
      200,
    );
    await measure(
      "connexion ratée",
      () => call("POST", "/api/auth/login", { body: { login: ADMIN_LOGIN, password: "faux" } }),
      401,
    );
    await measure(
      "connexion d'un compte inconnu",
      () => call("POST", "/api/auth/login", { body: { login: "inconnu", password: "faux" } }),
      401,
    );
    let tournament = { id: "", code: "" };
    costs["création d'un tournoi"] = await counted(async () => {
      tournament = await createTournament(session);
    });
    // Un même email avec plusieurs tournois ouverts : un seul code est essayé.
    await createTournament(session);
    await createTournament(session);
    await measure(
      "connexion du DJ (code faux, trois tournois ouverts)",
      () => call("POST", "/api/auth/dj", { body: { email: DJ_EMAIL, code: "000000" } }),
      401,
    );
    await measure(
      "nouveau code du DJ",
      () => call("POST", `/api/tournaments/${tournament.id}/dj-access`, { session, body: {} }),
      200,
    );
    let token = "";
    await measure(
      "vérification de l'ancien mot de passe",
      async () => {
        const r = await call<{ token: string }>("POST", "/api/auth/password/verify", {
          session,
          body: { currentPassword: ADMIN_PASSWORD },
        });
        token = r.body.token;
        return r;
      },
      200,
    );
    await measure(
      "nouveau mot de passe",
      () =>
        call("POST", "/api/auth/password", {
          session,
          body: { token, newPassword: "nouveau mot de passe long" },
        }),
      200,
    );
    const link = await call<{ link: string }>("POST", "/api/users/invitations", {
      session,
      body: { displayName: "Thierry" },
    });
    const inviteToken = link.body.link.split("/invitation/")[1];
    await measure(
      "acceptation d'une invitation",
      () =>
        call("POST", `/api/invitations/${inviteToken}/accept`, {
          body: { login: "thierry", password: "mot de passe de Thierry" },
        }),
      201,
    );
    const users = await call<{ users: { id: string; login: string }[] }>("GET", "/api/users", {
      session,
    });
    const thierry = users.body.users.find((u) => u.login === "thierry")?.id ?? "";
    const reset = await call<{ link: string }>("POST", `/api/users/${thierry}/reset`, {
      session,
      body: {},
    });
    await measure(
      "réinitialisation par lien",
      () =>
        call("POST", `/api/invitations/${reset.body.link.split("/invitation/")[1]}/accept`, {
          body: { password: "autre mot de passe de Thierry" },
        }),
      200,
    );
    for (const [name, count] of Object.entries(costs)) expect(count, name).toBeLessThanOrEqual(1);
    expect(costs.connexion).toBe(1);
    expect(costs["nouveau mot de passe"]).toBe(1);
  });
});
