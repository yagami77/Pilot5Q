/**
 * Migrations appliquées à une base qui a déjà vécu : en production, le responsable créé par la mise
 * en service existait avant la migration des comptes (0003) ; il doit en sortir administrateur.
 */
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";

import { call } from "./support/api";

const ACCOUNTS = "0003_accounts.sql";

/** Retire toutes les tables de l'application (la trace des migrations de D1 reste). */
async function dropApplicationTables(): Promise<void> {
  const { results } = await env.DB.prepare(
    `SELECT name FROM sqlite_master WHERE type = 'table'
       AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '_cf_%' AND name <> 'd1_migrations'`,
  ).all<{ name: string }>();
  let left = results.map((r) => r.name);
  // Les clés étrangères imposent un ordre : on recommence tant qu'il reste des tables.
  for (let round = 0; left.length > 0 && round < 10; round++) {
    const next: string[] = [];
    for (const name of left) {
      try {
        await env.DB.prepare(`DROP TABLE "${name}"`).run();
      } catch {
        next.push(name);
      }
    }
    left = next;
  }
  if (left.length > 0) throw new Error(`Tables impossibles à retirer : ${left.join(", ")}`);
}

async function apply(name: string): Promise<void> {
  const migration = env.TEST_MIGRATIONS.find((m) => m.name === name);
  if (!migration) throw new Error(`Migration ${name} absente`);
  for (const query of migration.queries) await env.DB.prepare(query).run();
}

describe("migration des comptes (0003)", () => {
  it("le responsable créé avant la migration en sort administrateur", async () => {
    const names = env.TEST_MIGRATIONS.map((m) => m.name);
    const index = names.indexOf(ACCOUNTS);
    expect(index).toBeGreaterThan(0);
    await dropApplicationTables();
    // La base telle qu'en production le 1er décembre 2026 : migrations 0001 et 0002, un seul
    // responsable (créé par la mise en service) et un directeur de jeu.
    for (const name of names.slice(0, index)) await apply(name);
    await env.DB.batch([
      env.DB.prepare(
        `INSERT INTO users (id, role, login, display_name, password_hash, password_salt,
                            password_iterations, created_at, updated_at)
         VALUES ('u-proprio', 'responsable', 'proprio', 'Propriétaire', 'h', 's', 1000,
                 '2026-12-01T09:00:00.000Z', '2026-12-01T09:00:00.000Z')`,
      ),
      env.DB.prepare(
        `INSERT INTO users (id, role, login, display_name, created_at, updated_at)
         VALUES ('u-dj', 'dj', 'dj@club.example', 'DJ', '2026-12-01T09:00:00.000Z',
                 '2026-12-01T09:00:00.000Z')`,
      ),
    ]);
    for (const name of names.slice(index)) await apply(name);

    const rows = await env.DB.prepare(
      "SELECT id, is_admin, disabled_at, last_login_at FROM users ORDER BY id",
    ).all<{ id: string; is_admin: number; disabled_at: string | null }>();
    expect(rows.results).toEqual([
      { id: "u-dj", is_admin: 0, disabled_at: null, last_login_at: null },
      { id: "u-proprio", is_admin: 1, disabled_at: null, last_login_at: null },
    ]);
    // La mise en service reste close : un responsable existe.
    expect((await call("GET", "/api/setup/status")).body).toEqual({
      needsSetup: false,
      available: false,
    });
  });
});
