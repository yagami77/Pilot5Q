/** Carte « Comptes » de l'administrateur (mode serveur), sur un faux serveur de comptes. */
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { ToastProvider } from "@/components/Toast";
import type { AccountsApi, PendingLink, ServerUser } from "@/server/accounts";
import { ApiError } from "@/server/api";

import { AdminAccountsCard, LINK_NOTICE } from "./ServerAccounts";

const LINK = "https://pilot5q.com/invitation/AbCdEfGhIjKlMnOpQrStUvWxYz0123456789-_abcd";

function fakeAccounts() {
  const users: ServerUser[] = [
    {
      id: "u1",
      login: "alberto",
      name: "Alberto Casal",
      admin: true,
      disabledAt: null,
      lastLoginAt: "2026-12-01T09:00:00.000Z",
      createdAt: "2026-12-01T08:00:00.000Z",
      me: true,
    },
    {
      id: "u2",
      login: "thierry",
      name: "Thierry Martin",
      admin: false,
      disabledAt: null,
      lastLoginAt: null,
      createdAt: "2026-12-01T10:00:00.000Z",
      me: false,
    },
  ];
  let pending: PendingLink[] = [];
  const calls: string[] = [];
  const link = (kind: "invite" | "reset", displayName: string, userId: string | null) => {
    const invitation: PendingLink = {
      id: `l${pending.length + 1}`,
      kind,
      displayName,
      userId,
      login: userId ? (users.find((u) => u.id === userId)?.login ?? null) : null,
      createdAt: "2026-12-01T11:00:00.000Z",
      createdBy: "Alberto Casal",
      expiresAt: "2026-12-08T11:00:00.000Z",
    };
    pending = [...pending.filter((p) => !(userId && p.userId === userId)), invitation];
    return { invitation, link: LINK };
  };
  const api: AccountsApi = {
    listUsers: async () => users.map((u) => ({ ...u })),
    listPending: async () => [...pending],
    invite: async (name) => {
      calls.push(`invite ${name}`);
      return link("invite", name, null);
    },
    cancel: async (id) => {
      calls.push(`cancel ${id}`);
      pending = pending.filter((p) => p.id !== id);
      return { ok: true };
    },
    update: async (id, patch) => {
      calls.push(`update ${id} ${JSON.stringify(patch)}`);
      const user = users.find((u) => u.id === id)!;
      if (patch.admin === false && users.filter((u) => u.admin && !u.disabledAt).length === 1)
        throw new ApiError(
          409,
          "last_admin",
          "Impossible de retirer le rôle d'administrateur : il doit rester au moins un administrateur actif.",
        );
      if (patch.admin !== undefined) user.admin = patch.admin;
      if (patch.disabled !== undefined)
        user.disabledAt = patch.disabled ? "2026-12-01T12:00:00.000Z" : null;
      return { ...user };
    },
    reset: async (id) => {
      calls.push(`reset ${id}`);
      return link("reset", users.find((u) => u.id === id)!.name, id);
    },
    readLink: async () => {
      throw new Error("inutilisé");
    },
    acceptLink: async () => {
      throw new Error("inutilisé");
    },
  };
  return { api, calls, users };
}

function renderCard() {
  const fake = fakeAccounts();
  render(
    <ToastProvider>
      <AdminAccountsCard client={fake.api} />
    </ToastProvider>,
  );
  return fake;
}

const row = (login: string) => {
  const el = document.querySelector<HTMLElement>(`[data-account="${login}"]`);
  if (!el) throw new Error(`compte ${login} absent`);
  return within(el);
};

afterEach(() => vi.restoreAllMocks());

describe("carte « Comptes »", () => {
  it("liste les comptes : nom, identifiant, administrateur, dernière connexion", async () => {
    renderCard();
    await screen.findByText("Thierry Martin");
    expect(row("alberto").getByText("vous")).toBeTruthy();
    expect(row("alberto").getByText("administrateur")).toBeTruthy();
    expect(row("thierry").getByText(/@thierry · dernière connexion : jamais/)).toBeTruthy();
    // On ne se désactive pas soi-même : pas de bouton sur sa propre ligne.
    expect(row("alberto").queryByRole("button", { name: "Désactiver" })).toBeNull();
    expect(row("thierry").getByRole("button", { name: "Désactiver" })).toBeTruthy();
  });

  it("inviter un responsable : le lien est affiché une fois, à copier, avec la consigne", async () => {
    const { calls } = renderCard();
    await screen.findByText("Thierry Martin");
    expect(screen.getByText("Aucun lien en attente.")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Inviter un responsable" }));
    expect((await screen.findByRole("alert")).textContent).toContain("Saisissez le nom");
    fireEvent.change(screen.getByLabelText(/Nom de la personne/), {
      target: { value: "  Jean Dupont " },
    });
    fireEvent.click(screen.getByRole("button", { name: "Inviter un responsable" }));
    const field = await screen.findByLabelText<HTMLInputElement>("Lien à transmettre");
    expect(field.value).toBe(LINK);
    expect(calls).toEqual(["invite Jean Dupont"]);
    expect(screen.getByRole("status").textContent).toContain(LINK_NOTICE);
    expect(LINK_NOTICE).toBe(
      "Lien valable 7 jours, à usage unique : envoyez-le vous-même à la personne.",
    );
    const writeText = vi.fn(async () => undefined);
    Object.assign(navigator, { clipboard: { writeText } });
    fireEvent.click(screen.getByRole("button", { name: "Copier le lien" }));
    await waitFor(() => expect(writeText).toHaveBeenCalledWith(LINK));
    // En attente, puis annulée.
    const pending = await screen.findByRole("list", { name: "Liens en attente" });
    expect(within(pending).getByText("Invitation de Jean Dupont")).toBeTruthy();
    fireEvent.click(within(pending).getByRole("button", { name: "Annuler" }));
    await screen.findByText("Aucun lien en attente.");
    expect(calls).toContain("cancel l1");
  });

  it("désactiver (avec confirmation) puis réactiver un compte", async () => {
    const { calls } = renderCard();
    await screen.findByText("Thierry Martin");
    const confirm = vi.spyOn(window, "confirm").mockReturnValueOnce(false).mockReturnValue(true);
    fireEvent.click(row("thierry").getByRole("button", { name: "Désactiver" }));
    expect(calls).toEqual([]);
    fireEvent.click(row("thierry").getByRole("button", { name: "Désactiver" }));
    await waitFor(() => expect(row("thierry").getByText("désactivé")).toBeTruthy());
    expect(confirm).toHaveBeenCalledTimes(2);
    expect(calls).toEqual(['update u2 {"disabled":true}']);
    fireEvent.click(row("thierry").getByRole("button", { name: "Réactiver" }));
    await waitFor(() => expect(row("thierry").queryByText("désactivé")).toBeNull());
    expect(calls.at(-1)).toBe('update u2 {"disabled":false}');
  });

  it("lien de réinitialisation et rôle d'administrateur ; un refus du serveur est affiché", async () => {
    const { calls } = renderCard();
    await screen.findByText("Thierry Martin");
    fireEvent.click(row("thierry").getByRole("button", { name: "Lien de réinitialisation" }));
    await screen.findByText("Réinitialisation du mot de passe de Thierry Martin");
    expect(screen.getByLabelText<HTMLInputElement>("Lien à transmettre").value).toBe(LINK);
    expect(await screen.findByText("Réinitialisation de @thierry")).toBeTruthy();
    // Retirer le rôle au dernier administrateur : le message du serveur s'affiche tel quel.
    fireEvent.click(
      row("alberto").getByRole("button", { name: "Retirer le rôle d'administrateur" }),
    );
    expect(await screen.findByText(/il doit rester au moins un administrateur actif/)).toBeTruthy();
    fireEvent.click(row("thierry").getByRole("button", { name: "Rendre administrateur" }));
    await waitFor(() => expect(row("thierry").getByText("administrateur")).toBeTruthy());
    expect(calls).toEqual(["reset u2", 'update u1 {"admin":false}', 'update u2 {"admin":true}']);
  });
});
