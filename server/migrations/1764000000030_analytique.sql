-- Lot 5, sous-lot 5.7 : comptabilité analytique (CDC § 11.6 ; FIN-RG-080 à 083 ; CA-FIN-16).

-- Up Migration

-- FIN-RG-080 : plans analytiques (cinq en phase 1) ; source de la ventilation automatique des écritures
ALTER TABLE plan_analytique ALTER COLUMN code TYPE varchar(20);
ALTER TABLE plan_analytique ADD COLUMN rang integer NOT NULL DEFAULT 0;
ALTER TABLE plan_analytique ADD COLUMN source varchar(20);
ALTER TABLE plan_analytique ADD CONSTRAINT plan_analytique_source_ck CHECK (source IN ('PRODUIT', 'BRANCHE', 'BUREAU', 'SERVICE', 'PRESTATAIRE'));

-- Sections hiérarchisées : détail (imputable) ou total (regroupement) ; une section d'attente par plan ; section liée à l'objet métier
ALTER TABLE section ADD COLUMN type varchar(10) NOT NULL DEFAULT 'DETAIL';
ALTER TABLE section ADD COLUMN objet_type varchar(30);
ALTER TABLE section ADD COLUMN objet_id varchar(60);
ALTER TABLE section ADD COLUMN en_sommeil boolean NOT NULL DEFAULT false;
ALTER TABLE section ADD CONSTRAINT section_type_ck CHECK (type IN ('DETAIL', 'TOTAL'));
CREATE UNIQUE INDEX section_attente_uk ON section (plan_id) WHERE attente AND supprime_le IS NULL;
CREATE UNIQUE INDEX section_objet_uk ON section (plan_id, objet_type, objet_id) WHERE objet_id IS NOT NULL AND supprime_le IS NULL;

-- FIN-RG-081 : grille de ventilation réutilisable, propre à un plan, total égal à 100 % (CA-FIN-16)
ALTER TABLE grille_ventilation ADD COLUMN libelle varchar(120);
ALTER TABLE grille_ventilation ADD COLUMN plan_id uuid REFERENCES plan_analytique(id);

-- FIN-RG-081 : section ou grille par défaut d'un compte général
ALTER TABLE compte ADD COLUMN section_defaut_id uuid REFERENCES section(id);
ALTER TABLE compte ADD COLUMN grille_defaut_id uuid REFERENCES grille_ventilation(id);

-- Ventilation : montant signé (débit positif, crédit négatif) par plan ; une réimputation remplace la ventilation d'un plan (l'ancienne est conservée, retirée)
ALTER TABLE ligne_analytique ADD COLUMN plan_id uuid REFERENCES plan_analytique(id);
ALTER TABLE ligne_analytique ADD COLUMN origine varchar(12) NOT NULL DEFAULT 'AUTOMATIQUE';
ALTER TABLE ligne_analytique ADD COLUMN reimputation_id uuid;
ALTER TABLE ligne_analytique ADD CONSTRAINT ligne_analytique_origine_ck CHECK (origine IN ('AUTOMATIQUE', 'DEFAUT', 'ATTENTE', 'SAISIE', 'REIMPUTATION'));
CREATE INDEX ligne_analytique_ligne ON ligne_analytique (ligne_ecriture_id) WHERE supprime_le IS NULL;
CREATE INDEX ligne_analytique_section ON ligne_analytique (section_id) WHERE supprime_le IS NULL;

-- FIN-RG-083 : réimputation analytique (réaffectation entre sections), validée et tracée
CREATE TABLE reimputation_analytique (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  cree_le timestamptz NOT NULL DEFAULT now(),
  cree_par uuid REFERENCES utilisateur(id),
  modifie_le timestamptz,
  modifie_par uuid REFERENCES utilisateur(id),
  version_ligne integer NOT NULL DEFAULT 1,
  supprime_le timestamptz,
  ligne_ecriture_id uuid NOT NULL REFERENCES ligne_ecriture(id),
  plan_id uuid NOT NULL REFERENCES plan_analytique(id),
  ventilation jsonb NOT NULL,
  motif varchar(300) NOT NULL,
  demande_validation_id uuid,
  statut varchar(10) NOT NULL DEFAULT 'PROPOSEE',
  CONSTRAINT reimputation_statut_ck CHECK (statut IN ('PROPOSEE', 'APPLIQUEE', 'REJETEE'))
);
COMMENT ON TABLE reimputation_analytique IS 'Réimputation analytique. Réaffectation de la ventilation d’une ligne entre sections, validée et tracée. [FIN-RG-083.]';
CREATE TRIGGER reimputation_analytique_ins BEFORE INSERT ON reimputation_analytique FOR EACH ROW EXECUTE FUNCTION colonnes_techniques_insert();
CREATE TRIGGER reimputation_analytique_upd BEFORE UPDATE ON reimputation_analytique FOR EACH ROW EXECUTE FUNCTION colonnes_techniques_update();
CREATE TRIGGER reimputation_analytique_del BEFORE DELETE ON reimputation_analytique FOR EACH ROW EXECUTE FUNCTION interdire_suppression();

-- Down Migration
DROP TABLE reimputation_analytique;
DROP INDEX ligne_analytique_section;
DROP INDEX ligne_analytique_ligne;
ALTER TABLE ligne_analytique DROP CONSTRAINT ligne_analytique_origine_ck,
  DROP COLUMN reimputation_id, DROP COLUMN origine, DROP COLUMN plan_id;
ALTER TABLE compte DROP COLUMN grille_defaut_id, DROP COLUMN section_defaut_id;
ALTER TABLE grille_ventilation DROP COLUMN plan_id, DROP COLUMN libelle;
DROP INDEX section_objet_uk;
DROP INDEX section_attente_uk;
ALTER TABLE section DROP CONSTRAINT section_type_ck,
  DROP COLUMN en_sommeil, DROP COLUMN objet_id, DROP COLUMN objet_type, DROP COLUMN type;
ALTER TABLE plan_analytique DROP CONSTRAINT plan_analytique_source_ck, DROP COLUMN source, DROP COLUMN rang;
ALTER TABLE plan_analytique ALTER COLUMN code TYPE varchar(10);
