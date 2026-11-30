-- Lot 4, sous-lot 4.4 : déclaration de sinistre (CDC § 10.2, 10.3 ; SIN-RG-001 à 006, 010 à 013 ;
-- CA-SIN-02, 06, 07, 08, 09, 10).

-- Up Migration

-- Déclaration présentée au déclarant et confirmée par son code à usage unique (preuve exigée par le DD) ; écart :
-- absente du DD 1.1 (le dossier n'est créé qu'à la confirmation)
CREATE TABLE declaration_en_attente (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  cree_le timestamptz NOT NULL DEFAULT now(),
  cree_par uuid REFERENCES utilisateur(id),
  declarant_tiers_id uuid NOT NULL REFERENCES tiers(id),
  lien_assure varchar(60) NOT NULL,
  police_id uuid NOT NULL REFERENCES police(id),
  assiste_par uuid REFERENCES utilisateur(id),
  donnees jsonb NOT NULL,
  document_id uuid NOT NULL REFERENCES document(id),
  statut varchar(12) NOT NULL DEFAULT 'EN_ATTENTE' CHECK (statut IN ('EN_ATTENTE', 'CONFIRMEE', 'ABANDONNEE')),
  sinistre_id uuid REFERENCES sinistre(id)
);
COMMENT ON TABLE declaration_en_attente IS 'Déclaration de sinistre présentée, en attente de la confirmation par code du déclarant. [SIN-RG-001, 002 ; écart : absente du DD 1.1.]';

CREATE UNIQUE INDEX declarant_uk ON declarant (tiers_id, police_id) WHERE supprime_le IS NULL;

-- Pièces : code (ex. ACTE_DECES), réception, contrôle par le gestionnaire
ALTER TABLE piece_exigee ADD COLUMN code varchar(30);
CREATE UNIQUE INDEX piece_exigee_uk ON piece_exigee (type_sinistre, code) WHERE supprime_le IS NULL;
ALTER TABLE piece_recue ADD COLUMN recue_le timestamptz NOT NULL DEFAULT now();
ALTER TABLE piece_recue ADD COLUMN motif_non_conforme varchar(300);

-- Dossier : relances des pièces manquantes, décision sur un doublon probable, clôture motivée
ALTER TABLE sinistre ADD COLUMN derniere_relance_le timestamptz;
ALTER TABLE sinistre ADD COLUMN doublon_decision varchar(10) CHECK (doublon_decision IN ('RATTACHE', 'DISTINCT'));
ALTER TABLE sinistre ADD COLUMN motif_cloture varchar(300);
-- SIN-RG-003 : une seule déclaration de décès par personne
CREATE UNIQUE INDEX sinistre_deces_uk ON sinistre (victime_id) WHERE type = 'DECES_ACCIDENTEL' AND statut <> 'REJETE' AND supprime_le IS NULL;
CREATE INDEX sinistre_statut_idx ON sinistre (statut, declare_le);

-- Down Migration

DROP INDEX sinistre_statut_idx;
DROP INDEX sinistre_deces_uk;
ALTER TABLE sinistre DROP COLUMN motif_cloture;
ALTER TABLE sinistre DROP COLUMN doublon_decision;
ALTER TABLE sinistre DROP COLUMN derniere_relance_le;
ALTER TABLE piece_recue DROP COLUMN motif_non_conforme;
ALTER TABLE piece_recue DROP COLUMN recue_le;
DROP INDEX piece_exigee_uk;
ALTER TABLE piece_exigee DROP COLUMN code;
DROP INDEX declarant_uk;
DROP TABLE declaration_en_attente;
