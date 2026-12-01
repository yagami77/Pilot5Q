/**
 * Carte « Comptes » de Paramètres, pour un administrateur connecté au serveur : les responsables
 * (nom, identifiant, administrateur ou non, dernière connexion, désactivé), l'invitation d'un
 * nouveau responsable par un lien à transmettre soi-même, les liens en attente, la désactivation,
 * le lien de réinitialisation et le rôle d'administrateur.
 */
import {
  Ban,
  Copy,
  KeyRound,
  Link2,
  RotateCcw,
  ShieldCheck,
  ShieldOff,
  UserCheck,
  UserPlus,
  Users,
  X,
} from "lucide-react";
import { useCallback, useEffect, useMemo, useState, type FormEvent } from "react";

import { useToast } from "@/components/Toast";
import { Avatar, Button, Card, Chip } from "@/components/ui";
import {
  accountsApi,
  type AccountsApi,
  type CreatedLink,
  type PendingLink,
  type ServerUser,
} from "@/server/accounts";
import { api as defaultApi, errorMessage } from "@/server/api";

import { Field, Input, frDateTime } from "./ui";

/** Phrase qui accompagne chaque lien : c'est l'administrateur qui le transmet. */
export const LINK_NOTICE =
  "Lien valable 7 jours, à usage unique : envoyez-le vous-même à la personne.";

async function copy(text: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    return false;
  }
}

/** Lien tout juste créé : affiché une seule fois, à copier. */
function FreshLink({
  created,
  onClose,
}: {
  created: CreatedLink & { label: string };
  onClose: () => void;
}) {
  const toast = useToast();
  return (
    <div
      role="status"
      className="bg-brand-soft text-brand-ink flex flex-col gap-2 rounded-[12px] px-3.5 py-3 text-[12.5px]"
    >
      <div className="flex items-center gap-2 font-semibold">
        <Link2 className="size-4" aria-hidden="true" />
        {created.label}
        <button
          type="button"
          onClick={onClose}
          aria-label="Masquer le lien"
          className="ml-auto grid size-6 place-items-center rounded-full hover:bg-white/60"
        >
          <X className="size-3.5" aria-hidden="true" />
        </button>
      </div>
      <div className="flex flex-wrap items-center gap-2">
        <input
          readOnly
          aria-label="Lien à transmettre"
          value={created.link}
          onFocus={(e) => e.currentTarget.select()}
          className="field min-w-0 flex-1 font-mono text-[12px]"
        />
        <Button
          size="sm"
          icon={Copy}
          onClick={() =>
            void copy(created.link).then((ok) =>
              toast(ok ? "Lien copié" : "Copie impossible : sélectionnez le lien et copiez-le"),
            )
          }
        >
          Copier le lien
        </Button>
      </div>
      <p>{LINK_NOTICE} Il ne sera plus affiché ensuite.</p>
    </div>
  );
}

export function AdminAccountsCard({ client }: { client?: AccountsApi }) {
  const accounts = useMemo(() => client ?? accountsApi(defaultApi), [client]);
  const toast = useToast();
  const [users, setUsers] = useState<ServerUser[] | null>(null);
  const [pending, setPending] = useState<PendingLink[]>([]);
  const [error, setError] = useState("");
  const [name, setName] = useState("");
  const [busy, setBusy] = useState(false);
  const [fresh, setFresh] = useState<(CreatedLink & { label: string }) | null>(null);

  const reload = useCallback(async () => {
    try {
      const [u, p] = await Promise.all([accounts.listUsers(), accounts.listPending()]);
      setUsers(u);
      setPending(p);
      setError("");
    } catch (err) {
      setError(errorMessage(err, "Comptes illisibles pour l'instant."));
    }
  }, [accounts]);

  useEffect(() => {
    void reload();
  }, [reload]);

  /** Action sur le serveur : message du serveur tel quel en cas de refus, puis liste relue. */
  const run = async (action: () => Promise<unknown>, done: string) => {
    setBusy(true);
    try {
      await action();
      toast(done);
    } catch (err) {
      toast(errorMessage(err));
    } finally {
      setBusy(false);
      await reload();
    }
  };

  const invite = async (e: FormEvent) => {
    e.preventDefault();
    const displayName = name.trim();
    if (!displayName) return setError("Saisissez le nom de la personne à inviter.");
    setBusy(true);
    try {
      const created = await accounts.invite(displayName);
      setFresh({ ...created, label: `Invitation de ${displayName}` });
      setName("");
      setError("");
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
      await reload();
    }
  };

  const reset = async (user: ServerUser) => {
    setBusy(true);
    try {
      const created = await accounts.reset(user.id);
      setFresh({ ...created, label: `Réinitialisation du mot de passe de ${user.name}` });
    } catch (err) {
      toast(errorMessage(err));
    } finally {
      setBusy(false);
      await reload();
    }
  };

  const toggleDisabled = (user: ServerUser) => {
    const disable = !user.disabledAt;
    if (
      disable &&
      !window.confirm(
        `Désactiver le compte de ${user.name} ? Ses sessions sont fermées aussitôt et il ne peut plus se connecter, jusqu'à réactivation.`,
      )
    )
      return;
    void run(
      () => accounts.update(user.id, { disabled: disable }),
      disable ? `Compte de ${user.name} désactivé` : `Compte de ${user.name} réactivé`,
    );
  };

  const toggleAdmin = (user: ServerUser) =>
    void run(
      () => accounts.update(user.id, { admin: !user.admin }),
      user.admin
        ? `${user.name} n'est plus administrateur`
        : `${user.name} est désormais administrateur`,
    );

  return (
    <Card
      title={
        <span className="flex items-center gap-2">
          <Users className="text-brand size-4" aria-hidden="true" />
          Comptes
        </span>
      }
      aside={<Chip tone="blue">administrateur</Chip>}
      className="mt-4"
      bodyClassName="grid gap-4 px-4 pb-4 lg:grid-cols-[minmax(0,3fr)_minmax(0,2fr)]"
    >
      <div className="flex min-w-0 flex-col gap-2">
        <div className="eyebrow">Responsables</div>
        {users === null && !error ? (
          <p className="text-ink-muted text-[12.5px]">Chargement des comptes…</p>
        ) : null}
        <ul className="flex flex-col gap-2" aria-label="Comptes des responsables">
          {(users ?? []).map((u) => (
            <li
              key={u.id}
              data-account={u.login}
              className="border-line flex flex-wrap items-center gap-2.5 rounded-[12px] border px-3 py-2"
            >
              <Avatar name={u.name} size="sm" />
              <div className="min-w-0 flex-1">
                <div className="flex flex-wrap items-center gap-1.5">
                  <span className="truncate text-[13px] font-bold">{u.name}</span>
                  {u.me ? <Chip tone="blue">vous</Chip> : null}
                  {u.admin ? <Chip tone="gold">administrateur</Chip> : null}
                  {u.disabledAt ? <Chip tone="red">désactivé</Chip> : null}
                </div>
                <div className="text-ink-muted font-mono text-[11.5px]">
                  @{u.login} · dernière connexion :{" "}
                  {u.lastLoginAt ? frDateTime(u.lastLoginAt) : "jamais"}
                  {u.disabledAt ? ` · désactivé le ${frDateTime(u.disabledAt)}` : ""}
                </div>
              </div>
              <div className="flex flex-wrap gap-1.5">
                <Button
                  size="sm"
                  variant="ghost"
                  icon={u.admin ? ShieldOff : ShieldCheck}
                  disabled={busy || Boolean(u.disabledAt)}
                  onClick={() => toggleAdmin(u)}
                >
                  {u.admin ? "Retirer le rôle d'administrateur" : "Rendre administrateur"}
                </Button>
                {u.me ? null : (
                  <>
                    <Button
                      size="sm"
                      variant="ghost"
                      icon={KeyRound}
                      disabled={busy || Boolean(u.disabledAt)}
                      onClick={() => void reset(u)}
                    >
                      Lien de réinitialisation
                    </Button>
                    <Button
                      size="sm"
                      variant={u.disabledAt ? "default" : "ghost"}
                      icon={u.disabledAt ? UserCheck : Ban}
                      disabled={busy}
                      onClick={() => toggleDisabled(u)}
                    >
                      {u.disabledAt ? "Réactiver" : "Désactiver"}
                    </Button>
                  </>
                )}
              </div>
            </li>
          ))}
        </ul>
        {error ? (
          <p role="alert" className="text-alert-ink text-[12.5px] font-semibold">
            {error}
          </p>
        ) : null}
      </div>
      <div className="flex min-w-0 flex-col gap-3">
        <form className="flex flex-col gap-2" onSubmit={(e) => void invite(e)} noValidate>
          <div className="eyebrow">Inviter un responsable</div>
          <Field label="Nom de la personne" hint="tel qu'il sera affiché">
            <Input
              value={name}
              autoComplete="off"
              placeholder="Prénom Nom"
              onChange={(e) => setName(e.target.value)}
            />
          </Field>
          <Button type="submit" size="sm" icon={UserPlus} className="self-start" disabled={busy}>
            Inviter un responsable
          </Button>
          <p className="text-ink-muted text-[11.5px]">
            Pilot5Q n'envoie aucun email : un lien est créé, à copier. {LINK_NOTICE}
          </p>
        </form>
        {fresh ? <FreshLink created={fresh} onClose={() => setFresh(null)} /> : null}
        <div className="flex flex-col gap-2">
          <div className="eyebrow">Liens en attente</div>
          {pending.length === 0 ? (
            <p className="text-ink-muted text-[12.5px]">Aucun lien en attente.</p>
          ) : (
            <ul className="flex flex-col gap-1.5" aria-label="Liens en attente">
              {pending.map((p) => (
                <li
                  key={p.id}
                  className="border-line flex items-center gap-2 rounded-[10px] border px-3 py-1.5 text-[12.5px]"
                >
                  {p.kind === "invite" ? (
                    <UserPlus className="text-ink-muted size-3.5" aria-hidden="true" />
                  ) : (
                    <RotateCcw className="text-ink-muted size-3.5" aria-hidden="true" />
                  )}
                  <div className="min-w-0 flex-1">
                    <div className="truncate font-semibold">
                      {p.kind === "invite"
                        ? `Invitation de ${p.displayName}`
                        : `Réinitialisation de @${p.login ?? p.displayName}`}
                    </div>
                    <div className="text-ink-muted text-[11.5px]">
                      expire le {frDateTime(p.expiresAt)}
                      {p.createdBy ? ` · par ${p.createdBy}` : ""}
                    </div>
                  </div>
                  <Button
                    size="sm"
                    variant="ghost"
                    disabled={busy}
                    onClick={() => void run(() => accounts.cancel(p.id), "Lien annulé")}
                  >
                    Annuler
                  </Button>
                </li>
              ))}
            </ul>
          )}
        </div>
      </div>
    </Card>
  );
}
