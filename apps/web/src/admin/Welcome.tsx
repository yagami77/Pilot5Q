/**
 * Première ouverture de l'espace du responsable.
 *
 * - Connecté au serveur : choix principal « Démarrer la saison 2026-2027 (état réel après le
 *   TN 2) » et « Créer une saison vide » ; sur le serveur de test seulement (jamais sur le site
 *   officiel), « Saison d'essai : rejouer le TN 2 de Ronchin » (jamais publiée). Une seule saison
 *   par identifiant sur le serveur.
 * - Session locale (GitHub Pages, démonstration) : charger la démonstration ou partir de zéro,
 *   comme avant.
 */
import { ArrowRight, FilePlus2, FlaskConical, Sparkles, Trophy } from "lucide-react";
import { useState } from "react";

import { useServerSession } from "@/auth/context";
import { useTrialsAllowed } from "@/server/environment";
import { useToast } from "@/components/Toast";
import { Button, Card, Chip, PageHead } from "@/components/ui";
import inscriptions from "@/data/tn-exemple-inscriptions.json";

import {
  SEASON_FIXTURE,
  demoSeason,
  emptySeason,
  testSeason,
  type DemoForfait,
  type DemoInscription,
} from "./demo";
import { realSeason } from "./realSeason";
import { useSeason } from "./store";
import { Field, Input } from "./ui";

const { registrations: ORDER, forfaits: FORFAITS = [] } = inscriptions as {
  registrations: DemoInscription[];
  forfaits?: DemoForfait[];
};

/** Saison vide : identifiant au format 2027-2028. */
function EmptySeasonCard({
  onCreate,
  className,
}: {
  onCreate: (season: string) => void;
  className?: string;
}) {
  const toast = useToast();
  const [season, setSeason] = useState("2026-2027");
  return (
    <Card
      className={`animate-fade-up flex flex-col ${className ?? ""}`}
      bodyClassName="flex flex-1 flex-col gap-4 p-6"
    >
      <span className="bg-brand-soft text-brand grid size-11 place-items-center rounded-[12px]">
        <FilePlus2 className="size-5" aria-hidden="true" />
      </span>
      <div>
        <h2 className="text-[20px]">Créer une saison vide</h2>
        <p className="text-ink-muted mt-1">
          Cinq étapes à renseigner, aucun club ni joueur : à compléter par import ou saisie.
        </p>
      </div>
      <Field label="Saison">
        <Input value={season} onChange={(e) => setSeason(e.target.value)} placeholder="2027-2028" />
      </Field>
      <Button
        size="lg"
        className="mt-auto self-start"
        onClick={() => {
          if (!/^\d{4}-\d{4}$/.test(season)) {
            toast("Saison attendue au format 2027-2028");
            return;
          }
          onCreate(season);
        }}
      >
        Créer la saison
      </Button>
    </Card>
  );
}

function ServerWelcome() {
  const { start } = useSeason();
  // Site officiel : pas de saison d'essai (décision du propriétaire, `server/environment.ts`).
  const trials = useTrialsAllowed();
  const toast = useToast();
  const [busy, setBusy] = useState(false);
  const [refusal, setRefusal] = useState("");
  const real = SEASON_FIXTURE.season;
  const tn3 = SEASON_FIXTURE.calendar.find((c) => c.number === 3);

  const launch = async (doc: Parameters<typeof start>[0], done: string) => {
    setBusy(true);
    const refused = await start(doc);
    setBusy(false);
    setRefusal(refused ?? "");
    if (!refused) toast(done);
  };

  return (
    <>
      <PageHead
        eyebrow="Responsable national"
        title="Ouvrir une saison"
        help="Le calendrier, les clubs hôtes, la base joueurs et le classement glissant sont enregistrés sur le serveur : vous les retrouvez depuis n'importe quel appareil, comme les autres responsables."
      />
      {refusal ? (
        <p
          role="alert"
          className="bg-alert-soft text-alert-ink mb-4 rounded-[12px] px-4 py-3 text-[13px] font-semibold"
        >
          {refusal}
        </p>
      ) : null}
      <div className="grid gap-4 md:grid-cols-2">
        <Card
          className="animate-fade-up border-brand flex flex-col md:col-span-2"
          bodyClassName="flex flex-1 flex-col gap-4 p-6"
        >
          <span className="grid size-11 place-items-center rounded-[12px] bg-[linear-gradient(135deg,#0e37a8,#1e4fd8)] text-white">
            <Trophy className="size-5" aria-hidden="true" />
          </span>
          <div>
            <h2 className="text-[22px]">Démarrer la saison {real} (état réel après le TN 2)</h2>
            <p className="text-ink-muted mt-1 max-w-3xl">
              Calendrier réel des 5 TN, base des {SEASON_FIXTURE.clubs.length} clubs, base des{" "}
              {SEASON_FIXTURE.players.length} joueurs transmise le 11 novembre et classement
              glissant officiel après le TN 2 ({SEASON_FIXTURE.expectedAfter.length} classés). Le TN
              1 et le TN 2 ont été joués hors Pilot5Q : leurs résultats sont dans le classement.
              Prochain tournoi : TN 3{tn3 ? ` à ${tn3.city}` : ""}.
            </p>
          </div>
          <div className="flex flex-wrap gap-2">
            <Chip tone="blue">5 TN</Chip>
            <Chip tone="gold">{SEASON_FIXTURE.expectedAfter.length} classés</Chip>
            <Chip tone="green">publiée sur le serveur</Chip>
          </div>
          <Button
            variant="primary"
            size="lg"
            iconRight={ArrowRight}
            className="mt-auto self-start"
            disabled={busy}
            onClick={() =>
              void launch(realSeason(), `Saison ${real} démarrée : enregistrement sur le serveur…`)
            }
          >
            Démarrer la saison {real}
          </Button>
        </Card>
        {trials ? (
          <Card
            className="animate-fade-up flex flex-col [animation-delay:80ms]"
            bodyClassName="flex flex-1 flex-col gap-4 p-6"
          >
            <span className="bg-gold-soft text-gold-ink grid size-11 place-items-center rounded-[12px]">
              <FlaskConical className="size-5" aria-hidden="true" />
            </span>
            <div>
              <h2 className="text-[20px]">Saison d'essai : rejouer le TN 2 de Ronchin</h2>
              <p className="text-ink-muted mt-1">
                La saison telle qu'elle était avant le TN 2, avec les{" "}
                {ORDER.length + FORFAITS.length} inscrits de Ronchin, pour s'exercer (ouverture au
                DJ, saisie, clôture). Rien n'en est publié. Même identifiant ({real}) que la saison
                réelle : il faudra la supprimer pour démarrer celle-ci.
              </p>
            </div>
            <div className="flex flex-wrap gap-2">
              <Chip tone="gold">saison d'essai</Chip>
              <Chip tone="grey">jamais publiée</Chip>
            </div>
            <Button
              size="lg"
              className="mt-auto self-start"
              disabled={busy}
              onClick={() =>
                void launch(
                  testSeason(ORDER, FORFAITS),
                  "Saison d'essai chargée : enregistrement sur le serveur…",
                )
              }
            >
              Charger la saison d'essai
            </Button>
          </Card>
        ) : null}
        <EmptySeasonCard
          className="[animation-delay:160ms]"
          onCreate={(season) => void launch(emptySeason(season), `Saison ${season} créée`)}
        />
      </div>
    </>
  );
}

function LocalWelcome() {
  const { open } = useSeason();
  const toast = useToast();
  return (
    <>
      <PageHead
        eyebrow="Responsable national"
        title="Ouvrir une saison"
        help="Le calendrier, les clubs hôtes, la base joueurs et le classement glissant restent dans ce navigateur : cette session n'est pas reliée au serveur."
      />
      <div className="grid gap-4 md:grid-cols-2">
        <Card
          className="animate-fade-up flex flex-col"
          bodyClassName="flex flex-1 flex-col gap-4 p-6"
        >
          <span className="bg-gold-soft text-gold-ink grid size-11 place-items-center rounded-[12px]">
            <Sparkles className="size-5" aria-hidden="true" />
          </span>
          <div>
            <h2 className="text-[20px]">Charger la saison de démonstration</h2>
            <p className="text-ink-muted mt-1">
              Saison {SEASON_FIXTURE.season} : calendrier réel des 5 TN, base réelle de{" "}
              {SEASON_FIXTURE.clubs.length} clubs et de {SEASON_FIXTURE.players.length} joueurs,
              classement glissant reconstitué avant le TN 2 et les {ORDER.length + FORFAITS.length}{" "}
              inscrits du TN 2 de Ronchin, dont {FORFAITS.length} forfaits avant le tirage.
            </p>
          </div>
          <div className="flex flex-wrap gap-2">
            <Chip tone="blue">5 TN</Chip>
            <Chip tone="gold">{SEASON_FIXTURE.windowBefore.length} classés</Chip>
            <Chip tone="grey">données réelles 2026-2027</Chip>
          </div>
          <Button
            variant="primary"
            size="lg"
            iconRight={ArrowRight}
            className="mt-auto self-start"
            onClick={() => {
              open(demoSeason(ORDER, FORFAITS));
              toast("Saison de démonstration chargée");
            }}
          >
            Charger la démonstration
          </Button>
        </Card>
        <EmptySeasonCard
          className="[animation-delay:80ms]"
          onCreate={(season) => {
            open(emptySeason(season));
            toast(`Saison ${season} créée`);
          }}
        />
      </div>
    </>
  );
}

export function Welcome() {
  return useServerSession() ? <ServerWelcome /> : <LocalWelcome />;
}
