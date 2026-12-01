/** Liaisons du Worker (voir `wrangler.jsonc`). */
declare namespace Cloudflare {
  interface Env {
    /** Base D1 `pilot5q`. */
    DB: D1Database;
    /** Itérations PBKDF2-SHA256 des nouveaux mots de passe et codes. */
    PBKDF2_ITERATIONS?: string;
    /** Identifiant du déploiement en cours. */
    CF_VERSION_METADATA?: WorkerVersionMetadata;
  }
}
