/**
 * Suppression de la saison ouverte, avec tout ce qui en dépend (tournois ouverts aux directeurs
 * de jeu, journaux, accès, pièces jointes). Connecté au serveur : le serveur d'abord ; s'il
 * refuse (hors ligne), rien n'est touché sur l'appareil. Utilisé par Paramètres (« Zone
 * sensible ») et par l'avertissement d'une saison d'essai sur le site officiel.
 */
import { useState } from "react";
import { useNavigate } from "react-router";

import { useAuth, useServerSession } from "@/auth/context";
import { useToast } from "@/components/Toast";
import { useTournament } from "@/store/tournament";

import type { SeasonDocument } from "./persistence";
import { purgeSeasonData, seasonTournamentIds } from "./reset";
import { useSeason } from "./store";

export function useDeleteSeason() {
  const { destroy } = useSeason();
  const { provider } = useAuth();
  const server = useServerSession();
  const cockpit = useTournament();
  const toast = useToast();
  const navigate = useNavigate();
  const [purging, setPurging] = useState(false);

  /** Demande confirmation (`question`), puis supprime. */
  const remove = (doc: SeasonDocument, question: string) => {
    if (!window.confirm(question)) return;
    setPurging(true);
    void (async () => {
      const ids = await seasonTournamentIds(doc, provider);
      if (server) {
        // Le serveur d'abord : saison, tournois, accès et sessions des directeurs de jeu y sont
        // supprimés ensemble. S'il refuse (hors ligne), rien n'est touché ici.
        const refused = await destroy();
        if (refused) {
          setPurging(false);
          toast(refused);
          return;
        }
      }
      // Le cockpit lâche d'abord le tournoi de la saison : il ne le réenregistrera pas.
      if (cockpit.id && ids.includes(cockpit.id)) cockpit.close();
      const purge = await purgeSeasonData(doc, provider);
      if (!server) await destroy();
      setPurging(false);
      toast(
        server
          ? "Saison supprimée du serveur, avec ses tournois et les accès de leurs directeurs de jeu"
          : purge.tournaments.length > 0
            ? `Saison supprimée, avec ${purge.tournaments.length} tournoi(s) et ${purge.accesses} accès de directeur de jeu`
            : "Saison supprimée",
      );
      void navigate("/responsable");
    })();
  };

  return { remove, purging, server };
}
