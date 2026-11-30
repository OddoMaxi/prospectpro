-- Lot 3, sous-lot 3.9 : annuaire des partenaires et mode dégradé (CDC § 9.11, 9.13 ; SAN-RG-060 à 063, 080, 081 ;
-- CA-SAN-23, 26).

-- Up Migration

-- Annuaire : recherche par ville et quartier (l'adresse du tiers est un texte libre) ; écart : absents du DD 1.1
ALTER TABLE prestataire ADD COLUMN ville varchar(80);
ALTER TABLE prestataire ADD COLUMN quartier varchar(80);
CREATE INDEX prestataire_ville_idx ON prestataire (lower(ville), lower(quartier)) WHERE statut = 'AGREE';

-- Mode dégradé : numéro enregistré unique, PIN de la structure protégé contre les essais répétés
CREATE UNIQUE INDEX prestataire_tel_degrade_uk ON prestataire (telephone_mode_degrade) WHERE telephone_mode_degrade IS NOT NULL AND supprime_le IS NULL;
ALTER TABLE prestataire ADD COLUMN pin_echecs integer NOT NULL DEFAULT 0;
ALTER TABLE prestataire ADD COLUMN pin_bloque_jusqu_au timestamptz;
ALTER TABLE carte_assure ADD COLUMN code_secours_defini_le timestamptz;

-- Down Migration

ALTER TABLE carte_assure DROP COLUMN code_secours_defini_le;
ALTER TABLE prestataire DROP COLUMN pin_bloque_jusqu_au;
ALTER TABLE prestataire DROP COLUMN pin_echecs;
DROP INDEX prestataire_tel_degrade_uk;
DROP INDEX prestataire_ville_idx;
ALTER TABLE prestataire DROP COLUMN quartier;
ALTER TABLE prestataire DROP COLUMN ville;
