/**
 * Préparation du banc, exécutée par Node avant les mesures : le journal de Ronchin est construit
 * ici puis transmis tel quel à workerd. Le moteur de règles n'a donc encore jamais tourné dans
 * l'isolat quand la première mesure (« à froid ») commence.
 */
import type { TestProject } from "vitest/node";

import { weekendJournal } from "../support/weekend";

export default function setup(project: TestProject): void {
  project.provide("ronchinJournal", JSON.stringify(weekendJournal()));
}

declare module "vitest" {
  interface ProvidedContext {
    ronchinJournal: string;
  }
}
