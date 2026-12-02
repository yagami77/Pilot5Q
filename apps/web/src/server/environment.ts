/**
 * Environnement du serveur : « production » (pilot5q.com) ou « staging » (test.pilot5q.com),
 * d'après `GET /api/health`. Le dernier connu est mémorisé, pour que le ruban de l'environnement
 * de test s'affiche aussi hors ligne. Sans API (GitHub Pages, `pnpm dev`) : aucun environnement.
 */
import { useEffect, useState } from "react";

const KEY = "pilot5q:environment";

function remembered(): string | null {
  try {
    return window.localStorage.getItem(KEY);
  } catch {
    return null;
  }
}

function remember(environment: string): void {
  try {
    window.localStorage.setItem(KEY, environment);
  } catch {
    /* navigation privée : redemandé au prochain chargement */
  }
}

/** Interroge `/api/health` ; rend l'environnement, ou null si ce n'est pas l'API. */
export async function detectEnvironment(
  origin: string = window.location.origin,
  fetcher: typeof fetch = (input, init) => fetch(input, init),
): Promise<string | null> {
  try {
    const response = await fetcher(`${origin}/api/health`, {
      cache: "no-store",
      credentials: "same-origin",
    });
    const body = (await response.json()) as { environment?: unknown } | null;
    if (body && typeof body.environment === "string" && body.environment) {
      remember(body.environment);
      return body.environment;
    }
    return null;
  } catch {
    return remembered();
  }
}

const defaultDetect = () => detectEnvironment();

/** Environnement du serveur (null : inconnu, ou pas de serveur). Jamais de réseau en test. */
export function useServerEnvironment(
  detect: () => Promise<string | null> = defaultDetect,
): string | null {
  const [environment, setEnvironment] = useState<string | null>(() =>
    import.meta.env.MODE === "test" ? null : remembered(),
  );
  useEffect(() => {
    if (import.meta.env.MODE === "test") return;
    let cancelled = false;
    void detect().then((found) => {
      if (!cancelled) setEnvironment(found);
    });
    return () => {
      cancelled = true;
    };
  }, [detect]);
  return environment;
}
