/**
 * Parcours de bout en bout des lots 2 et 3 : le site construit, servi par `wrangler dev` (Worker
 * + base D1 locale), piloté par Playwright avec plusieurs contextes de navigateur — le
 * responsable national, le directeur de jeu (DJ), puis un second responsable — comme autant
 * d'appareils différents.
 *
 *   (a) première mise en service du responsable (administrateur) ;
 *   (b) chargement de la saison d'essai (rejouer le TN 2 de Ronchin) sur le serveur ;
 *   (c) ouverture du TN 2 au DJ et lecture du code ;
 *   (d) connexion du DJ dans le second contexte ;
 *   (e) le DJ saisit des scores, le responsable les voit arriver sans recharger ;
 *   (f) le DJ passe hors ligne, saisit 3 scores, ferme et rouvre la page, revient en ligne :
 *       les 3 scores arrivent chez le responsable ;
 *   (g) annulation côté DJ répercutée (puis rétablie) ;
 *   (g') conflit réel entre les deux appareils (409 du serveur) : saisies rejouées par-dessus
 *       celles de l'autre, puis même match saisi des deux côtés et saisie mise de côté ;
 *   (h) clôture par le DJ, écriture refusée, réouverture par le responsable ;
 *   (i) saison d'essai : bandeau permanent, rien de publié (ranking.json, tn.json) ; sauvegarde
 *       téléchargée avec le journal complet du tournoi ;
 *   (j) saison d'essai supprimée, saison réelle 2026-2027 démarrée et publiée ;
 *   (k) invitation d'un second responsable, acceptée dans un autre contexte : même saison réelle ;
 *   (l) l'un modifie, l'autre reçoit le bandeau de conflit avec le nom de l'auteur ;
 *   (m) désactivation du second compte : sa session tombe, sa connexion est refusée ;
 *   (n) réinitialisation de son mot de passe par lien ;
 *   (o) sauvegarde téléchargée depuis Paramètres (saison réelle, aucun secret).
 *
 * Le parcours principal tourne sur l'environnement de test (ENVIRONMENT=staging), qui propose
 * les essais ; il est précédé de (p), sur un second serveur en production : ni essai ni lien
 * « Démonstration », saison d'essai signalée puis remplacée par la saison réelle.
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

async function healthy(base = BASE) {
  try {
    const response = await fetch(`${base}/api/health`);
    return response.ok && (await response.json()).status === "ok";
  } catch {
    return false;
  }
}

/** Serveurs lancés par le parcours (arrêtés et effacés à la fin). */
const launched = [];

/**
 * Lance `wrangler dev` sur une base D1 neuve. `environment` : valeur de `ENVIRONMENT` (le
 * parcours principal joue les essais, donc sur l'environnement de test ; une première vérification
 * tourne en production, où les essais ne sont pas proposés).
 */
async function launchServer(port, environment) {
  const dir = mkdtempSync(join(tmpdir(), "pilot5q-e2e-"));
  const migrate = spawnSync(
    WRANGLER,
    ["d1", "migrations", "apply", "DB", "--local", "--persist-to", dir],
    { cwd: API_DIR, encoding: "utf8", env: { ...process.env, CI: "1" } },
  );
  if (migrate.status !== 0)
    throw new Error(`Migrations refusées :\n${migrate.stdout}${migrate.stderr}`);
  const proc = spawn(
    WRANGLER,
    [
      "dev",
      "--port",
      String(port),
      "--persist-to",
      dir,
      "--var",
      `SETUP_CODE:${SETUP_CODE}`,
      "--var",
      `ENVIRONMENT:${environment}`,
      // Sans cela, wrangler dev présente au Worker l'adresse de la route de production
      // (pilot5q.com) : les liens d'invitation, qui reprennent l'origine de la requête, la
      // porteraient. En production, l'origine est celle du site appelé.
      "--local-upstream",
      `localhost:${port}`,
    ],
    { cwd: API_DIR, stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, CI: "1" } },
  );
  launched.push({ proc, dir });
  let log = "";
  proc.stdout.on("data", (d) => (log += d));
  proc.stderr.on("data", (d) => (log += d));
  const base = `http://localhost:${port}`;
  for (let i = 0; i < 120; i++) {
    if (await healthy(base)) return { base, proc };
    if (proc.exitCode !== null) break;
    await new Promise((r) => setTimeout(r, 500));
  }
  throw new Error(`wrangler dev n'a pas démarré :\n${log.slice(-2000)}`);
}

function stopServer(proc) {
  if (proc && proc.exitCode === null) proc.kill("SIGTERM");
}

function stopAll() {
  for (const { proc, dir } of launched) {
    stopServer(proc);
    rmSync(dir, { recursive: true, force: true });
  }
}

async function startServer() {
  if (EXTERNAL) {
    if (!(await healthy())) throw new Error(`Aucun serveur ne répond sur ${BASE}`);
    return;
  }
  await launchServer(PORT, "staging");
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

/**
 * Site officiel (ENVIRONMENT=production) : ni saison d'essai, ni lien « Démonstration », ni
 * compte de démonstration affiché ; une saison d'essai déjà présente est signalée et se supprime
 * (avec confirmation) pour démarrer la saison réelle, où TN 1 et TN 2 sont joués et le TN 3
 * vient ensuite.
 */
async function productionProbe(browser) {
  await step(
    "(p) site officiel : pas d'essai, saison d'essai signalée puis remplacée par la saison réelle",
    async () => {
      const { base, proc } = await launchServer(PORT + 1, "production");
      const context = await browser.newContext({ viewport: { width: 1680, height: 1000 } });
      const page = await context.newPage();
      pages.officiel = page;
      page.on("dialog", (dialog) => void dialog.accept());
      try {
        const health = await (await fetch(`${base}/api/health`)).json();
        check(health.environment === "production", `Environnement : ${health.environment}.`);
        await page.goto(`${base}/?acces=responsable`);
        await page
          .getByRole("heading", { name: "Créer le compte du responsable national" })
          .waitFor({ timeout: 30_000 });
        check(
          (await page.getByRole("button", { name: "Démonstration" }).count()) === 0,
          "Lien « Démonstration » sur le site officiel.",
        );
        check(
          (await page.locator("[data-environment]").count()) === 0,
          "Ruban d'environnement de test sur le site officiel.",
        );
        await page.getByLabel("Code de mise en service").fill(SETUP_CODE);
        await page.getByLabel("Identifiant").fill("officiel.e2e");
        await page.getByLabel("Nom affiché").fill("Responsable officiel");
        await page.getByLabel("Mot de passe (12 caractères au moins)").fill(ADMIN.password);
        await page.getByLabel("Mot de passe, une seconde fois").fill(ADMIN.password);
        await page.getByRole("button", { name: "Créer le compte et entrer" }).click();
        await page
          .getByRole("heading", { name: "Démarrer la saison 2026-2027 (état réel après le TN 2)" })
          .waitFor({ timeout: 30_000 });
        check(
          (await page.getByRole("button", { name: "Charger la saison d'essai" }).count()) === 0,
          "Saison d'essai proposée sur le site officiel.",
        );
        // Une saison d'essai déjà enregistrée (par exemple avant cette version) : signalée.
        const put = await apiCall(page, "PUT", "/seasons/2026-2027", {
          version: 0,
          doc: {
            id: "2026-2027",
            kind: "test",
            settings: {},
            clubs: [],
            stages: [],
            players: [],
            ranking: [],
            registrations: {},
            closures: {},
            juniors: [],
            updatedAt: new Date().toISOString(),
          },
        });
        check(put.status === 200, `Saison d'essai non enregistrée (${put.status}).`);
        await page.goto(`${base}/responsable`);
        await page
          .getByRole("heading", {
            name: "La saison 2026-2027 enregistrée ici est une saison d'essai",
          })
          .waitFor({ timeout: 30_000 });
        await page.getByRole("button", { name: "Supprimer la saison d'essai" }).click();
        await page.getByRole("button", { name: "Démarrer la saison 2026-2027" }).click({
          timeout: 30_000,
        });
        await page.getByText(/Enregistré sur le serveur/).waitFor({ timeout: 30_000 });
        await page.goto(`${base}/responsable/tn/tn2-2026-2027`);
        await page.getByText("Tournoi joué hors Pilot5Q.").waitFor({ timeout: 20_000 });
        // Le TN 3 de Laxou est le prochain tournoi : à préparer, sans rejeu du week-end.
        await page.goto(`${base}/responsable/tn/tn3-2026-2027`);
        await page.getByRole("heading", { name: "TN 3 · Laxou" }).waitFor({ timeout: 20_000 });
        check(
          (await page.getByText("Tournoi joué hors Pilot5Q.").count()) === 0,
          "Le TN 3 est marqué joué.",
        );
        check(
          (await page
            .getByRole("button", { name: "Jouer le week-end avec les scores réels" })
            .count()) === 0,
          "Rejeu du week-end proposé sur le site officiel.",
        );
        const ranking = await (await fetch(`${base}/api/public/ranking.json`)).json();
        check(ranking.joueurs?.length === 129, "Classement officiel non publié.");
        return "environnement production : ni lien ni compte de démonstration, pas de saison d'essai proposée ; saison d'essai signalée, supprimée après confirmation, saison réelle démarrée (TN 2 joué hors Pilot5Q, TN 3 Laxou à venir, 129 classés publiés)";
      } finally {
        await context.close();
        stopServer(proc);
      }
    },
  );
}

/* ---------- Parcours ---------- */

async function main() {
  console.log(`Parcours de bout en bout du lot 2 sur ${BASE}`);
  await startServer();
  const browser = await chromium.launch(process.env.E2E_HEADED ? { headless: false } : undefined);
  if (!EXTERNAL) await productionProbe(browser);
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

  await step("(b) chargement de la saison d'essai sur le serveur", async () => {
    await resp.getByRole("button", { name: "Charger la saison d'essai" }).click();
    await resp.getByText(/Enregistré sur le serveur/).waitFor({ timeout: 30_000 });
    const list = await apiCall(resp, "GET", "/seasons");
    const season = list.body.seasons.find((s) => s.id === "2026-2027");
    check(season, "La saison 2026-2027 n'est pas sur le serveur.");
    const read = await apiCall(resp, "GET", "/seasons/2026-2027");
    const doc = read.body.doc;
    check(doc.stages.length === 5, "La saison du serveur n'a pas ses 5 étapes.");
    check(doc.kind === "test", "La saison d'essai ne porte pas son marqueur.");
    return `saison d'essai 2026-2027 en version ${season.version} : ${doc.clubs.length} clubs, ${doc.players.length} joueurs, ${Math.round(JSON.stringify(doc).length / 1024)} Ko`;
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
    // Correction du lot 3 : un score saisi au clavier (Entrée) est UN événement, et une seule
    // annulation suffit à rendre le dernier match à jouer.
    const undone = 1;
    await dj
      .getByRole("button", { name: /^Annuler/ })
      .first()
      .click();
    const history = dj.getByRole("dialog", { name: "Historique des actions" });
    await history.getByRole("button", { name: "Confirmer l'annulation" }).click();
    await history.waitFor({ state: "detached" });
    await pouleDone(dj, 1, 4).waitFor({ timeout: 10_000 });
    await pouleDone(resp, 1, 4).waitFor({ timeout: 20_000 });
    for (let i = 0; i < undone; i++) {
      await dj.getByRole("button", { name: "Rétablir" }).first().click();
      await dj.waitForTimeout(300);
    }
    await pouleDone(dj, 1, 5).waitFor({ timeout: 10_000 });
    await pouleDone(resp, 1, 5).waitFor({ timeout: 20_000 });
    await waitSync(dj, "Synchronisé");
    const journal = await apiCall(resp, "GET", `/tournaments/${tournamentId}/journal?after=0`);
    const p1 = journal.body.events.filter(
      (e) => e.type === "score.entered" && e.payload.matchId.startsWith("P1-"),
    );
    check(
      p1.length === 5 && p1.every((e) => e.payload.sa !== null && e.payload.sb !== null),
      `Poule 1 : ${p1.length} événements de score au lieu de 5 (doublon ou score partiel).`,
    );
    return "une seule annulation : 5 → 4 matchs chez le responsable, 5 de nouveau après « Rétablir » ; 5 événements de score pour 5 matchs, sans doublon";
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

  /* ---------- Lot 3 : comptes, saison réelle, sauvegarde ---------- */

  const SECOND = {
    login: "thierry.e2e",
    name: "Thierry E2E",
    password: "mot de passe de Thierry e2e",
    reset: "nouveau mot de passe de Thierry e2e",
  };
  const secondContext = await browser.newContext({ viewport: { width: 1680, height: 1000 } });
  const second = await secondContext.newPage();
  second.on("dialog", (dialog) => void dialog.accept());
  pages.second = second;
  const publicJson = async (path) => {
    const response = await fetch(`${BASE}/api/public${path}`);
    return { status: response.status, body: await response.json().catch(() => null) };
  };
  /** Sauvegarde téléchargée par le bouton de Paramètres, relue depuis le fichier. */
  const downloadBackup = async () => {
    await resp.goto(`${BASE}/responsable/parametres`);
    const [download] = await Promise.all([
      resp.waitForEvent("download", { timeout: 30_000 }),
      resp.getByRole("button", { name: "Télécharger une sauvegarde" }).click(),
    ]);
    const { readFileSync } = await import("node:fs");
    const text = readFileSync(await download.path(), "utf8");
    return { name: download.suggestedFilename(), text, body: JSON.parse(text) };
  };

  await step(
    "(i) saison d'essai : bandeau, rien de publié, sauvegarde avec le journal",
    async () => {
      await resp.goto(`${BASE}/responsable`);
      await resp.getByText("Saison d'essai : rien n'est publié.").waitFor({ timeout: 20_000 });
      const ranking = await publicJson("/ranking.json");
      check(ranking.status === 404, `ranking.json publie la saison d'essai (${ranking.status}).`);
      const tn = await publicJson(`/tournaments/${tournamentId}/tn.json`);
      check(tn.status === 404, `tn.json publie un tournoi de la saison d'essai (${tn.status}).`);
      const backup = await downloadBackup();
      const saved = backup.body.tournaments.find((t) => t.id === tournamentId);
      check(saved, "Le tournoi n'est pas dans la sauvegarde.");
      check(
        saved.events.length === saved.headSeq,
        `Journal incomplet dans la sauvegarde (${saved.events.length} sur ${saved.headSeq}).`,
      );
      for (const word of ["password", "hash", "salt", "token"])
        check(!backup.text.includes(word), `La sauvegarde contient « ${word} ».`);
      return `bandeau affiché, ranking.json et tn.json en 404 ; ${backup.name} : ${saved.events.length} événements du TN 2, ${Math.round(backup.text.length / 1024)} Ko, aucun secret`;
    },
  );

  await step(
    "(j) saison d'essai supprimée, saison réelle 2026-2027 démarrée et publiée",
    async () => {
      await resp.goto(`${BASE}/responsable/parametres`);
      await resp.getByRole("button", { name: "Supprimer la saison" }).click();
      await resp.waitForURL("**/responsable");
      await resp
        .getByRole("heading", { name: "Démarrer la saison 2026-2027 (état réel après le TN 2)" })
        .waitFor({ timeout: 20_000 });
      await resp.getByRole("button", { name: "Démarrer la saison 2026-2027" }).click();
      await resp.getByText(/Enregistré sur le serveur/).waitFor({ timeout: 30_000 });
      check(
        (await resp.locator("[data-test-season]").count()) === 0,
        "Bandeau de saison d'essai sur la saison réelle.",
      );
      const read = await apiCall(resp, "GET", "/seasons/2026-2027");
      const doc = read.body.doc;
      check(!doc.kind, "La saison réelle porte un marqueur d'essai.");
      check(
        doc.stages
          .filter((s) => s.playedOutside)
          .map((s) => s.number)
          .join() === "1,2",
        "TN 1 et TN 2 ne sont pas marqués joués hors Pilot5Q.",
      );
      const ranking = await publicJson("/ranking.json");
      check(
        ranking.status === 200,
        `ranking.json ne publie pas la saison réelle (${ranking.status}).`,
      );
      check(
        ranking.body.joueurs.length === 129 && ranking.body.type === "TN2",
        `Classement publié inattendu (${ranking.body.joueurs.length} joueurs, ${ranking.body.type}).`,
      );
      await resp.goto(`${BASE}/responsable/tn/tn2-2026-2027`);
      await resp.getByText("Tournoi joué hors Pilot5Q.").waitFor({ timeout: 20_000 });
      return `saison réelle en version ${read.body.version} (${doc.players.length} joueurs, ${doc.clubs.length} clubs) ; ranking.json : 129 joueurs « ${ranking.body.ranking} » ; TN 2 « joué hors Pilot5Q »`;
    },
  );

  let secondId = "";
  await step(
    "(k) invitation d'un second responsable, acceptée dans un autre contexte",
    async () => {
      await resp.goto(`${BASE}/responsable/parametres`);
      await resp.getByLabel("Nom de la personne").fill(SECOND.name);
      await resp.getByRole("button", { name: "Inviter un responsable" }).click();
      const field = resp.getByLabel("Lien à transmettre");
      await field.waitFor({ timeout: 20_000 });
      const link = await field.inputValue();
      check(
        link.startsWith(`${BASE}/invitation/`),
        `Lien d'invitation inattendu : ${link.slice(0, 40)}…`,
      );
      await resp
        .getByText("Lien valable 7 jours, à usage unique : envoyez-le vous-même à la personne.")
        .first()
        .waitFor();
      // Un lien inventé : page claire, pas de formulaire.
      await second.goto(`${BASE}/invitation/ce-lien-n-existe-pas`);
      await second.getByRole("heading", { name: "Lien inconnu" }).waitFor({ timeout: 20_000 });
      await second.goto(link);
      await second
        .getByRole("heading", { name: "Créer votre compte de responsable" })
        .waitFor({ timeout: 20_000 });
      await second.getByLabel("Identifiant").fill(SECOND.login);
      await second.getByLabel("Mot de passe (12 caractères au moins)").fill(SECOND.password);
      await second.getByLabel("Mot de passe, une seconde fois").fill(SECOND.password);
      await second.getByRole("button", { name: /Créer mon compte/ }).click();
      await second.waitForURL("**/responsable", { timeout: 20_000 });
      await second.getByRole("heading", { name: "Tableau de bord de la saison" }).waitFor({
        timeout: 30_000,
      });
      const me = await apiCall(second, "GET", "/auth/me");
      check(
        me.status === 200 && me.body.user.login === SECOND.login && me.body.user.admin === false,
        "Session du second responsable absente, ou administrateur à tort.",
      );
      secondId = me.body.user.id;
      const seen = await apiCall(second, "GET", "/seasons/2026-2027");
      const mine = await apiCall(resp, "GET", "/seasons/2026-2027");
      check(
        seen.body.version === mine.body.version,
        "Les deux responsables ne voient pas la même version.",
      );
      check(!seen.body.doc.kind, "Le second responsable ne voit pas la saison réelle.");
      // Le lien a servi.
      const again = await (
        await fetch(`${BASE}/api/invitations/${link.split("/invitation/")[1]}`)
      ).json();
      check(again.error?.code === "invitation_used", "Le lien d'invitation sert encore.");
      return `compte « ${SECOND.login} » créé par le lien, non administrateur ; même saison (version ${seen.body.version}) chez les deux ; lien inventé et lien déjà servi refusés`;
    },
  );

  await step(
    "(l) l'un modifie, l'autre reçoit le bandeau de conflit avec le nom de l'auteur",
    async () => {
      await resp.goto(`${BASE}/responsable/parametres`);
      await second.goto(`${BASE}/responsable/parametres`);
      const fee = second.getByLabel(/Droit d'inscription/);
      await fee.waitFor({ timeout: 20_000 });
      await fee.fill("25");
      await second.getByText(/Enregistré sur le serveur/).waitFor({ timeout: 30_000 });
      // Le premier responsable, sans recharger, modifie une autre valeur de la même saison.
      await resp.getByLabel(/Dotation FFB/).fill("11");
      const banner = resp.getByText(`La saison a été modifiée par ${SECOND.name}.`);
      await banner.waitFor({ timeout: 30_000 });
      const read = await apiCall(resp, "GET", "/seasons/2026-2027");
      check(
        read.body.doc.settings.inscriptionFee === 25,
        "La modification du second a été écrasée.",
      );
      check(read.body.updatedByName === SECOND.name, "Le serveur ne nomme pas l'auteur.");
      return `bandeau « La saison a été modifiée par ${SECOND.name}. » ; la modification du second est gardée sur le serveur`;
    },
  );

  await step("(m) désactivation du second compte : sa session tombe", async () => {
    await resp.goto(`${BASE}/responsable/parametres`);
    const row = resp.locator(`[data-account="${SECOND.login}"]`);
    await row.getByRole("button", { name: "Désactiver" }).click();
    await row.getByText("désactivé", { exact: true }).waitFor({ timeout: 20_000 });
    const me = await apiCall(second, "GET", "/auth/me");
    check(me.status === 401, `La session du compte désactivé vaut encore (${me.status}).`);
    await second.reload();
    await second.waitForURL((url) => !url.pathname.startsWith("/responsable/parametres"), {
      timeout: 20_000,
    });
    const login = await apiCall(second, "POST", "/auth/login", {
      login: SECOND.login,
      password: SECOND.password,
    });
    check(
      login.status === 403 && login.body.error.code === "account_disabled",
      `Connexion du compte désactivé : ${login.status}.`,
    );
    return `session refusée (401), page quittée (${new URL(second.url()).pathname}), connexion refusée (403 account_disabled)`;
  });

  await step("(n) réinitialisation du mot de passe par lien", async () => {
    const row = resp.locator(`[data-account="${SECOND.login}"]`);
    await row.getByRole("button", { name: "Réactiver" }).click();
    await row.getByRole("button", { name: "Lien de réinitialisation" }).click();
    const field = resp.getByLabel("Lien à transmettre");
    await resp.getByText(`Réinitialisation du mot de passe de ${SECOND.name}`).waitFor({
      timeout: 20_000,
    });
    const link = await field.inputValue();
    await second.goto(link);
    await second
      .getByRole("heading", { name: "Choisir un nouveau mot de passe" })
      .waitFor({ timeout: 20_000 });
    await second.getByLabel("Mot de passe (12 caractères au moins)").fill(SECOND.reset);
    await second.getByLabel("Mot de passe, une seconde fois").fill(SECOND.reset);
    await second.getByRole("button", { name: /Enregistrer et entrer/ }).click();
    await second.waitForURL("**/responsable", { timeout: 20_000 });
    const me = await apiCall(second, "GET", "/auth/me");
    check(
      me.status === 200 && me.body.user.id === secondId,
      "Session absente après réinitialisation.",
    );
    const old = await apiCall(second, "POST", "/auth/login", {
      login: SECOND.login,
      password: SECOND.password,
    });
    check(old.status === 401, `L'ancien mot de passe vaut encore (${old.status}).`);
    const fresh = await apiCall(second, "POST", "/auth/login", {
      login: SECOND.login,
      password: SECOND.reset,
    });
    check(fresh.status === 200, `Le nouveau mot de passe est refusé (${fresh.status}).`);
    await second.goto(link);
    await second.getByRole("heading", { name: "Lien déjà utilisé" }).waitFor({ timeout: 20_000 });
    return "compte réactivé, lien de réinitialisation suivi : nouveau mot de passe accepté, ancien refusé, lien déjà servi refusé";
  });

  await step("(o) sauvegarde téléchargée depuis Paramètres", async () => {
    const backup = await downloadBackup();
    const season = backup.body.seasons.find((s) => s.id === "2026-2027");
    check(season && !season.doc.kind, "La saison réelle n'est pas dans la sauvegarde.");
    check(season.doc.settings.inscriptionFee === 25, "La sauvegarde n'a pas la dernière version.");
    const logins = backup.body.accounts.map((a) => a.login).sort();
    check(
      logins.join() === [ADMIN.login, SECOND.login].sort().join(),
      `Comptes de la sauvegarde : ${logins.join(", ")}.`,
    );
    for (const word of ["password", "hash", "salt", "token"])
      check(!backup.text.includes(word), `La sauvegarde contient « ${word} ».`);
    check(!backup.text.includes(SECOND.reset), "La sauvegarde contient un mot de passe.");
    return `${backup.name} : saison réelle version ${season.version}, ${backup.body.accounts.length} comptes sans secret, ${backup.body.tournaments.length} tournoi(s)`;
  });

  await secondContext.close();
  await browser.close();
}

let failure = null;
try {
  await main();
} catch (error) {
  failure = error;
  console.log(`  ÉCHEC  ${current || "démarrage"}\n         ${String(error?.message ?? error)}`);
} finally {
  stopAll();
}

const failed = results.filter((r) => !r.ok);
console.log(
  `\n${results.length - failed.length} étape(s) réussie(s) sur ${results.length}${failure ? " — parcours interrompu" : ""}.`,
);
process.exit(failed.length > 0 || failure ? 1 : 0);
