/**
 * Cryptographie du serveur, uniquement par WebCrypto :
 * - mots de passe et codes : PBKDF2-SHA256, sel aléatoire propre à chaque secret, nombre
 *   d'itérations stocké avec le résultat (pour pouvoir le relever sans tout invalider) ;
 * - jetons de session : 32 octets aléatoires, dont seul le SHA-256 va en base ;
 * - comparaisons à temps constant.
 */

const encoder = new TextEncoder();

/**
 * Itérations par défaut : une vérification coûte environ 6 ms de calcul dans workerd, pour 10 ms
 * permises par requête sur l'offre gratuite (mesure et discussion dans docs/SERVEUR.md).
 */
export const DEFAULT_PBKDF2_ITERATIONS = 50_000;
/** Plafond imposé par les Workers Cloudflare en production. */
export const MAX_PBKDF2_ITERATIONS = 100_000;
const MIN_PBKDF2_ITERATIONS = 1_000;

const SALT_BYTES = 16;
const HASH_BITS = 256;

/** Secret haché tel qu'il est stocké en base. */
export interface StoredSecret {
  hash: string;
  salt: string;
  iterations: number;
}

export function toBase64(bytes: Uint8Array): string {
  let binary = "";
  for (const b of bytes) binary += String.fromCharCode(b);
  return btoa(binary);
}

export function fromBase64(text: string): Uint8Array {
  const binary = atob(text);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

const toBase64Url = (bytes: Uint8Array) =>
  toBase64(bytes).replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "");

/** Comparaison à temps constant de deux suites d'octets. */
export function timingSafeEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.byteLength !== b.byteLength) return false;
  const subtle = crypto.subtle as SubtleCrypto & {
    timingSafeEqual?: (x: Uint8Array, y: Uint8Array) => boolean;
  };
  if (typeof subtle.timingSafeEqual === "function") return subtle.timingSafeEqual(a, b);
  let diff = 0;
  for (let i = 0; i < a.byteLength; i++) diff |= a[i]! ^ b[i]!;
  return diff === 0;
}

/** Comparaison à temps constant de deux textes de même longueur (empreintes hexadécimales). */
export function sameText(a: string, b: string): boolean {
  return timingSafeEqual(encoder.encode(a), encoder.encode(b));
}

/** Nombre d'itérations à utiliser pour un nouveau secret, d'après la configuration. */
export function configuredIterations(value: string | undefined): number {
  const n = Number(value);
  if (!Number.isInteger(n) || n < MIN_PBKDF2_ITERATIONS) return DEFAULT_PBKDF2_ITERATIONS;
  return Math.min(n, MAX_PBKDF2_ITERATIONS);
}

async function pbkdf2(secret: string, salt: Uint8Array, iterations: number): Promise<Uint8Array> {
  const key = await crypto.subtle.importKey("raw", encoder.encode(secret), "PBKDF2", false, [
    "deriveBits",
  ]);
  const bits = await crypto.subtle.deriveBits(
    { name: "PBKDF2", hash: "SHA-256", salt, iterations },
    key,
    HASH_BITS,
  );
  return new Uint8Array(bits);
}

/** Hache un mot de passe ou un code avec un sel neuf. */
export async function hashSecret(secret: string, iterations: number): Promise<StoredSecret> {
  const salt = crypto.getRandomValues(new Uint8Array(SALT_BYTES));
  const hash = await pbkdf2(secret, salt, iterations);
  return { hash: toBase64(hash), salt: toBase64(salt), iterations };
}

/** Vérifie un mot de passe ou un code contre sa forme stockée, à temps constant. */
export async function verifySecret(secret: string, stored: StoredSecret): Promise<boolean> {
  const expected = fromBase64(stored.hash);
  const actual = await pbkdf2(secret, fromBase64(stored.salt), stored.iterations);
  return timingSafeEqual(actual, expected);
}

/**
 * Même travail qu'une vérification, sans secret à comparer : appelé quand le compte n'existe
 * pas, pour que la durée de la réponse ne dise pas si l'identifiant est connu.
 */
export async function burnVerification(secret: string, iterations: number): Promise<void> {
  await pbkdf2(secret, new Uint8Array(SALT_BYTES), iterations);
}

/** Jeton de session : 32 octets aléatoires, en base64url. */
export function randomToken(): string {
  return toBase64Url(crypto.getRandomValues(new Uint8Array(32)));
}

/** SHA-256 d'un texte, en hexadécimal (forme stockée d'un jeton de session). */
export async function sha256Hex(text: string): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", encoder.encode(text)));
  let hex = "";
  for (const b of digest) hex += b.toString(16).padStart(2, "0");
  return hex;
}

/** Code à 6 chiffres tiré sans biais (rejet des valeurs au-delà du dernier multiple de 10^6). */
export function randomCode(): string {
  const limit = 4_294_000_000;
  const buffer = new Uint32Array(1);
  for (;;) {
    crypto.getRandomValues(buffer);
    const n = buffer[0]!;
    if (n < limit) return String(n % 1_000_000).padStart(6, "0");
  }
}
