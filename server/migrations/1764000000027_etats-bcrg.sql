-- Lot 5, sous-lot 5.3 : états BCRG (CDC § 14.1 ; FIN-RG-004 ; ETA-RG-001 à 003).

-- Up Migration

-- FIN-RG-004 : table de correspondance paramétrable ; une rubrique = une ou plusieurs lignes (préfixes de comptes, signe)
ALTER TABLE correspondance_etat ADD COLUMN code varchar(20);
ALTER TABLE correspondance_etat ADD COLUMN rang integer NOT NULL DEFAULT 0;
ALTER TABLE correspondance_etat ADD COLUMN section varchar(10);
ALTER TABLE correspondance_etat ADD COLUMN mode varchar(10) NOT NULL DEFAULT 'NET';
ALTER TABLE correspondance_etat ADD CONSTRAINT correspondance_etat_section_ck CHECK (section IN ('ACTIF', 'PASSIF', 'CHARGES', 'PRODUITS'));
ALTER TABLE correspondance_etat ADD CONSTRAINT correspondance_etat_mode_ck CHECK (mode IN ('NET', 'DEBITEUR', 'CREDITEUR'));
ALTER TABLE correspondance_etat ADD CONSTRAINT correspondance_etat_signe_ck CHECK (signe IN ('+', '-'));
CREATE UNIQUE INDEX correspondance_etat_uk ON correspondance_etat (etat, code, comptes, mode) WHERE supprime_le IS NULL;

-- ETA-RG-001 : état produit à partir d'une période clôturée, daté, versionné, archivé
CREATE TABLE etat_produit (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  cree_le timestamptz NOT NULL DEFAULT now(),
  cree_par uuid REFERENCES utilisateur(id),
  modifie_le timestamptz,
  modifie_par uuid,
  version_ligne integer NOT NULL DEFAULT 1,
  supprime_le timestamptz,
  etat varchar(30) NOT NULL,
  date_arrete date NOT NULL,
  version integer NOT NULL,
  statut varchar(12) NOT NULL CHECK (statut IN ('PROVISOIRE', 'DEFINITIF')),
  donnees jsonb NOT NULL,
  document_id uuid NOT NULL REFERENCES document(id),
  CONSTRAINT etat_produit_uk UNIQUE (etat, date_arrete, version)
);
COMMENT ON TABLE etat_produit IS 'État réglementaire produit (ETA-RG-001) : période clôturée, date d''arrêté, version, données et PDF archivés.';

-- Down Migration

DROP TABLE etat_produit;
DROP INDEX correspondance_etat_uk;
ALTER TABLE correspondance_etat DROP CONSTRAINT correspondance_etat_signe_ck;
ALTER TABLE correspondance_etat DROP CONSTRAINT correspondance_etat_mode_ck;
ALTER TABLE correspondance_etat DROP CONSTRAINT correspondance_etat_section_ck;
ALTER TABLE correspondance_etat DROP COLUMN mode;
ALTER TABLE correspondance_etat DROP COLUMN section;
ALTER TABLE correspondance_etat DROP COLUMN rang;
ALTER TABLE correspondance_etat DROP COLUMN code;
