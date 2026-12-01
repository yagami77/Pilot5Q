/**
 * Tournoi enregistré sur le serveur : mise en place de sa copie sur l'appareil (journal connu du
 * serveur + file d'envoi), d'où le cockpit le charge ensuite — en ligne ou non.
 */
import type { TournamentEvent } from "@pilot5q/domain";

import { idbStore } from "@/auth/local";
import { api } from "@/server/api";
import {
  freshRecord,
  loadRecord,
  type JournalTransport,
  type SyncRecord,
} from "@/sync/journalSync";
import { applyQueue } from "@/sync/rebase";
import { httpTransport } from "@/sync/transport";

import { saveCurrentId, syncKey } from "./persistence";

export const serverTransport: JournalTransport = httpTransport(api);

/**
 * Copie locale d'un tournoi du serveur : celle de l'appareil si elle existe (avec ses saisies en
 * attente), sinon le journal lu en entier sur le serveur. Rejette si le serveur est injoignable
 * ou refuse.
 */
export async function remoteRecord(
  id: string,
  transport: JournalTransport = serverTransport,
): Promise<SyncRecord> {
  const known = await loadRecord(idbStore, syncKey(id));
  if (known) return known;
  const page = await transport.read(id, 0, null);
  const record = freshRecord(id, page.events, page);
  await idbStore.set(syncKey(id), record).catch(() => undefined);
  return record;
}

/**
 * Prépare l'ouverture d'un tournoi du serveur au prochain chargement de la page (connexion du
 * directeur de jeu) : copie locale en place, tournoi courant du cockpit. Rend son journal.
 */
export async function prepareRemoteTournament(
  id: string,
  transport: JournalTransport = serverTransport,
): Promise<TournamentEvent[]> {
  const record = await remoteRecord(id, transport);
  await saveCurrentId(id);
  return applyQueue(record.server, record.queue);
}
