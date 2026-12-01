/** Bouton « Télécharger une sauvegarde » et lecture de `GET /api/backup`. */
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

import { ToastProvider } from "@/components/Toast";
import { ApiError } from "@/server/api";
import { fetchBackup } from "@/server/backup";

import { BackupCard } from "./BackupCard";

describe("sauvegarde", () => {
  it("fetchBackup garde le texte du serveur et le nom de fichier qu'il donne", async () => {
    const text = '{"format":"pilot5q-sauvegarde","seasons":[]}';
    const fetcher = vi.fn(
      async () =>
        new Response(text, {
          headers: {
            "Content-Type": "application/json",
            "Content-Disposition":
              'attachment; filename="pilot5q-sauvegarde-2026-12-01T10h00.json"',
          },
        }),
    );
    const file = await fetchBackup("https://pilot5q.com", fetcher);
    expect(fetcher).toHaveBeenCalledWith("https://pilot5q.com/api/backup", expect.anything());
    expect(file).toEqual({ name: "pilot5q-sauvegarde-2026-12-01T10h00.json", text });
  });

  it("un refus du serveur garde son message", async () => {
    const fetcher = async () =>
      new Response(
        JSON.stringify({ error: { code: "not_admin", message: "Réservé à un administrateur." } }),
        { status: 403 },
      );
    await expect(fetchBackup("https://pilot5q.com", fetcher)).rejects.toEqual(
      new ApiError(403, "not_admin", "Réservé à un administrateur."),
    );
  });

  it("le bouton télécharge le fichier", async () => {
    const created: Blob[] = [];
    const createObjectURL = vi.fn((blob: Blob) => {
      created.push(blob);
      return "blob:sauvegarde";
    });
    Object.assign(URL, { createObjectURL, revokeObjectURL: vi.fn() });
    const click = vi
      .spyOn(HTMLAnchorElement.prototype, "click")
      .mockImplementation(() => undefined);
    const load = vi.fn(async () => ({ name: "pilot5q-sauvegarde-x.json", text: '{"ok":true}' }));
    render(
      <ToastProvider>
        <BackupCard load={load} />
      </ToastProvider>,
    );
    fireEvent.click(screen.getByRole("button", { name: "Télécharger une sauvegarde" }));
    await screen.findByText("Sauvegarde téléchargée : pilot5q-sauvegarde-x.json");
    await waitFor(() => expect(click).toHaveBeenCalled());
    // Le JSON tel quel, sans marque UTF-8 en tête.
    expect(created[0]?.size).toBe(11);
    expect(created[0]?.type).toBe("application/json");
  });
});
