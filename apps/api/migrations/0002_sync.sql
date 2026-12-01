-- Pilot5Q, lot 2 : ce qu'il faut à l'interface pour se synchroniser avec le serveur.

-- Révision du journal à l'issue de chaque opération : permet de dire à un poste, à partir de la
-- révision qu'il connaît, si une annulation (troncature) a eu lieu depuis, et jusqu'où.
ALTER TABLE journal_ops ADD COLUMN rev INTEGER;

-- Opérations déjà enregistrées : la révision avance de un à chaque opération, création comprise.
UPDATE journal_ops
SET rev = (
  SELECT count(*) FROM journal_ops AS o
  WHERE o.tournament_id = journal_ops.tournament_id AND o.id <= journal_ops.id
);

-- Identifiant donné à l'opération par le poste qui l'envoie : si la réponse se perd en route, le
-- poste le retrouve à la lecture suivante et sait que son opération a bien été appliquée.
ALTER TABLE journal_ops ADD COLUMN op_id TEXT;

CREATE INDEX journal_ops_tournament_rev ON journal_ops (tournament_id, rev);

-- Clôture de l'étape par le responsable (points attribués) : à partir de cette date, le directeur
-- de jeu ne fait plus que consulter son tournoi, même si son journal n'est pas clôturé.
ALTER TABLE tournaments ADD COLUMN dj_locked_at TEXT;
