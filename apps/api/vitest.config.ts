import { fileURLToPath, URL } from "node:url";

import { cloudflareTest, readD1Migrations } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

const path = (relative: string) => fileURLToPath(new URL(relative, import.meta.url));

/**
 * Configuration commune aux tests et au banc de mesure : les tests tournent dans workerd (le
 * moteur des Workers), avec une base D1 locale sur laquelle les migrations du dépôt sont
 * appliquées (`test/setup.ts`).
 */
export async function workersConfig(include: string[]) {
  const migrations = await readD1Migrations(path("./migrations"));
  return defineConfig({
    plugins: [
      cloudflareTest({
        wrangler: { configPath: "./wrangler.jsonc" },
        // Les tests ne touchent jamais une ressource Cloudflare réelle : tout est local.
        remoteBindings: false,
        miniflare: {
          bindings: {
            TEST_MIGRATIONS: migrations,
            // Hachage volontairement léger dans les tests : seul le banc mesure le coût réel.
            PBKDF2_ITERATIONS: "1000",
            // Code de première mise en service des tests (en production : un secret du Worker).
            SETUP_CODE: "code-de-mise-en-service-des-tests",
          },
        },
      }),
    ],
    resolve: {
      alias: {
        // Le domaine est consommé depuis ses sources, comme dans `apps/web`.
        "@pilot5q/domain": path("../../packages/domain/src/index.ts"),
      },
    },
    test: {
      include,
      setupFiles: ["./test/setup.ts"],
    },
  });
}

export default workersConfig(["test/**/*.test.ts"]);
