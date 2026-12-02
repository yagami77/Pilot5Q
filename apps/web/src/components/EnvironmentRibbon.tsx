/**
 * Ruban permanent « Environnement de test » : affiché sur toutes les pages quand le serveur n'est
 * pas celui de production (test.pilot5q.com). Rien en production ni en mode local.
 */
import { FlaskConical } from "lucide-react";

import { useServerEnvironment } from "@/server/environment";

export function EnvironmentRibbon({ environment }: { environment?: string | null }) {
  const detected = useServerEnvironment();
  const current = environment === undefined ? detected : environment;
  if (!current || current === "production") return null;
  return (
    <div
      role="status"
      data-environment={current}
      className="no-print bg-gold-soft text-gold-ink border-gold/40 sticky top-0 z-[90] flex items-center justify-center gap-2 border-b px-4 py-1 text-[12px] font-bold tracking-[0.04em]"
    >
      <FlaskConical className="size-3.5" aria-hidden="true" />
      Environnement de test
      <span className="font-medium tracking-normal">
        · données d'essai, distinctes de pilot5q.com
      </span>
    </div>
  );
}
