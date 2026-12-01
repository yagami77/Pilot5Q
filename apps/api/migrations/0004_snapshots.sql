-- Pilot5Q : instantanés automatiques du document de saison.

-- À chaque clôture d'étape (et à chaque annulation de clôture) enregistrée par un responsable, le
-- serveur garde le document de la saison avant et après, avec la date et l'auteur. Les 20 derniers
-- instantanés de chaque saison sont conservés. Ils survivent à la suppression de la saison.
CREATE TABLE snapshots (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  season_id TEXT NOT NULL,
  taken_at TEXT NOT NULL,
  author_id TEXT REFERENCES users (id),
  -- « closure » : une étape vient d'être clôturée ; « reopen » : une clôture vient d'être annulée.
  reason TEXT NOT NULL CHECK (reason IN ('closure', 'reopen')),
  -- Étapes concernées (tableau JSON d'identifiants).
  stages TEXT NOT NULL,
  version_before INTEGER NOT NULL,
  version_after INTEGER NOT NULL,
  -- Documents JSON. Celui d'avant n'est omis (NULL) que si les deux ensemble dépasseraient la
  -- taille d'une ligne D1 (2 Mo).
  doc_before TEXT,
  doc_after TEXT NOT NULL
);

CREATE INDEX snapshots_season ON snapshots (season_id, id);
