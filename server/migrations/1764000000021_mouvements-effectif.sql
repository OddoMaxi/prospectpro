-- Lot 4, sous-lot 4.2 : profil entreprise et mouvements d'effectif (CDC § 8.6 ; PROD-RG-030, 032, 034, 035, 037 ;
-- CA-PROD-11, 13).

-- Up Migration

-- Mouvement déclaré par un gestionnaire (utilisateur) ou par le représentant habilité depuis son espace (tiers)
ALTER TABLE mouvement_effectif ALTER COLUMN declare_par DROP NOT NULL;
ALTER TABLE mouvement_effectif ADD COLUMN declare_par_tiers_id uuid REFERENCES tiers(id);
ALTER TABLE mouvement_effectif ADD CONSTRAINT mouvement_declarant_ck CHECK ((declare_par IS NULL) <> (declare_par_tiers_id IS NULL));
-- Changement de collège à effet différé (1er du mois suivant), sortie motivée, application tracée
ALTER TABLE mouvement_effectif ADD COLUMN college_cible_id uuid REFERENCES college(id);
ALTER TABLE mouvement_effectif ADD COLUMN motif varchar(200);
ALTER TABLE mouvement_effectif ADD COLUMN applique_le timestamptz;
ALTER TABLE mouvement_effectif ADD CONSTRAINT mouvement_college_ck CHECK (type <> 'CHANGEMENT_COLLEGE' OR college_cible_id IS NOT NULL);
CREATE INDEX mouvement_effectif_a_appliquer_idx ON mouvement_effectif (date_effet) WHERE applique_le IS NULL;

-- Notice d'information remise à l'adhérent (art. 222), acceptée avec le consentement décès (art. 193)
ALTER TABLE adhesion ADD COLUMN notice_document_id uuid REFERENCES document(id);
-- Désignation déléguée en attente de la confirmation par code de l'adhérent (PROD-RG-037)
ALTER TABLE adhesion ADD COLUMN designation_en_attente jsonb;

-- Down Migration

ALTER TABLE adhesion DROP COLUMN designation_en_attente;
ALTER TABLE adhesion DROP COLUMN notice_document_id;
DROP INDEX mouvement_effectif_a_appliquer_idx;
ALTER TABLE mouvement_effectif DROP CONSTRAINT mouvement_college_ck;
ALTER TABLE mouvement_effectif DROP COLUMN applique_le;
ALTER TABLE mouvement_effectif DROP COLUMN motif;
ALTER TABLE mouvement_effectif DROP COLUMN college_cible_id;
ALTER TABLE mouvement_effectif DROP CONSTRAINT mouvement_declarant_ck;
ALTER TABLE mouvement_effectif DROP COLUMN declare_par_tiers_id;
ALTER TABLE mouvement_effectif ALTER COLUMN declare_par SET NOT NULL;
