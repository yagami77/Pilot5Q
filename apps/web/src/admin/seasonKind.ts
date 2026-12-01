/**
 * Saison d'essai ou saison réelle.
 *
 * Une saison d'essai (« Saison d'essai : rejouer le TN 2 de Ronchin ») porte `kind: "test"` dans
 * son document. Le serveur ne la publie jamais : ni son classement dans `ranking.json`, ni ses
 * tournois dans `tn.json` (même règle, en SQL, dans `apps/api/src/seasonKind.ts`).
 *
 * **Règle pour un document sans marqueur.** Avant ce marqueur, « Charger la démonstration » créait
 * sur le serveur une saison « avant le TN 2 » destinée à rejouer Ronchin. Un document sans `kind`
 * est tenu pour une saison d'essai s'il porte la signature de cette démonstration, que les données
 * réelles n'ont jamais :
 * - une adresse d'inscription sur le domaine fictif `https://inscriptions.exemple.fr/` (la
 *   démonstration en donnait une à chacune des 5 étapes) ;
 * - ou les inscrits du TN 2 importés du fichier `inscriptions-tn2-exemple.csv`.
 * Tout autre document sans marqueur est une saison réelle.
 */
import type { SeasonDocument } from "./persistence";

/** Domaine fictif des adresses d'inscription de l'ancienne démonstration. */
export const LEGACY_DEMO_URL = "https://inscriptions.exemple.fr/";
/** Fichier d'inscrits du TN 2 de l'ancienne démonstration. */
export const LEGACY_DEMO_FILE = "inscriptions-tn2-exemple.csv";

/** Le document est-il une saison d'essai (marqueur, ou ancienne démonstration) ? */
export function isTestSeason(doc: Pick<SeasonDocument, "kind" | "stages" | "registrations">) {
  if (doc.kind === "test") return true;
  if (doc.kind !== undefined) return false;
  return (
    doc.stages.some((s) => s.registrationUrl.startsWith(LEGACY_DEMO_URL)) ||
    Object.values(doc.registrations).some((r) => r.fileName === LEGACY_DEMO_FILE)
  );
}
