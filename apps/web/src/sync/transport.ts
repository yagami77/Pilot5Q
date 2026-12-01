/** Transport du journal par l'API du serveur (`/api/tournaments/:id/journal`). */
import type { TournamentEvent } from "@pilot5q/domain";

import type { ApiClient } from "@/server/api";

import type { JournalPage, JournalTransport, JournalWriteResult } from "./journalSync";

type WirePage = Omit<JournalPage, "events"> & {
  events: (TournamentEvent & { seq?: number })[];
};

/** Événements d'une page, sans leur numéro de séquence (leur rang dans le journal suffit). */
export function pageEvents(events: WirePage["events"]): TournamentEvent[] {
  return events.map(({ type, at, payload }) => ({ type, at, payload }) as TournamentEvent);
}

const journalPath = (id: string) => `/tournaments/${encodeURIComponent(id)}/journal`;

export function httpTransport(api: ApiClient): JournalTransport {
  return {
    async read(id, after, rev) {
      const query = rev === null ? `after=${after}` : `after=${after}&rev=${rev}`;
      const page = await api.get<WirePage>(`${journalPath(id)}?${query}`);
      return { ...page, events: pageEvents(page.events) };
    },
    write: (id, op) => api.post<JournalWriteResult>(journalPath(id), op),
  };
}
