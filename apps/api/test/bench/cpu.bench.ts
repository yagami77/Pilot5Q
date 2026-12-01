/**
 * Banc de mesure du contrôle serveur, dans workerd (le moteur des Workers), sur le journal réel
 * complet du TN 2 2026-2027 de Ronchin. À lancer par `pnpm --filter @pilot5q/api bench`.
 *
 * Ce que le banc mesure : du temps écoulé (horloge de workerd, résolution 1 ms, d'où les lots de
 * plusieurs répétitions par échantillon), sur cette machine. Pour les calculs purs (rejeu,
 * hachage), temps écoulé et temps de calcul se confondent. Pour les requêtes de bout en bout, le
 * temps écoulé comprend les allers-retours avec la base D1 locale, qui ne sont pas du temps de
 * calcul. Ce n'est pas le temps CPU facturé par Cloudflare : voir docs/SERVEUR.md.
 */
import type { RankingEntry, TournamentEvent } from "@pilot5q/domain";
import { reduce, replay } from "@pilot5q/domain";
import { env } from "cloudflare:workers";
import { expect, inject, it } from "vitest";

import season from "../../../../packages/domain/test/fixtures/season-exemple.json";
import { hashSecret, verifySecret } from "../../src/crypto";
import app from "../../src/index";
import { SESSION_COOKIE } from "../../src/session";
import { ADMIN_LOGIN, ADMIN_PASSWORD, ORIGIN, resetDatabase } from "../support/api";

const events = JSON.parse(inject("ronchinJournal")) as TournamentEvent[];
const lines: string[] = [];

const median = (values: number[]) => {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2;
};
const mean = (values: number[]) => values.reduce((a, b) => a + b, 0) / values.length;
const ms = (n: number) => `${n.toFixed(n < 1 ? 3 : 2)} ms`;

function report(label: string, perCall: number[], note = ""): void {
  const line = `${label.padEnd(58)} médiane ${ms(median(perCall)).padStart(9)} | moyenne ${ms(mean(perCall)).padStart(9)} | min ${ms(Math.min(...perCall)).padStart(9)} | max ${ms(Math.max(...perCall)).padStart(9)}${note ? `  (${note})` : ""}`;
  lines.push(line);
}

/** Durée par appel de `fn`, sur `samples` échantillons de `batch` appels consécutifs. */
async function measure(fn: () => unknown, samples: number, batch: number): Promise<number[]> {
  const out: number[] = [];
  for (let s = 0; s < samples; s++) {
    const start = performance.now();
    for (let i = 0; i < batch; i++) await fn();
    out.push((performance.now() - start) / batch);
  }
  return out;
}

/** Appel à l'API avec une session, sur un environnement éventuellement modifié. */
async function request(
  method: string,
  path: string,
  options: {
    session?: string;
    body?: unknown;
    env?: Cloudflare.Env;
    headers?: Record<string, string>;
  },
): Promise<Response> {
  const headers: Record<string, string> = { ...options.headers };
  if (options.session) headers.Cookie = `${SESSION_COOKIE}=${options.session}`;
  if (options.body !== undefined) headers["Content-Type"] = "application/json";
  const response = await app.request(
    `${ORIGIN}${path}`,
    {
      method,
      headers,
      body: options.body === undefined ? undefined : JSON.stringify(options.body),
    },
    options.env ?? env,
  );
  await response.arrayBuffer();
  return response;
}

const sessionOf = (response: Response) =>
  new RegExp(`${SESSION_COOKIE}=([^;]*)`).exec(response.headers.get("Set-Cookie") ?? "")?.[1] ?? "";

it("coût du contrôle serveur sur le journal réel de Ronchin", async () => {
  const types: Record<string, number> = {};
  for (const e of events) types[e.type] = (types[e.type] ?? 0) + 1;
  lines.push(
    `Journal : ${events.length} événements, ${JSON.stringify(events).length} octets de JSON`,
    `  ${Object.entries(types)
      .map(([t, n]) => `${t} × ${n}`)
      .join(", ")}`,
    "",
  );

  // 1. Rejeu complet : première exécution dans l'isolat (code pas encore optimisé), puis à chaud.
  const coldStart = performance.now();
  const state = replay(events);
  const cold = performance.now() - coldStart;
  lines.push(`${"Rejeu complet, premier appel dans l'isolat (à froid)".padEnd(58)} ${ms(cold)}`);
  const single = await measure(() => replay(events), 50, 1);
  report("Rejeu complet, 50 rejeux un par un (résolution 1 ms)", single);
  const batched = await measure(() => replay(events), 50, 10);
  report("Rejeu complet, 50 échantillons de 10 rejeux", batched);

  // 2. La parade : repartir de l'état gardé et n'appliquer que le nouvel événement.
  const lastScore = [...events].reverse().find((e) => e.type === "score.entered")!;
  const snapshot = JSON.stringify(state);
  lines.push("", `État gardé : ${snapshot.length} octets de JSON`);
  const incremental = await measure(
    () => JSON.stringify(reduce(JSON.parse(snapshot), lastScore)),
    50,
    100,
  );
  report("Ajout d'un score depuis l'état gardé (lire, réduire, écrire)", incremental);
  const stored = events.map((e) => JSON.stringify(e.payload));
  const parsing = await measure(() => stored.map((p) => JSON.parse(p) as unknown), 50, 100);
  report("Relecture JSON des événements stockés (chemin du rejeu complet)", parsing);

  // 3. Hachage PBKDF2-SHA256 selon le nombre d'itérations.
  lines.push("");
  for (const iterations of [10_000, 25_000, 50_000, 100_000]) {
    const secret = await hashSecret("mot de passe", iterations);
    const timings = await measure(() => verifySecret("mot de passe", secret), 15, 2);
    report(`PBKDF2-SHA256, ${iterations} itérations (une vérification)`, timings);
  }

  // 4. Requêtes de bout en bout, base D1 locale comprise.
  lines.push("", "Requêtes de bout en bout (temps écoulé, base D1 locale comprise) :");
  await resetDatabase();
  const iterations = 100_000;
  const secret = await hashSecret(ADMIN_PASSWORD, iterations);
  const now = new Date().toISOString();
  await env.DB.prepare(
    `INSERT INTO users (id, role, login, display_name, password_hash, password_salt,
                        password_iterations, created_at, updated_at)
     VALUES ('admin', 'responsable', ?1, 'Responsable', ?2, ?3, ?4, ?5, ?5)`,
  )
    .bind(ADMIN_LOGIN, secret.hash, secret.salt, secret.iterations, now)
    .run();
  const login = () =>
    request("POST", "/api/auth/login", { body: { login: ADMIN_LOGIN, password: ADMIN_PASSWORD } });
  report(`Connexion du responsable (PBKDF2 ${iterations} itérations)`, await measure(login, 10, 1));
  const admin = sessionOf(await login());
  expect(admin).not.toBe("");

  report(
    "GET /api/auth/me (plancher : une lecture en base)",
    await measure(() => request("GET", "/api/auth/me", { session: admin }), 20, 10),
  );

  const created = await request("POST", "/api/tournaments", {
    session: admin,
    body: {
      id: "ronchin",
      seasonId: "2026-2027",
      stage: 2,
      events,
      dj: { email: "dj@example.org" },
    },
  });
  expect(created.status).toBe(201);
  let head = events.length;
  let version = 0;
  const append = async (runtime: Cloudflare.Env) => {
    const response = await request("POST", "/api/tournaments/ronchin/journal", {
      session: admin,
      env: runtime,
      body: { baseSeq: head, events: [lastScore] },
    });
    expect(response.status).toBe(200);
    head += 1;
  };
  // « Avant » : chaque requête se présente comme un autre déploiement, l'état gardé est donc
  // écarté et le journal entier est relu puis rejoué (le contrôle demandé au départ).
  const stale = (): Cloudflare.Env => ({
    ...env,
    CF_VERSION_METADATA: { id: `banc-${version++}`, tag: "", timestamp: "" },
  });
  report(
    "Ajout d'un score, AVANT : journal relu et rejoué en entier",
    await measure(() => append(stale()), 20, 5),
  );
  await append(env);
  report("Ajout d'un score, APRÈS : depuis l'état gardé", await measure(() => append(env), 20, 5));
  report(
    "Annulation du dernier score puis nouvelle saisie (rejeu complet)",
    await measure(
      async () => {
        const response = await request("POST", "/api/tournaments/ronchin/journal", {
          session: admin,
          body: { baseSeq: head, truncateTo: head - 1, events: [lastScore] },
        });
        expect(response.status).toBe(200);
      },
      20,
      5,
    ),
  );

  const tn = "/api/public/tournaments/ronchin/tn.json";
  const first = await request("GET", tn, {});
  report(
    "GET tn.json public, depuis l'état gardé",
    await measure(() => request("GET", tn, {}), 20, 5),
  );
  report(
    "GET tn.json public, rejeu complet (état gardé écarté)",
    await measure(() => request("GET", tn, { env: stale() }), 20, 5),
  );
  await request("GET", tn, {});
  const etag = first.headers.get("ETag") ?? "";
  report(
    "GET tn.json public, 304 (If-None-Match)",
    await measure(() => request("GET", tn, { headers: { "If-None-Match": etag } }), 20, 10),
  );

  // 5. Saison : document de la taille du classeur d'exemple, et classement public.
  const doc = { ...(season as Record<string, unknown>), id: "2026-2027" };
  const ranking = (season as unknown as { windowBefore: RankingEntry[] }).windowBefore;
  const seasonDoc = { ...doc, ranking };
  lines.push("", `Document de saison d'essai : ${JSON.stringify(seasonDoc).length} octets de JSON`);
  let seasonVersion = 0;
  report(
    "PUT /api/seasons/:id (verrou optimiste)",
    await measure(
      async () => {
        const response = await request("PUT", "/api/seasons/2026-2027", {
          session: admin,
          body: { version: seasonVersion, doc: seasonDoc },
        });
        expect(response.status).toBe(200);
        seasonVersion += 1;
      },
      10,
      5,
    ),
  );
  report(
    "GET /api/seasons/:id",
    await measure(() => request("GET", "/api/seasons/2026-2027", { session: admin }), 10, 5),
  );
  report(
    "GET ranking.json public (121 joueurs classés)",
    await measure(() => request("GET", "/api/public/ranking.json", {}), 10, 5),
  );

  console.log(`\n${lines.join("\n")}\n`);
});
