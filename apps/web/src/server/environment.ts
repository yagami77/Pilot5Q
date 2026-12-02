/**
 * Environnement du serveur : « production » (pilot5q.com) ou « staging » (test.pilot5q.com),
 * d'après `GET /api/health`. Le dernier connu est mémorisé, pour que le ruban de l'environnement
 * de test s'affiche aussi hors ligne. Sans API (GitHub Pages, `pnpm dev`) : aucun environnement.
 *
 * **Essais** (saison d'essai qui rejoue Ronchin, rejeu du week-end avec les scores réels, lien
 * « Démonstration » de l'accueil, compte de démonstration affiché) : décision du propriétaire, le
 * site officiel doit être correct. Ils ne sont proposés qu'en mode local (GitHub Pages,
 * `pnpm dev`) et sur un serveur qui se déclare explicitement hors production (test.pilot5q.com).
 * Sur un serveur, un environnement absent ou inconnu vaut production : les essais n'y sont
 * jamais exposés par erreur.
 */
import {
  createContext,
  createElement,
  useContext,
  useEffect,
  useState,
  type ReactNode,
} from "react";

import { useOptionalAuth } from "@/auth/context";

import type { AppMode } from "./mode";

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

/** Une seule lecture de `/api/health` par chargement de la page, partagée par tous. */
let pending: Promise<string | null> | null = null;
const defaultDetect = () => (pending ??= detectEnvironment());

/** Environnement imposé (tests, aperçus) : `undefined` = le demander au serveur. */
const Forced = createContext<string | null | undefined>(undefined);

export function EnvironmentOverride({
  value,
  children,
}: {
  value: string | null;
  children: ReactNode;
}) {
  return createElement(Forced.Provider, { value }, children);
}

/** Environnement du serveur (null : inconnu, ou pas de serveur). Jamais de réseau en test. */
export function useServerEnvironment(
  detect: () => Promise<string | null> = defaultDetect,
): string | null {
  const forced = useContext(Forced);
  const [environment, setEnvironment] = useState<string | null>(() =>
    import.meta.env.MODE === "test" ? null : remembered(),
  );
  useEffect(() => {
    if (forced !== undefined || import.meta.env.MODE === "test") return;
    let cancelled = false;
    void detect().then((found) => {
      if (!cancelled) setEnvironment(found);
    });
    return () => {
      cancelled = true;
    };
  }, [detect, forced]);
  return forced !== undefined ? forced : environment;
}

/** Règle des essais (voir l'en-tête du module). */
export function trialsAllowed(mode: AppMode | null, environment: string | null): boolean {
  if (mode === "local") return true;
  if (mode === "server") return environment !== null && environment !== "production";
  return false;
}

/**
 * Les essais sont-ils proposés ici ? Une vue rendue seule (tests, sans contexte de session) est
 * en mode local.
 */
export function useTrialsAllowed(): boolean {
  const auth = useOptionalAuth();
  const environment = useServerEnvironment();
  return trialsAllowed(auth ? auth.mode : "local", environment);
}
