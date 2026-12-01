-- Pilot5Q : plusieurs comptes de responsable (invitations, administrateurs, désactivation).

-- Administrateur : peut inviter, désactiver ou réactiver un compte, donner ou retirer ce rôle,
-- produire un lien de réinitialisation et télécharger une sauvegarde.
ALTER TABLE users ADD COLUMN is_admin INTEGER NOT NULL DEFAULT 0;
-- Compte désactivé : plus aucune connexion, sessions refusées (NULL : actif).
ALTER TABLE users ADD COLUMN disabled_at TEXT;
-- Dernière connexion réussie (identifiant et mot de passe, invitation acceptée, mise en service).
ALTER TABLE users ADD COLUMN last_login_at TEXT;

-- Les responsables qui existent déjà au moment de cette migration (en production : le compte créé
-- par la mise en service) deviennent administrateurs : sans cela, plus personne ne pourrait inviter.
UPDATE users SET is_admin = 1 WHERE role = 'responsable';

-- Liens envoyés par un administrateur : invitation d'un nouveau responsable (« invite ») ou
-- réinitialisation du mot de passe d'un compte existant (« reset »). Seul le SHA-256 du jeton
-- (32 octets aléatoires) est stocké. Un lien sert une seule fois et expire au bout de 7 jours.
CREATE TABLE invitations (
  id TEXT PRIMARY KEY,
  token_hash TEXT NOT NULL UNIQUE,
  kind TEXT NOT NULL CHECK (kind IN ('invite', 'reset')),
  -- Nom affiché prévu pour le compte invité ; nom du compte visé pour une réinitialisation.
  display_name TEXT NOT NULL,
  -- Compte visé par une réinitialisation (NULL pour une invitation).
  user_id TEXT REFERENCES users (id) ON DELETE CASCADE,
  created_by TEXT REFERENCES users (id),
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  -- Utilisation : date et compte créé (ou réinitialisé). NULL tant que le lien n'a pas servi.
  used_at TEXT,
  used_by TEXT REFERENCES users (id)
);

CREATE INDEX invitations_pending ON invitations (used_at, expires_at);

-- Changement de mot de passe en deux requêtes (une seule dérivation PBKDF2 par requête, pour la
-- limite de calcul de l'offre gratuite) : l'ancien mot de passe vérifié donne un jeton de courte
-- durée (5 minutes), lié à la session qui l'a demandé ; le nouveau mot de passe est posé avec lui.
CREATE TABLE password_grants (
  token_hash TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  session_hash TEXT NOT NULL,
  expires_at TEXT NOT NULL
) WITHOUT ROWID;
