/** Liaisons du Worker (voir `wrangler.jsonc`). */
declare namespace Cloudflare {
  interface Env {
    /** Base D1 `pilot5q`. */
    DB: D1Database;
    /** Itérations PBKDF2-SHA256 des nouveaux mots de passe et codes. */
    PBKDF2_ITERATIONS?: string;
    /**
     * Code de première mise en service (secret du Worker, jamais dans le dépôt) : il autorise la
     * création du premier responsable par `POST /api/setup`. Voir docs/SERVEUR.md.
     */
    SETUP_CODE?: string;
    /**
     * Environnement du déploiement : `production` (pilot5q.com, par défaut) ou `staging`
     * (test.pilot5q.com). Voir `wrangler.jsonc`.
     */
    ENVIRONMENT?: string;
    /** Identifiant du déploiement en cours. */
    CF_VERSION_METADATA?: WorkerVersionMetadata;
  }
}
