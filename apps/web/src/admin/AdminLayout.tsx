/** Gabarit de l'espace du responsable : barre haute, navigation des sections, contenu. */
import {
  CalendarDays,
  CloudOff,
  Download,
  FlaskConical,
  LayoutDashboard,
  MapPin,
  Settings,
  Trash2,
  TriangleAlert,
  Trophy,
  Users,
} from "lucide-react";
import { AnimatePresence, motion } from "motion/react";
import { useEffect } from "react";
import { NavLink, Outlet, useLocation } from "react-router";

import { useAuth, useServerSession } from "@/auth/context";
import { useToast } from "@/components/Toast";
import { Banner, Button, Card, cx } from "@/components/ui";
import { useTrialsAllowed } from "@/server/environment";

import { AdminTopBar } from "./AdminTopBar";
import type { SeasonDocument } from "./persistence";
import { isTestSeason } from "./seasonKind";
import { setRole } from "./role";
import { SeasonProvider, useSeason } from "./store";
import { downloadText, frDateTime } from "./ui";
import { useDeleteSeason } from "./useDeleteSeason";
import { Welcome } from "./Welcome";

const SECTIONS = [
  { to: "/responsable", label: "Tableau de bord", icon: LayoutDashboard, end: true },
  { to: "/responsable/calendrier", label: "Calendrier", icon: CalendarDays },
  { to: "/responsable/clubs", label: "Clubs hôtes", icon: MapPin },
  { to: "/responsable/joueurs", label: "Base joueurs", icon: Users },
  { to: "/responsable/classement", label: "Classement glissant", icon: Trophy },
  { to: "/responsable/parametres", label: "Paramètres", icon: Settings },
];

function AdminNav() {
  return (
    <nav className="no-print mx-auto max-w-[1440px] px-4 pt-4 pb-1" aria-label="Sections">
      <ul className="flex flex-wrap gap-2">
        {SECTIONS.map((s) => (
          <li key={s.to}>
            <NavLink
              to={s.to}
              end={s.end}
              className={({ isActive }) =>
                cx(
                  "inline-flex items-center gap-1.5 rounded-full border px-3 py-1.5 text-[12.5px] font-semibold transition-colors",
                  isActive
                    ? "bg-brand border-brand text-white shadow-[0_6px_14px_-8px_rgb(14_55_168/0.7)]"
                    : "bg-surface border-line-2 text-ink-secondary hover:bg-brand-soft hover:text-brand-ink",
                )
              }
            >
              <s.icon className="size-3.5" aria-hidden="true" />
              {s.label}
            </NavLink>
          </li>
        ))}
      </ul>
    </nav>
  );
}

/**
 * Avertissements de la session serveur : conflit d'enregistrement (la saison a été modifiée
 * depuis un autre appareil — la version du serveur a été rechargée, celle de cet appareil est
 * gardée de côté), enregistrement refusé, travail hors ligne.
 */
function ServerNotices() {
  const { remote, dismissConflict, retry } = useSeason();
  const { session } = useAuth();
  const toast = useToast();
  const refreshedAt = remote?.refreshedAt ?? null;
  const me = session?.role === "responsable" ? session.displayName : null;
  /** « par Thierry Martin », « par vous, sur un autre appareil » ; vide si le nom est inconnu. */
  const byWhom = (name: string | null | undefined) =>
    !name ? "" : name === me ? " par vous, sur un autre appareil," : ` par ${name}`;
  const refreshedBy = byWhom(remote?.refreshedBy);
  useEffect(() => {
    if (refreshedAt)
      toast(
        refreshedBy
          ? `Saison mise à jour : elle a été modifiée${refreshedBy.replace(/,$/, "")}`
          : "Saison mise à jour : elle a été modifiée depuis un autre appareil",
      );
  }, [refreshedAt, refreshedBy, toast]);
  if (!remote) return null;
  const offline = session?.role === "responsable" && session.offline;
  const conflictBy = byWhom(remote.conflict?.by);
  return (
    <>
      {remote.conflict ? (
        <Banner
          icon={TriangleAlert}
          tone="red"
          actions={
            <>
              <Button
                size="sm"
                icon={Download}
                onClick={() =>
                  downloadText(
                    `saison-${remote.conflict?.mine.id}-version-de-cet-appareil.json`,
                    JSON.stringify(remote.conflict?.mine, null, 2),
                    "application/json",
                  )
                }
              >
                Télécharger ma version
              </Button>
              <Button size="sm" variant="ghost" onClick={dismissConflict}>
                J'ai compris
              </Button>
            </>
          }
        >
          <b>
            La saison a été modifiée
            {conflictBy ? conflictBy.replace(/,$/, "") : " depuis un autre appareil"}.
          </b>{" "}
          La version du serveur a été rechargée ; vos dernières modifications sur cet appareil (
          {frDateTime(remote.conflict.at)}) n'ont pas été enregistrées, pour ne rien écraser. Elles
          sont gardées de côté : refaites-les ici, ou téléchargez-les pour les comparer.
        </Banner>
      ) : null}
      {remote.state === "error" && remote.message ? (
        <Banner
          icon={TriangleAlert}
          tone="red"
          actions={
            <Button size="sm" onClick={retry}>
              Réessayer
            </Button>
          }
        >
          Le serveur a refusé l'enregistrement de la saison : {remote.message} Vos modifications
          restent sur cet appareil.
        </Banner>
      ) : null}
      {remote.state === "blocked" && remote.message ? (
        <Banner icon={TriangleAlert} tone="gold">
          {remote.message} Vos modifications restent sur cet appareil : déconnectez-vous puis
          reconnectez-vous pour les envoyer.
        </Banner>
      ) : null}
      {offline || remote.state === "offline" ? (
        <Banner icon={CloudOff} tone="gold">
          Hors ligne : vous travaillez sur la copie de cet appareil. Les modifications partiront au
          retour du réseau.
        </Banner>
      ) : null}
    </>
  );
}

/**
 * Saison d'essai sur le serveur de test : bandeau discret mais permanent. Le serveur ne publie
 * rien d'une saison d'essai (ni `ranking.json`, ni `tn.json`).
 */
function TestSeasonNotice() {
  const { doc } = useSeason();
  const server = useServerSession();
  const trials = useTrialsAllowed();
  if (!server || !trials || !doc || !isTestSeason(doc)) return null;
  return (
    <div
      role="note"
      data-test-season
      className="bg-gold-soft text-gold-ink mt-1 flex flex-wrap items-center gap-x-2 gap-y-1 rounded-[10px] px-3 py-1.5 text-[12px] font-semibold"
    >
      <FlaskConical className="size-3.5" aria-hidden="true" />
      Saison d'essai : rien n'est publié.
      <span className="font-normal">
        Pour démarrer la saison réelle {doc.id}, supprimez d'abord celle-ci (
        <NavLink to="/responsable/parametres" className="underline">
          Paramètres, « Zone sensible »
        </NavLink>
        ).
      </span>
    </div>
  );
}

/**
 * Site officiel (production) : une saison d'essai, ou l'ancienne saison de démonstration, n'y a
 * pas sa place. L'écran le dit et propose de la supprimer (avec confirmation) pour démarrer la
 * saison réelle ; rien d'autre n'est proposé tant qu'elle est là.
 */
function OfficialTestSeason({ doc }: { doc: SeasonDocument }) {
  const { remove, purging } = useDeleteSeason();
  return (
    <Card className="border-alert-soft mt-4" bodyClassName="flex flex-col gap-3 p-6">
      <span className="bg-alert-soft text-alert-ink grid size-11 place-items-center rounded-[12px]">
        <TriangleAlert className="size-5" aria-hidden="true" />
      </span>
      <h2 className="text-[20px]">La saison {doc.id} enregistrée ici est une saison d'essai</h2>
      <p className="text-ink-muted max-w-3xl text-[14px]">
        Elle a été créée pour rejouer le TN 2 de Ronchin (saison d'essai ou ancienne démonstration).
        Sur le site officiel, la saison doit être l'état réel : TN 1 et TN 2 joués, prochain tournoi
        le TN 3. Supprimez cette saison d'essai (avec ses tournois d'essai et les accès de leurs
        directeurs de jeu) pour démarrer la saison réelle {doc.id}.
      </p>
      <div>
        <Button
          variant="danger"
          icon={Trash2}
          disabled={purging}
          onClick={() =>
            remove(
              doc,
              `Supprimer définitivement la saison d'essai ${doc.id} du serveur, avec ses tournois d'essai et les accès de leurs directeurs de jeu ? Vous pourrez ensuite démarrer la saison réelle.`,
            )
          }
        >
          Supprimer la saison d'essai
        </Button>
      </div>
    </Card>
  );
}

function Shell() {
  const { ready, doc } = useSeason();
  const location = useLocation();
  const server = useServerSession();
  const trials = useTrialsAllowed();
  const blocked = Boolean(server && doc && !trials && isTestSeason(doc));
  if (!ready) {
    return (
      <div className="text-ink-muted grid min-h-[60vh] place-items-center text-sm">
        Chargement de la saison…
      </div>
    );
  }
  return (
    <>
      <AdminTopBar />
      {doc && !blocked ? <AdminNav /> : null}
      <main className="mx-auto max-w-[1440px] px-4 pt-3 pb-20">
        <ServerNotices />
        <TestSeasonNotice />
        {doc && blocked ? (
          <OfficialTestSeason doc={doc} />
        ) : doc ? (
          <AnimatePresence mode="wait" initial={false}>
            <motion.div
              key={location.pathname}
              initial={{ opacity: 0, y: 10 }}
              animate={{ opacity: 1, y: 0 }}
              exit={{ opacity: 0, y: -6 }}
              transition={{ duration: 0.25, ease: [0.2, 0.8, 0.2, 1] }}
            >
              <Outlet />
            </motion.div>
          </AnimatePresence>
        ) : (
          <Welcome />
        )}
      </main>
    </>
  );
}

export function AdminLayout() {
  // Entrer dans l'espace vaut choix du rôle (sans mot de passe tant qu'il n'y a pas de serveur).
  useEffect(() => setRole("responsable"), []);
  return (
    <SeasonProvider>
      <Shell />
    </SeasonProvider>
  );
}
