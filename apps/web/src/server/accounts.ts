/**
 * Comptes des responsables sur le serveur partagé : liste, invitations, désactivation, rôle
 * d'administrateur, liens de réinitialisation (administrateur), et lecture ou acceptation d'un
 * lien (page publique `/invitation/:jeton`). Voir docs/SERVEUR.md, « Comptes des responsables ».
 */
import type { ApiClient, ServerSession } from "./api";

export interface ServerUser {
  id: string;
  login: string;
  name: string;
  admin: boolean;
  disabledAt: string | null;
  lastLoginAt: string | null;
  createdAt: string;
  /** Le compte de la personne connectée. */
  me: boolean;
}

export type LinkKind = "invite" | "reset";

export interface PendingLink {
  id: string;
  kind: LinkKind;
  displayName: string;
  userId: string | null;
  /** Identifiant du compte visé (réinitialisation). */
  login: string | null;
  createdAt: string;
  createdBy: string | null;
  expiresAt: string;
}

/** Lien tout juste créé : l'adresse n'est donnée qu'une fois, dans cette réponse. */
export interface CreatedLink {
  invitation: PendingLink;
  link: string;
}

/** Ce que la page publique apprend d'un lien. */
export interface LinkInfo {
  kind: LinkKind;
  displayName: string;
  login: string | null;
  expiresAt: string;
}

const userPath = (id: string) => `/users/${encodeURIComponent(id)}`;
const linkPath = (token: string) => `/invitations/${encodeURIComponent(token)}`;

export function accountsApi(api: ApiClient) {
  return {
    listUsers: () => api.get<{ users: ServerUser[] }>("/users").then((r) => r.users),
    listPending: () =>
      api.get<{ invitations: PendingLink[] }>("/users/invitations").then((r) => r.invitations),
    invite: (displayName: string) =>
      api.post<CreatedLink>("/users/invitations", { displayName: displayName.trim() }),
    cancel: (id: string) => api.del(`/users/invitations/${encodeURIComponent(id)}`),
    update: (id: string, patch: { disabled?: boolean; admin?: boolean }) =>
      api.patch<{ user: ServerUser }>(userPath(id), patch).then((r) => r.user),
    reset: (id: string) => api.post<CreatedLink>(`${userPath(id)}/reset`, {}),
    readLink: (token: string) => api.get<LinkInfo>(linkPath(token)),
    acceptLink: (token: string, body: { login?: string; password: string }) =>
      api.post<ServerSession & { kind: LinkKind }>(`${linkPath(token)}/accept`, body),
  };
}

export type AccountsApi = ReturnType<typeof accountsApi>;
