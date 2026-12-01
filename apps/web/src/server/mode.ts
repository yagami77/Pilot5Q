/**
 * Deux modes, détectés à l'exécution :
 * - « server » : le site est servi avec son API (`/api/health` répond) — pilot5q.com, ou
 *   `wrangler dev`. Les sessions, la saison et les journaux passent par le serveur ;
 * - « local » : pas d'API à cette adresse (GitHub Pages, `pnpm dev`) — tout reste dans le
 *   navigateur, comme avant le serveur.
 *
 * Le dernier mode connu est mémorisé : un appareil déjà utilisé en mode serveur y reste quand il
 * démarre hors ligne (la question ne peut alors pas être posée). Hors ligne au tout premier
 * chargement, le mode est « local ».
 */
export type AppMode = "local" | "server";

const KEY = "pilot5q:mode";
/** Délai accordé à `/api/health` avant de s'en tenir au dernier mode connu. */
const HEALTH_TIMEOUT_MS = 4000;

export function rememberedMode(): AppMode {
  try {
    return window.localStorage.getItem(KEY) === "server" ? "server" : "local";
  } catch {
    return "local";
  }
}

function remember(mode: AppMode): AppMode {
  try {
    window.localStorage.setItem(KEY, mode);
  } catch {
    /* navigation privée : le mode sera redemandé au prochain chargement */
  }
  return mode;
}

/**
 * Interroge `${origin}/api/health`. Une réponse JSON de l'API (même « degraded ») : mode serveur.
 * Une autre réponse (404 de GitHub Pages, page HTML du serveur de développement) : mode local.
 * Pas de réponse du tout (hors ligne, délai dépassé) : dernier mode connu.
 */
export async function detectMode(
  origin: string = window.location.origin,
  fetcher: typeof fetch = (input, init) => fetch(input, init),
): Promise<AppMode> {
  const controller = typeof AbortController === "undefined" ? null : new AbortController();
  const timer = controller ? setTimeout(() => controller.abort(), HEALTH_TIMEOUT_MS) : null;
  let response: Response;
  try {
    response = await fetcher(`${origin}/api/health`, {
      cache: "no-store",
      credentials: "same-origin",
      signal: controller?.signal,
    });
  } catch {
    return rememberedMode();
  } finally {
    if (timer) clearTimeout(timer);
  }
  try {
    const body = (await response.json()) as { status?: unknown } | null;
    if (body && (body.status === "ok" || body.status === "degraded")) return remember("server");
  } catch {
    /* ce n'est pas l'API */
  }
  // Une adresse qui a déjà répondu comme serveur le reste : une réponse étrangère (portail d'accès
  // d'un réseau public, page d'erreur d'un intermédiaire) ne fait pas basculer l'appareil en local.
  return rememberedMode() === "server" ? "server" : remember("local");
}
