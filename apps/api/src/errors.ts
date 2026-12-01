/** Erreurs de l'API : toujours `{ error: { code, message } }`, message en français. */
import type { ContentfulStatusCode } from "hono/utils/http-status";

export class ApiError extends Error {
  constructor(
    readonly status: ContentfulStatusCode,
    readonly code: string,
    message: string,
    /** Précisions utiles au client (séquence courante, version courante…). */
    readonly details?: Record<string, unknown>,
    readonly headers?: Record<string, string>,
  ) {
    super(message);
  }
}

export const badRequest = (message: string) => new ApiError(400, "invalid_request", message);

export const unauthorized = () =>
  new ApiError(401, "unauthorized", "Connexion requise : la session est absente ou expirée.");

export const forbidden = (message: string, code = "forbidden") => new ApiError(403, code, message);

export const notFound = (message: string) => new ApiError(404, "not_found", message);

/** Corps JSON d'une erreur. */
export function errorBody(error: ApiError) {
  return {
    error: {
      code: error.code,
      message: error.message,
      ...(error.details ? { details: error.details } : {}),
    },
  };
}
