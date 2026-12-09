-- Lot 5, sous-lot 5.1 : clôture annuelle, à-nouveaux, sinistres survenus non déclarés (CDC § 11.18 ; FIN-RG-062, 064, 066 ; CA-FIN-06, 21, 34).

-- Up Migration

-- FIN-RG-064 : clôture définitive validée, exercice verrouillé, résultat et pièce d'à-nouveaux conservés
ALTER TABLE exercice ADD COLUMN demande_cloture_id uuid REFERENCES demande_validation(id);
ALTER TABLE exercice ADD COLUMN cloture_le timestamptz;
ALTER TABLE exercice ADD COLUMN cloture_par uuid REFERENCES utilisateur(id);
ALTER TABLE exercice ADD COLUMN resultat bigint;
ALTER TABLE exercice ADD COLUMN ecriture_a_nouveaux_id uuid REFERENCES ecriture(id);
ALTER TABLE exercice ADD COLUMN etat_cloture_document_id uuid REFERENCES document(id);

-- FIN-RG-062 : montant des sinistres survenus non déclarés déterminé par l'actuaire, validé par le chef comptable
CREATE TABLE provision_ibnr (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  cree_le timestamptz NOT NULL DEFAULT now(),
  cree_par uuid REFERENCES utilisateur(id),
  modifie_le timestamptz,
  modifie_par uuid,
  version_ligne integer NOT NULL DEFAULT 1,
  supprime_le timestamptz,
  date_arrete date NOT NULL,
  montant bigint NOT NULL CHECK (montant >= 0),
  rapport_document_id uuid NOT NULL REFERENCES document(id),
  motif varchar(300) NOT NULL,
  statut varchar(12) NOT NULL DEFAULT 'PROPOSE' CHECK (statut IN ('PROPOSE', 'VALIDE', 'REJETE')),
  demande_validation_id uuid REFERENCES demande_validation(id),
  valide_le timestamptz
);
COMMENT ON TABLE provision_ibnr IS 'Sinistres survenus non déclarés : montant retenu sur rapport d''actuaire (FIN-RG-062), validé par le chef comptable.';
CREATE INDEX provision_ibnr_arrete_ix ON provision_ibnr (date_arrete) WHERE statut = 'VALIDE';

-- Down Migration

DROP TABLE provision_ibnr;
ALTER TABLE exercice DROP COLUMN etat_cloture_document_id;
ALTER TABLE exercice DROP COLUMN ecriture_a_nouveaux_id;
ALTER TABLE exercice DROP COLUMN resultat;
ALTER TABLE exercice DROP COLUMN cloture_par;
ALTER TABLE exercice DROP COLUMN cloture_le;
ALTER TABLE exercice DROP COLUMN demande_cloture_id;
