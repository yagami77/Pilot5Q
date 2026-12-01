/**
 * Indicateur de synchronisation de la barre du haut (session ouverte sur le serveur) :
 * « Synchronisé », « Envoi… », « Hors ligne · 3 en attente », « Conflit résolu », « Saisies non
 * envoyées ». Discret tant que tout va bien ; un clic ouvre le détail : ce qui attend, ce que le
 * serveur a refusé, et les saisies mises de côté après un conflit — consultables, à ressaisir ou
 * à écarter, jamais supprimées sans que l'utilisateur le décide.
 */
import {
  CloudOff,
  RefreshCw,
  ShieldAlert,
  Trash2,
  TriangleAlert,
  Undo2,
  X,
  type LucideIcon,
} from "lucide-react";
import { AnimatePresence, motion } from "motion/react";
import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";

import { useOptionalAuth } from "@/auth/context";
import { clock, plural } from "@/lib/format";
import { describeEvent } from "@/lib/history";
import { useEditLock, useTournament } from "@/store/tournament";
import type { SyncSnapshot } from "@/sync/journalSync";

import { ConfirmDialog } from "./ConfirmDialog";
import { useToast } from "./Toast";
import { Button, cx } from "./ui";

type Tone = "ok" | "busy" | "warn" | "alert";

/** Libellé court et couleur de l'indicateur, d'après l'état de la synchronisation. */
export function syncLabel(sync: SyncSnapshot): { label: string; tone: Tone } {
  const waiting = sync.pending > 0 ? ` · ${sync.pending} en attente` : "";
  if (sync.block?.kind === "auth") return { label: `Session expirée${waiting}`, tone: "alert" };
  if (sync.block) return { label: `Envoi refusé${waiting}`, tone: "alert" };
  if (sync.state === "offline") return { label: `Hors ligne${waiting}`, tone: "warn" };
  if (sync.state === "error") return { label: `Serveur indisponible${waiting}`, tone: "warn" };
  if (sync.parkedCount > 0) return { label: "Saisies non envoyées", tone: "alert" };
  if (sync.state === "sending") return { label: "Envoi…", tone: "busy" };
  if (sync.notice?.kind === "rebased") return { label: "Conflit résolu", tone: "ok" };
  return { label: "Synchronisé", tone: "ok" };
}

const DOT: Record<Tone, string> = {
  ok: "bg-ok animate-pulse-dot",
  busy: "bg-gold",
  warn: "bg-gold",
  alert: "bg-alert",
};

export function SyncBadge() {
  const cockpit = useTournament();
  const { sync } = cockpit;
  const auth = useOptionalAuth();
  const toast = useToast();
  const locked = useEditLock();
  const [open, setOpen] = useState(false);
  const [discard, setDiscard] = useState<string | null>(null);
  const [abandon, setAbandon] = useState(false);

  // Un conflit ou une annulation venue d'ailleurs est annoncé, pas seulement affiché.
  const announced = useRef(0);
  const notice = sync?.notice ?? null;
  useEffect(() => {
    if (!notice || notice.at === announced.current) return;
    announced.current = notice.at;
    toast(
      notice.kind === "parked"
        ? `Saisies non envoyées : ${notice.message} Elles sont gardées de côté.`
        : notice.message,
    );
    if (notice.kind === "parked") setOpen(true);
  }, [notice, toast]);

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && setOpen(false);
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [open]);

  if (!sync) return null;
  const { label, tone } = syncLabel(sync);
  const quiet = label === "Synchronisé";
  const discarding = sync.parked.find((b) => b.id === discard);

  return (
    <>
      <button
        type="button"
        onClick={() => setOpen(true)}
        aria-haspopup="dialog"
        data-sync-state={sync.state}
        data-sync-pending={sync.pending}
        data-sync-parked={sync.parkedCount}
        title={`${label} · détail de la synchronisation`}
        className={cx(
          "bg-surface-2 border-line text-ink-muted hover:bg-brand-soft flex items-center gap-[7px] rounded-full border px-2.5 py-1.5 text-[12px] transition-colors",
          tone === "alert" && "border-alert/40 bg-alert-soft text-alert-ink font-semibold",
          tone === "warn" && "bg-gold-soft text-gold-ink font-semibold",
        )}
      >
        <i className={cx("size-[7px] shrink-0 rounded-full", DOT[tone])} aria-hidden="true" />
        <span className={cx(quiet && "hidden 2xl:inline")} role="status">
          {label}
        </span>
      </button>

      {createPortal(
        <AnimatePresence>
          {open ? (
            <div className="no-print fixed inset-0 z-[70]">
              <motion.div
                className="bg-ink/25 absolute inset-0 backdrop-blur-[2px]"
                initial={{ opacity: 0 }}
                animate={{ opacity: 1 }}
                exit={{ opacity: 0 }}
                transition={{ duration: 0.2 }}
                onClick={() => setOpen(false)}
                aria-hidden="true"
              />
              <motion.aside
                role="dialog"
                aria-modal="true"
                aria-label="Synchronisation avec le serveur"
                initial={{ x: 40, opacity: 0 }}
                animate={{ x: 0, opacity: 1 }}
                exit={{ x: 40, opacity: 0 }}
                transition={{ type: "spring", stiffness: 380, damping: 34 }}
                className="bg-surface border-line shadow-raised absolute inset-y-0 right-0 flex w-[440px] max-w-full flex-col border-l"
              >
                <header className="border-line flex items-start gap-3 border-b px-5 py-4">
                  <span className="bg-brand-soft text-brand grid size-9 shrink-0 place-items-center rounded-[10px]">
                    <RefreshCw className="size-[18px]" aria-hidden="true" />
                  </span>
                  <div className="min-w-0 flex-1">
                    <h2 className="text-[16px] leading-tight">Synchronisation</h2>
                    <p className="text-ink-muted mt-0.5 text-[12.5px] leading-snug">
                      {label}
                      {sync.lastSyncAt
                        ? ` · dernier échange avec le serveur à ${clock(new Date(sync.lastSyncAt))}`
                        : ""}
                    </p>
                  </div>
                  <button
                    type="button"
                    onClick={() => setOpen(false)}
                    aria-label="Fermer"
                    className="text-ink-muted hover:bg-surface-2 -mr-1.5 grid size-8 shrink-0 place-items-center rounded-[8px] transition-colors"
                  >
                    <X className="size-4" aria-hidden="true" />
                  </button>
                </header>

                <div className="flex-1 overflow-y-auto px-5 py-4 text-[13px]">
                  {sync.block?.kind === "auth" ? (
                    <Notice icon={ShieldAlert} tone="alert" title="Session expirée">
                      {sync.block.message}{" "}
                      {sync.pending > 0
                        ? `${plural(sync.pending, "saisie", "saisies")} en attente : elles sont conservées sur cet appareil et partiront après la reconnexion.`
                        : ""}
                      <Actions>
                        <Button
                          size="sm"
                          variant="primary"
                          onClick={() => {
                            setOpen(false);
                            // La session est relue : expirée, l'accueil propose de se reconnecter.
                            void auth?.refresh();
                          }}
                        >
                          Se reconnecter
                        </Button>
                        <Button size="sm" icon={RefreshCw} onClick={cockpit.syncRetry}>
                          Réessayer
                        </Button>
                      </Actions>
                    </Notice>
                  ) : sync.block ? (
                    <Notice icon={ShieldAlert} tone="alert" title="Envoi refusé par le serveur">
                      {sync.block.message}{" "}
                      {sync.pending > 0
                        ? `${plural(sync.pending, "saisie", "saisies")} en attente : elles sont conservées sur cet appareil.`
                        : ""}
                      <Actions>
                        <Button size="sm" icon={RefreshCw} onClick={cockpit.syncRetry}>
                          Réessayer
                        </Button>
                        {sync.pending > 0 ? (
                          <Button size="sm" variant="ghost" onClick={() => setAbandon(true)}>
                            Revenir à la version du serveur
                          </Button>
                        ) : null}
                      </Actions>
                    </Notice>
                  ) : sync.state === "offline" || sync.state === "error" ? (
                    <Notice
                      icon={CloudOff}
                      tone="warn"
                      title={sync.state === "offline" ? "Hors ligne" : "Serveur indisponible"}
                    >
                      {sync.error ? `${sync.error} ` : ""}
                      Vous pouvez continuer :{" "}
                      {sync.pending > 1
                        ? `vos ${sync.pending} saisies en attente partiront`
                        : sync.pending === 1
                          ? "votre saisie en attente partira"
                          : "vos saisies partiront"}{" "}
                      dès que le serveur répondra.
                      <Actions>
                        <Button size="sm" icon={RefreshCw} onClick={cockpit.syncRetry}>
                          Réessayer maintenant
                        </Button>
                      </Actions>
                    </Notice>
                  ) : sync.pending > 0 ? (
                    <p className="text-ink-muted">
                      {plural(sync.pending, "saisie", "saisies")} en cours d'envoi.
                    </p>
                  ) : (
                    <p className="text-ink-muted">
                      Tout ce qui a été saisi sur cet appareil est enregistré sur le serveur. Les
                      saisies des autres appareils arrivent ici en quelques secondes.
                    </p>
                  )}

                  {sync.notice?.kind === "rebased" ? (
                    <Notice icon={RefreshCw} tone="ok" title="Conflit résolu">
                      {sync.notice.message}
                    </Notice>
                  ) : null}

                  {sync.parked.length > 0 ? (
                    <section className="mt-5">
                      <h3 className="text-[14px]">Saisies non envoyées ({sync.parkedCount})</h3>
                      <p className="text-ink-muted mt-1 text-[12.5px] leading-snug">
                        Le tournoi a changé sur un autre appareil pendant que vous saisissiez : la
                        version du serveur a été gardée, et vos saisies qui ne s'y appliquaient plus
                        sont mises de côté ici. Rien n'est supprimé sans votre accord.
                      </p>
                      <ul className="mt-3 flex flex-col gap-3">
                        {sync.parked.map((batch) => (
                          <li key={batch.id} className="border-line rounded-[12px] border p-3">
                            <div className="text-ink-muted text-[11.5px]">
                              Mises de côté à {clock(new Date(batch.at))}
                            </div>
                            <div className="mt-0.5 text-[12.5px] font-semibold">{batch.reason}</div>
                            <ul className="bg-surface-2 mt-2 flex max-h-[220px] flex-col gap-1 overflow-y-auto rounded-[8px] px-2.5 py-2 font-mono text-[12px]">
                              {batch.undone > 0 ? (
                                <li className="flex items-center gap-1.5">
                                  <Undo2 className="size-3.5 shrink-0" aria-hidden="true" />
                                  Annulation de {plural(batch.undone, "action", "actions")} (non
                                  appliquée)
                                </li>
                              ) : null}
                              {batch.events.map((e, i) => (
                                <li key={`${e.at}-${i}`}>{describeEvent(e)}</li>
                              ))}
                            </ul>
                            <div className="mt-2 flex flex-wrap gap-2">
                              {batch.undone === 0 && batch.events.length > 0 ? (
                                <Button
                                  size="sm"
                                  disabled={locked}
                                  title={
                                    locked
                                      ? "Le tournoi est verrouillé : ressaisie impossible"
                                      : "Ajoute ces saisies telles quelles à la fin du journal"
                                  }
                                  onClick={() => {
                                    const done = cockpit.reapplyParked(batch.id);
                                    toast(
                                      done
                                        ? `${plural(batch.events.length, "saisie ressaisie", "saisies ressaisies")} : vérifiez les matchs concernés`
                                        : "Ressaisie impossible : le tournoi est verrouillé",
                                    );
                                  }}
                                >
                                  Ressaisir telles quelles
                                </Button>
                              ) : null}
                              <Button
                                size="sm"
                                variant="ghost"
                                icon={Trash2}
                                onClick={() => setDiscard(batch.id)}
                              >
                                Écarter
                              </Button>
                            </div>
                          </li>
                        ))}
                      </ul>
                    </section>
                  ) : null}
                </div>
              </motion.aside>
            </div>
          ) : null}
        </AnimatePresence>,
        document.body,
      )}

      <ConfirmDialog
        open={Boolean(discarding)}
        title="Écarter ces saisies ?"
        icon={Trash2}
        confirmLabel="Écarter définitivement"
        onCancel={() => setDiscard(null)}
        onConfirm={() => {
          if (discard) cockpit.dismissParked(discard);
          setDiscard(null);
          toast("Saisies écartées");
        }}
      >
        {discarding
          ? `${plural(discarding.events.length + (discarding.undone > 0 ? 1 : 0), "saisie mise", "saisies mises")} de côté seront supprimées de cet appareil. Elles n'ont pas été envoyées au serveur.`
          : ""}
      </ConfirmDialog>
      <ConfirmDialog
        open={abandon}
        title="Revenir à la version du serveur ?"
        icon={TriangleAlert}
        confirmLabel="Revenir à la version du serveur"
        onCancel={() => setAbandon(false)}
        onConfirm={() => {
          setAbandon(false);
          cockpit.parkPending();
        }}
      >
        Vos saisies en attente ne seront pas envoyées. Elles sont mises de côté sur cet appareil, où
        vous pourrez encore les consulter.
      </ConfirmDialog>
    </>
  );
}

const NOTICE_TONE: Record<"ok" | "warn" | "alert", string> = {
  ok: "bg-ok-soft text-ok-ink",
  warn: "bg-gold-soft text-gold-ink",
  alert: "bg-alert-soft text-alert-ink",
};

function Notice({
  icon: Icon,
  tone,
  title,
  children,
}: {
  icon: LucideIcon;
  tone: "ok" | "warn" | "alert";
  title: string;
  children: React.ReactNode;
}) {
  return (
    <div className={cx("mb-3 rounded-[12px] px-3.5 py-3 text-[12.5px]", NOTICE_TONE[tone])}>
      <div className="mb-1 flex items-center gap-1.5 text-[13px] font-bold">
        <Icon className="size-4 shrink-0" aria-hidden="true" />
        {title}
      </div>
      {children}
    </div>
  );
}

function Actions({ children }: { children: React.ReactNode }) {
  return <div className="mt-2.5 flex flex-wrap gap-2">{children}</div>;
}
