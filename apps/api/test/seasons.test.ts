/** Saisons : réservées au responsable, protégées par un verrou optimiste. */
import { beforeEach, describe, expect, it } from "vitest";

import {
  call,
  createTournament,
  errorCode,
  loginDj,
  loginResponsable,
  resetDatabase,
  seedResponsable,
} from "./support/api";

const SEASON = "2026-2027";
const doc = (extra: Record<string, unknown> = {}) => ({
  id: SEASON,
  clubs: [{ id: "ronchin", name: "Académie de Billard de Ronchin" }],
  stages: [],
  ranking: [],
  updatedAt: "2026-12-01T10:00:00.000Z",
  ...extra,
});

let admin: string;

beforeEach(async () => {
  await resetDatabase();
  await seedResponsable();
  admin = await loginResponsable();
});

describe("saisons", () => {
  it("exigent une session de responsable", async () => {
    expect((await call("GET", `/api/seasons/${SEASON}`)).status).toBe(401);
    expect(
      (await call("PUT", `/api/seasons/${SEASON}`, { body: { version: 0, doc: doc() } })).status,
    ).toBe(401);
    const tournament = await createTournament(admin);
    const dj = await loginDj(tournament.email, tournament.code);
    const read = await call("GET", `/api/seasons/${SEASON}`, { session: dj });
    expect(read.status).toBe(403);
    expect(errorCode(read)).toBe("forbidden");
    const write = await call("PUT", `/api/seasons/${SEASON}`, {
      session: dj,
      body: { version: 0, doc: doc() },
    });
    expect(write.status).toBe(403);
  });

  it("404 tant que la saison n'existe pas", async () => {
    const response = await call("GET", `/api/seasons/${SEASON}`, { session: admin });
    expect(response.status).toBe(404);
    expect(errorCode(response)).toBe("not_found");
  });

  it("création en version 0, puis lecture du document tel qu'il a été écrit", async () => {
    const created = await call("PUT", `/api/seasons/${SEASON}`, {
      session: admin,
      body: { version: 0, doc: doc() },
    });
    expect(created.status).toBe(200);
    expect(created.body).toMatchObject({ id: SEASON, version: 1 });
    const read = await call("GET", `/api/seasons/${SEASON}`, { session: admin });
    expect(read.status).toBe(200);
    expect(read.body).toMatchObject({ id: SEASON, version: 1, doc: doc() });
    expect(read.headers.get("Cache-Control")).toBe("no-store");
  });

  it("verrou optimiste : une écriture partie d'une version dépassée est refusée (409)", async () => {
    const put = (version: number, extra: Record<string, unknown>) =>
      call("PUT", `/api/seasons/${SEASON}`, { session: admin, body: { version, doc: doc(extra) } });
    expect((await put(0, { note: "a" })).body).toMatchObject({ version: 1 });
    expect((await put(1, { note: "b" })).body).toMatchObject({ version: 2 });

    // Un second poste, resté sur la version 1, ne doit pas écraser la version 2.
    const stale = await put(1, { note: "c" });
    expect(stale.status).toBe(409);
    expect(errorCode(stale)).toBe("version_conflict");
    expect(stale.body).toMatchObject({ error: { details: { currentVersion: 2 } } });

    // Créer une saison qui existe déjà est aussi un conflit.
    const again = await put(0, { note: "d" });
    expect(again.status).toBe(409);
    expect(again.body).toMatchObject({ error: { details: { currentVersion: 2 } } });

    const read = await call("GET", `/api/seasons/${SEASON}`, { session: admin });
    expect(read.body).toMatchObject({ version: 2, doc: { note: "b" } });
  });

  it("deux écritures simultanées de la même version : une seule passe", async () => {
    await call("PUT", `/api/seasons/${SEASON}`, {
      session: admin,
      body: { version: 0, doc: doc() },
    });
    const put = (note: string) =>
      call("PUT", `/api/seasons/${SEASON}`, {
        session: admin,
        body: { version: 1, doc: doc({ note }) },
      });
    const statuses = (await Promise.all([put("a"), put("b")])).map((r) => r.status).sort();
    expect(statuses).toEqual([200, 409]);
  });

  it("refuse un document mal formé ou d'une autre saison", async () => {
    const other = await call("PUT", `/api/seasons/${SEASON}`, {
      session: admin,
      body: { version: 0, doc: { ...doc(), id: "2025-2026" } },
    });
    expect(other.status).toBe(422);
    expect(errorCode(other)).toBe("invalid_season");
    const missing = await call("PUT", `/api/seasons/${SEASON}`, {
      session: admin,
      body: { doc: doc() },
    });
    expect(missing.status).toBe(400);
    const list = await call("PUT", `/api/seasons/${SEASON}`, {
      session: admin,
      body: { version: 0, doc: [] },
    });
    expect(list.status).toBe(400);
  });
});
