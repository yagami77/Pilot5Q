/** Page publique `/invitation/:jeton` : invitation, réinitialisation, lien expiré ou déjà utilisé. */
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter, Route, Routes } from "react-router";
import { describe, expect, it } from "vitest";

import { ToastProvider } from "@/components/Toast";
import type { AccountsApi, LinkInfo } from "@/server/accounts";
import { ApiError, type ApiClient } from "@/server/api";

import { SessionProvider, useAuth } from "./context";
import { InvitationPage } from "./InvitationPage";
import { LocalAuthProvider, memoryStore } from "./local";
import { memorySessionCache, ServerAuthProvider } from "./server";

const TOKEN = "AbCdEfGhIjKlMnOpQrStUvWxYz0123456789-_abcd";

function fakeLinks(read: LinkInfo | ApiError, acceptError?: ApiError) {
  const accepted: { token: string; body: unknown }[] = [];
  const api: AccountsApi = {
    listUsers: async () => [],
    listPending: async () => [],
    invite: async () => {
      throw new Error("inutilisé");
    },
    cancel: async () => ({}),
    update: async () => {
      throw new Error("inutilisé");
    },
    reset: async () => {
      throw new Error("inutilisé");
    },
    readLink: async () => {
      if (read instanceof ApiError) throw read;
      return read;
    },
    acceptLink: async (token, body) => {
      accepted.push({ token, body });
      if (acceptError) throw acceptError;
      return {
        user: {
          id: "u3",
          role: "responsable",
          login: (body as { login?: string }).login ?? "thierry",
          name: "Thierry Martin",
          admin: false,
        },
        tournamentId: null,
        expiresAt: "2026-12-08T10:00:00.000Z",
        kind: read instanceof ApiError ? "invite" : read.kind,
      };
    },
  };
  return { api, accepted };
}

/** Le serveur d'authentification n'est pas sollicité : la session vient de la page. */
const unusedApi: ApiClient = {
  get: () => Promise.reject(new ApiError(401, "unauthorized", "Connexion requise.")),
  post: () => Promise.reject(new Error("inutilisé")),
  put: () => Promise.reject(new Error("inutilisé")),
  del: () => Promise.reject(new Error("inutilisé")),
  patch: () => Promise.reject(new Error("inutilisé")),
};

function Landing() {
  const { session } = useAuth();
  return (
    <p>
      Espace du responsable :{" "}
      {session?.role === "responsable" ? `${session.displayName} (${session.username})` : "aucun"}
    </p>
  );
}

function renderPage(api: AccountsApi) {
  render(
    <SessionProvider
      provider={new LocalAuthProvider(memoryStore())}
      serverProvider={new ServerAuthProvider(unusedApi, memorySessionCache())}
      detect={async () => "server"}
    >
      <ToastProvider>
        <MemoryRouter initialEntries={[`/invitation/${TOKEN}`]}>
          <Routes>
            <Route path="/invitation/:token" element={<InvitationPage client={api} />} />
            <Route path="/responsable" element={<Landing />} />
          </Routes>
        </MemoryRouter>
      </ToastProvider>
    </SessionProvider>,
  );
}

const type = (label: RegExp | string, value: string) =>
  fireEvent.change(screen.getByLabelText(label), { target: { value } });

describe("page d'invitation", () => {
  it("invitation : identifiant et mot de passe saisi deux fois, puis entrée dans l'espace", async () => {
    const { api, accepted } = fakeLinks({
      kind: "invite",
      displayName: "Thierry Martin",
      login: null,
      expiresAt: "2026-12-08T10:00:00.000Z",
    });
    renderPage(api);
    await screen.findByRole("heading", { name: "Créer votre compte de responsable" });
    expect(screen.getByText("Thierry Martin")).toBeTruthy();
    const submit = () => fireEvent.click(screen.getByRole("button", { name: /Créer mon compte/ }));
    type("Identifiant", "responsable");
    type("Mot de passe (12 caractères au moins)", "un mot de passe long");
    type("Mot de passe, une seconde fois", "un mot de passe long");
    submit();
    expect((await screen.findByRole("alert")).textContent).toContain("réservé");
    type("Identifiant", "thierry");
    type("Mot de passe (12 caractères au moins)", "court");
    submit();
    await waitFor(() => expect(screen.getByRole("alert").textContent).toContain("12 caractères"));
    type("Mot de passe (12 caractères au moins)", "un mot de passe long");
    type("Mot de passe, une seconde fois", "un mot de passe différent");
    submit();
    await waitFor(() =>
      expect(screen.getByRole("alert").textContent).toContain("ne sont pas identiques"),
    );
    expect(accepted).toEqual([]);
    type("Mot de passe, une seconde fois", "un mot de passe long");
    submit();
    await screen.findByText("Espace du responsable : Thierry Martin (thierry)");
    expect(accepted).toEqual([
      { token: TOKEN, body: { login: "thierry", password: "un mot de passe long" } },
    ]);
  });

  it("réinitialisation : le seul mot de passe, pour le compte nommé", async () => {
    const { api, accepted } = fakeLinks({
      kind: "reset",
      displayName: "Thierry Martin",
      login: "thierry",
      expiresAt: "2026-12-08T10:00:00.000Z",
    });
    renderPage(api);
    await screen.findByRole("heading", { name: "Choisir un nouveau mot de passe" });
    expect(screen.getByText(/@thierry/)).toBeTruthy();
    expect(screen.queryByLabelText("Identifiant")).toBeNull();
    type("Mot de passe (12 caractères au moins)", "nouveau mot de passe");
    type("Mot de passe, une seconde fois", "nouveau mot de passe");
    fireEvent.click(screen.getByRole("button", { name: /Enregistrer et entrer/ }));
    await screen.findByText(/Espace du responsable : Thierry Martin/);
    expect(accepted).toEqual([{ token: TOKEN, body: { password: "nouveau mot de passe" } }]);
  });

  it("lien expiré : message clair, pas de formulaire", async () => {
    renderPage(
      fakeLinks(
        new ApiError(
          410,
          "invitation_expired",
          "Ce lien a expiré (il était valable 7 jours) : demandez-en un nouveau à un administrateur.",
        ),
      ).api,
    );
    await screen.findByRole("heading", { name: "Lien expiré" });
    expect(screen.getByRole("alert").textContent).toContain("valable 7 jours");
    expect(screen.queryByLabelText(/Mot de passe/)).toBeNull();
    expect(screen.getByRole("button", { name: "Se connecter" })).toBeTruthy();
  });

  it("lien déjà utilisé, ou qui sert entre-temps depuis un autre appareil", async () => {
    renderPage(
      fakeLinks(
        new ApiError(
          410,
          "invitation_used",
          "Ce lien a déjà servi : il n'est valable qu'une fois.",
        ),
      ).api,
    );
    await screen.findByRole("heading", { name: "Lien déjà utilisé" });
  });

  it("lien inconnu ; lien qui a servi pendant la saisie", async () => {
    const { api } = fakeLinks(
      { kind: "invite", displayName: "Thierry Martin", login: null, expiresAt: "" },
      new ApiError(
        410,
        "invitation_used",
        "Ce lien vient de servir : il n'est valable qu'une fois.",
      ),
    );
    renderPage(api);
    await screen.findByRole("heading", { name: "Créer votre compte de responsable" });
    type("Identifiant", "thierry");
    type("Mot de passe (12 caractères au moins)", "un mot de passe long");
    type("Mot de passe, une seconde fois", "un mot de passe long");
    fireEvent.click(screen.getByRole("button", { name: /Créer mon compte/ }));
    await screen.findByRole("heading", { name: "Lien déjà utilisé" });
  });
});
