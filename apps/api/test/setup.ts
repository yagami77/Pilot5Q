/** Applique les migrations du dépôt à la base D1 locale avant chaque fichier de tests. */
import { applyD1Migrations } from "cloudflare:test";
import { env } from "cloudflare:workers";

await applyD1Migrations(env.DB, env.TEST_MIGRATIONS);
