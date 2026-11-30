-- Lot 3, sous-lot 3.4 : prises en charge (CDC § 9.7, 9.7.1 ; SAN-RG-024, 090 à 093 ; CA-SAN-09, 15, 17, 27, 31, 32).

-- Up Migration

-- Prise en charge : personne couverte (la carte peut être remplacée pendant la prise en charge), photo comparée,
-- expiration de l'urgence provisoire, examen de la qualification « accident », clôture et annulation
ALTER TABLE prise_en_charge ADD COLUMN police_assure_id uuid REFERENCES police_assure(id);
ALTER TABLE prise_en_charge ADD COLUMN photo_comparee boolean NOT NULL DEFAULT false;
ALTER TABLE prise_en_charge ADD COLUMN provisoire_jusqu_au timestamptz;
ALTER TABLE prise_en_charge ADD COLUMN circonstances_accident text;
ALTER TABLE prise_en_charge ADD COLUMN accident_statut varchar(20) CHECK (accident_statut IN ('RATTACHE', 'A_EXAMINER', 'CONFIRME', 'REQUALIFIE'));
ALTER TABLE prise_en_charge ADD COLUMN cloturee_le timestamptz;
ALTER TABLE prise_en_charge ADD COLUMN cloturee_par uuid REFERENCES utilisateur(id);
ALTER TABLE prise_en_charge ADD COLUMN motif_annulation varchar(300);
ALTER TABLE prise_en_charge ADD CONSTRAINT pec_urgence_ck CHECK (code_assure_verifie OR type IN ('URGENCE', 'MODE_DEGRADE'));
ALTER TABLE prise_en_charge ADD CONSTRAINT pec_motif_urgence_ck CHECK (type <> 'URGENCE' OR length(trim(motif_urgence)) > 0);
ALTER TABLE prise_en_charge ADD CONSTRAINT pec_accident_ck CHECK (qualification_accident = (accident_statut IS NOT NULL));
CREATE INDEX prise_en_charge_assure_idx ON prise_en_charge (police_assure_id, ouverte_le);
CREATE INDEX prise_en_charge_prestataire_idx ON prise_en_charge (prestataire_id, statut);

-- Acte : statut, montant présenté, réservation des compteurs, accord préalable, urgence, spécialité du professionnel
ALTER TABLE acte ADD COLUMN statut varchar(20) NOT NULL DEFAULT 'RESERVE' CHECK (statut IN ('RESERVE', 'EN_ATTENTE_ACCORD', 'VALIDE', 'ANNULE', 'REJETE'));
ALTER TABLE acte ADD COLUMN montant bigint NOT NULL DEFAULT 0 CHECK (montant >= 0);
ALTER TABLE acte ADD COLUMN motif varchar(300);
ALTER TABLE acte ADD COLUMN reservation jsonb;
ALTER TABLE acte ADD COLUMN accord_prealable_id uuid REFERENCES accord_prealable(id);
ALTER TABLE acte ADD COLUMN urgent boolean NOT NULL DEFAULT false;
ALTER TABLE acte ADD COLUMN specialite varchar(100);
ALTER TABLE acte ADD COLUMN realise_le timestamptz NOT NULL DEFAULT now();
ALTER TABLE acte ADD CONSTRAINT acte_parts_ck CHECK (part_compagnie >= 0 AND ticket_moderateur >= 0 AND part_non_couverte >= 0);
CREATE INDEX acte_pec_idx ON acte (prise_en_charge_id);

-- Accord préalable : objet de la demande (acte, hospitalisation, prolongation, écart sur devis, qualification accident, urgence)
ALTER TABLE accord_prealable ADD COLUMN type varchar(20) NOT NULL DEFAULT 'ACTE' CHECK (type IN ('ACTE', 'HOSPITALISATION', 'PROLONGATION', 'ECART_DEVIS', 'ACCIDENT', 'URGENCE'));
ALTER TABLE accord_prealable ADD COLUMN donnees jsonb;
ALTER TABLE accord_prealable ADD COLUMN demande_par uuid REFERENCES utilisateur(id);
CREATE INDEX accord_prealable_statut_idx ON accord_prealable (statut, demande_le);

-- Down Migration

DROP INDEX accord_prealable_statut_idx;
ALTER TABLE accord_prealable DROP COLUMN demande_par;
ALTER TABLE accord_prealable DROP COLUMN donnees;
ALTER TABLE accord_prealable DROP COLUMN type;
DROP INDEX acte_pec_idx;
ALTER TABLE acte DROP CONSTRAINT acte_parts_ck;
ALTER TABLE acte DROP COLUMN realise_le;
ALTER TABLE acte DROP COLUMN specialite;
ALTER TABLE acte DROP COLUMN urgent;
ALTER TABLE acte DROP COLUMN accord_prealable_id;
ALTER TABLE acte DROP COLUMN reservation;
ALTER TABLE acte DROP COLUMN motif;
ALTER TABLE acte DROP COLUMN montant;
ALTER TABLE acte DROP COLUMN statut;
DROP INDEX prise_en_charge_prestataire_idx;
DROP INDEX prise_en_charge_assure_idx;
ALTER TABLE prise_en_charge DROP CONSTRAINT pec_accident_ck;
ALTER TABLE prise_en_charge DROP CONSTRAINT pec_motif_urgence_ck;
ALTER TABLE prise_en_charge DROP CONSTRAINT pec_urgence_ck;
ALTER TABLE prise_en_charge DROP COLUMN motif_annulation;
ALTER TABLE prise_en_charge DROP COLUMN cloturee_par;
ALTER TABLE prise_en_charge DROP COLUMN cloturee_le;
ALTER TABLE prise_en_charge DROP COLUMN accident_statut;
ALTER TABLE prise_en_charge DROP COLUMN circonstances_accident;
ALTER TABLE prise_en_charge DROP COLUMN provisoire_jusqu_au;
ALTER TABLE prise_en_charge DROP COLUMN photo_comparee;
ALTER TABLE prise_en_charge DROP COLUMN police_assure_id;
