/**
 * Comptes des responsables nationaux.
 *
 * - Session locale : comptes stockés dans ce navigateur (liste, ajout, changement de mot de
 *   passe), sans protection réelle.
 * - Session ouverte sur le serveur : le compte du responsable connecté, et le changement de son
 *   mot de passe (ancien + nouveau saisi deux fois, en deux requêtes : `POST
 *   /api/auth/password/verify` puis `/api/auth/password`) ; pour un administrateur, la carte
 *   « Comptes » (`ServerAccounts.tsx`).
 */
import { KeyRound, ShieldCheck, UserPlus } from "lucide-react";
import { useEffect, useState, type FormEvent } from "react";

import { useAuth, useServerSession } from "@/auth/context";
import type { ResponsableAccount } from "@/auth/provider";
import { useToast } from "@/components/Toast";
import { Avatar, Button, Card, Chip } from "@/components/ui";

import { AdminAccountsCard } from "./ServerAccounts";
import { Field, Input, frDateTime } from "./ui";

/** Compte du responsable connecté au serveur : changement de mot de passe. */
function ServerAccountCard() {
  const { provider, session } = useAuth();
  const toast = useToast();
  const [current, setCurrent] = useState("");
  const [next, setNext] = useState("");
  const [confirm, setConfirm] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  if (session?.role !== "responsable") return null;

  const change = async (e: FormEvent) => {
    e.preventDefault();
    if (!current || !next) return setError("Saisissez le mot de passe actuel et le nouveau.");
    if (next.length < 12)
      return setError("Le nouveau mot de passe doit compter au moins 12 caractères.");
    if (next !== confirm)
      return setError("Les deux saisies du nouveau mot de passe ne sont pas identiques.");
    if (next === current)
      return setError("Le nouveau mot de passe doit être différent de l'ancien.");
    setBusy(true);
    try {
      await provider.changePassword(session.username, next, current);
      setCurrent("");
      setNext("");
      setConfirm("");
      setError("");
      toast("Mot de passe modifié : les autres appareils connectés à ce compte sont déconnectés");
    } catch (err) {
      // Message du serveur, tel quel (mot de passe actuel incorrect, essais trop nombreux…).
      setError(err instanceof Error ? err.message : "Modification impossible");
    } finally {
      setBusy(false);
    }
  };

  return (
    <Card
      title={
        <span className="flex items-center gap-2">
          <ShieldCheck className="text-brand size-4" aria-hidden="true" />
          Mon compte
        </span>
      }
      aside={<Chip tone="blue">compte du serveur</Chip>}
      className="mt-4"
      bodyClassName="grid gap-4 px-4 pb-4 lg:grid-cols-3"
    >
      <div className="border-line flex items-center gap-2.5 self-start rounded-[12px] border px-3 py-2">
        <Avatar name={session.displayName} size="sm" />
        <div className="min-w-0 flex-1">
          <div className="truncate text-[13px] font-bold">{session.displayName}</div>
          <div className="text-ink-muted font-mono text-[11.5px]">@{session.username}</div>
        </div>
        <Chip tone="blue">vous</Chip>
      </div>
      <form
        className="flex flex-col gap-2 lg:col-span-2"
        onSubmit={(e) => void change(e)}
        noValidate
      >
        <div className="eyebrow">Changer mon mot de passe</div>
        <div className="grid gap-2 md:grid-cols-3">
          <Field label="Mot de passe actuel">
            <Input
              type="password"
              autoComplete="current-password"
              value={current}
              onChange={(e) => setCurrent(e.target.value)}
            />
          </Field>
          <Field label="Nouveau mot de passe" hint="12 caractères minimum">
            <Input
              type="password"
              autoComplete="new-password"
              value={next}
              onChange={(e) => setNext(e.target.value)}
            />
          </Field>
          <Field label="Nouveau, une seconde fois">
            <Input
              type="password"
              autoComplete="new-password"
              value={confirm}
              onChange={(e) => setConfirm(e.target.value)}
            />
          </Field>
        </div>
        {error ? (
          <p role="alert" className="text-alert-ink text-[12.5px] font-semibold">
            {error}
          </p>
        ) : null}
        <Button type="submit" size="sm" icon={KeyRound} className="self-start" disabled={busy}>
          Modifier le mot de passe
        </Button>
        <p className="text-ink-muted text-[11.5px]">
          Le mot de passe n'est gardé sur le serveur que haché. Le changer déconnecte les autres
          appareils ouverts sur ce compte.
        </p>
      </form>
    </Card>
  );
}

export function AccountsCard() {
  const server = useServerSession();
  const { session } = useAuth();
  if (!server) return <LocalAccountsCard />;
  return (
    <>
      <ServerAccountCard />
      {session?.role === "responsable" && session.admin ? <AdminAccountsCard /> : null}
    </>
  );
}

function LocalAccountsCard() {
  const { provider, session } = useAuth();
  const toast = useToast();
  const [accounts, setAccounts] = useState<ResponsableAccount[]>([]);
  const [form, setForm] = useState({ username: "", displayName: "", password: "" });
  const [password, setPassword] = useState("");
  const reload = () => void provider.listAccounts().then(setAccounts);
  useEffect(reload, [provider]);
  const me = session?.role === "responsable" ? session.username : null;

  const create = async (e: FormEvent) => {
    e.preventDefault();
    try {
      await provider.createAccount(form.username, form.displayName, form.password);
      setForm({ username: "", displayName: "", password: "" });
      reload();
      toast("Compte créé");
    } catch (err) {
      toast(err instanceof Error ? err.message : "Création impossible");
    }
  };
  const change = async (e: FormEvent) => {
    e.preventDefault();
    if (!me) return;
    try {
      await provider.changePassword(me, password);
      setPassword("");
      reload();
      toast("Mot de passe modifié");
    } catch (err) {
      toast(err instanceof Error ? err.message : "Modification impossible");
    }
  };

  return (
    <Card
      title={
        <span className="flex items-center gap-2">
          <ShieldCheck className="text-brand size-4" aria-hidden="true" />
          Comptes des responsables
        </span>
      }
      aside={<Chip tone="grey">stockés dans ce navigateur</Chip>}
      className="mt-4"
      bodyClassName="grid gap-4 px-4 pb-4 lg:grid-cols-3"
    >
      <ul className="flex flex-col gap-2">
        {accounts.map((a) => (
          <li
            key={a.username}
            className="border-line flex items-center gap-2.5 rounded-[12px] border px-3 py-2"
          >
            <Avatar name={a.displayName} size="sm" />
            <div className="min-w-0 flex-1">
              <div className="truncate text-[13px] font-bold">{a.displayName}</div>
              <div className="text-ink-muted font-mono text-[11.5px]">
                @{a.username} · créé le {frDateTime(a.createdAt)}
              </div>
            </div>
            {a.username === me ? <Chip tone="blue">vous</Chip> : null}
            {a.demo ? <Chip tone="gold">démo</Chip> : null}
          </li>
        ))}
      </ul>
      <form className="flex flex-col gap-2" onSubmit={(e) => void create(e)}>
        <div className="eyebrow">Ajouter un compte</div>
        <Field label="Identifiant">
          <Input
            value={form.username}
            autoComplete="off"
            onChange={(e) => setForm({ ...form, username: e.target.value })}
          />
        </Field>
        <Field label="Nom affiché">
          <Input
            value={form.displayName}
            onChange={(e) => setForm({ ...form, displayName: e.target.value })}
          />
        </Field>
        <Field label="Mot de passe" hint="8 caractères minimum">
          <Input
            type="password"
            autoComplete="new-password"
            value={form.password}
            onChange={(e) => setForm({ ...form, password: e.target.value })}
          />
        </Field>
        <Button type="submit" size="sm" icon={UserPlus} className="self-start">
          Créer le compte
        </Button>
      </form>
      <form className="flex flex-col gap-2" onSubmit={(e) => void change(e)}>
        <div className="eyebrow">Mon mot de passe</div>
        <Field
          label="Nouveau mot de passe"
          hint="Changer le mot de passe du compte de démonstration le retire de l'écran de connexion."
        >
          <Input
            type="password"
            autoComplete="new-password"
            value={password}
            onChange={(e) => setPassword(e.target.value)}
          />
        </Field>
        <Button type="submit" size="sm" icon={KeyRound} className="self-start" disabled={!me}>
          Modifier
        </Button>
        <p className="text-ink-muted mt-auto text-[11.5px]">
          Prototype : ces comptes ne protègent que l'accès depuis ce navigateur. Comptes partagés et
          sécurité réelle avec le serveur.
        </p>
      </form>
    </Card>
  );
}
