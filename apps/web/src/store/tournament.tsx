/**
 * Store du tournoi : journal d'événements + état dérivé par rejeu.
 *
 * - `events` est la source de vérité, persistée dans IndexedDB à chaque changement ;
 * - `state` est recalculé par `replay` (moteur du domaine ou secours) ;
 * - `undo` / `undoTo` retirent des événements du journal et rejouent, mais rien n'est perdu :
 *   les événements retirés vont dans la pile `redo` (un groupe par annulation, persistée) et
 *   `redo()` les remet tels quels. Toute nouvelle action vide cette pile ;
 * - clôture du tournoi par le directeur de jeu (`closeTournament`), d'après `closureStatus` du
 *   domaine (réponse du responsable national, 11 novembre : « après la clôture du DJ seul le
 *   responsable peut modifier ») :
 *   · tournoi clôturé : plus rien ne passe (ni score, ni annulation, ni réouverture de phase),
 *     quel que soit le rôle ; seule `reopenTournament` rouvre, et uniquement pour la session du
 *     responsable connecté (`setCanReopen`, posé par le cockpit) ;
 *   · tournoi rouvert : seul le responsable modifie (scores, classements, annulation) puis
 *     clôture de nouveau ; le directeur de jeu et la démonstration restent en lecture seule ;
 *   · une clôture ne s'annule pas : le directeur de jeu ne retrouve jamais la saisie.
 *
 * Deux portées de stockage, selon la session (`lib/storageScope.ts`) :
 * - locale (mode local, démonstration) : le journal ne vit que dans ce navigateur, comme avant ;
 * - serveur : le journal est aussi synchronisé avec le serveur par `sync/journalSync.ts`. Chaque
 *   changement est d'abord appliqué ici (le cockpit ne dépend jamais du réseau), puis confié au
 *   moteur de synchronisation, qui tient sa file d'envoi sur l'appareil. Les changements venus
 *   des autres appareils reviennent par `onJournal`. La pile « Rétablir » reste locale à
 *   l'appareil ; elle est vidée quand le journal change du fait du serveur.
 */
import type { Billard, TournamentEvent, TournamentState } from "@pilot5q/domain";
import { closureStatus, journalClosed } from "@pilot5q/domain";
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

import { useOptionalAuth } from "@/auth/context";
import { idbStore } from "@/auth/local";
import { closureEvents } from "@/lib/closure";
import { replay } from "@/lib/engine";
import { storageScope } from "@/lib/storageScope";
import {
  JournalSync,
  loadRecord,
  type JournalTransport,
  type SyncRecord,
  type SyncSnapshot,
} from "@/sync/journalSync";

import {
  loadCurrentId,
  loadEvents,
  loadRedo,
  removeTournament,
  saveCurrentId,
  saveEvents,
  saveRedo,
  syncKey,
  upsertIndex,
} from "./persistence";
import { remoteRecord, serverTransport } from "./remote";

type DistributiveOmit<T, K extends keyof T> = T extends unknown ? Omit<T, K> : never;
/** Événement sans horodatage : le store ajoute `at`. */
export type EventInput = DistributiveOmit<TournamentEvent, "at">;

export interface TournamentStore {
  /** Identifiant du tournoi ouvert (null : aucun). */
  id: string | null;
  /** Chargement initial depuis IndexedDB terminé. */
  ready: boolean;
  events: TournamentEvent[];
  state: TournamentState;
  savedAt: Date | null;
  saving: boolean;
  dispatch: (event: EventInput) => void;
  dispatchMany: (events: EventInput[]) => void;
  undo: () => void;
  /** Annule toutes les actions à partir de l'index `index` du journal (inclus). */
  undoTo: (index: number) => void;
  canUndo: boolean;
  /**
   * Actions annulées qu'on peut rétablir : un groupe par annulation, le plus récent en dernier.
   * Vidé dès qu'une nouvelle action est saisie.
   */
  redoStack: TournamentEvent[][];
  /** Rétablit la dernière annulation (`all` : toutes les annulations en attente). */
  redo: (all?: boolean) => void;
  canRedo: boolean;
  /** Ouvre (ou crée) un tournoi avec un journal initial. */
  open: (id: string, events: EventInput[]) => void;
  /** Ferme le tournoi courant (il reste en base). */
  close: () => void;
  /** Supprime définitivement le tournoi courant. */
  destroy: () => void;
  /** Corrige la structure des billards du tournoi (avant tout tirage). */
  amendBillards: (billards: Billard[]) => void;
  /** Consultation seule (DJ après la clôture) : toute modification est ignorée. */
  readOnly: boolean;
  setReadOnly: (v: boolean) => void;
  /** Tournoi clôturé par le directeur de jeu (date, auteur), null tant qu'il est ouvert. */
  closure: { at: string; by: string } | null;
  /**
   * Clôture le tournoi : classe les tableaux joués pas encore classés puis verrouille tout.
   * Sans effet si la clôture n'est pas possible (finales non jouées, consolante en cours).
   */
  closeTournament: (by?: string) => void;
  /**
   * Réouverture en cours par le responsable (date, auteur), après une clôture : lui seul peut
   * corriger, jusqu'à la nouvelle clôture.
   */
  reopening: { at: string; by: string } | null;
  /**
   * Session du responsable connecté : elle seule peut rouvrir un tournoi clôturé, le corriger
   * pendant la réouverture et le clôturer de nouveau.
   */
  canReopen: boolean;
  setCanReopen: (v: boolean) => void;
  /** Rouvre un tournoi clôturé ; ignoré si la session n'y est pas autorisée. */
  reopenTournament: (by?: string) => void;
  /**
   * État de la synchronisation avec le serveur (null : tournoi local à ce navigateur, sans
   * synchronisation).
   */
  sync: SyncSnapshot | null;
  /**
   * Ouvre dans le cockpit un tournoi enregistré sur le serveur : repris de cet appareil s'il y est
   * déjà (avec ses saisies en attente), sinon lu sur le serveur. Rejette si c'est impossible.
   */
  openRemote: (id: string) => Promise<void>;
  /** Nouvelle tentative de synchronisation (après un refus, une reconnexion). */
  syncRetry: () => void;
  /** Renonce à envoyer les saisies en attente : elles sont mises de côté. */
  parkPending: () => void;
  /** Écarte définitivement des saisies mises de côté. */
  dismissParked: (batchId: string) => void;
  /** Ressaisit d'un coup des saisies mises de côté ; rend faux si c'est impossible. */
  reapplyParked: (batchId: string) => boolean;
}

/** Journal du tournoi et actions annulées, tenus ensemble. */
interface Journal {
  events: TournamentEvent[];
  redo: TournamentEvent[][];
}

const Ctx = createContext<TournamentStore | null>(null);

const stamp = (e: EventInput): TournamentEvent =>
  ({ ...e, at: new Date().toISOString() }) as TournamentEvent;

/** Événements que « Annuler » ne retire jamais : création, import, et clôture du tournoi. */
export const PROTECTED: TournamentEvent["type"][] = [
  "tournament.created",
  "players.imported",
  "tournament.closed",
];

export function TournamentProvider({
  children,
  initialId = null,
  initialEvents = [],
  persist = true,
  transport = serverTransport,
}: {
  children: ReactNode;
  initialId?: string | null;
  initialEvents?: TournamentEvent[];
  persist?: boolean;
  /** Accès au journal du serveur (remplacé dans les tests). */
  transport?: JournalTransport;
}) {
  const auth = useOptionalAuth();
  const authReady = auth ? auth.ready : true;
  const authSession = auth?.session ?? null;
  /** Session ouverte sur le serveur : le journal est synchronisé, sous ses propres clés. */
  const serverScope = Boolean(authSession && authSession.role !== "demo" && authSession.server);
  const [id, setId] = useState<string | null>(initialId);
  // Journal et pile « Rétablir » changent ensemble : un seul état, pour rester cohérents. La
  // référence porte toujours la dernière valeur : deux actions du même geste s'enchaînent, et le
  // moteur de synchronisation est prévenu au moment même du changement.
  const [journal, setJournal] = useState<Journal>({ events: initialEvents, redo: [] });
  const journalRef = useRef(journal);
  const events = journal.events;
  const redoStack = journal.redo;
  const dirty = useRef(false);
  const syncRef = useRef<JournalSync | null>(null);
  const [sync, setSync] = useState<SyncSnapshot | null>(null);
  /** Change à chaque ouverture ou fermeture explicite : un chargement en cours s'efface devant. */
  const generation = useRef(0);
  const show = useCallback((next: Journal) => {
    journalRef.current = next;
    setJournal(next);
  }, []);
  /** Modifie journal et pile « Rétablir » ; le changement part aussitôt en synchronisation. */
  const mutate = useCallback(
    (fn: (prev: Journal) => Journal) => {
      const prev = journalRef.current;
      const next = fn(prev);
      if (next === prev) return;
      dirty.current = true;
      show(next);
      syncRef.current?.localChanged(next.events);
    },
    [show],
  );
  /** Modifie le journal ; une nouvelle action vide la pile « Rétablir ». */
  const setEvents = useCallback(
    (next: (prev: TournamentEvent[]) => TournamentEvent[]) =>
      mutate((prev) => {
        const events = next(prev.events);
        return events === prev.events ? prev : { events, redo: [] };
      }),
    [mutate],
  );
  const [ready, setReady] = useState(!persist);
  const [savedAt, setSavedAt] = useState<Date | null>(null);
  const [saving, setSaving] = useState(false);
  const [readOnly, setReadOnlyState] = useState(false);
  const locked = useRef(false);
  const setReadOnly = useCallback((v: boolean) => {
    locked.current = v;
    setReadOnlyState(v);
  }, []);
  const [canReopen, setCanReopenState] = useState(false);
  const reopenAllowed = useRef(false);
  const setCanReopen = useCallback((v: boolean) => {
    reopenAllowed.current = v;
    setCanReopenState(v);
  }, []);

  const detachSync = useCallback(() => {
    syncRef.current?.stop();
    syncRef.current = null;
    setSync(null);
  }, []);

  /** Branche le moteur de synchronisation sur un tournoi connu de cet appareil. */
  const attachSync = useCallback(
    (tournamentId: string, record: SyncRecord, redo: TournamentEvent[][]) => {
      detachSync();
      const engine = new JournalSync(
        {
          tournamentId,
          transport,
          storage: idbStore,
          key: syncKey(tournamentId),
          onJournal: (next) => {
            if (syncRef.current !== engine) return;
            // Le journal a changé du fait du serveur : la pile « Rétablir » ne vaut plus.
            dirty.current = true;
            show({ events: next, redo: [] });
          },
          onChange: (snapshot) => {
            if (syncRef.current === engine) setSync(snapshot);
          },
        },
        record,
      );
      syncRef.current = engine;
      setId(tournamentId);
      show({ events: engine.events(), redo });
      setSync(engine.snapshot());
      engine.start();
    },
    [show, detachSync, transport],
  );

  // Chargement initial, repris quand la portée du stockage change (connexion, déconnexion)
  const loadedScope = useRef<boolean | null>(null);
  /** Portée dans laquelle un tournoi vient d'être ouvert explicitement (null : aucun). */
  const openedIn = useRef<boolean | null>(null);
  useEffect(() => {
    if (!persist || !authReady) return;
    const changed = loadedScope.current !== null && loadedScope.current !== serverScope;
    loadedScope.current = serverScope;
    if (changed && openedIn.current === serverScope) {
      // Un tournoi vient d'être ouvert dans la nouvelle portée (démonstration lancée alors
      // qu'une session serveur était ouverte) : c'est lui qu'on garde, sans rien recharger.
      openedIn.current = null;
      setReady(true);
      return;
    }
    openedIn.current = null;
    let cancelled = false;
    const started = ++generation.current;
    if (changed) {
      // Autre portée : le tournoi affiché appartenait à la session précédente.
      detachSync();
      dirty.current = false;
      setReady(false);
      setId(null);
      show({ events: [], redo: [] });
      setSavedAt(null);
    }
    (async () => {
      const current = await loadCurrentId();
      const stale = () => cancelled || generation.current !== started;
      if (stale()) return;
      if (current && serverScope) {
        const record = await loadRecord(idbStore, syncKey(current));
        const redo = record ? await loadRedo(current) : [];
        if (stale()) return;
        if (record) attachSync(current, record, redo);
      } else if (current) {
        const evs = await loadEvents(current);
        if (stale()) return;
        if (evs.length > 0) {
          const redo = await loadRedo(current);
          if (stale()) return;
          setId(current);
          show({ events: evs, redo });
        }
      }
      setReady(true);
    })();
    return () => {
      cancelled = true;
      // Sauf si un tournoi vient d'être ouvert explicitement : son moteur doit continuer.
      if (openedIn.current === null) detachSync();
    };
  }, [persist, authReady, serverScope, attachSync, show, detachSync]);

  // Démontage : plus aucune synchronisation en arrière-plan.
  useEffect(() => () => syncRef.current?.stop(), []);

  // Session rétablie (reconnexion, retour du réseau) : l'envoi arrêté par un 401 reprend.
  useEffect(() => {
    const engine = syncRef.current;
    if (engine && authSession && engine.snapshot().block?.kind === "auth") void engine.resume();
  }, [authSession]);

  // Autosave à chaque changement du journal
  useEffect(() => {
    if (!persist || !ready || !id || !dirty.current) return;
    let cancelled = false;
    setSaving(true);
    saveEvents(id, events)
      .then(() => saveRedo(id, redoStack))
      .then(() => {
        if (cancelled) return;
        setSavedAt(new Date());
        const created = events.find((e) => e.type === "tournament.created");
        if (created?.type === "tournament.created") {
          void upsertIndex({
            id,
            name: created.payload.name,
            city: created.payload.city,
            updatedAt: new Date().toISOString(),
          });
        }
      })
      .catch(() => {
        /* stockage indisponible : l'état reste en mémoire */
      })
      .finally(() => {
        if (!cancelled) setSaving(false);
      });
    return () => {
      cancelled = true;
    };
  }, [events, redoStack, id, ready, persist]);

  const state = useMemo(() => replay(events), [events]);

  const closure = state.closure ?? null;
  const reopening = state.reopening ?? null;

  /**
   * Le journal refuse-t-il toute modification à la session en cours ? Clôturé : oui, pour tous.
   * Rouvert pour correction : oui, sauf pour le responsable. Vérifié sur le journal à jour, pas
   * sur un rendu.
   */
  const frozen = useCallback((events: TournamentEvent[]) => {
    const status = closureStatus(events);
    return status === "closed" || (status === "reopened" && !reopenAllowed.current);
  }, []);

  const dispatchMany = useCallback(
    (inputs: EventInput[]) => {
      if (locked.current) return;
      setEvents((prev) => (frozen(prev) ? prev : [...prev, ...inputs.map(stamp)]));
    },
    [frozen, setEvents],
  );
  const dispatch = useCallback((e: EventInput) => dispatchMany([e]), [dispatchMany]);

  const canUndo =
    !readOnly &&
    !closure &&
    !(reopening && !canReopen) &&
    events.length > 0 &&
    !PROTECTED.includes(events[events.length - 1]!.type);
  const undo = useCallback(() => {
    if (locked.current) return;
    mutate((prev) => {
      const last = prev.events[prev.events.length - 1];
      if (!last || PROTECTED.includes(last.type) || frozen(prev.events)) return prev;
      return { events: prev.events.slice(0, -1), redo: [...prev.redo, [last]] };
    });
  }, [frozen, mutate]);

  const undoTo = useCallback(
    (index: number) => {
      if (locked.current) return;
      mutate((prev) => {
        if (index < 0 || index >= prev.events.length || frozen(prev.events)) return prev;
        const removed = prev.events.slice(index);
        if (removed.some((e) => PROTECTED.includes(e.type))) return prev;
        return { events: prev.events.slice(0, index), redo: [...prev.redo, removed] };
      });
    },
    [frozen, mutate],
  );

  const canRedo = !readOnly && !closure && !(reopening && !canReopen) && redoStack.length > 0;
  const redo = useCallback(
    (all = false) => {
      if (locked.current) return;
      mutate((prev) => {
        if (prev.redo.length === 0 || frozen(prev.events)) return prev;
        // Les groupes se rétablissent du plus récent au plus ancien : l'ordre du journal revient.
        const groups = all ? [...prev.redo].reverse() : [prev.redo[prev.redo.length - 1]!];
        return {
          events: [...prev.events, ...groups.flat()],
          redo: all ? [] : prev.redo.slice(0, -1),
        };
      });
    },
    [frozen, mutate],
  );

  const closeTournament = useCallback(
    (by?: string) => {
      if (locked.current) return;
      setEvents((prev) => {
        if (frozen(prev)) return prev;
        const more = closureEvents(replay(prev), by);
        return more.length > 0 ? [...prev, ...more.map(stamp)] : prev;
      });
    },
    [frozen, setEvents],
  );

  const reopenTournament = useCallback(
    (by?: string) => {
      if (locked.current || !reopenAllowed.current) return;
      setEvents((prev) =>
        journalClosed(prev)
          ? [...prev, stamp({ type: "tournament.reopened", payload: by ? { by } : {} })]
          : prev,
      );
    },
    [setEvents],
  );

  const open = useCallback(
    (newId: string, inputs: EventInput[]) => {
      generation.current++;
      openedIn.current = storageScope() === "server";
      detachSync();
      dirty.current = true;
      setId(newId);
      show({ events: inputs.map(stamp), redo: [] });
      if (persist) {
        setReady(true);
        void saveCurrentId(newId);
      }
    },
    [persist, show, detachSync],
  );

  const openRemote = useCallback(
    async (remoteId: string) => {
      const started = ++generation.current;
      // Inconnu de cet appareil : son journal est lu en entier sur le serveur.
      const record = await remoteRecord(remoteId, transport);
      const redo = await loadRedo(remoteId);
      if (generation.current !== started) return;
      openedIn.current = storageScope() === "server";
      dirty.current = true;
      attachSync(remoteId, record, redo);
      setReady(true);
      if (persist) await saveCurrentId(remoteId);
    },
    [attachSync, persist, transport],
  );

  const close = useCallback(() => {
    generation.current++;
    detachSync();
    dirty.current = false;
    setId(null);
    show({ events: [], redo: [] });
    setSavedAt(null);
    if (persist) void saveCurrentId(null);
  }, [persist, show, detachSync]);

  const syncRetry = useCallback(() => void syncRef.current?.resume(), []);
  const parkPending = useCallback(() => {
    const engine = syncRef.current;
    const message = engine?.snapshot().block?.message;
    engine?.parkPending(
      message ? `Envoi refusé par le serveur : ${message}` : "Envoi abandonné sur cet appareil.",
    );
  }, []);
  const dismissParked = useCallback((batchId: string) => {
    syncRef.current?.dismissParked(batchId);
  }, []);
  const reapplyParked = useCallback(
    (batchId: string) => {
      const engine = syncRef.current;
      const batch = engine?.snapshot().parked.find((b) => b.id === batchId);
      if (!engine || !batch || batch.undone > 0 || batch.events.length === 0) return false;
      if (locked.current || frozen(journalRef.current.events)) return false;
      // Ressaisie : les mêmes événements, horodatés de maintenant, en fin de journal.
      setEvents((prev) => [
        ...prev,
        ...batch.events.map(({ at: _at, ...e }) => stamp(e as EventInput)),
      ]);
      engine.dismissParked(batchId);
      return true;
    },
    [frozen, setEvents],
  );

  const destroy = useCallback(() => {
    const current = id;
    close();
    if (persist && current) void removeTournament(current);
  }, [close, id, persist]);

  const amendBillards = useCallback(
    (billards: Billard[]) => {
      if (locked.current) return;
      setEvents((prev) =>
        frozen(prev)
          ? prev
          : prev.map((e) =>
              e.type === "tournament.created" ? { ...e, payload: { ...e.payload, billards } } : e,
            ),
      );
    },
    [frozen, setEvents],
  );

  const value = useMemo<TournamentStore>(
    () => ({
      id,
      ready,
      events,
      state,
      savedAt,
      saving,
      dispatch,
      dispatchMany,
      undo,
      undoTo,
      canUndo,
      redoStack,
      redo,
      canRedo,
      open,
      close,
      destroy,
      amendBillards,
      readOnly,
      setReadOnly,
      closure,
      reopening,
      closeTournament,
      canReopen,
      setCanReopen,
      reopenTournament,
      sync,
      openRemote,
      syncRetry,
      parkPending,
      dismissParked,
      reapplyParked,
    }),
    [
      id,
      ready,
      events,
      state,
      savedAt,
      saving,
      dispatch,
      dispatchMany,
      undo,
      undoTo,
      canUndo,
      redoStack,
      redo,
      canRedo,
      open,
      close,
      destroy,
      amendBillards,
      readOnly,
      setReadOnly,
      closure,
      reopening,
      closeTournament,
      canReopen,
      setCanReopen,
      reopenTournament,
      sync,
      openRemote,
      syncRetry,
      parkPending,
      dismissParked,
      reapplyParked,
    ],
  );

  return <Ctx.Provider value={value}>{children}</Ctx.Provider>;
}

/**
 * Commandes de saisie désactivées : session en consultation seule, tournoi clôturé (pour tout le
 * monde, jusqu'à la réouverture par le responsable), ou tournoi rouvert pour correction (pour
 * tous sauf le responsable).
 */
export function useEditLock(): boolean {
  const ctx = useContext(Ctx);
  if (!ctx) return false;
  return Boolean(ctx.readOnly || ctx.closure || (ctx.reopening && !ctx.canReopen));
}

export function useTournament(): TournamentStore {
  const ctx = useContext(Ctx);
  if (!ctx) throw new Error("useTournament doit être utilisé sous <TournamentProvider>");
  return ctx;
}
