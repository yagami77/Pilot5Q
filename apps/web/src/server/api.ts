/**
 * Appels à l'API du serveur partagé (`/api/*`, même origine que le site : le cookie de session
 * `HttpOnly` part tout seul, aucun jeton n'est manipulé ici).
 *
 * Deux sortes d'échec, que l'appelant distingue toujours :
 * - `NetworkError` : la requête n'a pas abouti (hors ligne, serveur injoignable) — on réessaiera ;
 * - `ApiError` : le serveur a répondu par un refus, avec son code et son message en français,
 *   affiché tel quel à l'utilisateur.
 */

/** Refus du serveur : `{ error: { code, message, details? } }`. */
export class ApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly details: Record<string, unknown> = {},
  ) {
    super(message);
    this.name = "ApiError";
  }
}

/** La requête n'a pas atteint le serveur, ou sa réponse n'est pas celle de l'API. */
export class NetworkError extends Error {
  constructor(message = "Serveur injoignable : vérifiez la connexion.") {
    super(message);
    this.name = "NetworkError";
  }
}

export type Fetcher = (input: string, init?: RequestInit) => Promise<Response>;

export interface ApiClient {
  get<T>(path: string): Promise<T>;
  post<T>(path: string, body?: unknown): Promise<T>;
  put<T>(path: string, body: unknown): Promise<T>;
  del<T>(path: string): Promise<T>;
  patch<T>(path: string, body: unknown): Promise<T>;
}

/** Délai au-delà duquel une requête est tenue pour perdue. */
export const REQUEST_TIMEOUT_MS = 20_000;

/**
 * Client de l'API. `base` est l'origine du site (vide : adresses relatives) ; `fetcher` est
 * remplaçable dans les tests.
 */
export function createApi(base = "", fetcher: Fetcher = (i, init) => fetch(i, init)): ApiClient {
  async function request<T>(method: string, path: string, body?: unknown): Promise<T> {
    let response: Response;
    const controller = typeof AbortController === "undefined" ? null : new AbortController();
    const timer = controller ? setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS) : null;
    try {
      response = await fetcher(`${base}/api${path}`, {
        method,
        credentials: "same-origin",
        cache: "no-store",
        headers: body === undefined ? undefined : { "Content-Type": "application/json" },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: controller?.signal,
      });
    } catch {
      throw new NetworkError();
    } finally {
      if (timer) clearTimeout(timer);
    }
    let parsed: unknown;
    try {
      parsed = await response.json();
    } catch {
      // Ni JSON ni API : une page d'erreur d'un intermédiaire, ou un hébergement sans serveur.
      throw new NetworkError("Réponse illisible du serveur.");
    }
    if (!response.ok) {
      const error = (parsed as { error?: { code?: string; message?: string; details?: unknown } })
        ?.error;
      throw new ApiError(
        response.status,
        error?.code ?? "error",
        error?.message ?? `Le serveur a refusé la requête (${response.status}).`,
        (error?.details as Record<string, unknown> | undefined) ?? {},
      );
    }
    return parsed as T;
  }
  return {
    get: (path) => request("GET", path),
    post: (path, body = {}) => request("POST", path, body),
    put: (path, body) => request("PUT", path, body),
    del: (path) => request("DELETE", path),
    patch: (path, body) => request("PATCH", path, body),
  };
}

/** Client par défaut : l'API du site sur lequel la page est servie. */
export const api: ApiClient = createApi(
  typeof window === "undefined" ? "" : window.location.origin,
);

/** Message à afficher pour une erreur quelconque (celui du serveur quand il y en a un). */
export function errorMessage(error: unknown, fallback = "Une erreur est survenue."): string {
  if (error instanceof ApiError || error instanceof NetworkError) return error.message;
  return error instanceof Error && error.message ? error.message : fallback;
}

/* ---------- Formes des réponses utilisées par l'interface ---------- */

export interface ServerSession {
  user: {
    id: string;
    role: "responsable" | "dj";
    login: string;
    name: string;
    /** Administrateur des comptes (responsable). */
    admin?: boolean;
  };
  tournamentId: string | null;
  expiresAt: string;
}

export type ServerClosureStatus = "open" | "closed" | "reopened";

export interface ServerTournament {
  id: string;
  seasonId: string;
  stage: number;
  name: string;
  city: string;
  headSeq: number;
  rev: number;
  closureStatus: ServerClosureStatus;
  djEmail: string | null;
  djCodeExpiresAt: string | null;
  djAccess: boolean;
  djLockedAt: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface ServerDjAccess {
  email: string;
  code: string;
  expiresAt: string;
}
