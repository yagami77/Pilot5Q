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
    /** Identifiant du déploiement en cours. */
    CF_VERSION_METADATA?: WorkerVersionMetadata;
  }
}
