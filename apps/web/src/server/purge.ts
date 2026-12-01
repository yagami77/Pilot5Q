/**
 * Ménage des copies locales d'une session serveur, à la déconnexion : la saison (base joueurs,
 * emails) et les journaux des tournois ne restent pas sur un ordinateur partagé une fois la
 * session fermée.
 *
 * Ce qui n'a pas encore atteint le serveur n'est JAMAIS supprimé ici : un journal qui a des
 * saisies en attente ou mises de côté, une saison modifiée hors ligne, une version écartée par
 * un conflit restent sur l'appareil jusqu'à la prochaine connexion. Le suivi local du directeur
 * de jeu (documents imprimés, validations, primes payées) et ses notifications sont gardés aussi.
 */
import { delMany, get, keys } from "idb-keyval";

const PREFIX = "pilot5q:srv:";

interface Pending {
  queue?: unknown[];
  parked?: unknown[];
  dirty?: boolean;
}

/** Supprime les copies locales qui ne portent rien d'inédit. Rend le nombre de clés supprimées. */
export async function purgeServerCopies(): Promise<number> {
  try {
    const all = (await keys()).filter(
      (k): k is string => typeof k === "string" && k.startsWith(PREFIX),
    );
    const names = all.map((k) => k.slice(PREFIX.length));
    const kept = new Set<string>();
    // Tournois : tout est gardé pour ceux qui ont des saisies en attente ou mises de côté.
    for (const name of names.filter((n) => n.startsWith("sync:"))) {
      const record = await get<Pending>(PREFIX + name);
      if ((record?.queue?.length ?? 0) > 0 || (record?.parked?.length ?? 0) > 0) {
        const id = name.slice("sync:".length);
        for (const part of ["sync", "events", "redo"]) kept.add(`${part}:${id}`);
      }
    }
    // Saisons : gardées tant qu'elles portent des modifications non enregistrées sur le serveur.
    for (const name of names.filter((n) => n.startsWith("season:meta:"))) {
      const meta = await get<Pending>(PREFIX + name);
      if (meta?.dirty) {
        const id = name.slice("season:meta:".length);
        kept.add(name);
        kept.add(`season:${id}`);
        kept.add("season:current");
      }
    }
    if ([...kept].some((k) => k.startsWith("sync:"))) kept.add("current");
    const doomed = names.filter(
      (n) =>
        !kept.has(n) &&
        !n.startsWith("season:conflict:") &&
        (n === "current" || n === "index" || /^(sync|events|redo|season):/.test(n)),
    );
    await delMany(doomed.map((n) => PREFIX + n));
    return doomed.length;
  } catch {
    // Stockage indisponible : rien à nettoyer.
    return 0;
  }
}
