/** Ruban « Environnement de test » et lecture de l'environnement dans `GET /api/health`. */
import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";

import { detectEnvironment } from "@/server/environment";

import { EnvironmentRibbon } from "./EnvironmentRibbon";

const health = (body: unknown) => async () =>
  new Response(JSON.stringify(body), { headers: { "Content-Type": "application/json" } });

describe("environnement du serveur", () => {
  it("le ruban s'affiche hors production, jamais en production ni sans serveur", () => {
    const { rerender } = render(<EnvironmentRibbon environment="staging" />);
    expect(screen.getByRole("status").textContent).toContain("Environnement de test");
    rerender(<EnvironmentRibbon environment="production" />);
    expect(screen.queryByRole("status")).toBeNull();
    rerender(<EnvironmentRibbon environment={null} />);
    expect(screen.queryByRole("status")).toBeNull();
  });

  it("lit l'environnement dans /api/health et le mémorise pour le hors-ligne", async () => {
    window.localStorage.clear();
    const fetcher = health({ status: "ok", db: true, environment: "staging" });
    expect(await detectEnvironment("https://test.pilot5q.com", fetcher)).toBe("staging");
    const offline = async () => {
      throw new TypeError("Failed to fetch");
    };
    expect(await detectEnvironment("https://test.pilot5q.com", offline)).toBe("staging");
    // Pas d'API (GitHub Pages) : rien.
    window.localStorage.clear();
    const pages = async () => new Response("<!doctype html>", { status: 404 });
    expect(await detectEnvironment("https://yagami77.github.io", pages)).toBeNull();
  });
});
