/**
 * Accueil public : le lien « Démonstration » (et le compte de démonstration affiché) n'apparaît
 * qu'en mode local et sur le serveur de test, jamais sur le site officiel (décision du
 * propriétaire : production si l'environnement est absent).
 */
import { render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { describe, expect, it } from "vitest";

import { SessionProvider } from "@/auth/context";
import { LocalAuthProvider, memoryStore } from "@/auth/local";
import { memorySessionCache, ServerAuthProvider } from "@/auth/server";
import { ToastProvider } from "@/components/Toast";
import { ApiError, type ApiClient } from "@/server/api";
import { EnvironmentOverride, trialsAllowed } from "@/server/environment";
import type { AppMode } from "@/server/mode";
import { TournamentProvider } from "@/store/tournament";

import { Home } from "./Home";

/** Serveur sans session ouverte (la mise en service est faite). */
const api: ApiClient = {
  async get<T>(path: string): Promise<T> {
    if (path === "/setup/status") return { needsSetup: false, available: false } as T;
    throw new ApiError(401, "unauthorized", "Connexion requise.");
  },
  post: <T,>() => Promise.reject<T>(new Error("inutilisé")),
  put: <T,>() => Promise.reject<T>(new Error("inutilisé")),
  del: <T,>() => Promise.reject<T>(new Error("inutilisé")),
  patch: <T,>() => Promise.reject<T>(new Error("inutilisé")),
};

function mount(mode: AppMode, environment: string | null) {
  render(
    <EnvironmentOverride value={environment}>
      <SessionProvider
        provider={new LocalAuthProvider(memoryStore())}
        serverProvider={new ServerAuthProvider(api, memorySessionCache())}
        detect={async () => mode}
      >
        <TournamentProvider persist={false}>
          <ToastProvider>
            <MemoryRouter initialEntries={["/?acces=responsable"]}>
              <Home />
            </MemoryRouter>
          </ToastProvider>
        </TournamentProvider>
      </SessionProvider>
    </EnvironmentOverride>,
  );
}

const demoLink = () => screen.queryByRole("button", { name: "Démonstration" });
const demoAccount = () => screen.queryByText(/Compte de démonstration/);

describe("essais selon l'environnement", () => {
  it("règle : local et serveur de test oui ; production ou environnement absent, non", () => {
    expect(trialsAllowed("local", null)).toBe(true);
    expect(trialsAllowed("server", "staging")).toBe(true);
    expect(trialsAllowed("server", "production")).toBe(false);
    expect(trialsAllowed("server", null)).toBe(false);
    expect(trialsAllowed(null, "staging")).toBe(false);
  });

  it("mode local (GitHub Pages) : lien « Démonstration » et compte de démonstration", async () => {
    mount("local", null);
    await waitFor(() => expect(demoLink()).not.toBeNull());
    await waitFor(() => expect(demoAccount()).not.toBeNull());
  });

  it("serveur de test : lien « Démonstration » et compte de démonstration", async () => {
    mount("server", "staging");
    await waitFor(() => expect(demoLink()).not.toBeNull());
    await waitFor(() => expect(demoAccount()).not.toBeNull());
  });

  for (const environment of ["production", null]) {
    it(`site officiel (${environment ?? "environnement absent"}) : ni lien, ni compte de démonstration`, async () => {
      mount("server", environment);
      await screen.findByLabelText("Identifiant");
      // Laisser la session, le mode et la liste des comptes locaux se poser (comme ci-dessus,
      // où le compte de démonstration apparaît en moins de 500 ms).
      await new Promise((resolve) => setTimeout(resolve, 600));
      expect(demoLink()).toBeNull();
      expect(demoAccount()).toBeNull();
    });
  }
});
