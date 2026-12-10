-- Lot 5, sous-lot 5.6 : recette – compléments (CA-FIN-04).

-- Up Migration

-- CA-FIN-04 : un événement sans schéma comptable est bloqué ; il est consigné hors de la transaction annulée pour alerter le chef comptable
CREATE TABLE evenement_bloque (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  cree_le timestamptz NOT NULL DEFAULT now(),
  code_evt varchar(10) NOT NULL,
  reference varchar(60) NOT NULL,
  motif varchar(300) NOT NULL,
  utilisateur_id uuid REFERENCES utilisateur(id),
  resolu_le timestamptz
);
COMMENT ON TABLE evenement_bloque IS 'Événement comptable bloqué faute de schéma : alerte au chef comptable jusqu’au paramétrage du schéma. [FIN-RG-021 ; CA-FIN-04.]';

-- Down Migration
DROP TABLE evenement_bloque;
