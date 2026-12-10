-- Lot 5, sous-lot 5.5 : conformité avancée (CDC chapitre 12 ; CONF-RG-001 à 008 ; CA-CONF-01 à 04).

-- Up Migration

-- CONF-RG-003 : suspension des opérations financières d'un tiers jusqu'à décision de la Conformité ;
-- CONF-RG-006 : limitation du traitement ; effacement (données non nécessaires effacées, le reste archivé et isolé)
ALTER TABLE tiers ADD COLUMN operations_suspendues boolean NOT NULL DEFAULT false;
ALTER TABLE tiers ADD COLUMN traitement_limite boolean NOT NULL DEFAULT false;
ALTER TABLE tiers ADD COLUMN efface_le timestamptz;

-- CONF-RG-001, 002 : dossier de vigilance rattaché au dossier de souscription, validé par le responsable conformité
ALTER TABLE dossier_vigilance ADD COLUMN dossier_souscription_id uuid REFERENCES dossier_souscription(id);
ALTER TABLE dossier_vigilance ADD COLUMN statut varchar(20) NOT NULL DEFAULT 'VALIDE';
ALTER TABLE dossier_vigilance ADD COLUMN criteres jsonb NOT NULL DEFAULT '{}';
ALTER TABLE dossier_vigilance ADD COLUMN valide_le timestamptz;
ALTER TABLE dossier_vigilance ADD COLUMN decision_motif text;
ALTER TABLE dossier_vigilance ADD CONSTRAINT dossier_vigilance_niveau_ck CHECK (niveau IN ('SIMPLIFIEE', 'STANDARD', 'RENFORCEE'));
ALTER TABLE dossier_vigilance ADD CONSTRAINT dossier_vigilance_statut_ck CHECK (statut IN ('A_VALIDER', 'VALIDE', 'REFUSE'));
CREATE UNIQUE INDEX dossier_vigilance_dossier_uk ON dossier_vigilance (dossier_souscription_id) WHERE supprime_le IS NULL;

-- CONF-RG-003 : entrées normalisées pour le rapprochement ; un nouvel import d'une source remplace la précédente
ALTER TABLE liste_sanctions ADD COLUMN reference varchar(60);
ALTER TABLE liste_sanctions ADD COLUMN nom_normalise varchar(200);
CREATE INDEX liste_sanctions_actives ON liste_sanctions (source) WHERE supprime_le IS NULL;
ALTER TABLE criblage ADD CONSTRAINT criblage_statut_ck CHECK (statut IN ('A_EXAMINER', 'FAUX_POSITIF', 'CONFIRME'));
CREATE UNIQUE INDEX criblage_uk ON criblage (tiers_id, liste_sanctions_id) WHERE supprime_le IS NULL;

-- CONF-RG-005 : déclaration en journal (ajout seul) ; seule la date de transmission peut être portée, une fois
ALTER TABLE declaration_soupcon ADD COLUMN reference varchar(20);
CREATE OR REPLACE FUNCTION declaration_soupcon_transmission() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN RAISE EXCEPTION 'Déclaration de soupçon : suppression interdite'; END IF;
  IF OLD.transmise_le IS NULL AND NEW.transmise_le IS NOT NULL
     AND (to_jsonb(NEW) - 'transmise_le') = (to_jsonb(OLD) - 'transmise_le') THEN RETURN NEW; END IF;
  RAISE EXCEPTION 'Déclaration de soupçon : seule la date de transmission peut être portée, une seule fois';
END $$;
DROP TRIGGER declaration_soupcon_journal ON declaration_soupcon;
CREATE TRIGGER declaration_soupcon_journal BEFORE UPDATE OR DELETE ON declaration_soupcon FOR EACH ROW EXECUTE FUNCTION declaration_soupcon_transmission();

-- CONF-RG-006 : un consentement actif par personne et par type
ALTER TABLE consentement_donnees ADD CONSTRAINT consentement_donnees_type_ck CHECK (type IN ('DONNEES_PERSONNELLES', 'DONNEES_SANTE'));
CREATE UNIQUE INDEX consentement_donnees_actif_uk ON consentement_donnees (tiers_id, type) WHERE retire_le IS NULL AND supprime_le IS NULL;

-- CONF-RG-006, CA-CONF-04 : demande d'exercice de droits, traitée dans le module des réclamations
ALTER TABLE demande_droit ADD COLUMN statut varchar(20) NOT NULL DEFAULT 'RECUE';
ALTER TABLE demande_droit ADD COLUMN traite_le timestamptz;
ALTER TABLE demande_droit ADD COLUMN traite_par uuid REFERENCES utilisateur(id);
ALTER TABLE demande_droit ADD COLUMN reponse_document_id uuid REFERENCES document(id);
ALTER TABLE demande_droit ADD COLUMN precisions text;
ALTER TABLE demande_droit ADD CONSTRAINT demande_droit_droit_ck CHECK (droit IN ('ACCES', 'RECTIFICATION', 'OPPOSITION', 'LIMITATION', 'EFFACEMENT'));
ALTER TABLE demande_droit ADD CONSTRAINT demande_droit_statut_ck CHECK (statut IN ('RECUE', 'TRAITEE', 'REFUSEE'));

-- CA-CONF-04, CONF-RG-007 : données soumises à conservation légale, archivées chiffrées et isolées jusqu'à leur purge
CREATE TABLE archive_isolee (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  cree_le timestamptz NOT NULL DEFAULT now(),
  cree_par uuid REFERENCES utilisateur(id),
  modifie_le timestamptz,
  modifie_par uuid REFERENCES utilisateur(id),
  version_ligne integer NOT NULL DEFAULT 1,
  supprime_le timestamptz,
  tiers_id uuid NOT NULL REFERENCES tiers(id),
  demande_droit_id uuid REFERENCES demande_droit(id),
  categorie varchar(40) NOT NULL,
  motif varchar(300) NOT NULL,
  contenu text,
  conserver_jusqu_au date NOT NULL,
  purge_le timestamptz
);
COMMENT ON TABLE archive_isolee IS 'Archive isolée. Données soumises à une obligation légale de conservation, retirées des fiches actives, chiffrées, purgées à l’échéance. [CONF-RG-006, 007 ; CA-CONF-04.]';
CREATE TRIGGER archive_isolee_ins BEFORE INSERT ON archive_isolee FOR EACH ROW EXECUTE FUNCTION colonnes_techniques_insert();
CREATE TRIGGER archive_isolee_upd BEFORE UPDATE ON archive_isolee FOR EACH ROW EXECUTE FUNCTION colonnes_techniques_update();
CREATE TRIGGER archive_isolee_del BEFORE DELETE ON archive_isolee FOR EACH ROW EXECUTE FUNCTION interdire_suppression();

-- CONF-RG-007 : purge des dossiers de souscription non aboutis
ALTER TABLE dossier_souscription ADD COLUMN purge_le timestamptz;

-- Down Migration
ALTER TABLE dossier_souscription DROP COLUMN purge_le;
DROP TABLE archive_isolee;
ALTER TABLE demande_droit DROP CONSTRAINT demande_droit_statut_ck, DROP CONSTRAINT demande_droit_droit_ck,
  DROP COLUMN precisions, DROP COLUMN reponse_document_id, DROP COLUMN traite_par, DROP COLUMN traite_le, DROP COLUMN statut;
DROP INDEX consentement_donnees_actif_uk;
ALTER TABLE consentement_donnees DROP CONSTRAINT consentement_donnees_type_ck;
DROP TRIGGER declaration_soupcon_journal ON declaration_soupcon;
CREATE TRIGGER declaration_soupcon_journal BEFORE UPDATE OR DELETE ON declaration_soupcon FOR EACH ROW EXECUTE FUNCTION interdire_modification_journal();
DROP FUNCTION declaration_soupcon_transmission();
ALTER TABLE declaration_soupcon DROP COLUMN reference;
DROP INDEX criblage_uk;
ALTER TABLE criblage DROP CONSTRAINT criblage_statut_ck;
DROP INDEX liste_sanctions_actives;
ALTER TABLE liste_sanctions DROP COLUMN nom_normalise, DROP COLUMN reference;
DROP INDEX dossier_vigilance_dossier_uk;
ALTER TABLE dossier_vigilance DROP CONSTRAINT dossier_vigilance_statut_ck, DROP CONSTRAINT dossier_vigilance_niveau_ck,
  DROP COLUMN decision_motif, DROP COLUMN valide_le, DROP COLUMN criteres, DROP COLUMN statut, DROP COLUMN dossier_souscription_id;
ALTER TABLE tiers DROP COLUMN efface_le, DROP COLUMN traitement_limite, DROP COLUMN operations_suspendues;
