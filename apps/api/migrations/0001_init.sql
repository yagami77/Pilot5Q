-- Pilot5Q, schéma initial de la base D1 (SQLite).
-- Les dates sont des textes ISO 8601 en UTC (« 2026-12-01T10:00:00.000Z »), comparables telles quelles.
-- Voir docs/SERVEUR.md pour le rôle de chaque table.

-- Comptes. Le responsable national se connecte avec un identifiant et un mot de passe.
-- Un directeur de jeu (DJ) a aussi une ligne ici (identifiant = son email), mais sans mot de passe :
-- il se connecte avec le code à 6 chiffres de son tournoi (table tournaments).
CREATE TABLE users (
  id TEXT PRIMARY KEY,
  role TEXT NOT NULL CHECK (role IN ('responsable', 'dj')),
  -- Identifiant de connexion ou email, en minuscules.
  login TEXT NOT NULL,
  display_name TEXT NOT NULL,
  -- Mot de passe haché par PBKDF2-SHA256 (WebCrypto) : résultat et sel en base64, sel propre à
  -- chaque utilisateur, nombre d'itérations conservé pour pouvoir le relever plus tard.
  password_hash TEXT,
  password_salt TEXT,
  password_iterations INTEGER,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  -- Une même adresse peut être à la fois responsable et directeur de jeu d'un tournoi.
  UNIQUE (role, login)
);

-- Saisons : un document JSON par saison (le SeasonDocument de l'interface), protégé par un verrou
-- optimiste : une écriture n'est acceptée que si elle part de la version en base.
CREATE TABLE seasons (
  id TEXT PRIMARY KEY,
  doc TEXT NOT NULL,
  version INTEGER NOT NULL,
  updated_at TEXT NOT NULL,
  updated_by TEXT REFERENCES users (id)
);

-- Tournois : une ligne par tournoi ouvert pour un club hôte, avec l'accès de son directeur de jeu.
CREATE TABLE tournaments (
  id TEXT PRIMARY KEY,
  season_id TEXT NOT NULL,
  -- Numéro de l'étape dans la saison (TN 1 à 5).
  stage INTEGER NOT NULL,
  name TEXT NOT NULL,
  city TEXT NOT NULL,
  -- Accès du directeur de jeu : email, code à 6 chiffres haché (PBKDF2-SHA256, sel propre au
  -- tournoi) et date d'expiration du code. Le code en clair n'est jamais stocké.
  dj_email TEXT,
  dj_code_hash TEXT,
  dj_code_salt TEXT,
  dj_code_iterations INTEGER,
  dj_code_expires_at TEXT,
  -- Tête du journal (séquence du dernier événement), révision (une de plus à chaque opération)
  -- et état de la clôture : tenus à jour dans la même transaction que le journal.
  head_seq INTEGER NOT NULL DEFAULT 0,
  rev INTEGER NOT NULL DEFAULT 0,
  closure_status TEXT NOT NULL DEFAULT 'open' CHECK (closure_status IN ('open', 'closed', 'reopened')),
  created_at TEXT NOT NULL,
  created_by TEXT REFERENCES users (id),
  updated_at TEXT NOT NULL
);

CREATE INDEX tournaments_dj_email ON tournaments (dj_email);
CREATE INDEX tournaments_season ON tournaments (season_id, stage);

-- Sessions : seul le hachage SHA-256 du jeton est stocké, jamais le jeton lui-même.
-- tournament_id est le seul tournoi autorisé pour un directeur de jeu (NULL pour un responsable).
CREATE TABLE sessions (
  token_hash TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  tournament_id TEXT REFERENCES tournaments (id) ON DELETE CASCADE,
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL
);

-- Journal d'un tournoi : un événement par ligne, numéroté sans trou à partir de 1.
-- Le journal ne fait que s'allonger, sauf annulation (troncature de la fin, tracée dans journal_ops).
-- payload est le JSON de l'événement, at son horodatage (celui du poste qui l'a saisi).
CREATE TABLE tournament_events (
  tournament_id TEXT NOT NULL REFERENCES tournaments (id) ON DELETE CASCADE,
  seq INTEGER NOT NULL,
  type TEXT NOT NULL,
  payload TEXT NOT NULL,
  at TEXT NOT NULL,
  author_id TEXT REFERENCES users (id),
  PRIMARY KEY (tournament_id, seq)
) WITHOUT ROWID;

-- État du tournoi à la tête du journal (résultat du rejeu), gardé pour ne pas tout rejouer à
-- chaque opération. engine est l'identifiant du déploiement qui l'a calculé : après une mise en
-- production, l'état est recalculé par un rejeu complet. Cette table se reconstruit à partir du journal.
CREATE TABLE tournament_states (
  tournament_id TEXT PRIMARY KEY REFERENCES tournaments (id) ON DELETE CASCADE,
  seq INTEGER NOT NULL,
  engine TEXT NOT NULL,
  state TEXT NOT NULL
);

-- Trace de chaque opération sur un journal : qui, quand, sur quelle séquence de base, troncature
-- éventuelle, nombre d'événements ajoutés et retirés. Les événements retirés par une annulation
-- sont conservés ici (removed_events), pour ne rien perdre.
CREATE TABLE journal_ops (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  tournament_id TEXT NOT NULL REFERENCES tournaments (id) ON DELETE CASCADE,
  user_id TEXT REFERENCES users (id),
  role TEXT NOT NULL,
  at TEXT NOT NULL,
  base_seq INTEGER NOT NULL,
  truncate_to INTEGER,
  added INTEGER NOT NULL,
  removed INTEGER NOT NULL,
  removed_events TEXT,
  head_seq INTEGER NOT NULL
);

-- Essais de connexion ratés, par clé (compte ou adresse IP), sur une fenêtre glissante :
-- compteur de la tranche de temps en cours et de la tranche précédente.
CREATE TABLE auth_attempts (
  key TEXT PRIMARY KEY,
  window_index INTEGER NOT NULL,
  count INTEGER NOT NULL,
  prev_count INTEGER NOT NULL
) WITHOUT ROWID;
