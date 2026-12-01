/**
 * Parcours de bout en bout du lot 2 : le site construit, servi par `wrangler dev` (Worker + base
 * D1 locale), piloté par Playwright avec DEUX contextes de navigateur — le responsable national
 * et le directeur de jeu (DJ), comme deux appareils différents.
 *
 *   (a) première mise en service du responsable ;
 *   (b) chargement de la démonstration sur le serveur ;
 *   (c) ouverture du TN 2 au DJ et lecture du code ;
 *   (d) connexion du DJ dans le second contexte ;
 *   (e) le DJ saisit des scores, le responsable les voit arriver sans recharger ;
 *   (f) le DJ passe hors ligne, saisit 3 scores, ferme et rouvre la page, revient en ligne :
 *       les 3 scores arrivent chez le responsable ;
 *   (g) annulation côté DJ répercutée (puis rétablie) ;
 *   (g') conflit réel entre les deux appareils (409 du serveur) : saisies rejouées par-dessus
 *       celles de l'autre, puis même match saisi des deux côtés et saisie mise de côté ;
 *   (h) clôture par le DJ, écriture refusée, réouverture par le responsable.
 *
 * Lancement (depuis la racine du dépôt, après `pnpm install`) :
 *
 *   pnpm --filter @pilot5q/web build
 *   pnpm --filter @pilot5q/api e2e
 *
 * Le script démarre lui-même `wrangler dev` sur une base D1 neuve (dossier temporaire) et
 * l'arrête à la fin. Variables : `E2E_BASE_URL` pour viser un serveur déjà lancé sur une base
 * VIERGE (avec `E2E_SETUP_CODE` = son code de mise en service), `E2E_PORT`, `E2E_SHOTS` (dossier
 * où déposer une capture d'écran de chaque contexte en cas d'échec), `E2E_HEADED=1`.
 *
 * Playwright n'est pas une dépendance du dépôt (le parcours est hors CI) : il doit être
 * installé sur la machine (`npm i -g playwright` et `NODE_PATH` vers les modules globaux, ou
 * `npx playwright install chromium`).
 */
import { spawn, spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
let chromium;
try {
  ({ chromium } = require("playwright"));
} catch {
  console.error(
    "Playwright est introuvable. Installez-le (npm i -g playwright) et pointez NODE_PATH vers les modules globaux.",
  );
  process.exit(2);
}

const API_DIR = join(dirname(fileURLToPath(import.meta.url)), "..");
const PORT = Number(process.env.E2E_PORT ?? 8797);
const EXTERNAL = process.env.E2E_BASE_URL ?? "";
const BASE = EXTERNAL || `http://localhost:${PORT}`;
const SETUP_CODE = process.env.E2E_SETUP_CODE ?? "code-de-mise-en-service-du-parcours-e2e";
const SHOTS = process.env.E2E_SHOTS ?? "";
const WRANGLER = join(API_DIR, "node_modules", ".bin", "wrangler");

const ADMIN = {
  login: "resp.e2e",
  name: "Responsable E2E",
  password: "mot de passe du parcours e2e",
};
const DJ = { name: "DUPONT Jean", email: "dj.e2e@club-ronchin.example" };
const STAGE = "tn2-2026-2027";

/* ---------- Serveur local ---------- */

let server = null;
let dataDir = "";

async function healthy() {
  try {
    const response = await fetch(`${BASE}/api/health`);
    return response.ok && (await response.json()).status === "ok";
  } catch {
    return false;
  }
}

async function startServer() {
  if (EXTERNAL) {
    if (!(await healthy())) throw new Error(`Aucun serveur ne répond sur ${BASE}`);
    return;
  }
  dataDir = mkdtempSync(join(tmpdir(), "pilot5q-e2e-"));
  const migrate = spawnSync(
    WRANGLER,
    ["d1", "migrations", "apply", "DB", "--local", "--persist-to", dataDir],
    { cwd: API_DIR, encoding: "utf8", env: { ...process.env, CI: "1" } },
  );
  if (migrate.status !== 0)
    throw new Error(`Migrations refusées :\n${migrate.stdout}${migrate.stderr}`);
  server = spawn(
    WRANGLER,
    ["dev", "--port", String(PORT), "--persist-to", dataDir, "--var", `SETUP_CODE:${SETUP_CODE}`],
    { cwd: API_DIR, stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, CI: "1" } },
  );
  let log = "";
  server.stdout.on("data", (d) => (log += d));
  server.stderr.on("data", (d) => (log += d));
  for (let i = 0; i < 120; i++) {
    if (await healthy()) return;
    if (server.exitCode !== null) break;
    await new Promise((r) => setTimeout(r, 500));
  }
  throw new Error(`wrangler dev n'a pas démarré :\n${log.slice(-2000)}`);
}

function stopServer() {
  if (server && server.exitCode === null) server.kill("SIGTERM");
  if (dataDir) rmSync(dataDir, { recursive: true, force: true });
}

/* ---------- Compte rendu ---------- */

const results = [];
let current = "";

async function step(name, fn) {
  current = name;
  const started = Date.now();
  try {
    const detail = await fn();
    results.push({ name, ok: true, detail: detail ?? "", ms: Date.now() - started });
    console.log(`  OK     ${name}${detail ? ` — ${detail}` : ""}`);
  } catch (error) {
    const message = String(error?.message ?? error)
      .split("\n")
      .slice(0, 6)
      .join("\n         ");
    results.push({ name, ok: false, detail: message, ms: Date.now() - started });
    console.log(`  ÉCHEC  ${name}\n         ${message}`);
    await shots(name);
  }
}

function check(condition, message) {
  if (!condition) throw new Error(message);
}

let pages = {};
async function shots(name) {
  if (!SHOTS) return;
  mkdirSync(SHOTS, { recursive: true });
  const slug = name.replace(/[^a-z0-9]+/gi, "-").slice(0, 60);
  for (const [who, page] of Object.entries(pages)) {
    if (page && !page.isClosed())
      await page
        .screenshot({ path: join(SHOTS, `${slug}-${who}.png`), fullPage: true })
        .catch(() => undefined);
  }
}

/* ---------- Aides de pilotage ---------- */

/** Appel direct à l'API depuis la page (même origine, cookie de session du contexte). */
function apiCall(page, method, path, body) {
  return page.evaluate(
    async ([m, p, b]) => {
      const response = await fetch(`/api${p}`, {
        method: m,
        headers: b === null ? undefined : { "Content-Type": "application/json" },
        body: b === null ? undefined : JSON.stringify(b),
      });
      return { status: response.status, body: await response.json().catch(() => null) };
    },
    [method, path, body ?? null],
  );
}

/** Texte de l'indicateur de synchronisation de la barre du haut. */
const syncBadge = (page) => page.locator("[data-sync-state]");

async function waitSync(page, text, timeout = 20_000) {
  await syncBadge(page).filter({ hasText: text }).waitFor({ state: "attached", timeout });
}

/** Nombre de matchs joués affiché sur la carte d'une poule du vendredi. */
const pouleDone = (page, poule, done) =>
  page.locator(`[data-poule="${poule}"] [aria-label="${done} matchs sur 6"]`).first();

/** Saisit le score d'un match dans le volet de la poule ouverte. */
async function enterScore(page, matchId, sa, sb) {
  const inputs = page.locator(`[data-match="${matchId}"] input[data-score]`);
  await inputs.nth(0).fill(String(sa));
  await inputs.nth(1).fill(String(sb));
  await inputs.nth(1).press("Enter");
}

/** Bouton d'une journée dans le rail du cockpit, une fois la journée ouverte. */
const dayButton = (page, label) =>
  page
    .locator('nav[aria-label="Journées"] button[aria-disabled="false"]')
    .filter({ hasText: label });

async function openPoule(page, poule) {
  await page.locator(`[data-poule="${poule}"]`).first().click();
  await page.locator('[aria-label="Saisie des scores"]').waitFor();
}

async function closeDrawer(page) {
  await page.keyboard.press("Escape");
  await page
    .locator('[aria-label="Saisie des scores"]')
    .waitFor({ state: "detached" })
    .catch(() => undefined);
}

/* ---------- Parcours ---------- */

async function main() {
  console.log(`Parcours de bout en bout du lot 2 sur ${BASE}`);
  await startServer();
  const browser = await chromium.launch(process.env.E2E_HEADED ? { headless: false } : undefined);
  const respContext = await browser.newContext({ viewport: { width: 1680, height: 1000 } });
  const djContext = await browser.newContext({ viewport: { width: 1680, height: 1000 } });
  const resp = await respContext.newPage();
  let dj = await djContext.newPage();
  pages = { responsable: resp, dj };
  for (const page of [resp, dj]) page.on("dialog", (dialog) => void dialog.accept());
  let tournamentId = "";
  let code = "";

  await step("(a) première mise en service du responsable", async () => {
    const before = await (await fetch(`${BASE}/api/setup/status`)).json();
    check(before.needsSetup === true, "La base n'est pas vierge : un responsable existe déjà.");
    await resp.goto(`${BASE}/?acces=responsable`);
    await resp.getByRole("heading", { name: "Créer le compte du responsable national" }).waitFor();
    // Mauvais code d'abord : le message du serveur s'affiche tel quel.
    await resp.getByLabel("Code de mise en service").fill("ce-n-est-pas-le-bon-code");
    await resp.getByLabel("Identifiant").fill(ADMIN.login);
    await resp.getByLabel("Nom affiché").fill(ADMIN.name);
    await resp.getByLabel("Mot de passe (12 caractères au moins)").fill(ADMIN.password);
    await resp.getByLabel("Mot de passe, une seconde fois").fill(ADMIN.password);
    await resp.getByRole("button", { name: "Créer le compte et entrer" }).click();
    await resp
      .getByRole("alert")
      .filter({ hasText: "Code de mise en service incorrect." })
      .waitFor();
    await resp.getByLabel("Code de mise en service").fill(SETUP_CODE);
    await resp.getByRole("button", { name: "Créer le compte et entrer" }).click();
    await resp.waitForURL("**/responsable");
    await resp.getByRole("heading", { name: "Ouvrir une saison" }).waitFor();
    const me = await apiCall(resp, "GET", "/auth/me");
    check(
      me.status === 200 && me.body.user.login === ADMIN.login,
      "Session du responsable absente.",
    );
    const after = await (await fetch(`${BASE}/api/setup/status`)).json();
    check(after.needsSetup === false, "La mise en service devrait être close.");
    return `compte « ${ADMIN.login} » créé, session ouverte`;
  });

  await step("(a') le compte de démonstration n'ouvre aucune session sur le serveur", async () => {
    const probe = await browser.newContext();
    const page = await probe.newPage();
    const calls = [];
    page.on("request", (request) => {
      if (request.url().includes("/api/auth/login")) calls.push(request.url());
    });
    await page.goto(`${BASE}/?acces=responsable`);
    await page.getByLabel("Identifiant").fill("responsable");
    await page.locator('input[autocomplete="current-password"]').fill("5quilles-demo");
    await page.getByRole("button", { name: "Se connecter", exact: true }).click();
    await page.waitForURL("**/responsable");
    const me = await apiCall(page, "GET", "/auth/me");
    await probe.close();
    check(calls.length === 0, "L'identifiant de démonstration a été envoyé au serveur.");
    check(me.status === 401, `Une session serveur existe pour la démonstration (${me.status}).`);
    return "connexion locale, aucun appel à /api/auth/login, /api/auth/me = 401";
  });

  await step("(b) chargement de la démonstration sur le serveur", async () => {
    await resp.getByRole("button", { name: "Charger la démonstration" }).click();
    await resp.getByText(/Enregistré sur le serveur/).waitFor({ timeout: 30_000 });
    const list = await apiCall(resp, "GET", "/seasons");
    const season = list.body.seasons.find((s) => s.id === "2026-2027");
    check(season, "La saison 2026-2027 n'est pas sur le serveur.");
    const read = await apiCall(resp, "GET", "/seasons/2026-2027");
    const doc = read.body.doc;
    check(doc.stages.length === 5, "La saison du serveur n'a pas ses 5 étapes.");
    return `saison 2026-2027 en version ${season.version} : ${doc.clubs.length} clubs, ${doc.players.length} joueurs, ${Math.round(JSON.stringify(doc).length / 1024)} Ko`;
  });

  await step("(c) ouverture du TN 2 au DJ et lecture du code", async () => {
    await resp.locator(`a[href$="/responsable/tn/${STAGE}"]`).first().click();
    await resp.waitForURL(`**/responsable/tn/${STAGE}`);
    await resp.getByLabel("Nom et prénom").fill(DJ.name);
    await resp.locator('input[type="email"][placeholder="prenom.nom@exemple.fr"]').fill(DJ.email);
    await resp.getByRole("button", { name: /Ouvrir le TN au DJ/ }).click();
    const digits = resp.locator('[aria-label^="Code "]');
    await digits.waitFor({ timeout: 30_000 });
    code = (await digits.getAttribute("aria-label")).replace("Code ", "");
    check(/^\d{6}$/.test(code), `Code illisible : « ${code} »`);
    const list = await apiCall(resp, "GET", "/tournaments?seasonId=2026-2027");
    check(list.body.tournaments.length === 1, "Le tournoi n'a pas été créé sur le serveur.");
    tournamentId = list.body.tournaments[0].id;
    check(list.body.tournaments[0].djAccess === true, "L'accès du DJ n'est pas en service.");
    check(
      !JSON.stringify(list.body).includes(code),
      "Le code apparaît dans la liste des tournois.",
    );
    // Le code n'est affiché qu'une fois : après rechargement, le serveur ne le redonne pas.
    await resp.reload();
    await resp.getByText(/Il n'est affiché qu'une seule fois/).waitFor({ timeout: 30_000 });
    check(
      (await resp.locator('[aria-label^="Code "]').count()) === 0,
      "Le code est réaffiché après rechargement.",
    );
    await resp
      .getByText(/Enregistré sur le serveur|Synchronisé/)
      .first()
      .waitFor({ timeout: 30_000 });
    return `tournoi ${tournamentId}, code à 6 chiffres reçu du serveur, plus affiché après rechargement`;
  });

  await step("(d) connexion du DJ dans le second contexte", async () => {
    await dj.goto(`${BASE}/?acces=dj&email=${encodeURIComponent(DJ.email)}`);
    // Mauvais code : le message du serveur s'affiche tel quel.
    const wrong = code === "000000" ? "111111" : "000000";
    await dj.locator('input[autocomplete="one-time-code"]').fill(wrong);
    await dj.getByRole("button", { name: "Accéder à mon tournoi", exact: true }).click();
    await dj
      .getByRole("alert")
      .filter({ hasText: "Email ou code incorrect, ou accès expiré." })
      .waitFor();
    await dj.locator('input[autocomplete="one-time-code"]').fill(code);
    await dj.getByRole("button", { name: "Accéder à mon tournoi", exact: true }).click();
    await dj.waitForURL("**/tournoi/jeudi", { timeout: 30_000 });
    await dj.getByRole("heading", { name: /TN 2/ }).first().waitFor();
    await waitSync(dj, "Synchronisé");
    const me = await apiCall(dj, "GET", "/auth/me");
    check(
      me.body.user.role === "dj" && me.body.tournamentId === tournamentId,
      "Session du DJ inattendue.",
    );
    const forbidden = await apiCall(dj, "GET", "/seasons/2026-2027");
    check(forbidden.status === 403, "Le DJ lit la saison du responsable.");
    return `session limitée au tournoi ${tournamentId}`;
  });

  await step(
    "(e) le DJ saisit des scores, le responsable les voit arriver sans recharger",
    async () => {
      // Le responsable ouvre le cockpit du tournoi et n'y touche plus.
      await resp.getByRole("button", { name: "Voir le cockpit" }).click();
      await resp.waitForURL("**/tournoi/jeudi");
      let reloads = 0;
      resp.on("load", () => reloads++);
      // Le DJ tire les poules : le vendredi s'ouvre chez les deux.
      await dj.getByRole("button", { name: "Lancer le tirage" }).click();
      await dayButton(dj, "Vendredi").click();
      await dj.waitForURL("**/tournoi/vendredi");
      await dayButton(resp, "Vendredi").click({ timeout: 20_000 });
      await resp.waitForURL("**/tournoi/vendredi", { timeout: 20_000 });
      await pouleDone(resp, 1, 0).waitFor({ timeout: 20_000 });
      await openPoule(dj, 1);
      // Scores réels de la poule 1 du TN 2 de Ronchin (le week-end sera terminé avec les autres).
      await enterScore(dj, "P1-M1", 100, 90);
      await pouleDone(resp, 1, 1).waitFor({ timeout: 20_000 });
      await enterScore(dj, "P1-M2", 100, 83);
      await pouleDone(resp, 1, 2).waitFor({ timeout: 20_000 });
      await waitSync(dj, "Synchronisé");
      check(reloads === 0, "La page du responsable a été rechargée.");
      const journal = await apiCall(resp, "GET", `/tournaments/${tournamentId}/journal?after=0`);
      const scores = journal.body.events.filter((e) => e.type === "score.entered");
      if (process.env.E2E_DEBUG)
        console.log(scores.map((e) => JSON.stringify(e.payload)).join("\n"));
      return `tirage puis 2 scores vus chez le responsable sans rechargement (${scores.length} événements de score au journal du serveur)`;
    },
  );

  await step(
    "(f) DJ hors ligne : 3 scores, page fermée puis rouverte, retour en ligne",
    async () => {
      await djContext.setOffline(true);
      await enterScore(dj, "P1-M3", 63, 100);
      await enterScore(dj, "P1-M4", 66, 100);
      await enterScore(dj, "P1-M5", 100, 64);
      await waitSync(dj, "Hors ligne · 3 en attente");
      await closeDrawer(dj);
      await pouleDone(dj, 1, 5).waitFor();
      // Chez le responsable, rien n'a bougé.
      await resp.waitForTimeout(6000);
      check(
        await pouleDone(resp, 1, 2).isVisible(),
        "Le responsable voit déjà les scores saisis hors ligne.",
      );
      // Le DJ ferme l'onglet, puis le rouvre, toujours hors ligne.
      await dj.close();
      dj = await djContext.newPage();
      pages.dj = dj;
      dj.on("dialog", (dialog) => void dialog.accept());
      await dj.goto(`${BASE}/tournoi/vendredi`);
      await pouleDone(dj, 1, 5).waitFor({ timeout: 20_000 });
      await waitSync(dj, "Hors ligne · 3 en attente");
      // Retour du réseau : tout part, et arrive chez le responsable.
      await djContext.setOffline(false);
      await waitSync(dj, "Synchronisé", 30_000);
      await pouleDone(resp, 1, 5).waitFor({ timeout: 20_000 });
      return "page rouverte hors ligne avec ses 3 saisies en attente, puis 5 matchs sur 6 chez le responsable";
    },
  );

  await step("(g) annulation côté DJ répercutée, puis rétablie", async () => {
    // La touche Entrée enregistre parfois le même score deux fois de suite (comportement de la
    // saisie, antérieur au serveur) : on annule jusqu'à ce que le dernier match redevienne à jouer.
    let undone = 0;
    while (undone < 4 && !(await pouleDone(dj, 1, 4).isVisible())) {
      await dj
        .getByRole("button", { name: /^Annuler/ })
        .first()
        .click();
      const history = dj.getByRole("dialog", { name: "Historique des actions" });
      await history.getByRole("button", { name: "Confirmer l'annulation" }).click();
      await history.waitFor({ state: "detached" });
      undone++;
      await dj.waitForTimeout(400);
    }
    await pouleDone(dj, 1, 4).waitFor({ timeout: 10_000 });
    await pouleDone(resp, 1, 4).waitFor({ timeout: 20_000 });
    for (let i = 0; i < undone; i++) {
      await dj.getByRole("button", { name: "Rétablir" }).first().click();
      await dj.waitForTimeout(300);
    }
    await pouleDone(dj, 1, 5).waitFor({ timeout: 10_000 });
    await pouleDone(resp, 1, 5).waitFor({ timeout: 20_000 });
    await waitSync(dj, "Synchronisé");
    return "5 → 4 matchs chez le responsable après « Annuler », 5 de nouveau après « Rétablir »";
  });

  await step(
    "(g') conflit entre les deux appareils : saisies rejouées, puis mises de côté",
    async () => {
      const conflicts = [];
      dj.on("response", (response) => {
        if (response.status() === 409 && response.url().endsWith("/journal"))
          conflicts.push(response.url());
      });
      const scoresOn = async (matchId) => {
        const journal = await apiCall(resp, "GET", `/tournaments/${tournamentId}/journal?after=0`);
        return journal.body.events.filter(
          (e) =>
            e.type === "score.entered" && e.payload.matchId === matchId && e.payload.sb !== null,
        );
      };
      // 1. Le DJ, hors ligne, saisit le dernier match de la poule 1 ; pendant ce temps, le
      //    responsable saisit un match de la poule 2. Au retour : 409, puis rejeu réussi.
      await djContext.setOffline(true);
      await openPoule(dj, 1);
      await enterScore(dj, "P1-M6", 85, 100);
      await closeDrawer(dj);
      await waitSync(dj, "Hors ligne · 1 en attente");
      await openPoule(resp, 2);
      await enterScore(resp, "P2-M1", 100, 95);
      await closeDrawer(resp);
      await waitSync(resp, "Synchronisé");
      await djContext.setOffline(false);
      await pouleDone(resp, 1, 6).waitFor({ timeout: 30_000 });
      await pouleDone(dj, 2, 1).waitFor({ timeout: 30_000 });
      check(conflicts.length >= 1, "Aucun 409 : le conflit n'a pas eu lieu.");
      check((await scoresOn("P1-M6")).length >= 1, "La saisie du DJ n'est pas sur le serveur.");
      check((await scoresOn("P2-M1")).length >= 1, "La saisie du responsable a disparu.");
      check(
        (await syncBadge(dj).getAttribute("data-sync-parked")) === "0",
        "Des saisies ont été mises de côté à tort.",
      );
      const rebased = conflicts.length;
      // 2. Le même match saisi des deux côtés : la version du serveur est gardée, la saisie du DJ
      //    est mise de côté, consultable, et ne disparaît que s'il l'écarte.
      await djContext.setOffline(true);
      await openPoule(dj, 2);
      await enterScore(dj, "P2-M2", 80, 100);
      await closeDrawer(dj);
      await waitSync(dj, "Hors ligne · 1 en attente");
      await openPoule(resp, 2);
      await enterScore(resp, "P2-M2", 80, 100);
      await closeDrawer(resp);
      await waitSync(resp, "Synchronisé");
      const before = (await scoresOn("P2-M2")).length;
      await djContext.setOffline(false);
      await waitSync(dj, "Saisies non envoyées", 30_000);
      const panel = dj.getByRole("dialog", { name: "Synchronisation avec le serveur" });
      await panel.getByText("Un même match a été saisi sur un autre appareil.").first().waitFor();
      check(
        (await scoresOn("P2-M2")).length === before,
        "La saisie mise de côté a été envoyée au serveur.",
      );
      await panel.getByRole("button", { name: "Écarter" }).click();
      await dj
        .getByRole("alertdialog")
        .getByRole("button", { name: "Écarter définitivement" })
        .click();
      await dj.keyboard.press("Escape");
      await waitSync(dj, "Synchronisé");
      await pouleDone(dj, 2, 2).waitFor({ timeout: 20_000 });
      return `${rebased} conflit(s) 409 résolu(s) par rejeu (les deux saisies sont sur le serveur), puis saisie du même match mise de côté et écartée par le DJ`;
    },
  );

  await step(
    "(h) clôture par le DJ, écriture refusée, réouverture par le responsable",
    async () => {
      // Le responsable joue le reste du week-end avec les scores réels (bouton de la démonstration).
      await resp.goto(`${BASE}/responsable/tn/${STAGE}`);
      // « Voir le cockpit » n'apparaît qu'une fois le tournoi de l'étape repris par le cockpit.
      await resp.getByRole("button", { name: "Voir le cockpit" }).waitFor({ timeout: 30_000 });
      await resp
        .getByRole("button", { name: "Jouer le week-end avec les scores réels" })
        .click({ timeout: 30_000 });
      if (process.env.E2E_DEBUG) {
        await resp.waitForTimeout(800);
        console.log("message :", await resp.locator(".bg-ink.shadow-raised").allTextContents());
      }
      await resp.getByText("Tournoi terminé").waitFor({ timeout: 30_000 });
      // Le DJ voit le dimanche s'ouvrir sans recharger, et clôture.
      await dayButton(dj, "Dimanche").click({ timeout: 30_000 });
      await dj.waitForURL("**/tournoi/dimanche");
      await waitSync(dj, "Synchronisé");
      await dj.getByRole("button", { name: "Clôturer le tournoi" }).first().click();
      await dj
        .getByRole("alertdialog")
        .getByRole("button", { name: "Clôturer le tournoi" })
        .click();
      await dj
        .getByText(/Tournoi clôturé/)
        .first()
        .waitFor({ timeout: 20_000 });
      await waitSync(dj, "Synchronisé");
      let head = (await apiCall(dj, "GET", `/tournaments/${tournamentId}`)).body.tournament;
      check(
        head.closureStatus === "closed",
        `Le serveur ne connaît pas la clôture (${head.closureStatus}).`,
      );
      // Écriture refusée au DJ comme au responsable tant que le tournoi n'est pas rouvert.
      const event = {
        type: "score.entered",
        at: new Date().toISOString(),
        payload: { phase: "PREQ", matchId: "P1-M1", sa: 100, sb: 1 },
      };
      const byDj = await apiCall(dj, "POST", `/tournaments/${tournamentId}/journal`, {
        baseSeq: head.headSeq,
        events: [event],
      });
      check(
        byDj.status === 403 && byDj.body.error.code === "tournament_closed",
        `Écriture du DJ acceptée (${byDj.status}).`,
      );
      const byResp = await apiCall(resp, "POST", `/tournaments/${tournamentId}/journal`, {
        baseSeq: head.headSeq,
        events: [event],
      });
      check(
        byResp.status === 403,
        `Écriture du responsable acceptée sans réouverture (${byResp.status}).`,
      );
      // Le responsable rouvre depuis le cockpit.
      await resp.getByRole("button", { name: "Voir le cockpit" }).click();
      await resp
        .getByRole("button", { name: "Rouvrir le tournoi" })
        .first()
        .click({ timeout: 20_000 });
      await resp
        .getByRole("alertdialog")
        .getByRole("button", { name: "Rouvrir le tournoi" })
        .click();
      await resp
        .getByText(/Tournoi rouvert pour correction/)
        .first()
        .waitFor({ timeout: 20_000 });
      await waitSync(resp, "Synchronisé");
      head = (await apiCall(resp, "GET", `/tournaments/${tournamentId}`)).body.tournament;
      check(
        head.closureStatus === "reopened",
        `Réouverture inconnue du serveur (${head.closureStatus}).`,
      );
      // Le DJ l'apprend sans recharger, et reste en consultation.
      await dj
        .getByText(/rouvert par le responsable/)
        .first()
        .waitFor({ timeout: 20_000 });
      const again = await apiCall(dj, "POST", `/tournaments/${tournamentId}/journal`, {
        baseSeq: head.headSeq,
        events: [event],
      });
      check(again.status === 403, `Le DJ écrit pendant la réouverture (${again.status}).`);
      const fix = await apiCall(resp, "POST", `/tournaments/${tournamentId}/journal`, {
        baseSeq: head.headSeq,
        baseRev: head.rev,
        events: [event],
      });
      check(
        fix.status === 200,
        `Le responsable ne peut pas corriger après réouverture (${fix.status}).`,
      );
      return "clôture connue du serveur, 403 pour le DJ et le responsable, réouverture par le responsable, DJ toujours en consultation";
    },
  );

  await browser.close();
}

let failure = null;
try {
  await main();
} catch (error) {
  failure = error;
  console.log(`  ÉCHEC  ${current || "démarrage"}\n         ${String(error?.message ?? error)}`);
} finally {
  stopServer();
}

const failed = results.filter((r) => !r.ok);
console.log(
  `\n${results.length - failed.length} étape(s) réussie(s) sur ${results.length}${failure ? " — parcours interrompu" : ""}.`,
);
process.exit(failed.length > 0 || failure ? 1 : 0);
