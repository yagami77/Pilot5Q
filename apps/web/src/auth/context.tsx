/**
 * Contexte d'authentification : mode de l'application (local ou serveur), session courante et
 * actions de connexion.
 *
 * Deux fournisseurs coexistent :
 * - le fournisseur LOCAL (`LocalAuthProvider`), seul utilisé en mode local, et qui porte dans les
 *   deux modes la démonstration et le compte de démonstration — jamais envoyés au serveur ;
 * - le fournisseur SERVEUR (`ServerAuthProvider`), utilisé en mode serveur pour tout le reste.
 *
 * Une seule session à la fois. C'est elle qui fixe la portée du stockage local
 * (`lib/storageScope.ts`) : les données d'une session serveur ont leurs propres clés IndexedDB.
 */
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";

import { setRole } from "@/admin/role";
import { titleCase } from "@/lib/format";
import { setStorageScope } from "@/lib/storageScope";
import { detectMode, rememberedMode, type AppMode } from "@/server/mode";
import type { ServerSession } from "@/server/api";
import { purgeServerCopies } from "@/server/purge";

import { LocalAuthProvider, normalizeCode, normalizeEmail } from "./local";
import {
  DEMO_ACCOUNT,
  type AuthProvider,
  type AuthResult,
  type DemoSession,
  type DjSession,
  type ResponsableSession,
  type Session,
  type SetupInput,
  type SetupStatus,
} from "./provider";
import { ServerAuthProvider } from "./server";

/** Fournisseur local de l'application (mode local, démonstration). */
export const localAuth: AuthProvider = new LocalAuthProvider();
/** Fournisseur serveur de l'application (mode serveur). */
export const serverAuth = new ServerAuthProvider();

/**
 * Détection du mode au démarrage. Un appareil déjà passé en mode serveur y reste sans attendre
 * le réseau ; sinon la question est posée à `/api/health`. Dans les tests : mode local, sans
 * réseau.
 */
function defaultDetect(): Promise<AppMode> {
  if (import.meta.env.MODE === "test") return Promise.resolve("local");
  if (rememberedMode() === "server") return Promise.resolve("server");
  return detectMode();
}

export interface AuthContextValue {
  ready: boolean;
  /** Mode de l'application (null tant qu'il n'est pas connu). */
  mode: AppMode | null;
  session: Session | null;
  /** Fournisseur de la session en cours (local sans session). */
  provider: AuthProvider;
  /** Fournisseur local : démonstration et compte de démonstration, dans les deux modes. */
  local: AuthProvider;
  /** Première mise en service du serveur (null : sans objet, ou serveur injoignable). */
  setup: SetupStatus | null;
  completeSetup: (input: SetupInput) => Promise<AuthResult<ResponsableSession>>;
  loginResponsable: (u: string, p: string) => Promise<AuthResult<ResponsableSession>>;
  loginDj: (email: string, code: string) => Promise<AuthResult<DjSession>>;
  startDemo: () => Promise<DemoSession>;
  logout: () => Promise<void>;
  /** Relit la session (après une clôture, un retrait d'accès, le retour du réseau). */
  refresh: () => Promise<void>;
  /** Session ouverte par le serveur en acceptant un lien d'invitation ou de réinitialisation. */
  adoptServerSession: (me: ServerSession) => Promise<void>;
}

const Ctx = createContext<AuthContextValue | null>(null);

const isServer = (s: Session | null) => Boolean(s && s.role !== "demo" && s.server);

function syncRole(s: Session | null) {
  if (s?.role === "responsable") setRole("responsable");
  else if (s) setRole("dj");
}

export function SessionProvider({
  children,
  provider = localAuth,
  serverProvider = serverAuth,
  detect = defaultDetect,
}: {
  children: ReactNode;
  /** Fournisseur local. */
  provider?: AuthProvider;
  serverProvider?: ServerAuthProvider;
  detect?: () => Promise<AppMode>;
}) {
  const [ready, setReady] = useState(false);
  const [mode, setMode] = useState<AppMode | null>(null);
  const [session, setSession] = useState<Session | null>(null);
  const [setup, setSetup] = useState<SetupStatus | null>(null);
  const modeRef = useRef<AppMode | null>(null);
  const sessionRef = useRef<Session | null>(null);

  /**
   * Session serveur fermée : ses copies locales sont retirées de l'appareil, sauf ce qui n'a pas
   * encore atteint le serveur (`server/purge.ts`). Léger différé : le cockpit et l'espace du
   * responsable lâchent d'abord ce qu'ils tenaient ; rien n'est fait si une session serveur a été
   * rouverte entre-temps.
   */
  const forgetServerCopies = useCallback(() => {
    window.setTimeout(() => {
      if (!isServer(sessionRef.current)) void purgeServerCopies();
    }, 400);
  }, []);

  /** Pose la session : portée du stockage et rôle suivent dans le même geste. */
  const apply = useCallback((s: Session | null) => {
    setStorageScope(isServer(s) ? "server" : "local");
    syncRole(s);
    sessionRef.current = s;
    setSession(s);
  }, []);

  const refresh = useCallback(async () => {
    let current = modeRef.current;
    if (current === null) {
      current = await detect().catch(() => "local" as const);
      modeRef.current = current;
      setMode(current);
    }
    // Une session locale (démonstration, compte de démonstration) passe avant tout.
    let s: Session | null = await provider.currentSession().catch(() => null);
    if (!s && current === "server") {
      s = await serverProvider.currentSession().catch(() => null);
      if (!s) {
        setSetup(await serverProvider.setupStatus());
        // Session expirée ou fermée ailleurs : même ménage qu'à la déconnexion.
        forgetServerCopies();
      }
    }
    apply(s);
    setReady(true);
  }, [provider, serverProvider, detect, apply, forgetServerCopies]);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  // Retour du réseau : la session tenue pour valable hors ligne est revérifiée.
  useEffect(() => {
    const onOnline = () => {
      const s = sessionRef.current;
      if (s && s.role !== "demo" && s.offline) void refresh();
    };
    window.addEventListener("online", onOnline);
    return () => window.removeEventListener("online", onOnline);
  }, [refresh]);

  /** Une seule session à la fois : ouvrir l'une ferme l'autre. */
  const leaveServer = useCallback(async () => {
    if (!isServer(sessionRef.current)) return;
    await serverProvider.logout().catch(() => undefined);
    forgetServerCopies();
  }, [serverProvider, forgetServerCopies]);

  const loginResponsable = useCallback(
    async (u: string, p: string) => {
      // L'identifiant de démonstration n'ouvre jamais de session sur le serveur.
      const local =
        modeRef.current !== "server" || u.trim().toLowerCase() === DEMO_ACCOUNT.username;
      if (local) {
        const r = await provider.loginResponsable(u, p);
        if (r.ok) {
          await leaveServer();
          apply(r.session);
        }
        return r;
      }
      const r = await serverProvider.loginResponsable(u, p);
      if (r.ok) {
        await provider.logout().catch(() => undefined);
        apply(r.session);
      }
      return r;
    },
    [provider, serverProvider, apply, leaveServer],
  );

  const loginDj = useCallback(
    async (email: string, code: string) => {
      let local = modeRef.current !== "server";
      if (!local) {
        // Accès ouvert dans ce navigateur par le compte de démonstration : il reste local.
        const c = normalizeCode(code);
        const accesses = await provider.listDjAccess().catch(() => []);
        local = accesses.some(
          (a) => normalizeEmail(a.dj.email) === normalizeEmail(email) && a.code === c,
        );
      }
      if (local) {
        const r = await provider.loginDj(email, code);
        if (r.ok) {
          await leaveServer();
          apply(r.session);
        }
        return r;
      }
      const r = await serverProvider.loginDj(email, code);
      if (r.ok) {
        await provider.logout().catch(() => undefined);
        apply(r.session);
      }
      return r;
    },
    [provider, serverProvider, apply, leaveServer],
  );

  const completeSetup = useCallback(
    async (input: SetupInput) => {
      const r = await serverProvider.setup(input);
      if (r.ok) {
        await provider.logout().catch(() => undefined);
        setSetup({ needsSetup: false, available: false });
        apply(r.session);
      } else {
        // Déjà faite depuis un autre appareil, ou code posé entre-temps : l'écran se met à jour.
        const status = await serverProvider.setupStatus();
        if (status) setSetup(status);
      }
      return r;
    },
    [provider, serverProvider, apply],
  );

  const adoptServerSession = useCallback(
    async (me: ServerSession) => {
      const s = await serverProvider.adoptSession(me);
      await provider.logout().catch(() => undefined);
      setSetup({ needsSetup: false, available: false });
      if (modeRef.current !== "server") {
        modeRef.current = "server";
        setMode("server");
      }
      apply(s);
    },
    [provider, serverProvider, apply],
  );

  const startDemo = useCallback(async () => {
    const s = await provider.startDemo();
    await leaveServer();
    apply(s);
    return s;
  }, [provider, apply, leaveServer]);

  const logout = useCallback(async () => {
    const server = isServer(sessionRef.current);
    await (server ? serverProvider : provider).logout();
    apply(null);
    if (server) forgetServerCopies();
    if (modeRef.current === "server") setSetup(await serverProvider.setupStatus());
  }, [provider, serverProvider, apply, forgetServerCopies]);

  const active = isServer(session) ? serverProvider : provider;
  const value = useMemo<AuthContextValue>(
    () => ({
      ready,
      mode,
      session,
      provider: active,
      local: provider,
      setup,
      completeSetup,
      loginResponsable,
      loginDj,
      startDemo,
      logout,
      refresh,
      adoptServerSession,
    }),
    [
      ready,
      mode,
      session,
      active,
      provider,
      setup,
      completeSetup,
      loginResponsable,
      loginDj,
      startDemo,
      logout,
      refresh,
      adoptServerSession,
    ],
  );
  return <Ctx.Provider value={value}>{children}</Ctx.Provider>;
}

export function useAuth(): AuthContextValue {
  const ctx = useContext(Ctx);
  if (!ctx) throw new Error("useAuth doit être utilisé sous <SessionProvider>");
  return ctx;
}

/** Contexte d'authentification s'il existe (les vues testées seules n'en ont pas). */
export function useOptionalAuth(): AuthContextValue | null {
  return useContext(Ctx);
}

/** La session en cours est-elle ouverte sur le serveur partagé ? */
export function useServerSession(): boolean {
  return isServer(useContext(Ctx)?.session ?? null);
}

/** Session de DJ en lecture seule (tournoi clôturé) : utile aux vues du cockpit. */
export function useReadOnly(): boolean {
  const ctx = useContext(Ctx);
  return ctx?.session?.role === "dj" && ctx.session.readOnly;
}

/**
 * Nom de la personne connectée, tel qu'il est inscrit au journal quand elle clôture ou rouvre le
 * tournoi (« Dupont Jean ») ; vide pour la démonstration ou hors session.
 */
export function useSessionName(): string {
  const session = useContext(Ctx)?.session;
  if (!session || session.role === "demo") return "";
  return session.role === "dj" ? titleCase(session.displayName) : session.displayName;
}
