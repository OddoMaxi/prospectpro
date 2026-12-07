-- Lot 4, sous-lot 4.5 : instruction et décision des sinistres (CDC § 10.4 ; SIN-RG-020 à 025 ; CA-SIN-01, 03).

-- Up Migration

-- SIN-RG-020 : résultat des contrôles automatiques à l'ouverture (moteur de droits), rejet proposé, alerte de sinistre précoce
ALTER TABLE sinistre ADD COLUMN controles jsonb NOT NULL DEFAULT '[]';
ALTER TABLE sinistre ADD COLUMN rejet_propose varchar(300);
ALTER TABLE sinistre ADD COLUMN precoce boolean NOT NULL DEFAULT false;
ALTER TABLE sinistre ADD COLUMN demande_decision_id uuid REFERENCES demande_validation(id);

-- SIN-RG-021 : la provision constituée à l'ouverture (barème) n'a pas d'auteur humain ; écart au DD (auteur obligatoire)
ALTER TABLE mouvement_provision ALTER COLUMN auteur_id DROP NOT NULL;

-- SIN-RG-022 : expertise médicale (objet, demande, conclusions chiffrées, date)
ALTER TABLE expertise ADD COLUMN objet varchar(300);
ALTER TABLE expertise ADD COLUMN demandee_le timestamptz NOT NULL DEFAULT now();
ALTER TABLE expertise ADD COLUMN conclusions_le timestamptz;

-- SIN-RG-023 : éléments du calcul (frais réels pour les frais de soins)
ALTER TABLE sinistre_garantie ADD COLUMN frais_reels bigint CHECK (frais_reels >= 0);
ALTER TABLE sinistre_garantie ADD COLUMN detail_calcul varchar(300);

-- SIN-RG-025 : clause invoquée par un rejet
ALTER TABLE decision_sinistre ADD COLUMN clause varchar(300);

-- Down Migration

ALTER TABLE decision_sinistre DROP COLUMN clause;
ALTER TABLE sinistre_garantie DROP COLUMN detail_calcul;
ALTER TABLE sinistre_garantie DROP COLUMN frais_reels;
ALTER TABLE expertise DROP COLUMN conclusions_le;
ALTER TABLE expertise DROP COLUMN demandee_le;
ALTER TABLE expertise DROP COLUMN objet;
UPDATE mouvement_provision SET auteur_id = (SELECT id FROM utilisateur ORDER BY cree_le LIMIT 1) WHERE auteur_id IS NULL;
ALTER TABLE mouvement_provision ALTER COLUMN auteur_id SET NOT NULL;
ALTER TABLE sinistre DROP COLUMN demande_decision_id;
ALTER TABLE sinistre DROP COLUMN precoce;
ALTER TABLE sinistre DROP COLUMN rejet_propose;
ALTER TABLE sinistre DROP COLUMN controles;
