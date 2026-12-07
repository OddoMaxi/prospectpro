-- Lot 4, sous-lot 4.6 : offre, règlement et recours (CDC § 10.5 ; SIN-RG-030 à 038 ; CA-SIN-04, 05, 11, 12).

-- Up Migration

-- SIN-RG-030 : offre (montant, statut) ; chaque part a son propre document, accepté par code par son signataire
ALTER TABLE offre_indemnite ADD COLUMN montant_total bigint NOT NULL DEFAULT 0;
ALTER TABLE offre_indemnite ADD COLUMN statut varchar(12) NOT NULL DEFAULT 'ENVOYEE' CHECK (statut IN ('ENVOYEE', 'ACCEPTEE', 'PAYEE'));

-- SIN-RG-031, 038 : quotité et garanties de chaque part, dette constatée (EVT-10), tuteur désigné par décision de justice
ALTER TABLE beneficiaire_reglement ADD COLUMN quotite numeric(7,4);
ALTER TABLE beneficiaire_reglement ADD COLUMN document_id uuid REFERENCES document(id);
ALTER TABLE beneficiaire_reglement ADD COLUMN detail jsonb NOT NULL DEFAULT '[]';
ALTER TABLE beneficiaire_reglement ADD COLUMN accepte_le timestamptz;
ALTER TABLE beneficiaire_reglement ADD COLUMN ecriture_dette_id uuid REFERENCES ecriture(id);
ALTER TABLE beneficiaire_reglement ADD COLUMN decision_tutelle_document_id uuid REFERENCES document(id);
ALTER TABLE beneficiaire_reglement ADD CONSTRAINT beneficiaire_reglement_montant_ck CHECK (montant >= 0);

-- SIN-RG-033 : réouverture motivée et validée
ALTER TABLE sinistre ADD COLUMN clos_le timestamptz;
ALTER TABLE sinistre ADD COLUMN motif_reouverture varchar(300);

-- SIN-RG-034 : maintien des garanties santé des ayants droit au décès de l'assuré principal (paramètre du produit)
ALTER TABLE produit ADD COLUMN maintien_ayants_droit_deces boolean NOT NULL DEFAULT true;

-- SIN-RG-035 : recours (montant ouvert = sommes versées), relances, écritures de reconnaissance et d'encaissement
ALTER TABLE recours ADD COLUMN motif varchar(300);
ALTER TABLE recours ADD COLUMN derniere_relance_le timestamptz;
ALTER TABLE recours ADD COLUMN ecriture_reconnaissance_id uuid REFERENCES ecriture(id);
ALTER TABLE recours ADD CONSTRAINT recours_statut_ck CHECK (statut IN ('OUVERT', 'RECONNU', 'ENCAISSE', 'ABANDONNE'));
ALTER TABLE recours ADD CONSTRAINT recours_montants_ck CHECK (montant_reconnu IS NULL OR montant_reconnu <= montant_reclame);

-- Down Migration

ALTER TABLE recours DROP CONSTRAINT recours_montants_ck;
ALTER TABLE recours DROP CONSTRAINT recours_statut_ck;
ALTER TABLE recours DROP COLUMN ecriture_reconnaissance_id;
ALTER TABLE recours DROP COLUMN derniere_relance_le;
ALTER TABLE recours DROP COLUMN motif;
ALTER TABLE produit DROP COLUMN maintien_ayants_droit_deces;
ALTER TABLE sinistre DROP COLUMN motif_reouverture;
ALTER TABLE sinistre DROP COLUMN clos_le;
ALTER TABLE beneficiaire_reglement DROP CONSTRAINT beneficiaire_reglement_montant_ck;
ALTER TABLE beneficiaire_reglement DROP COLUMN decision_tutelle_document_id;
ALTER TABLE beneficiaire_reglement DROP COLUMN ecriture_dette_id;
ALTER TABLE beneficiaire_reglement DROP COLUMN accepte_le;
ALTER TABLE beneficiaire_reglement DROP COLUMN detail;
ALTER TABLE beneficiaire_reglement DROP COLUMN quotite;
ALTER TABLE beneficiaire_reglement DROP COLUMN document_id;
ALTER TABLE offre_indemnite DROP COLUMN statut;
ALTER TABLE offre_indemnite DROP COLUMN montant_total;
