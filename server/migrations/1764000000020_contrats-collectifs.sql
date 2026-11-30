-- Lot 4, sous-lot 4.1 : contrat collectif et émission (CDC § 8.6 ; PROD-RG-030, 031, 035, 036, 080 ; CA-PROD-08, 20).

-- Up Migration

-- Représentants habilités du souscripteur (profil entreprise ou groupement, déclarants) ; écart : absent du DD 1.1
CREATE TABLE representant_collectif (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  cree_le timestamptz NOT NULL DEFAULT now(),
  cree_par uuid REFERENCES utilisateur(id),
  modifie_le timestamptz,
  modifie_par uuid REFERENCES utilisateur(id),
  version_ligne integer NOT NULL DEFAULT 1,
  supprime_le timestamptz,
  police_id uuid NOT NULL REFERENCES police(id),
  tiers_id uuid NOT NULL REFERENCES tiers(id),
  fonction varchar(80) NOT NULL,
  gere_effectif boolean NOT NULL,
  declarant boolean NOT NULL,
  date_debut date NOT NULL,
  date_fin date,
  CONSTRAINT representant_collectif_role_ck CHECK (gere_effectif OR declarant)
);
COMMENT ON TABLE representant_collectif IS 'Représentant habilité d''un contrat collectif : gestion de l''effectif (profil entreprise ou groupement) et déclaration des sinistres. [PROD-RG-030, SIN-RG-001 ; écart : absent du DD 1.1.]';
CREATE UNIQUE INDEX representant_collectif_uk ON representant_collectif (police_id, tiers_id) WHERE date_fin IS NULL AND supprime_le IS NULL;
CREATE TRIGGER representant_collectif_ins BEFORE INSERT ON representant_collectif FOR EACH ROW EXECUTE FUNCTION colonnes_techniques_insert();
CREATE TRIGGER representant_collectif_upd BEFORE UPDATE ON representant_collectif FOR EACH ROW EXECUTE FUNCTION colonnes_techniques_update();
CREATE TRIGGER representant_collectif_del BEFORE DELETE ON representant_collectif FOR EACH ROW EXECUTE FUNCTION interdire_suppression();

-- Conditions particulières du collectif : date d'effet, clause bénéficiaire collective (par catégories), intervenant titulaire
ALTER TABLE police ADD COLUMN clause_collective text;
ALTER TABLE police ADD COLUMN date_effet_proposee date;
ALTER TABLE police ADD COLUMN titulaire_propose_id uuid REFERENCES intervenant(id);
ALTER TABLE police ADD CONSTRAINT police_collectif_ck CHECK (NOT contrat_collectif OR (nature_lien_collectif IS NOT NULL AND adhesion_obligatoire IS NOT NULL AND designation_deleguee IS NOT NULL));

ALTER TABLE college ADD CONSTRAINT college_tarifs_ck CHECK (tarif_adulte > 0 AND tarif_enfant >= 0);
ALTER TABLE adhesion ADD COLUMN nature_lien varchar(60) NOT NULL DEFAULT '';
CREATE UNIQUE INDEX adhesion_tiers_uk ON adhesion (police_id, tiers_id) WHERE date_sortie IS NULL AND supprime_le IS NULL;

-- Appel de prime : document, quittance et date d'émission ; paiements reçus (virements) en encaissements en attente
ALTER TABLE appel_prime ADD COLUMN document_id uuid REFERENCES document(id);
ALTER TABLE appel_prime ADD COLUMN quittance_id uuid REFERENCES quittance(id);
ALTER TABLE appel_prime ADD COLUMN emis_le date NOT NULL DEFAULT current_date;
ALTER TABLE appel_prime ADD COLUMN detail jsonb;
ALTER TABLE appel_prime ADD CONSTRAINT appel_prime_montants_ck CHECK (montant > 0 AND montant_recu >= 0 AND montant_recu <= montant);
ALTER TABLE encaissement_attente ADD COLUMN appel_prime_id uuid REFERENCES appel_prime(id);

-- Down Migration

ALTER TABLE encaissement_attente DROP COLUMN appel_prime_id;
ALTER TABLE appel_prime DROP CONSTRAINT appel_prime_montants_ck;
ALTER TABLE appel_prime DROP COLUMN detail;
ALTER TABLE appel_prime DROP COLUMN emis_le;
ALTER TABLE appel_prime DROP COLUMN quittance_id;
ALTER TABLE appel_prime DROP COLUMN document_id;
DROP INDEX adhesion_tiers_uk;
ALTER TABLE adhesion DROP COLUMN nature_lien;
ALTER TABLE college DROP CONSTRAINT college_tarifs_ck;
ALTER TABLE police DROP CONSTRAINT police_collectif_ck;
ALTER TABLE police DROP COLUMN titulaire_propose_id;
ALTER TABLE police DROP COLUMN date_effet_proposee;
ALTER TABLE police DROP COLUMN clause_collective;
DROP TABLE representant_collectif;
