/** Aides communes aux tests : appels à l'API, comptes et tournois d'essai. */
import type { TournamentEvent } from "@pilot5q/domain";
import { env } from "cloudflare:workers";

import { hashSecret } from "../../src/crypto";
import app from "../../src/index";
import { SESSION_COOKIE } from "../../src/session";

import { openingJournal } from "./weekend";

export const ORIGIN = "https://pilot5q.example";
export const ADMIN_LOGIN = "responsable";
export const ADMIN_PASSWORD = "mot de passe du responsable";
export const DJ_EMAIL = "dj@club-ronchin.example";

export interface ApiResponse<T = Record<string, unknown>> {
  status: number;
  headers: Headers;
  body: T;
  /** Valeur du cookie de session posé par la réponse, s'il y en a un. */
  cookie: string | null;
}

export interface CallOptions {
  body?: unknown;
  /** Jeton de session à renvoyer dans le cookie. */
  session?: string | null;
  headers?: Record<string, string>;
  /** Liaisons à remplacer pour cet appel (par exemple un secret absent). */
  env?: Partial<Cloudflare.Env>;
}

/** Appelle l'API comme le ferait un navigateur sur le site. */
export async function call<T = Record<string, unknown>>(
  method: string,
  path: string,
  options: CallOptions = {},
): Promise<ApiResponse<T>> {
  const headers: Record<string, string> = { ...options.headers };
  if (options.session) headers.Cookie = `${SESSION_COOKIE}=${options.session}`;
  let body: string | undefined;
  if (options.body !== undefined) {
    headers["Content-Type"] ??= "application/json";
    body = typeof options.body === "string" ? options.body : JSON.stringify(options.body);
  }
  const bindings = options.env ? { ...env, ...options.env } : env;
  const response = await app.request(`${ORIGIN}${path}`, { method, headers, body }, bindings);
  const text = await response.text();
  let parsed: unknown;
  try {
    parsed = text === "" ? null : JSON.parse(text);
  } catch {
    parsed = text;
  }
  const setCookie = response.headers.get("Set-Cookie");
  const match = setCookie ? new RegExp(`${SESSION_COOKIE}=([^;]*)`).exec(setCookie) : null;
  return {
    status: response.status,
    headers: response.headers,
    body: parsed as T,
    cookie: match ? (match[1] ?? "") : null,
  };
}

/** Code d'erreur d'une réponse (`error.code`). */
export function errorCode(response: ApiResponse<unknown>): string | undefined {
  return (response.body as { error?: { code?: string } } | null)?.error?.code;
}

/** Vide toutes les tables : chaque test part d'une base neuve. */
export async function resetDatabase(): Promise<void> {
  const tables = [
    "journal_ops",
    "tournament_states",
    "tournament_events",
    "sessions",
    "password_grants",
    "invitations",
    "tournaments",
    "seasons",
    "auth_attempts",
    "snapshots",
    "users",
  ];
  await env.DB.batch(tables.map((t) => env.DB.prepare(`DELETE FROM ${t}`)));
}

/**
 * Crée un compte de responsable, comme le fait le script d'amorçage (administrateur par défaut,
 * comme le compte de la mise en service).
 */
export async function seedResponsable(
  login = ADMIN_LOGIN,
  password = ADMIN_PASSWORD,
  options: { admin?: boolean; name?: string } = {},
): Promise<string> {
  const id = crypto.randomUUID();
  const secret = await hashSecret(password, 1000);
  const now = new Date().toISOString();
  await env.DB.prepare(
    `INSERT INTO users (id, role, login, display_name, password_hash, password_salt,
                        password_iterations, created_at, updated_at, is_admin)
     VALUES (?1, 'responsable', ?2, ?7, ?3, ?4, ?5, ?6, ?6, ?8)`,
  )
    .bind(
      id,
      login,
      secret.hash,
      secret.salt,
      secret.iterations,
      now,
      options.name ?? "Responsable national",
      options.admin === false ? 0 : 1,
    )
    .run();
  return id;
}

/** Connecte un responsable et renvoie son jeton de session. */
export async function loginResponsable(
  login = ADMIN_LOGIN,
  password = ADMIN_PASSWORD,
): Promise<string> {
  const response = await call("POST", "/api/auth/login", {
    body: { login, password },
  });
  if (response.status !== 200 || !response.cookie)
    throw new Error(`Connexion du responsable refusée (${response.status})`);
  return response.cookie;
}

export interface CreatedTournament {
  id: string;
  code: string;
  email: string;
  headSeq: number;
  events: TournamentEvent[];
}

/** Crée un tournoi (journal d'ouverture de Ronchin par défaut) avec l'accès de son DJ. */
export async function createTournament(
  session: string,
  options: { id?: string; events?: TournamentEvent[]; email?: string } = {},
): Promise<CreatedTournament> {
  const events = options.events ?? openingJournal();
  const email = options.email ?? DJ_EMAIL;
  const response = await call<{
    tournament: { id: string; headSeq: number };
    djAccess: { code: string };
  }>("POST", "/api/tournaments", {
    session,
    body: {
      ...(options.id ? { id: options.id } : {}),
      seasonId: "2026-2027",
      stage: 2,
      events,
      dj: { email, name: "Directeur de jeu" },
    },
  });
  if (response.status !== 201) throw new Error(`Création du tournoi refusée (${response.status})`);
  return {
    id: response.body.tournament.id,
    code: response.body.djAccess.code,
    email,
    headSeq: response.body.tournament.headSeq,
    events,
  };
}

/** Connecte un directeur de jeu et renvoie son jeton de session. */
export async function loginDj(email: string, code: string): Promise<string> {
  const response = await call("POST", "/api/auth/dj", { body: { email, code } });
  if (response.status !== 200 || !response.cookie)
    throw new Error(`Connexion du directeur de jeu refusée (${response.status})`);
  return response.cookie;
}

/** Score d'essai sur un match (le réducteur ignore un match inconnu : le journal reste valide). */
export function score(matchId: string, sa = 60, sb = 42): TournamentEvent {
  return {
    type: "score.entered",
    at: new Date().toISOString(),
    payload: { phase: "PREQ", matchId, sa, sb },
  };
}

export interface JournalBody {
  headSeq: number;
  rev: number;
  closureStatus: string;
  events: { seq: number; type: string; at: string; payload: unknown }[];
}

/** Lit le journal d'un tournoi. */
export async function readJournal(session: string, id: string, after = 0): Promise<JournalBody> {
  const response = await call<JournalBody>("GET", `/api/tournaments/${id}/journal?after=${after}`, {
    session,
  });
  if (response.status !== 200) throw new Error(`Lecture du journal refusée (${response.status})`);
  return response.body;
}
