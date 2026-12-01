/** Liaisons ajoutées par la configuration de test (`vitest.config.ts`). */
declare namespace Cloudflare {
  interface Env {
    /** Migrations du dépôt, lues par `readD1Migrations` et appliquées par `test/setup.ts`. */
    TEST_MIGRATIONS: { name: string; queries: string[] }[];
  }
}
