/**
 * Saisons d'essai : jamais publiées par les routes publiques (`ranking.json`, `tn.json`).
 *
 * Même règle que l'interface (`apps/web/src/admin/seasonKind.ts`), écrite en SQL pour être
 * évaluée par la base sans relire le document dans le Worker :
 * - `kind: "test"` dans le document : saison d'essai ;
 * - document sans `kind`, mais avec la signature de l'ancienne « Charger la démonstration »
 *   (adresse d'inscription sur `https://inscriptions.exemple.fr/`, ou inscrits du TN 2 importés
 *   de `inscriptions-tn2-exemple.csv`) : saison d'essai aussi ;
 * - sinon : saison réelle.
 */

/** Condition SQL vraie pour une saison d'essai ; `doc` est la colonne du document. */
export const TEST_SEASON_SQL = `(coalesce(json_extract(doc, '$.kind'), '') = 'test'
  OR (json_type(doc, '$.kind') IS NULL AND (
    EXISTS (SELECT 1 FROM json_each(doc, '$.stages')
            WHERE json_extract(value, '$.registrationUrl') LIKE 'https://inscriptions.exemple.fr/%')
    OR EXISTS (SELECT 1 FROM json_each(doc, '$.registrations')
               WHERE json_extract(value, '$.fileName') = 'inscriptions-tn2-exemple.csv'))))`;
