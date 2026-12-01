#!/usr/bin/env node
/**
 * Amorçage : crée (ou réinitialise) le compte d'un responsable national dans la base D1.
 *
 *   pnpm --filter @pilot5q/api seed:admin --login <identifiant> [--name "<nom affiché>"]
 *
 * Par défaut, le compte est écrit dans la base LOCALE (celle de `wrangler dev`). Options :
 *   --remote       écrit dans la base de production (jeton d'API requis, voir docs/SERVEUR.md)
 *   --print        n'écrit rien : affiche le SQL, à coller dans la console D1 de Cloudflare
 *   --generate     tire un mot de passe au hasard et l'affiche une fois (sinon il est demandé)
 *   --iterations N itérations PBKDF2 (par défaut : `PBKDF2_ITERATIONS` de wrangler.jsonc)
 *   --check        vérifie seulement que le script fonctionne (utilisé par `pnpm test`)
 *
 * Aucun mot de passe par défaut n'existe : il est saisi au clavier (sans écho), lu dans la
 * variable d'environnement PILOT5Q_ADMIN_PASSWORD, ou tiré au hasard. Il est haché ici, avec le
 * même code que le serveur (`src/crypto.ts`) : seuls le hachage et le sel partent vers la base.
 */
import { spawnSync } from "node:child_process";
import { randomInt, randomUUID } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";

// Node (22.18 ou plus récent) lit ce fichier TypeScript directement, sans compilation.
const { hashSecret, verifySecret, MAX_PBKDF2_ITERATIONS, DEFAULT_PBKDF2_ITERATIONS } =
  await import("../src/crypto.ts");

const apiDir = fileURLToPath(new URL("..", import.meta.url));
const MIN_PASSWORD_LENGTH = 12;
/** Alphabet sans caractères ambigus (ni 0/O, ni 1/I/L). */
const ALPHABET = "ABCDEFGHJKMNPQRSTUVWXYZ23456789";

function fail(message) {
  console.error(`Erreur : ${message}`);
  process.exit(1);
}

function parseArgs(argv) {
  const options = { remote: false, print: false, generate: false, check: false };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--remote" || arg === "--print" || arg === "--generate" || arg === "--check")
      options[arg.slice(2)] = true;
    else if (arg === "--login" || arg === "--name" || arg === "--iterations")
      options[arg.slice(2)] = argv[++i];
    else if (arg !== "--") fail(`option inconnue « ${arg} ».`);
  }
  return options;
}

/** Mot de passe aléatoire : 5 groupes de 5 caractères, soit environ 120 bits. */
function generatePassword() {
  const groups = [];
  for (let g = 0; g < 5; g++) {
    let group = "";
    for (let i = 0; i < 5; i++) group += ALPHABET[randomInt(ALPHABET.length)];
    groups.push(group);
  }
  return groups.join("-");
}

/** Demande un texte au clavier sans l'afficher. */
function askHidden(question) {
  return new Promise((resolve) => {
    const rl = createInterface({ input: process.stdin, output: process.stdout, terminal: true });
    rl.question(question, (answer) => {
      rl.close();
      process.stdout.write("\n");
      resolve(answer);
    });
    // Après l'affichage de la question, plus rien de ce qui est tapé n'est renvoyé à l'écran.
    rl._writeToOutput = () => {};
  });
}

async function readPassword(options) {
  const fromEnv = process.env.PILOT5Q_ADMIN_PASSWORD;
  if (fromEnv) return { password: fromEnv, generated: false };
  if (options.generate || !process.stdin.isTTY)
    return { password: generatePassword(), generated: true };
  const first = await askHidden(
    `Mot de passe (${MIN_PASSWORD_LENGTH} caractères au moins ; vide pour en tirer un au hasard) : `,
  );
  if (first === "") return { password: generatePassword(), generated: true };
  const second = await askHidden("Confirmation : ");
  if (first !== second) fail("les deux saisies diffèrent.");
  return { password: first, generated: false };
}

function configuredIterations(option) {
  if (option !== undefined) {
    const n = Number(option);
    if (!Number.isInteger(n) || n < 1000 || n > MAX_PBKDF2_ITERATIONS)
      fail(`--iterations doit être un entier entre 1000 et ${MAX_PBKDF2_ITERATIONS}.`);
    return n;
  }
  const config = readFileSync(join(apiDir, "wrangler.jsonc"), "utf8");
  const found = /"PBKDF2_ITERATIONS":\s*"(\d+)"/.exec(config);
  return Math.min(found ? Number(found[1]) : DEFAULT_PBKDF2_ITERATIONS, MAX_PBKDF2_ITERATIONS);
}

const quote = (text) => `'${String(text).replaceAll("'", "''")}'`;

/**
 * SQL d'amorçage : crée le compte ou remplace son mot de passe, et ferme ses sessions. Le compte
 * écrit par le script est administrateur et actif : c'est aussi la voie de secours si plus aucun
 * administrateur ne peut se connecter.
 */
function seedSql({ login, name, secret, now }) {
  return [
    `INSERT INTO users (id, role, login, display_name, password_hash, password_salt, password_iterations, created_at, updated_at, is_admin)`,
    `VALUES (${quote(randomUUID())}, 'responsable', ${quote(login)}, ${quote(name)}, ${quote(secret.hash)}, ${quote(secret.salt)}, ${secret.iterations}, ${quote(now)}, ${quote(now)}, 1)`,
    `ON CONFLICT (role, login) DO UPDATE SET display_name = excluded.display_name, password_hash = excluded.password_hash, password_salt = excluded.password_salt, password_iterations = excluded.password_iterations, updated_at = excluded.updated_at, is_admin = 1, disabled_at = NULL;`,
    `DELETE FROM sessions WHERE user_id IN (SELECT id FROM users WHERE role = 'responsable' AND login = ${quote(login)});`,
    `DELETE FROM auth_attempts WHERE key = ${quote(`login:account:${login}`)};`,
    "",
  ].join("\n");
}

function runWrangler(args) {
  const result = spawnSync("pnpm", ["exec", "wrangler", ...args], {
    cwd: apiDir,
    stdio: "inherit",
  });
  if (result.status !== 0) fail("wrangler a échoué : le compte n'a pas été écrit.");
}

const options = parseArgs(process.argv.slice(2));

if (options.check) {
  const secret = await hashSecret("vérification du script", 1000);
  const ok =
    (await verifySecret("vérification du script", secret)) &&
    !(await verifySecret("autre chose", secret)) &&
    seedSql({ login: "essai", name: "O'Essai", secret, now: new Date().toISOString() }).includes(
      "'O''Essai'",
    );
  if (!ok) fail("le hachage ou le SQL d'amorçage ne se comporte pas comme prévu.");
  console.log("Script d'amorçage : OK");
  process.exit(0);
}

const login = String(options.login ?? "")
  .trim()
  .toLowerCase();
if (!/^[a-z0-9][a-z0-9._@+-]{2,99}$/.test(login))
  fail("--login est obligatoire (3 caractères au moins : lettres, chiffres, . _ @ + -).");
// Nom affiché sur une seule ligne, sans caractère de contrôle.
const name =
  [...String(options.name ?? login)]
    .filter((ch) => ch >= " ")
    .join("")
    .trim() || login;
if (options.remote && options.print) fail("--remote et --print ne vont pas ensemble.");

const { password, generated } = await readPassword(options);
if (password.length < MIN_PASSWORD_LENGTH)
  fail(`le mot de passe doit compter au moins ${MIN_PASSWORD_LENGTH} caractères.`);

const secret = await hashSecret(password, configuredIterations(options.iterations));
const sql = seedSql({ login, name, secret, now: new Date().toISOString() });

if (options.print) {
  process.stdout.write(sql);
} else {
  const dir = mkdtempSync(join(tmpdir(), "pilot5q-seed-"));
  const file = join(dir, "seed.sql");
  try {
    writeFileSync(file, sql, { mode: 0o600 });
    if (options.remote) {
      // Base de production : wrangler s'authentifie par CLOUDFLARE_API_TOKEN (ou `wrangler login`).
      runWrangler(["d1", "execute", "DB", "--remote", "--file", file]);
    } else {
      runWrangler(["d1", "migrations", "apply", "DB", "--local"]);
      runWrangler(["d1", "execute", "DB", "--local", "--file", file]);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

// Sur la sortie d'erreur : `--print > fichier.sql` ne garde que le SQL.
console.error(
  `\nCompte responsable « ${login} » ${options.print ? "prêt (SQL ci-dessus, à exécuter)" : options.remote ? "écrit en production" : "écrit dans la base locale"}.`,
);
if (generated)
  console.error(
    `Mot de passe tiré au hasard (affiché cette seule fois, à noter dans un gestionnaire de mots de passe) :\n\n    ${password}\n`,
  );
