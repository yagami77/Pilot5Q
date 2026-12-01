/**
 * Store de la saison du responsable national : document en mémoire, enregistré automatiquement.
 *
 * - Session locale (mode local, compte de démonstration) : IndexedDB, clés `pilot5q:season:*`.
 * - Session ouverte sur le serveur : le document est chargé et enregistré par `seasonSync.ts`
 *   (`GET` / `PUT /api/seasons/:id` avec verrou de version, envoi regroupé, copie locale pour le
 *   hors-ligne, conflit signalé sans rien écraser).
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

import { useServerSession } from "@/auth/context";
import { idbStore } from "@/auth/local";
import { api, ApiError } from "@/server/api";

import {
  loadCurrentSeasonId,
  loadSeason,
  removeSeason,
  saveCurrentSeasonId,
  saveSeason,
  type SeasonDocument,
} from "./persistence";
import { SeasonSync, type SeasonSyncSnapshot } from "./seasonSync";
import { migrateSeason } from "./stage";

export interface SeasonStore {
  ready: boolean;
  /** Document de la saison ouverte (null : aucune saison chargée). */
  doc: SeasonDocument | null;
  saving: boolean;
  savedAt: Date | null;
  /** Applique une transformation pure au document et l'enregistre. */
  update: (fn: (doc: SeasonDocument) => SeasonDocument) => void;
  /** Remplace la saison ouverte. */
  open: (doc: SeasonDocument) => void;
  /**
   * Ouvre une nouvelle saison. Connecté au serveur, une seule saison par identifiant : si le
   * serveur en a déjà une de cet identifiant, rien n'est créé et le message dit quoi faire.
   * Rend ce message (ou celui du serveur), null si la saison est ouverte.
   */
  start: (doc: SeasonDocument) => Promise<string | null>;
  /**
   * Supprime la saison ouverte (de ce navigateur, ou du serveur avec ses tournois). Rend le
   * message d'erreur si la suppression est refusée (serveur injoignable), null sinon.
   */
  destroy: () => Promise<string | null>;
  /** Enregistrement sur le serveur (null : saison locale à ce navigateur). */
  remote: SeasonSyncSnapshot | null;
  /** Nouvel essai d'enregistrement sur le serveur. */
  retry: () => void;
  /** Referme l'avertissement de conflit (la version mise de côté est alors oubliée). */
  dismissConflict: () => void;
}

const Ctx = createContext<SeasonStore | null>(null);

export function SeasonProvider({
  children,
  initial = null,
  persist = true,
}: {
  children: ReactNode;
  initial?: SeasonDocument | null;
  persist?: boolean;
}) {
  const [doc, setDoc] = useState<SeasonDocument | null>(initial);
  const [ready, setReady] = useState(!persist);
  const [saving, setSaving] = useState(false);
  const [savedAt, setSavedAt] = useState<Date | null>(null);
  const dirty = useRef(false);
  const server = useServerSession();
  const engine = useRef<SeasonSync | null>(null);
  const [remote, setRemote] = useState<SeasonSyncSnapshot | null>(null);

  // Session serveur : la saison vient du serveur (ou de sa copie locale, hors ligne).
  useEffect(() => {
    if (!persist || !server) return;
    let cancelled = false;
    const sync = new SeasonSync({
      api,
      storage: idbStore,
      onDoc: (next) => {
        if (cancelled) return;
        // Changement venu du serveur : ce n'est pas une modification à renvoyer.
        dirty.current = false;
        setDoc(next ? migrateSeason(next) : null);
      },
      onChange: (snapshot) => {
        if (!cancelled) setRemote(snapshot);
      },
    });
    engine.current = sync;
    void sync.load().then((loaded) => {
      if (cancelled) return;
      setDoc(loaded ? migrateSeason(loaded) : null);
      setReady(true);
    });
    const onOnline = () => void sync.flush();
    const onVisible = () => {
      if (document.visibilityState !== "hidden") void sync.refresh();
    };
    window.addEventListener("online", onOnline);
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      cancelled = true;
      sync.stop();
      engine.current = null;
      window.removeEventListener("online", onOnline);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [persist, server]);

  useEffect(() => {
    if (!persist || server) return;
    let cancelled = false;
    (async () => {
      const id = await loadCurrentSeasonId();
      if (cancelled) return;
      if (id) {
        const loaded = await loadSeason(id);
        if (cancelled) return;
        if (loaded) setDoc(migrateSeason(loaded));
      }
      setReady(true);
    })();
    return () => {
      cancelled = true;
    };
  }, [persist, server]);

  useEffect(() => {
    if (!persist || !ready || !doc || !dirty.current) return;
    if (server) {
      // Gardé sur l'appareil aussitôt, envoyé au serveur à la prochaine pause de saisie.
      engine.current?.edit(doc);
      return;
    }
    let cancelled = false;
    setSaving(true);
    const timer = window.setTimeout(() => {
      saveSeason(doc)
        .then(() => {
          if (!cancelled) setSavedAt(new Date());
        })
        .catch(() => {
          /* stockage indisponible : l'état reste en mémoire */
        })
        .finally(() => {
          if (!cancelled) setSaving(false);
        });
    }, 250);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [doc, persist, ready, server]);

  const update = useCallback((fn: (d: SeasonDocument) => SeasonDocument) => {
    dirty.current = true;
    setDoc((prev) => (prev ? { ...fn(prev), updatedAt: new Date().toISOString() } : prev));
  }, []);

  const open = useCallback(
    (next: SeasonDocument) => {
      dirty.current = true;
      setDoc(next);
      if (!persist) return;
      // Session serveur : la saison y est créée tout de suite (version 0).
      if (server) engine.current?.create(next);
      else void saveCurrentSeasonId(next.id);
    },
    [persist, server],
  );

  const start = useCallback(
    async (next: SeasonDocument): Promise<string | null> => {
      if (persist && server) {
        try {
          const { seasons } = await api.get<{ seasons: { id: string }[] }>("/seasons");
          if (seasons.some((s) => s.id === next.id))
            return `Une saison ${next.id} existe déjà sur le serveur : il ne peut y en avoir qu'une par identifiant. Supprimez-la d'abord (Paramètres, « Zone sensible »), puis recommencez.`;
        } catch (error) {
          return error instanceof ApiError
            ? error.message
            : "Serveur injoignable : une nouvelle saison ne se crée qu'en ligne.";
        }
      }
      open(next);
      return null;
    },
    [open, persist, server],
  );

  const destroy = useCallback(async () => {
    const current = doc?.id ?? null;
    if (persist && server) {
      const refused = (await engine.current?.remove()) ?? null;
      if (refused) return refused;
    }
    dirty.current = false;
    setDoc(null);
    setSavedAt(null);
    if (persist && !server) {
      void saveCurrentSeasonId(null);
      if (current) void removeSeason(current);
    }
    return null;
  }, [doc, persist, server]);

  const retry = useCallback(() => void engine.current?.flush(), []);
  const dismissConflict = useCallback(() => engine.current?.dismissConflict(), []);

  const value = useMemo<SeasonStore>(
    () => ({
      ready,
      doc,
      saving: server ? remote?.state === "saving" || remote?.state === "pending" : saving,
      savedAt: server ? (remote?.savedAt ? new Date(remote.savedAt) : null) : savedAt,
      update,
      open,
      start,
      destroy,
      remote: server ? remote : null,
      retry,
      dismissConflict,
    }),
    [
      ready,
      doc,
      saving,
      savedAt,
      update,
      open,
      start,
      destroy,
      server,
      remote,
      retry,
      dismissConflict,
    ],
  );
  return <Ctx.Provider value={value}>{children}</Ctx.Provider>;
}

export function useSeason(): SeasonStore {
  const ctx = useContext(Ctx);
  if (!ctx) throw new Error("useSeason doit être utilisé sous <SeasonProvider>");
  return ctx;
}

/** Document garanti (les pages sont protégées par AdminLayout). */
export function useSeasonDoc(): SeasonDocument {
  const { doc } = useSeason();
  if (!doc) throw new Error("Aucune saison ouverte");
  return doc;
}
