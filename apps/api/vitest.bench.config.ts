import { mergeConfig } from "vitest/config";

import { workersConfig } from "./vitest.config";

/**
 * Banc de mesure (`pnpm --filter @pilot5q/api bench`) : coût du contrôle serveur dans workerd,
 * sur le journal réel du TN de Ronchin. Hors de la suite de tests : il mesure, il ne vérifie pas.
 */
export default mergeConfig(await workersConfig(["test/bench/**/*.bench.ts"]), {
  test: {
    // Le journal est construit côté Node, pour que le moteur soit « froid » dans workerd.
    globalSetup: ["./test/bench/global-setup.ts"],
    testTimeout: 120_000,
  },
});
