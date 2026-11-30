-- Lot 3, sous-lot 3.7 : carnet de santé numérique chiffré et secret médical (CDC § 9.10 ; SAN-RG-036, 050 à 056 ;
-- CA-SAN-04, 12, 13, 14, 29).

-- Up Migration

-- Entrée du carnet : contenu chiffré (AES-256-GCM, domaine « santé »), structure de l'auteur, catégorie sensible,
-- prescription ou bon d'origine (vue de l'exécutant et du pharmacien)
ALTER TABLE carnet_entree ADD CONSTRAINT carnet_entree_type_ck CHECK (type IN ('CONSULTATION', 'DIAGNOSTIC', 'ANTECEDENT', 'ALLERGIE', 'TRAITEMENT', 'ORDONNANCE', 'BON_EXAMEN', 'RESULTAT', 'NOTE'));
ALTER TABLE carnet_entree ADD COLUMN prestataire_id uuid REFERENCES prestataire(id);
ALTER TABLE carnet_entree ADD COLUMN categorie varchar(40);
ALTER TABLE carnet_entree ADD COLUMN ordonnance_id uuid REFERENCES ordonnance(id);
ALTER TABLE carnet_entree ADD COLUMN bon_examen_id uuid REFERENCES bon_examen(id);
ALTER TABLE carnet_entree ADD CONSTRAINT carnet_entree_sensible_ck CHECK (sensible = (categorie IS NOT NULL));
CREATE INDEX carnet_entree_tiers_idx ON carnet_entree (tiers_id, cree_le);

-- SAN-RG-056 : masquage d'une entrée sensible par l'assuré, historisé (le carnet lui-même est inaltérable)
CREATE TABLE carnet_masquage (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  cree_le timestamptz NOT NULL DEFAULT now(),
  cree_par uuid REFERENCES utilisateur(id),
  entree_id uuid NOT NULL REFERENCES carnet_entree(id),
  tiers_id uuid NOT NULL REFERENCES tiers(id),
  masque boolean NOT NULL
);
COMMENT ON TABLE carnet_masquage IS 'Masquage d''une entrée sensible du carnet par l''assuré : la dernière décision vaut. [SAN-RG-056 ; écart : absent du DD 1.1.]';
CREATE INDEX carnet_masquage_idx ON carnet_masquage (entree_id, cree_le DESC);
CREATE TRIGGER carnet_masquage_journal BEFORE UPDATE OR DELETE ON carnet_masquage FOR EACH ROW EXECUTE FUNCTION interdire_modification_journal();

-- Journal des accès : structure, vue appliquée, accès refusé (CA-SAN-04) ; empreinte chaînée par personne
ALTER TABLE journal_acces_carnet ADD COLUMN prestataire_id uuid REFERENCES prestataire(id);
ALTER TABLE journal_acces_carnet ADD COLUMN vue varchar(20);
ALTER TABLE journal_acces_carnet ADD COLUMN refuse boolean NOT NULL DEFAULT false;
CREATE INDEX journal_acces_carnet_tiers_idx ON journal_acces_carnet (tiers_id, horodatage);

-- Down Migration

DROP INDEX journal_acces_carnet_tiers_idx;
ALTER TABLE journal_acces_carnet DROP COLUMN refuse;
ALTER TABLE journal_acces_carnet DROP COLUMN vue;
ALTER TABLE journal_acces_carnet DROP COLUMN prestataire_id;
DROP TABLE carnet_masquage;
DROP INDEX carnet_entree_tiers_idx;
ALTER TABLE carnet_entree DROP CONSTRAINT carnet_entree_sensible_ck;
ALTER TABLE carnet_entree DROP COLUMN bon_examen_id;
ALTER TABLE carnet_entree DROP COLUMN ordonnance_id;
ALTER TABLE carnet_entree DROP COLUMN categorie;
ALTER TABLE carnet_entree DROP COLUMN prestataire_id;
ALTER TABLE carnet_entree DROP CONSTRAINT carnet_entree_type_ck;
