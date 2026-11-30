-- Lot 4, sous-lot 4.3 : régularisations et vie du contrat collectif (CDC § 8.6 ; PROD-RG-031, 033, 038, 039 ;
-- CA-PROD-09, 10, 14, 21).

-- Up Migration

-- Régularisation : détail par mouvement, taxes, document (appel ou avis de remboursement), statut de son règlement
ALTER TABLE regularisation ADD COLUMN taxes bigint NOT NULL DEFAULT 0;
ALTER TABLE regularisation ADD COLUMN detail jsonb NOT NULL DEFAULT '[]';
ALTER TABLE regularisation ADD COLUMN document_id uuid REFERENCES document(id);
ALTER TABLE regularisation ADD COLUMN statut varchar(15) NOT NULL DEFAULT 'A_PAYER' CHECK (statut IN ('A_PAYER', 'PAYEE', 'A_REMBOURSER', 'REMBOURSEMENT_ORDONNANCE', 'REMBOURSEE', 'NULLE'));
ALTER TABLE regularisation ADD CONSTRAINT regularisation_solde_ck CHECK (solde_net = prime_entrees - ristourne_sorties);

-- Exclusion d'un adhérent (art. 221) : échéance de sa part et lettre de mise en demeure du souscripteur
ALTER TABLE adhesion ADD COLUMN echeance_part date;
ALTER TABLE adhesion ADD CONSTRAINT adhesion_exclusion_ck CHECK (exclusion_motif IS NULL OR date_sortie IS NOT NULL);

-- Remboursement d'un virement resté en attente (proposition abandonnée) : ordre de paiement, statut
ALTER TABLE encaissement_attente ADD COLUMN ordre_paiement_id uuid REFERENCES ordre_paiement(id);

-- Down Migration

ALTER TABLE encaissement_attente DROP COLUMN ordre_paiement_id;
ALTER TABLE adhesion DROP CONSTRAINT adhesion_exclusion_ck;
ALTER TABLE adhesion DROP COLUMN echeance_part;
ALTER TABLE regularisation DROP CONSTRAINT regularisation_solde_ck;
ALTER TABLE regularisation DROP COLUMN statut;
ALTER TABLE regularisation DROP COLUMN document_id;
ALTER TABLE regularisation DROP COLUMN detail;
ALTER TABLE regularisation DROP COLUMN taxes;
