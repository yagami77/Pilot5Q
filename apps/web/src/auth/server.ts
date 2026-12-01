/**
 * Implémentation serveur de `AuthProvider` : responsable par identifiant + mot de passe
 * (`/api/auth/login`), directeur de jeu par email + code à 6 chiffres (`/api/auth/dj`), session
 * lue par `/api/auth/me`, déconnexion. Le cookie de session est `HttpOnly` : ce code ne le voit
 * jamais.
 *
 * Hors ligne : la dernière session connue de cet appareil est gardée (sans aucun secret) et tenue
 * pour valable tant que le serveur est injoignable (`offline: true`) — l'utilisateur reste dans son
 * espace. Le serveur, lui, revérifie le cookie à chaque requête dès que le réseau revient.
 *
 * Les messages d'erreur du serveur (essais trop nombreux, code expiré…) sont rendus tels quels.
 */
import { api as defaultApi, ApiError, NetworkError, type ApiClient } from "@/server/api";
import type { ServerDjAccess, ServerSession, ServerTournament } from "@/server/api";

import { normalizeCode, normalizeEmail } from "./local";
import type {
  AuthError,
  AuthProvider,
  AuthResult,
  DemoSession,
  DjAccess,
  DjSession,
  IssueDjAccess,
  ResponsableAccount,
  ResponsableSession,
  Session,
  SetupInput,
  SetupStatus,
} from "./provider";

/** Mémoire de la dernière session connue (localStorage en production). */
export interface SessionCache {
  read(): ResponsableSession | DjSession | null;
  write(session: ResponsableSession | DjSession | null): void;
  /** Déconnexion demandée hors ligne : à refaire auprès du serveur dès qu'il répond. */
  logoutPending(): boolean;
  setLogoutPending(pending: boolean): void;
}

const SESSION_KEY = "pilot5q:srv:session";
const LOGOUT_KEY = "pilot5q:srv:logout";

export const browserSessionCache: SessionCache = {
  read() {
    try {
      const raw = window.localStorage.getItem(SESSION_KEY);
      return raw ? (JSON.parse(raw) as ResponsableSession | DjSession) : null;
    } catch {
      return null;
    }
  },
  write(session) {
    try {
      if (session) window.localStorage.setItem(SESSION_KEY, JSON.stringify(session));
      else window.localStorage.removeItem(SESSION_KEY);
    } catch {
      /* navigation privée : pas de session hors ligne */
    }
  },
  logoutPending() {
    try {
      return window.localStorage.getItem(LOGOUT_KEY) === "1";
    } catch {
      return false;
    }
  },
  setLogoutPending(pending) {
    try {
      if (pending) window.localStorage.setItem(LOGOUT_KEY, "1");
      else window.localStorage.removeItem(LOGOUT_KEY);
    } catch {
      /* ignoré */
    }
  },
};

export function memorySessionCache(): SessionCache {
  let session: ResponsableSession | DjSession | null = null;
  let pending = false;
  return {
    read: () => session,
    write: (s) => {
      session = s;
    },
    logoutPending: () => pending,
    setLogoutPending: (p) => {
      pending = p;
    },
  };
}

const UNREACHABLE = "Serveur injoignable : vérifiez la connexion, puis réessayez.";

/**
 * Au démarrage, on n'attend pas longtemps un réseau qui ne répond pas (wifi saturé d'une salle,
 * portail d'accès) : passé ce délai, l'appareil fait comme s'il était hors ligne.
 */
export const STARTUP_TIMEOUT_MS = 6000;

function soon<T>(promise: Promise<T>, ms = STARTUP_TIMEOUT_MS): Promise<T> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new NetworkError()), ms);
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error: unknown) => {
        clearTimeout(timer);
        reject(error instanceof Error ? error : new NetworkError());
      },
    );
  });
}

function failure<S extends Session>(error: unknown): AuthResult<S> {
  if (error instanceof ApiError) {
    const kind: AuthError =
      error.status === 429
        ? "verrouille"
        : error.status === 400
          ? "champ-manquant"
          : "identifiants";
    return { ok: false, error: kind, message: error.message };
  }
  return { ok: false, error: "indisponible", message: UNREACHABLE };
}

const tournamentPath = (id: string) => `/tournaments/${encodeURIComponent(id)}`;

export class ServerAuthProvider implements AuthProvider {
  /** Codes reçus du serveur pendant cette visite : jamais enregistrés, perdus au rechargement. */
  private readonly codes = new Map<string, { code: string; issuedAt: string }>();

  constructor(
    private readonly api: ApiClient = defaultApi,
    private readonly cache: SessionCache = browserSessionCache,
    private readonly now: () => Date = () => new Date(),
  ) {}

  /* ----- Sessions ----- */

  private responsable(me: ServerSession): ResponsableSession {
    const known = this.cache.read();
    return {
      role: "responsable",
      username: me.user.login,
      displayName: me.user.name,
      startedAt:
        known?.role === "responsable" && known.username === me.user.login
          ? known.startedAt
          : this.now().toISOString(),
      server: true,
      userId: me.user.id,
      admin: me.user.admin === true,
    };
  }

  /**
   * Session ouverte par le serveur hors des formulaires de connexion (lien d'invitation ou de
   * réinitialisation accepté) : elle est adoptée comme une connexion.
   */
  async adoptSession(me: ServerSession): Promise<ResponsableSession | DjSession> {
    return this.adopt(me);
  }

  private async dj(me: ServerSession): Promise<DjSession> {
    const id = me.tournamentId ?? "";
    const known = this.cache.read();
    const previous = known?.role === "dj" && known.tournamentId === id ? known : null;
    let tournament: ServerTournament | null = null;
    try {
      tournament = (await this.api.get<{ tournament: ServerTournament }>(tournamentPath(id)))
        .tournament;
    } catch (error) {
      // Fiche illisible pour l'instant : on garde ce qui est connu du tournoi.
      if (error instanceof ApiError && error.status !== 429 && error.status < 500) throw error;
    }
    return {
      role: "dj",
      email: me.user.login,
      displayName: me.user.name,
      stageId: id,
      stageName: tournament
        ? `${tournament.name} ${tournament.seasonId}`
        : (previous?.stageName ?? "Mon tournoi"),
      tournamentId: id,
      startedAt: previous?.startedAt ?? this.now().toISOString(),
      readOnly: tournament ? tournament.djLockedAt !== null : (previous?.readOnly ?? false),
      closedAt: tournament ? tournament.djLockedAt : (previous?.closedAt ?? null),
      server: true,
    };
  }

  private async adopt(me: ServerSession): Promise<ResponsableSession | DjSession> {
    const session = me.user.role === "responsable" ? this.responsable(me) : await this.dj(me);
    this.cache.write(session);
    this.cache.setLogoutPending(false);
    return session;
  }

  async currentSession(): Promise<Session | null> {
    if (this.cache.logoutPending()) {
      // Une déconnexion faite hors ligne n'a pas atteint le serveur : elle passe avant tout.
      try {
        await this.api.post("/auth/logout");
        this.cache.setLogoutPending(false);
      } catch (error) {
        if (error instanceof ApiError) this.cache.setLogoutPending(false);
      }
      return null;
    }
    try {
      return await soon(this.api.get<ServerSession>("/auth/me").then((me) => this.adopt(me)));
    } catch (error) {
      if (error instanceof ApiError && error.status !== 429 && error.status < 500) {
        // Session absente, expirée ou retirée : l'appareil l'oublie.
        this.cache.write(null);
        return null;
      }
      const known = this.cache.read();
      return known ? { ...known, offline: true } : null;
    }
  }

  async loginResponsable(
    username: string,
    password: string,
  ): Promise<AuthResult<ResponsableSession>> {
    if (!username.trim() || !password)
      return {
        ok: false,
        error: "champ-manquant",
        message: "Saisissez l'identifiant et le mot de passe.",
      };
    try {
      const me = await this.api.post<ServerSession>("/auth/login", {
        login: username.trim(),
        password,
      });
      return { ok: true, session: (await this.adopt(me)) as ResponsableSession };
    } catch (error) {
      return failure(error);
    }
  }

  async loginDj(email: string, code: string): Promise<AuthResult<DjSession>> {
    const e = normalizeEmail(email);
    if (!e || !code.trim())
      return { ok: false, error: "champ-manquant", message: "Saisissez votre email et le code." };
    const c = normalizeCode(code);
    if (!c) return { ok: false, error: "code", message: "Le code compte exactement 6 chiffres." };
    try {
      const me = await this.api.post<ServerSession>("/auth/dj", { email: e, code: c });
      return { ok: true, session: (await this.adopt(me)) as DjSession };
    } catch (error) {
      return failure(error);
    }
  }

  startDemo(): Promise<DemoSession> {
    return Promise.reject(new Error("La démonstration reste dans ce navigateur."));
  }

  async logout(): Promise<void> {
    this.cache.write(null);
    this.codes.clear();
    try {
      await this.api.post("/auth/logout");
    } catch (error) {
      // Hors ligne : le cookie vit encore côté serveur ; la déconnexion y sera refaite au retour.
      if (!(error instanceof ApiError)) this.cache.setLogoutPending(true);
    }
  }

  /* ----- Première mise en service ----- */

  async setupStatus(): Promise<SetupStatus | null> {
    try {
      return await soon(this.api.get<SetupStatus>("/setup/status"));
    } catch {
      return null;
    }
  }

  async setup(input: SetupInput): Promise<AuthResult<ResponsableSession>> {
    try {
      const me = await this.api.post<ServerSession>("/setup", {
        code: input.code.trim(),
        login: input.login.trim(),
        displayName: input.displayName.trim(),
        password: input.password,
      });
      return { ok: true, session: (await this.adopt(me)) as ResponsableSession };
    } catch (error) {
      return failure(error);
    }
  }

  /* ----- Accès des directeurs de jeu ----- */

  private access(
    tournament: ServerTournament,
    stageId: string,
    dj: Partial<DjAccess["dj"]> = {},
  ): DjAccess {
    const code = this.codes.get(tournament.id);
    return {
      stageId,
      stageName: `${tournament.name} ${tournament.seasonId}`,
      city: tournament.city,
      seasonId: tournament.seasonId,
      tournamentId: tournament.id,
      dj: { name: "", licence: "", phone: "", ...dj, email: tournament.djEmail ?? dj.email ?? "" },
      code: code?.code ?? "",
      issuedAt: code?.issuedAt ?? tournament.updatedAt,
      closedAt: tournament.djLockedAt,
    };
  }

  private remember(tournamentId: string, access: ServerDjAccess): void {
    this.codes.set(tournamentId, { code: access.code, issuedAt: this.now().toISOString() });
  }

  async issueDjAccess(input: IssueDjAccess): Promise<DjAccess> {
    if (!input.events || input.stage === undefined)
      throw new Error("Journal initial du tournoi manquant : ouverture impossible.");
    const created = await this.api.post<{ tournament: ServerTournament; djAccess: ServerDjAccess }>(
      "/tournaments",
      {
        id: input.tournamentId,
        seasonId: input.seasonId,
        stage: input.stage,
        events: input.events,
        dj: { email: normalizeEmail(input.dj.email), name: input.dj.name },
      },
    );
    this.remember(created.tournament.id, created.djAccess);
    return this.access(created.tournament, input.stageId, input.dj);
  }

  async regenerateDjCode(stageId: string, tournamentId?: string | null): Promise<DjAccess | null> {
    if (!tournamentId) return null;
    const renewed = await this.api.post<{ djAccess: ServerDjAccess }>(
      `${tournamentPath(tournamentId)}/dj-access`,
      {},
    );
    this.remember(tournamentId, renewed.djAccess);
    return this.getDjAccess(stageId, tournamentId);
  }

  async getDjAccess(stageId: string, tournamentId?: string | null): Promise<DjAccess | null> {
    if (!tournamentId) return null;
    try {
      const { tournament } = await this.api.get<{ tournament: ServerTournament }>(
        tournamentPath(tournamentId),
      );
      return tournament.djAccess ? this.access(tournament, stageId) : null;
    } catch (error) {
      if (error instanceof ApiError && error.status === 404) return null;
      throw error;
    }
  }

  async listDjAccess(): Promise<DjAccess[]> {
    const { tournaments } = await this.api.get<{ tournaments: ServerTournament[] }>("/tournaments");
    // L'étape n'est pas connue du serveur : `stageId` reprend l'identifiant du tournoi.
    return tournaments.map((t) => this.access(t, t.id));
  }

  async revokeDjAccess(_stageId: string, tournamentId?: string | null): Promise<void> {
    if (!tournamentId) return;
    this.codes.delete(tournamentId);
    try {
      await this.api.del(`${tournamentPath(tournamentId)}/dj-access`);
    } catch (error) {
      // Tournoi déjà supprimé : il n'y a plus d'accès à retirer.
      if (!(error instanceof ApiError && error.status === 404)) throw error;
    }
  }

  async setStageClosed(
    _stageId: string,
    closedAt: string | null,
    tournamentId?: string | null,
  ): Promise<void> {
    if (!tournamentId) return;
    await this.api.post(`${tournamentPath(tournamentId)}/dj-lock`, { locked: closedAt !== null });
  }

  /* ----- Compte du responsable ----- */

  async listAccounts(): Promise<ResponsableAccount[]> {
    const known = this.cache.read();
    return known?.role === "responsable"
      ? [
          {
            username: known.username,
            displayName: known.displayName,
            createdAt: known.startedAt,
            demo: false,
          },
        ]
      : [];
  }

  createAccount(): Promise<void> {
    return Promise.reject(
      new Error(
        "Sur le serveur, un autre responsable est invité par un lien (Paramètres, « Comptes »).",
      ),
    );
  }

  /**
   * Deux requêtes, une dérivation PBKDF2 chacune (limite de calcul de l'offre gratuite) :
   * l'ancien mot de passe vérifié donne un jeton de 5 minutes, qui accompagne le nouveau.
   */
  async changePassword(
    _username: string,
    password: string,
    currentPassword?: string,
  ): Promise<void> {
    // Un refus du serveur (`ApiError`) porte déjà son message en français : il remonte tel quel.
    const { token } = await this.api.post<{ token: string }>("/auth/password/verify", {
      currentPassword: currentPassword ?? "",
    });
    await this.api.post("/auth/password", { token, newPassword: password });
  }
}
