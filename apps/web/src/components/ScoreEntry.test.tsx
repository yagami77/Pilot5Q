/**
 * Saisie d'un score au clavier dans le tiroir d'une poule : une validation donne UN événement
 * `score.entered`, aucun quand le score n'a pas changé, et « Annuler » retire la saisie en une
 * seule action.
 *
 * Correction du lot 3 : la touche Entrée enregistrait le score, puis portait le focus sur la case
 * suivante ; la case quittée enregistrait alors une seconde fois (événement `blur`) le même score,
 * le match du rendu précédent n'ayant pas encore reçu le premier.
 */
import type { TournamentEvent } from "@pilot5q/domain";
import { act, fireEvent, screen, within } from "@testing-library/react";
import { describe, expect, it } from "vitest";

import { useTournament } from "@/store/tournament";
import { BASE, PLAYED, renderView } from "@/test/weekend";

import { PouleDrawer } from "./PouleDrawer";

/** Vendredi matin : poules tirées, aucun score saisi. */
const firstScore = PLAYED.findIndex((e) => e.type === "score.entered");
const MORNING: TournamentEvent[] = [...BASE, ...PLAYED.slice(0, firstScore)];

let store: ReturnType<typeof useTournament> | null = null;
function Probe() {
  store = useTournament();
  return null;
}

const scores = () =>
  (store?.events ?? []).filter((e) => e.type === "score.entered") as Extract<
    TournamentEvent,
    { type: "score.entered" }
  >[];

function setup() {
  renderView(
    <>
      <PouleDrawer phase="PREQ" pouleNum={1} onClose={() => {}} onNavigate={() => {}} />
      <Probe />
    </>,
    MORNING,
  );
  const drawer = screen.getByRole("complementary", { name: "Saisie des scores" });
  const poule = store!.state.poules.PREQ.find((p) => p.num === 1)!;
  const match = poule.matches[0]!;
  const inputs = () =>
    within(drawer)
      .getAllByRole("spinbutton")
      .filter((i) => i.closest(`[data-match="${match.id}"]`));
  return { match, inputs };
}

/** Saisie au clavier : chaque case reçoit le focus, sa valeur, puis la touche. */
function type(input: HTMLElement, value: string, key: string) {
  act(() => input.focus());
  fireEvent.change(input, { target: { value } });
  fireEvent.keyDown(input, { key });
}

describe("saisie d'un score au clavier", () => {
  it("Entrée enregistre le score une seule fois", () => {
    const { match, inputs } = setup();
    const [a, b] = inputs();
    type(a!, "60", "Tab");
    type(b!, "42", "Enter");
    const entered = scores().filter((e) => e.payload.matchId === match.id);
    expect(entered).toHaveLength(1);
    expect(entered[0]!.payload).toMatchObject({ sa: 60, sb: 42 });
    // Quitter la case, revenir, valider de nouveau sans rien changer : aucun nouvel événement.
    act(() => (document.activeElement as HTMLElement | null)?.blur());
    type(b!, "42", "Enter");
    act(() => (document.activeElement as HTMLElement | null)?.blur());
    expect(scores().filter((e) => e.payload.matchId === match.id)).toHaveLength(1);
  });

  it("Espace (distance) enregistre une seule fois, sans score partiel", () => {
    const { match, inputs } = setup();
    const [a, b] = inputs();
    type(a!, "37", "Tab");
    act(() => b!.focus());
    fireEvent.keyDown(b!, { key: " " });
    const entered = scores().filter((e) => e.payload.matchId === match.id);
    const distance = store!.state.rules.distances.preq.pointsParSet;
    expect(entered.map((e) => [e.payload.sa, e.payload.sb])).toEqual([[37, distance]]);
  });

  it("« Annuler » retire la saisie en une seule action", () => {
    const { match, inputs } = setup();
    const [a, b] = inputs();
    type(a!, "60", "Tab");
    type(b!, "42", "Enter");
    const before = store!.events.length;
    act(() => store!.undo());
    expect(store!.events.length).toBe(before - 1);
    const restored = store!.state.poules.PREQ.find((p) => p.num === 1)!.matches.find(
      (m) => m.id === match.id,
    );
    expect([restored?.sa, restored?.sb]).toEqual([null, null]);
    // Le tiroir resté ouvert montre le match annulé, et le quitter ne ressaisit rien.
    expect(inputs().map((i) => (i as HTMLInputElement).value)).toEqual(["", ""]);
    act(() => a!.focus());
    act(() => a!.blur());
    expect(store!.events.length).toBe(before - 1);
  });
});
