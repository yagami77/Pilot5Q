/**
 * Persistance locale du journal d'événements (IndexedDB via idb-keyval). Les clés dépendent de la
 * portée du stockage (`lib/storageScope.ts`) : navigateur seul, ou copie d'une session serveur.
 */
import type { TournamentEvent } from "@pilot5q/domain";
import { del, get, set } from "idb-keyval";

import { storageKey, storageScope } from "@/lib/storageScope";

const currentKey = () => storageKey("current");
export const eventsKey = (tournamentId: string) => storageKey(`events:${tournamentId}`);

export interface TournamentSummary {
  id: string;
  name: string;
  city: string;
  updatedAt: string;
}

const indexKey = () => storageKey("index");

export async function loadCurrentId(): Promise<string | null> {
  try {
    return (await get<string>(currentKey())) ?? null;
  } catch {
    return null;
  }
}

export async function saveCurrentId(id: string | null): Promise<void> {
  try {
    if (id === null) await del(currentKey());
    else await set(currentKey(), id);
  } catch {
    /* stockage indisponible (navigation privée) : on continue en mémoire */
  }
}

export async function loadEvents(id: string): Promise<TournamentEvent[]> {
  try {
    return (await get<TournamentEvent[]>(eventsKey(id))) ?? [];
  } catch {
    return [];
  }
}

export async function saveEvents(id: string, events: TournamentEvent[]): Promise<void> {
  await set(eventsKey(id), events);
}

/** Actions annulées, par groupe (une annulation = un groupe), pour « Rétablir ». */
export const redoKey = (tournamentId: string) => storageKey(`redo:${tournamentId}`);

export async function loadRedo(id: string): Promise<TournamentEvent[][]> {
  try {
    return (await get<TournamentEvent[][]>(redoKey(id))) ?? [];
  } catch {
    return [];
  }
}

export async function saveRedo(id: string, redo: TournamentEvent[][]): Promise<void> {
  try {
    if (redo.length === 0) await del(redoKey(id));
    else await set(redoKey(id), redo);
  } catch {
    /* ignoré : la pile reste en mémoire */
  }
}

/**
 * Enregistrement de synchronisation d'un tournoi (journal connu du serveur, file d'envoi, saisies
 * mises de côté) : toujours sous les clés de la portée serveur.
 */
export const syncKey = (tournamentId: string) => storageKey(`sync:${tournamentId}`, "server");

export async function loadIndex(): Promise<TournamentSummary[]> {
  try {
    return (await get<TournamentSummary[]>(indexKey())) ?? [];
  } catch {
    return [];
  }
}

export async function upsertIndex(summary: TournamentSummary): Promise<void> {
  try {
    const list = (await loadIndex()).filter((s) => s.id !== summary.id);
    await set(indexKey(), [summary, ...list].slice(0, 20));
  } catch {
    /* ignoré */
  }
}

export async function removeTournament(id: string): Promise<void> {
  try {
    await del(eventsKey(id));
    await del(redoKey(id));
    if (storageScope() === "server") await del(syncKey(id));
    const list = (await loadIndex()).filter((s) => s.id !== id);
    await set(indexKey(), list);
  } catch {
    /* ignoré */
  }
}
