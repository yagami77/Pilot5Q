/**
 * Portée du stockage local (IndexedDB) : les données d'une session ouverte sur le serveur ne se
 * mélangent jamais avec celles du navigateur seul (démonstration, mode local).
 *
 * - portée « local » : clés `pilot5q:*`, celles d'origine. La démonstration et le compte de
 *   démonstration y vivent, dans les deux modes ; rien n'en part vers le serveur.
 * - portée « server » : clés `pilot5q:srv:*`, copie locale de ce qui est synchronisé avec le
 *   serveur (saison, journaux, file d'envoi), pour continuer hors ligne.
 *
 * La portée est posée par le fournisseur de session (`auth/context.tsx`) au moment même où la
 * session change, avant tout rendu : les modules de persistance lisent `storageKey` à chaque accès.
 */
export type StorageScope = "local" | "server";

let scope: StorageScope = "local";
const listeners = new Set<() => void>();

export function storageScope(): StorageScope {
  return scope;
}

export function setStorageScope(next: StorageScope): void {
  if (next === scope) return;
  scope = next;
  for (const l of listeners) l();
}

export function onStorageScopeChange(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/** Clé complète d'une donnée : `storageKey("events:abc")` → `pilot5q:events:abc` en local. */
export function storageKey(suffix: string, forScope: StorageScope = scope): string {
  return forScope === "server" ? `pilot5q:srv:${suffix}` : `pilot5q:${suffix}`;
}
