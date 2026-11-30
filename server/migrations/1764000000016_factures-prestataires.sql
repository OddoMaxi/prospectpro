-- Lot 3, sous-lot 3.6 : factures et paiement des prestataires (CDC § 9.9 ; SAN-RG-008, 040 à 046 ; CA-SAN-06, 07, 10, 19).

-- Up Migration

-- Facture de prestation (une par prise en charge close) : détail des montants, personne couverte, examen d'une ligne
ALTER TABLE facture_prestation ADD COLUMN police_assure_id uuid NOT NULL REFERENCES police_assure(id);
ALTER TABLE facture_prestation ADD COLUMN montant_total bigint NOT NULL DEFAULT 0 CHECK (montant_total >= 0);
ALTER TABLE facture_prestation ADD COLUMN reste_assure bigint NOT NULL DEFAULT 0 CHECK (reste_assure >= 0);
ALTER TABLE facture_prestation ADD COLUMN examinee_par uuid REFERENCES utilisateur(id);
ALTER TABLE facture_prestation ADD COLUMN examinee_le timestamptz;
ALTER TABLE facture_prestation ADD CONSTRAINT facture_prestation_montant_ck CHECK (montant_compagnie > 0);
ALTER TABLE facture_prestation ADD CONSTRAINT facture_prestation_pec_uk UNIQUE (prise_en_charge_id);
ALTER TABLE facture_prestation ADD CONSTRAINT facture_prestation_rejet_ck CHECK (statut_controle = 'CONFORME' OR motif_rejet IS NOT NULL);
-- Une ligne rejetée ou à examiner n'entre pas dans une facture mensuelle
ALTER TABLE facture_prestation ADD CONSTRAINT facture_prestation_mensuelle_ck CHECK (facture_mensuelle_id IS NULL OR statut_controle = 'CONFORME');
CREATE INDEX facture_prestation_prestataire_idx ON facture_prestation (prestataire_id, statut_controle, facture_mensuelle_id);

ALTER TABLE facture_mensuelle ADD COLUMN document_id uuid REFERENCES document(id);
ALTER TABLE facture_mensuelle ADD COLUMN valide_le timestamptz;
ALTER TABLE facture_mensuelle ADD COLUMN paye_le timestamptz;
ALTER TABLE facture_mensuelle ADD CONSTRAINT facture_mensuelle_montant_ck CHECK (montant >= 0);

ALTER TABLE contestation_ligne ADD COLUMN facture_mensuelle_id uuid NOT NULL REFERENCES facture_mensuelle(id);
ALTER TABLE contestation_ligne ADD COLUMN decide_le timestamptz;
ALTER TABLE contestation_ligne ADD COLUMN motif_decision text;
ALTER TABLE contestation_ligne ADD CONSTRAINT contestation_decision_ck CHECK (decision IN ('ACCEPTEE', 'REJETEE'));

-- Down Migration

ALTER TABLE contestation_ligne DROP CONSTRAINT contestation_decision_ck;
ALTER TABLE contestation_ligne DROP COLUMN motif_decision;
ALTER TABLE contestation_ligne DROP COLUMN decide_le;
ALTER TABLE contestation_ligne DROP COLUMN facture_mensuelle_id;
ALTER TABLE facture_mensuelle DROP CONSTRAINT facture_mensuelle_montant_ck;
ALTER TABLE facture_mensuelle DROP COLUMN paye_le;
ALTER TABLE facture_mensuelle DROP COLUMN valide_le;
ALTER TABLE facture_mensuelle DROP COLUMN document_id;
DROP INDEX facture_prestation_prestataire_idx;
ALTER TABLE facture_prestation DROP CONSTRAINT facture_prestation_mensuelle_ck;
ALTER TABLE facture_prestation DROP CONSTRAINT facture_prestation_rejet_ck;
ALTER TABLE facture_prestation DROP CONSTRAINT facture_prestation_pec_uk;
ALTER TABLE facture_prestation DROP CONSTRAINT facture_prestation_montant_ck;
ALTER TABLE facture_prestation DROP COLUMN examinee_le;
ALTER TABLE facture_prestation DROP COLUMN examinee_par;
ALTER TABLE facture_prestation DROP COLUMN reste_assure;
ALTER TABLE facture_prestation DROP COLUMN montant_total;
ALTER TABLE facture_prestation DROP COLUMN police_assure_id;
