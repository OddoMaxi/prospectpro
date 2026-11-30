-- Lot 3, sous-lot 3.5 : ordonnances, pharmacie, examens (CDC § 9.7 étape 5, 9.8, 9.8.1 ; SAN-RG-023, 026, 030 à 035 ;
-- CA-SAN-05, 14, 16, 18).

-- Up Migration

-- Signature électronique d'une prescription par le professionnel authentifié (session ouverte avec second facteur) ;
-- écart : niveau absent du DD 1.1 (seuls CODE_USAGE_UNIQUE, CERTIFIEE_ANDE, MANUSCRITE_NUMERISEE y figurent)
ALTER DOMAIN niveau_signature DROP CONSTRAINT niveau_signature_check;
ALTER DOMAIN niveau_signature ADD CONSTRAINT niveau_signature_check CHECK (VALUE IN ('CODE_USAGE_UNIQUE', 'CERTIFIEE_ANDE', 'MANUSCRITE_NUMERISEE', 'SESSION_AUTHENTIFIEE'));

-- Traitement de longue durée : accord préalable du médecin-conseil (SAN-RG-026)
ALTER TABLE accord_prealable DROP CONSTRAINT accord_prealable_type_check;
ALTER TABLE accord_prealable ADD CONSTRAINT accord_prealable_type_check CHECK (type IN ('ACTE', 'HOSPITALISATION', 'PROLONGATION', 'ECART_DEVIS', 'ACCIDENT', 'URGENCE', 'TRAITEMENT_LONG'));

ALTER TABLE ordonnance ADD COLUMN police_assure_id uuid NOT NULL REFERENCES police_assure(id);
ALTER TABLE ordonnance ADD COLUMN document_id uuid REFERENCES document(id);
ALTER TABLE ordonnance ADD COLUMN duree_traitement_jours integer CHECK (duree_traitement_jours > 0);
ALTER TABLE ordonnance ADD COLUMN accord_prealable_id uuid REFERENCES accord_prealable(id);
CREATE INDEX ordonnance_assure_idx ON ordonnance (police_assure_id, statut, valide_jusqu_au);

-- CA-SAN-05 : jamais plus que la quantité prescrite, même servie en plusieurs fois
ALTER TABLE ligne_ordonnance ADD CONSTRAINT ligne_ordonnance_quantites_ck CHECK (quantite_prescrite > 0 AND quantite_servie >= 0 AND quantite_servie <= quantite_prescrite);
CREATE INDEX ligne_ordonnance_idx ON ligne_ordonnance (ordonnance_id);

ALTER TABLE bon_examen ADD COLUMN police_assure_id uuid NOT NULL REFERENCES police_assure(id);
ALTER TABLE bon_examen ADD COLUMN type varchar(10) NOT NULL CHECK (type IN ('ANALYSE', 'IMAGERIE', 'AUTRE'));
ALTER TABLE bon_examen ADD COLUMN emis_le timestamptz NOT NULL DEFAULT now();
ALTER TABLE bon_examen ADD COLUMN document_id uuid REFERENCES document(id);
ALTER TABLE bon_examen ADD COLUMN signature_preuve_id uuid REFERENCES dossier_preuve(id);
CREATE INDEX bon_examen_assure_idx ON bon_examen (police_assure_id, statut, valide_jusqu_au);
-- SAN-RG-035 : un examen n'est pas réalisé (ni facturé) deux fois sur le même bon
CREATE UNIQUE INDEX acte_bon_uk ON acte (bon_execute_id, acte_code) WHERE bon_execute_id IS NOT NULL AND statut NOT IN ('ANNULE', 'REJETE');

-- Dispensation : parts, réservation des compteurs et statut comme pour un acte
ALTER TABLE dispensation ADD COLUMN garantie_id uuid REFERENCES garantie(id);
ALTER TABLE dispensation ADD COLUMN delivre_par uuid NOT NULL REFERENCES utilisateur(id);
ALTER TABLE dispensation ADD COLUMN montant bigint NOT NULL DEFAULT 0 CHECK (montant >= 0);
ALTER TABLE dispensation ADD COLUMN part_compagnie bigint NOT NULL DEFAULT 0 CHECK (part_compagnie >= 0);
ALTER TABLE dispensation ADD COLUMN ticket_moderateur bigint NOT NULL DEFAULT 0 CHECK (ticket_moderateur >= 0);
ALTER TABLE dispensation ADD COLUMN part_non_couverte bigint NOT NULL DEFAULT 0 CHECK (part_non_couverte >= 0);
ALTER TABLE dispensation ADD COLUMN reservation jsonb;
ALTER TABLE dispensation ADD COLUMN motif varchar(300);
ALTER TABLE dispensation ADD COLUMN statut varchar(10) NOT NULL DEFAULT 'RESERVE' CHECK (statut IN ('RESERVE', 'VALIDE', 'ANNULE'));
ALTER TABLE dispensation ADD CONSTRAINT dispensation_quantite_ck CHECK (quantite > 0);
CREATE INDEX dispensation_pec_idx ON dispensation (prise_en_charge_id);

-- Down Migration

DROP INDEX dispensation_pec_idx;
ALTER TABLE dispensation DROP CONSTRAINT dispensation_quantite_ck;
ALTER TABLE dispensation DROP COLUMN statut;
ALTER TABLE dispensation DROP COLUMN motif;
ALTER TABLE dispensation DROP COLUMN reservation;
ALTER TABLE dispensation DROP COLUMN part_non_couverte;
ALTER TABLE dispensation DROP COLUMN ticket_moderateur;
ALTER TABLE dispensation DROP COLUMN part_compagnie;
ALTER TABLE dispensation DROP COLUMN montant;
ALTER TABLE dispensation DROP COLUMN delivre_par;
ALTER TABLE dispensation DROP COLUMN garantie_id;
DROP INDEX acte_bon_uk;
DROP INDEX bon_examen_assure_idx;
ALTER TABLE bon_examen DROP COLUMN signature_preuve_id;
ALTER TABLE bon_examen DROP COLUMN document_id;
ALTER TABLE bon_examen DROP COLUMN emis_le;
ALTER TABLE bon_examen DROP COLUMN type;
ALTER TABLE bon_examen DROP COLUMN police_assure_id;
DROP INDEX ligne_ordonnance_idx;
ALTER TABLE ligne_ordonnance DROP CONSTRAINT ligne_ordonnance_quantites_ck;
DROP INDEX ordonnance_assure_idx;
ALTER TABLE ordonnance DROP COLUMN accord_prealable_id;
ALTER TABLE ordonnance DROP COLUMN duree_traitement_jours;
ALTER TABLE ordonnance DROP COLUMN document_id;
ALTER TABLE ordonnance DROP COLUMN police_assure_id;
ALTER TABLE accord_prealable DROP CONSTRAINT accord_prealable_type_check;
ALTER TABLE accord_prealable ADD CONSTRAINT accord_prealable_type_check CHECK (type IN ('ACTE', 'HOSPITALISATION', 'PROLONGATION', 'ECART_DEVIS', 'ACCIDENT', 'URGENCE'));
ALTER DOMAIN niveau_signature DROP CONSTRAINT niveau_signature_check;
ALTER DOMAIN niveau_signature ADD CONSTRAINT niveau_signature_check CHECK (VALUE IN ('CODE_USAGE_UNIQUE', 'CERTIFIEE_ANDE', 'MANUSCRITE_NUMERISEE'));
