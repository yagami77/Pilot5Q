/**
 * Sauvegarde du serveur (`GET /api/backup`, administrateur) : un fichier JSON daté, avec les
 * saisons et le journal complet de chaque tournoi. Le texte est gardé tel que le serveur l'envoie.
 */
import { ApiError, NetworkError, type Fetcher } from "./api";

export interface BackupFile {
  name: string;
  text: string;
}

/** Télécharge la sauvegarde ; le nom vient du serveur (`Content-Disposition`). */
export async function fetchBackup(
  origin: string = window.location.origin,
  fetcher: Fetcher = (input, init) => fetch(input, init),
): Promise<BackupFile> {
  let response: Response;
  try {
    response = await fetcher(`${origin}/api/backup`, {
      credentials: "same-origin",
      cache: "no-store",
    });
  } catch {
    throw new NetworkError();
  }
  const text = await response.text();
  if (!response.ok) {
    let error: { code?: string; message?: string } | undefined;
    try {
      error = (JSON.parse(text) as { error?: typeof error }).error;
    } catch {
      /* page d'erreur d'un intermédiaire */
    }
    throw new ApiError(
      response.status,
      error?.code ?? "error",
      error?.message ?? `Le serveur a refusé la sauvegarde (${response.status}).`,
    );
  }
  const named = /filename="([^"]+)"/.exec(response.headers.get("Content-Disposition") ?? "");
  const stamp = new Date().toISOString().slice(0, 16).replace(":", "h");
  return { name: named?.[1] ?? `pilot5q-sauvegarde-${stamp}.json`, text };
}
