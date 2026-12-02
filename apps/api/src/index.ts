/**
 * Worker Cloudflare de Pilot5Q : l'API sous `/api/*`. Le site statique (`apps/web/dist`) est
 * servi par Cloudflare sans passer par ce code (`assets` dans `wrangler.jsonc`).
 *
 * Sécurité : sessions par cookie `HttpOnly; Secure; SameSite=Lax`, aucune ouverture CORS (l'API
 * n'est appelée que depuis le site lui-même), et toute écriture venant d'une autre origine est
 * refusée. Rien de sensible n'est écrit dans les journaux du Worker.
 */
import { Hono } from "hono";

import { ApiError, errorBody } from "./errors";
import { auth } from "./routes/auth";
import { backup } from "./routes/backup";
import { publicRoutes } from "./routes/public";
import { seasons } from "./routes/seasons";
import { setup } from "./routes/setup";
import { tournaments } from "./routes/tournaments";
import { invitations, users } from "./routes/users";
import type { AppEnv } from "./session";

const api = new Hono<AppEnv>();

api.use("*", async (c, next) => {
  // Même origine uniquement : une écriture dont l'en-tête Origin désigne un autre site est refusée.
  const method = c.req.method;
  if (method !== "GET" && method !== "HEAD") {
    const origin = c.req.header("Origin");
    if (origin && origin !== new URL(c.req.url).origin)
      throw new ApiError(403, "cross_origin", "Requête refusée : elle vient d'un autre site.");
  }
  await next();
  c.header("X-Content-Type-Options", "nosniff");
  // Hors lecture publique, aucune réponse de l'API ne doit être gardée en cache.
  if (!c.res.headers.has("Cache-Control")) c.header("Cache-Control", "no-store");
});

api.get("/health", async (c) => {
  const db = await c.env.DB.prepare("SELECT 1 AS ok")
    .first<{ ok: number }>()
    .then((row) => row?.ok === 1)
    .catch(() => false);
  // Environnement du déploiement : « production » (pilot5q.com) ou « staging » (test.pilot5q.com).
  const environment = c.env.ENVIRONMENT?.trim() || "production";
  return c.json({ status: db ? "ok" : "degraded", db, environment }, db ? 200 : 503);
});

api.route("/setup", setup);
api.route("/auth", auth);
api.route("/seasons", seasons);
api.route("/tournaments", tournaments);
api.route("/users", users);
api.route("/invitations", invitations);
api.route("/backup", backup);
api.route("/public", publicRoutes);

const app = new Hono<AppEnv>();
app.route("/api", api);

app.notFound((c) =>
  c.json(errorBody(new ApiError(404, "not_found", "Cette adresse n'existe pas.")), 404),
);

app.onError((error, c) => {
  if (error instanceof ApiError) {
    for (const [name, value] of Object.entries(error.headers ?? {})) c.header(name, value);
    c.header("Cache-Control", "no-store");
    return c.json(errorBody(error), error.status);
  }
  // Ni corps de requête, ni cookie, ni donnée personnelle dans les journaux : le nom et le
  // message de l'erreur suffisent au diagnostic.
  console.error(`Erreur inattendue sur ${c.req.method} ${c.req.path} : ${String(error)}`);
  c.header("Cache-Control", "no-store");
  return c.json(errorBody(new ApiError(500, "internal_error", "Erreur interne du serveur.")), 500);
});

export default app;
