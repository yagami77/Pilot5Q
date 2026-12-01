/**
 * Carte « Sauvegarde » de Paramètres (administrateur connecté au serveur) : télécharger une copie
 * datée des saisons et des journaux de tous les tournois. Voir docs/SERVEUR.md, « Sauvegardes et
 * restauration ».
 */
import { Archive, Download } from "lucide-react";
import { useState } from "react";

import { useToast } from "@/components/Toast";
import { Button, Card, Chip } from "@/components/ui";
import { errorMessage } from "@/server/api";
import { fetchBackup, type BackupFile } from "@/server/backup";

import { downloadText } from "./ui";

export function BackupCard({ load = () => fetchBackup() }: { load?: () => Promise<BackupFile> }) {
  const toast = useToast();
  const [busy, setBusy] = useState(false);
  const download = async () => {
    setBusy(true);
    try {
      const file = await load();
      // Sans marque UTF-8 en tête : le fichier reste du JSON strict, relisible par tout outil.
      downloadText(file.name, file.text, "application/json", false);
      toast(`Sauvegarde téléchargée : ${file.name}`);
    } catch (err) {
      toast(errorMessage(err, "Sauvegarde impossible pour l'instant."));
    } finally {
      setBusy(false);
    }
  };
  return (
    <Card
      title={
        <span className="flex items-center gap-2">
          <Archive className="text-brand size-4" aria-hidden="true" />
          Sauvegarde
        </span>
      }
      aside={<Chip tone="blue">administrateur</Chip>}
      className="mt-4"
      bodyClassName="flex flex-wrap items-center gap-3 px-4 pb-4"
    >
      <p className="text-ink-muted min-w-0 flex-1 text-[13px]">
        Une copie datée de tout ce que le serveur garde : les saisons (calendrier, clubs, joueurs,
        classement, inscriptions, clôtures) et le journal complet de chaque tournoi. Ni mot de passe
        ni code d'accès. Le serveur garde aussi, de lui-même, la saison avant et après chaque
        clôture d'étape (20 derniers instantanés par saison).
      </p>
      <Button icon={Download} disabled={busy} onClick={() => void download()}>
        Télécharger une sauvegarde
      </Button>
    </Card>
  );
}
