/**
 * Contrat d'authentification de Pilot5Q, avec deux implémentations :
 *
 * - `LocalAuthProvider` (`local.ts`) tourne entièrement dans le navigateur. Elle sert au mode
 *   local et à la démonstration, et NE PROTÈGE RIEN : comptes, empreintes et codes sont dans
 *   IndexedDB, lisibles et modifiables par quiconque a accès à l'ordinateur ;
 * - `ServerAuthProvider` (`server.ts`) s'appuie sur le serveur partagé : comptes en base, mots de
 *   passe hachés côté serveur, session par cookie `HttpOnly`, droits contrôlés à chaque requête.
 *
 * Le fournisseur de session (`context.tsx`) choisit l'une ou l'autre selon le mode de
 * l'application et l'identifiant saisi : le compte de démonstration reste toujours local.
 */
import type { TournamentEvent } from "@pilot5q/domain";

/** Coordonnées du directeur de jeu (saisies par le responsable dans la page du TN). */
export interface DjIdentity {
  /** « NOM Prénom ». */
  name: string;
  email: string;
  licence: string;
  phone: string;
}

/** Session du responsable national. */
export interface ResponsableSession {
  role: "responsable";
  username: string;
  displayName: string;
  startedAt: string;
  /** Session ouverte sur le serveur partagé (absent : session locale à ce navigateur). */
  server?: boolean;
  /** Serveur injoignable : session connue de cet appareil, tenue pour valable en attendant. */
  offline?: boolean;
  /** Identifiant du compte sur le serveur. */
  userId?: string;
  /** Administrateur des comptes (serveur) : invitations, désactivations, sauvegarde. */
  admin?: boolean;
}

/** Session d'un directeur de jeu : limitée à SON tournoi. */
export interface DjSession {
  role: "dj";
  email: string;
  displayName: string;
  stageId: string;
  stageName: string;
  /** Journal du tournoi dans le cockpit. */
  tournamentId: string;
  startedAt: string;
  /** Tournoi clôturé : consultation seule, plus aucune modification. */
  readOnly: boolean;
  closedAt: string | null;
  /** Session ouverte sur le serveur partagé (absent : session locale à ce navigateur). */
  server?: boolean;
  /** Serveur injoignable : session connue de cet appareil, tenue pour valable en attendant. */
  offline?: boolean;
}

/** Session de démonstration (tournoi d'exemple, sans compte). */
export interface DemoSession {
  role: "demo";
  displayName: string;
  startedAt: string;
}

export type Session = ResponsableSession | DjSession | DemoSession;

export type AuthError =
  "identifiants" | "code" | "verrouille" | "revoque" | "champ-manquant" | "indisponible";

export type AuthResult<S extends Session = Session> =
  { ok: true; session: S } | { ok: false; error: AuthError; message: string };

/** Accès d'un directeur de jeu à un tournoi, tel que le voit le responsable. */
export interface DjAccess {
  stageId: string;
  stageName: string;
  city: string;
  seasonId: string;
  tournamentId: string;
  dj: DjIdentity;
  /**
   * Code à 6 chiffres. Gardé en clair en local pour que le responsable puisse le retransmettre.
   * Le serveur n'en garde qu'une empreinte : il ne le donne qu'une fois, à l'ouverture ou à la
   * régénération — au-delà, ce champ est vide et le code ne peut qu'être régénéré.
   */
  code: string;
  issuedAt: string;
  /** Clôture du tournoi : au-delà, l'accès devient lecture seule. */
  closedAt: string | null;
}

/** Données nécessaires pour ouvrir un tournoi à un directeur de jeu. */
export interface IssueDjAccess {
  stageId: string;
  stageName: string;
  city: string;
  seasonId: string;
  tournamentId: string;
  dj: DjIdentity;
  /** Numéro de l'étape dans la saison (serveur). */
  stage?: number;
  /** Journal initial du tournoi (serveur : il y est créé avec l'accès du directeur de jeu). */
  events?: TournamentEvent[];
}

/** Compte de responsable national (sans secret). */
export interface ResponsableAccount {
  username: string;
  displayName: string;
  createdAt: string;
  demo: boolean;
}

export interface AuthProvider {
  /** Session en cours (droits recalculés : un accès retiré ferme la session). */
  currentSession(): Promise<Session | null>;
  loginResponsable(username: string, password: string): Promise<AuthResult<ResponsableSession>>;
  loginDj(email: string, code: string): Promise<AuthResult<DjSession>>;
  startDemo(): Promise<DemoSession>;
  logout(): Promise<void>;

  /* Côté responsable : accès des directeurs de jeu. */
  issueDjAccess(input: IssueDjAccess): Promise<DjAccess>;
  /*
   * `tournamentId` : tournoi de l'étape. Le fournisseur local s'en passe (il retrouve l'accès par
   * l'étape) ; le serveur, lui, ne connaît que les tournois.
   */
  regenerateDjCode(stageId: string, tournamentId?: string | null): Promise<DjAccess | null>;
  getDjAccess(stageId: string, tournamentId?: string | null): Promise<DjAccess | null>;
  listDjAccess(): Promise<DjAccess[]>;
  revokeDjAccess(stageId: string, tournamentId?: string | null): Promise<void>;
  /** Clôture (date) ou réouverture (null) du tournoi : règle la lecture seule du DJ. */
  setStageClosed(
    stageId: string,
    closedAt: string | null,
    tournamentId?: string | null,
  ): Promise<void>;

  /* Comptes des responsables. */
  listAccounts(): Promise<ResponsableAccount[]>;
  createAccount(username: string, displayName: string, password: string): Promise<void>;
  /** `currentPassword` : exigé par le serveur, ignoré par le fournisseur local. */
  changePassword(username: string, password: string, currentPassword?: string): Promise<void>;
}

/** Première mise en service du serveur : création du premier responsable national. */
export interface SetupInput {
  code: string;
  login: string;
  displayName: string;
  password: string;
}

/** La mise en service reste-t-elle à faire, et le code est-il posé côté serveur ? */
export interface SetupStatus {
  needsSetup: boolean;
  available: boolean;
}

/**
 * Compte de démonstration, affiché en clair sur l'écran de connexion. Il reste local au
 * navigateur dans les deux modes : cet identifiant n'ouvre jamais de session sur le serveur.
 */
export const DEMO_ACCOUNT = {
  username: "responsable",
  password: "5quilles-demo",
  displayName: "Responsable national (démo)",
} as const;
