/** Sauvegarde téléchargeable et instantanés automatiques à la clôture d'une étape. */
import { env } from "cloudflare:workers";
import { beforeEach, describe, expect, it } from "vitest";

import { SNAPSHOTS_KEPT } from "../src/routes/seasons";

import {
  ADMIN_PASSWORD,
  call,
  createTournament,
  loginDj,
  loginResponsable,
  resetDatabase,
  score,
  seedResponsable,
} from "./support/api";

const SEASON = "2026-2027";
let admin: string;

const baseDoc = (extra: Record<string, unknown> = {}) => ({
  id: SEASON,
  stages: [{ id: "tn3-2026-2027", closedAt: null }],
  players: [{ licence: "1", name: "DUPONT JEAN", email: "jean.dupont@exemple.fr" }],
  ranking: [],
  closures: {},
  updatedAt: "2026-12-01T10:00:00.000Z",
  ...extra,
});

async function put(version: number, doc: Record<string, unknown>, session = admin) {
  const response = await call<{ version: number }>("PUT", `/api/seasons/${SEASON}`, {
    session,
    body: { version, doc },
  });
  if (response.status !== 200) throw new Error(`écriture refusée (${response.status})`);
  return response.body.version;
}

const closed = (stageId: string) => ({
  closures: { [stageId]: { stageId, closedAt: "2027-01-17T20:00", awards: [] } },
  stages: [{ id: stageId, closedAt: "2027-01-17T20:00" }],
});

beforeEach(async () => {
  await resetDatabase();
  await seedResponsable("alberto", ADMIN_PASSWORD, { name: "Alberto Casal" });
  admin = await loginResponsable("alberto");
});

describe("GET /api/backup", () => {
  it("réservée à un administrateur", async () => {
    expect((await call("GET", "/api/backup")).status).toBe(401);
    await seedResponsable("simple", "mot de passe du simple", { admin: false });
    const simple = await loginResponsable("simple", "mot de passe du simple");
    expect((await call("GET", "/api/backup", { session: simple })).status).toBe(403);
    const tournament = await createTournament(admin);
    const dj = await loginDj(tournament.email, tournament.code);
    expect((await call("GET", "/api/backup", { session: dj })).status).toBe(403);
  });

  it("un JSON daté : saisons complètes, tournois avec leur journal complet, rien de sensible", async () => {
    await put(0, baseDoc());
    const tournament = await createTournament(admin);
    await call("POST", `/api/tournaments/${tournament.id}/journal`, {
      session: admin,
      body: { baseSeq: tournament.headSeq, events: [score("P1-M1", 60, 41)] },
    });
    // Un lien d'invitation et une session : ni leur jeton ni leur empreinte ne doivent sortir.
    const invite = await call<{ link: string }>("POST", "/api/users/invitations", {
      session: admin,
      body: { displayName: "Thierry Martin" },
    });
    const response = await call("GET", "/api/backup", { session: admin });
    expect(response.status).toBe(200);
    expect(response.headers.get("Content-Disposition")).toMatch(
      /^attachment; filename="pilot5q-sauvegarde-\d{4}-\d{2}-\d{2}T\d{2}h\d{2}\.json"$/,
    );
    expect(response.headers.get("Cache-Control")).toBe("no-store");
    const body = response.body as {
      format: string;
      createdAt: string;
      createdBy: string;
      accounts: Record<string, unknown>[];
      seasons: { id: string; version: number; doc: Record<string, unknown> }[];
      tournaments: { id: string; headSeq: number; events: { seq: number; type: string }[] }[];
    };
    expect(body.format).toBe("pilot5q-sauvegarde");
    expect(Date.parse(body.createdAt)).not.toBeNaN();
    expect(body.createdBy).toBe("Alberto Casal");
    expect(body.seasons).toEqual([
      expect.objectContaining({ id: SEASON, version: 1, doc: baseDoc() }),
    ]);
    expect(body.tournaments).toHaveLength(1);
    const saved = body.tournaments[0]!;
    expect(saved.id).toBe(tournament.id);
    expect(saved.events).toHaveLength(tournament.headSeq + 1);
    expect(saved.events.map((e) => e.seq)).toEqual(
      Array.from({ length: tournament.headSeq + 1 }, (_, i) => i + 1),
    );
    expect(saved.events[0]?.type).toBe("tournament.created");
    expect(body.accounts).toEqual([expect.objectContaining({ login: "alberto", admin: true })]);

    const text = JSON.stringify(body);
    const secrets = await env.DB.batch([
      env.DB.prepare("SELECT password_hash AS v FROM users WHERE password_hash IS NOT NULL"),
      env.DB.prepare("SELECT password_salt AS v FROM users WHERE password_salt IS NOT NULL"),
      env.DB.prepare("SELECT dj_code_hash AS v FROM tournaments"),
      env.DB.prepare("SELECT token_hash AS v FROM sessions"),
      env.DB.prepare("SELECT token_hash AS v FROM invitations"),
    ]);
    for (const result of secrets)
      for (const row of result.results as { v: string }[]) expect(text).not.toContain(row.v);
    expect(text).not.toContain(invite.body.link.split("/invitation/")[1]);
    expect(text).not.toContain(tournament.code);
    for (const word of ["password", "hash", "salt", "token"]) expect(text).not.toContain(word);
    // Les emails ne sont que ceux des documents eux-mêmes (base joueurs, accès du DJ).
    const emails = new Set(text.match(/[\w.+-]+@[\w-]+\.[\w.-]+/g));
    expect([...emails].sort()).toEqual(["dj@club-ronchin.example", "jean.dupont@exemple.fr"]);
  });
});

describe("instantanés à la clôture d'une étape", () => {
  const list = () =>
    call<{
      snapshots: {
        id: number;
        reason: string;
        stages: string[];
        author: string;
        hasBefore: boolean;
      }[];
    }>("GET", `/api/seasons/${SEASON}/snapshots`, { session: admin });

  it("une clôture garde le document avant et après, avec la date et l'auteur", async () => {
    let v = await put(0, baseDoc());
    v = await put(v, baseDoc({ updatedAt: "simple modification" }));
    expect((await list()).body.snapshots).toHaveLength(0);
    const before = baseDoc({ updatedAt: "juste avant la clôture" });
    v = await put(v, before);
    const after = baseDoc({ ...closed("tn3-2026-2027"), updatedAt: "clôture du TN 3" });
    v = await put(v, after);
    const { snapshots } = (await list()).body;
    expect(snapshots).toEqual([
      expect.objectContaining({
        reason: "closure",
        stages: ["tn3-2026-2027"],
        author: "Alberto Casal",
        hasBefore: true,
        versionBefore: 3,
        versionAfter: 4,
      }),
    ]);
    const full = await call<{ before: unknown; after: unknown; takenAt: string }>(
      "GET",
      `/api/seasons/${SEASON}/snapshots/${snapshots[0]!.id}`,
      { session: admin },
    );
    expect(full.body.before).toEqual(before);
    expect(full.body.after).toEqual(after);
    expect(Date.parse(full.body.takenAt)).not.toBeNaN();
    // Annuler la clôture en garde un aussi.
    await put(v, before);
    expect((await list()).body.snapshots.map((s) => s.reason)).toEqual(["reopen", "closure"]);
  });

  it("une écriture refusée (version périmée) ne laisse pas d'instantané", async () => {
    const v = await put(0, baseDoc());
    await put(v, baseDoc({ updatedAt: "autre appareil" }));
    const stale = await call("PUT", `/api/seasons/${SEASON}`, {
      session: admin,
      body: { version: v, doc: baseDoc(closed("tn3-2026-2027")) },
    });
    expect(stale.status).toBe(409);
    expect((await list()).body.snapshots).toHaveLength(0);
  });

  it(`garde les ${SNAPSHOTS_KEPT} derniers instantanés de chaque saison`, async () => {
    let v = await put(0, baseDoc());
    for (let i = 0; i < SNAPSHOTS_KEPT + 3; i++)
      v = await put(v, i % 2 === 0 ? baseDoc(closed("tn3-2026-2027")) : baseDoc());
    const { snapshots } = (await list()).body;
    expect(snapshots).toHaveLength(SNAPSHOTS_KEPT);
    const ids = snapshots.map((s) => s.id);
    expect(ids).toEqual([...ids].sort((a, b) => b - a));
    const count = await env.DB.prepare("SELECT count(*) AS n FROM snapshots").first<{
      n: number;
    }>();
    expect(count?.n).toBe(SNAPSHOTS_KEPT);
  });

  it("instantanés réservés aux responsables ; 404 pour un instantané inconnu", async () => {
    expect((await call("GET", `/api/seasons/${SEASON}/snapshots`)).status).toBe(401);
    const missing = await call("GET", `/api/seasons/${SEASON}/snapshots/999`, { session: admin });
    expect(missing.status).toBe(404);
  });
});
