/**
 * Tournoi du cockpit rattaché à une étape : lecture de son journal (celui du cockpit s'il est le
 * tournoi courant de ce navigateur, sinon celui enregistré) et écriture d'événements par le
 * responsable (répercussion des inscrits).
 *
 * Session ouverte sur le serveur : la page de l'étape fait du tournoi de l'étape le tournoi du
 * cockpit (`useFollowStageTournament`). Lectures et écritures passent alors toutes par le store
 * et sa synchronisation (file d'envoi hors ligne comprise) : rien n'est écrit à côté.
 */
import type { Stage, TournamentEvent, TournamentState } from "@pilot5q/domain";
import { useCallback, useEffect, useMemo, useState } from "react";

import { useServerSession } from "@/auth/context";
import { replay } from "@/lib/engine";
import { addNotification } from "@/lib/notifications";
import { loadEvents, saveEvents } from "@/store/persistence";
import { useTournament, type EventInput } from "@/store/tournament";

import type { RosterIO } from "./roster";

export interface StageTournament {
  /** Le journal est connu (tournoi ouvert dans ce navigateur). */
  known: boolean;
  /** Le tournoi est celui affiché par le cockpit de ce navigateur. */
  current: boolean;
  state: TournamentState | null;
  io: RosterIO | null;
  reload: () => void;
}

/**
 * Session serveur : le cockpit suit le tournoi de l'étape affichée (lu sur le serveur s'il n'est
 * pas encore connu de cet appareil). Sans effet en session locale.
 */
export function useFollowStageTournament(stage: Stage): void {
  const server = useServerSession();
  const { id: currentId, ready, openRemote } = useTournament();
  const id = stage.tournamentId;
  useEffect(() => {
    if (!server || !id || !ready || currentId === id) return;
    // Hors ligne et inconnu de l'appareil : l'ouverture échoue, elle sera retentée à la prochaine visite.
    void openRemote(id).catch(() => undefined);
  }, [server, id, ready, currentId, openRemote]);
}

export function useStageTournament(stage: Stage): StageTournament {
  const cockpit = useTournament();
  const server = useServerSession();
  useFollowStageTournament(stage);
  const id = stage.tournamentId;
  const current = Boolean(id) && cockpit.id === id;
  const [stored, setStored] = useState<TournamentEvent[] | null>(null);
  const [tick, setTick] = useState(0);

  useEffect(() => {
    if (current || !id) return;
    let cancelled = false;
    void loadEvents(id).then((evs) => {
      if (!cancelled) setStored(evs.length > 0 ? evs : null);
    });
    return () => {
      cancelled = true;
    };
  }, [current, id, tick]);

  const events = current ? cockpit.events : stored;
  const state = useMemo(() => (events ? replay(events) : null), [events]);
  const { dispatch } = cockpit;

  const io = useMemo<RosterIO | null>(() => {
    // Session serveur : on n'écrit que dans le tournoi du cockpit, pour passer par la synchronisation.
    if (!id || (server && !current)) return null;
    return {
      load: async () => (current ? cockpit.events : await loadEvents(id)),
      append: async (e) => {
        if (current) {
          dispatch(e as EventInput);
          return;
        }
        const evs = await loadEvents(id);
        await saveEvents(id, [...evs, { ...e, at: new Date().toISOString() } as TournamentEvent]);
      },
      notify: (n) => addNotification(n),
    };
  }, [id, server, current, cockpit.events, dispatch]);

  const reload = useCallback(() => setTick((t) => t + 1), []);
  return { known: Boolean(events), current, state, io, reload };
}
