/** Aides de lecture des requêtes. */
import { ApiError, badRequest } from "./errors";
import type { AppContext } from "./session";

/** Taille maximale d'un corps de requête ordinaire. */
export const SMALL_BODY_BYTES = 16 * 1024;
/**
 * Taille maximale d'un journal ou d'un document de saison : une ligne D1 ne dépasse pas 2 Mo,
 * et le document y est stocké en un seul morceau.
 */
export const LARGE_BODY_BYTES = 1_900_000;

const utf8Length = (text: string) => new TextEncoder().encode(text).byteLength;

/** Lit un corps JSON qui doit être un objet (400, 413 ou 415 sinon). */
export async function readJsonObject(
  c: AppContext,
  maxBytes: number,
): Promise<Record<string, unknown>> {
  const type = c.req.header("Content-Type") ?? "";
  if (!type.toLowerCase().startsWith("application/json"))
    throw new ApiError(
      415,
      "unsupported_media_type",
      "Le corps de la requête doit être du JSON (Content-Type: application/json).",
    );
  const tooLarge = () =>
    new ApiError(413, "payload_too_large", "Le corps de la requête est trop volumineux.");
  if (Number(c.req.header("Content-Length") ?? 0) > maxBytes) throw tooLarge();
  const text = await c.req.text();
  // Un caractère fait au plus 3 octets en UTF-8 : le calcul exact n'est fait qu'à l'approche du seuil.
  if (text.length > maxBytes || (text.length * 3 > maxBytes && utf8Length(text) > maxBytes))
    throw tooLarge();
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    throw badRequest("Le corps de la requête n'est pas du JSON valide.");
  }
  if (typeof value !== "object" || value === null || Array.isArray(value))
    throw badRequest("Le corps de la requête doit être un objet JSON.");
  return value as Record<string, unknown>;
}

/** Champ texte obligatoire, non vide après retrait des espaces (400 sinon). */
export function requiredString(body: Record<string, unknown>, field: string, max = 200): string {
  const value = body[field];
  if (typeof value !== "string" || value.trim() === "" || value.length > max)
    throw badRequest(`Le champ « ${field} » est obligatoire.`);
  return value.trim();
}

/** Adresse d'où vient la requête, telle que Cloudflare la transmet. */
export function clientIp(c: AppContext): string {
  return c.req.header("CF-Connecting-IP") ?? "inconnue";
}
