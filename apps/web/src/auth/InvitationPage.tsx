/**
 * Page publique `/invitation/:jeton` : lien envoyé par un administrateur.
 *
 * - Invitation : la personne choisit son identifiant et son mot de passe (saisi deux fois) ; son
 *   compte de responsable est créé et sa session ouverte.
 * - Réinitialisation : la personne choisit un nouveau mot de passe pour son compte existant.
 *
 * Un lien expiré, déjà utilisé ou inconnu donne un message clair et la marche à suivre. Le lien ne
 * fonctionne que sur le site du serveur (pilot5q.com), jamais en mode local.
 */
import { CircleAlert, Eye, EyeOff, KeyRound, Lock, ShieldCheck, UserPlus } from "lucide-react";
import { useEffect, useMemo, useState, type FormEvent } from "react";
import { Link, useNavigate, useParams } from "react-router";

import { BrandLogo } from "@/components/Brand";
import { useToast } from "@/components/Toast";
import { Button } from "@/components/ui";
import { accountsApi, type AccountsApi, type LinkInfo } from "@/server/accounts";
import { api as defaultApi, ApiError, errorMessage, NetworkError } from "@/server/api";

import { useAuth } from "./context";
import { ErrorLine, Submit, TextField } from "./LoginDialog";
import { DEMO_ACCOUNT } from "./provider";

type Problem = { title: string; message: string };

/** Lien inutilisable : titre et explication, selon le refus du serveur. */
function problemOf(error: unknown, localMode: boolean): Problem {
  if (error instanceof ApiError) {
    if (error.code === "invitation_expired")
      return { title: "Lien expiré", message: error.message };
    if (error.code === "invitation_used")
      return { title: "Lien déjà utilisé", message: error.message };
    if (error.code === "invitation_not_found")
      return { title: "Lien inconnu", message: error.message };
    return { title: "Lien inutilisable", message: error.message };
  }
  if (localMode || (error instanceof NetworkError && error.message.includes("illisible")))
    return {
      title: "Lien à ouvrir sur pilot5q.com",
      message:
        "Ce lien ne fonctionne que sur le site partagé (pilot5q.com), où les comptes sont enregistrés. Ouvrez-le tel qu'il vous a été envoyé.",
    };
  return { title: "Serveur injoignable", message: errorMessage(error) };
}

export function InvitationPage({ client }: { client?: AccountsApi }) {
  const accounts = useMemo(() => client ?? accountsApi(defaultApi), [client]);
  const { token = "" } = useParams();
  const { mode, adoptServerSession } = useAuth();
  const navigate = useNavigate();
  const toast = useToast();
  const [info, setInfo] = useState<LinkInfo | null>(null);
  const [problem, setProblem] = useState<Problem | null>(null);
  const [login, setLogin] = useState("");
  const [password, setPassword] = useState("");
  const [confirm, setConfirm] = useState("");
  const [show, setShow] = useState(false);
  const [error, setError] = useState("");
  const [nonce, setNonce] = useState(0);
  const [pending, setPending] = useState(false);

  useEffect(() => {
    let cancelled = false;
    accounts.readLink(token).then(
      (read) => {
        if (!cancelled) setInfo(read);
      },
      (err: unknown) => {
        if (!cancelled) setProblem(problemOf(err, mode === "local"));
      },
    );
    return () => {
      cancelled = true;
    };
  }, [accounts, token, mode]);

  const fail = (message: string) => {
    setError(message);
    setNonce((n) => n + 1);
  };

  const invite = info?.kind === "invite";

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (!info) return;
    if (invite && !login.trim()) return fail("Choisissez votre identifiant.");
    if (invite && login.trim().toLowerCase() === DEMO_ACCOUNT.username)
      return fail(
        "L'identifiant « responsable » est réservé au compte de démonstration : choisissez-en un autre.",
      );
    if (password.length < 12) return fail("Le mot de passe doit compter au moins 12 caractères.");
    if (password !== confirm)
      return fail("Les deux saisies du mot de passe ne sont pas identiques.");
    setPending(true);
    try {
      const me = await accounts.acceptLink(
        token,
        invite ? { login: login.trim(), password } : { password },
      );
      await adoptServerSession(me);
      toast(
        invite
          ? `Bienvenue, ${me.user.name} : votre compte est créé`
          : "Mot de passe modifié : vous êtes connecté",
      );
      void navigate("/responsable", { replace: true });
    } catch (err) {
      setPending(false);
      // Lien devenu inutilisable entre-temps : la page le dit à la place du formulaire.
      if (err instanceof ApiError && err.status === 410) setProblem(problemOf(err, false));
      else fail(errorMessage(err));
    }
  };

  const toggle = (
    <button
      type="button"
      className="text-ink-muted hover:text-brand"
      onClick={() => setShow(!show)}
      aria-label={show ? "Masquer le mot de passe" : "Afficher le mot de passe"}
    >
      {show ? <EyeOff className="size-4" /> : <Eye className="size-4" />}
    </button>
  );

  return (
    <main className="mx-auto flex min-h-[calc(100vh-3px)] max-w-[480px] flex-col px-4 pt-10 pb-8">
      <Link to="/" className="self-center" aria-label="Accueil Pilot5Q">
        <BrandLogo className="h-[64px]" />
      </Link>
      <section className="card animate-fade-up mt-6 p-6">
        <span className="grid size-12 place-items-center rounded-[14px] bg-[linear-gradient(135deg,#0e37a8,#1e4fd8)] text-white shadow-[0_10px_24px_-10px_rgb(14_55_168/0.7)]">
          {problem ? (
            <CircleAlert className="size-6" aria-hidden="true" />
          ) : invite || !info ? (
            <UserPlus className="size-6" aria-hidden="true" />
          ) : (
            <KeyRound className="size-6" aria-hidden="true" />
          )}
        </span>
        <div className="eyebrow mt-3">Accès Responsable</div>
        {problem ? (
          <>
            <h1 className="mt-0.5 text-[22px] font-extrabold tracking-[-0.02em]">
              {problem.title}
            </h1>
            <p role="alert" className="text-ink-secondary mt-2 text-[14px]">
              {problem.message}
            </p>
            <div className="mt-4 flex flex-wrap gap-2">
              <Link to="/?acces=responsable">
                <Button variant="primary">Se connecter</Button>
              </Link>
              <Link to="/">
                <Button variant="ghost">Accueil</Button>
              </Link>
            </div>
          </>
        ) : !info ? (
          <p className="text-ink-muted mt-3 text-[14px]">Vérification du lien…</p>
        ) : (
          <>
            <h1 className="mt-0.5 text-[22px] font-extrabold tracking-[-0.02em]">
              {invite ? "Créer votre compte de responsable" : "Choisir un nouveau mot de passe"}
            </h1>
            <p className="text-ink-muted mt-1 text-[13.5px]">
              {invite ? (
                <>
                  Invitation au nom de <b className="text-ink">{info.displayName}</b>. Choisissez
                  l'identifiant et le mot de passe avec lesquels vous vous connecterez.
                </>
              ) : (
                <>
                  Compte de <b className="text-ink">{info.displayName}</b>
                  {info.login ? ` (@${info.login})` : ""}. Le nouveau mot de passe remplace l'ancien
                  et déconnecte vos autres appareils.
                </>
              )}
            </p>
            <form className="mt-4 flex flex-col gap-3" onSubmit={(e) => void submit(e)} noValidate>
              {invite ? (
                <TextField
                  label="Identifiant"
                  icon={ShieldCheck}
                  autoComplete="username"
                  autoCapitalize="none"
                  value={login}
                  error={Boolean(error) && !login.trim()}
                  onChange={(e) => setLogin(e.target.value)}
                  placeholder="prenom.nom"
                />
              ) : null}
              <TextField
                label="Mot de passe (12 caractères au moins)"
                icon={Lock}
                type={show ? "text" : "password"}
                autoComplete="new-password"
                value={password}
                error={Boolean(error) && password.length < 12}
                onChange={(e) => setPassword(e.target.value)}
                trailing={toggle}
              />
              <TextField
                label="Mot de passe, une seconde fois"
                icon={Lock}
                type={show ? "text" : "password"}
                autoComplete="new-password"
                value={confirm}
                error={Boolean(error) && confirm !== password}
                onChange={(e) => setConfirm(e.target.value)}
              />
              <ErrorLine message={error} nonce={nonce} />
              <Submit pending={pending}>
                {invite ? "Créer mon compte et entrer" : "Enregistrer et entrer"}
              </Submit>
              <p className="text-ink-muted text-[11.5px]">
                Le mot de passe n'est gardé sur le serveur que haché. Ce lien ne sert qu'une fois.
              </p>
            </form>
          </>
        )}
      </section>
    </main>
  );
}
