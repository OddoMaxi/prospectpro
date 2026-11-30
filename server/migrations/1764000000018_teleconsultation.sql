-- Lot 3, sous-lot 3.8 : téléconsultation (CDC § 9.12 ; SAN-RG-070 à 077 ; CA-SAN-21, 22, 25, 30).

-- Up Migration

-- Agenda du médecin : un créneau par début ; indisponibilité motivée
ALTER TABLE creneau ADD COLUMN motif_indisponibilite varchar(200);
ALTER TABLE creneau ADD CONSTRAINT creneau_duree_ck CHECK (duree_minutes BETWEEN 5 AND 120);
CREATE UNIQUE INDEX creneau_uk ON creneau (professionnel_id, debut) WHERE supprime_le IS NULL;
CREATE INDEX creneau_debut_idx ON creneau (debut) WHERE disponible;

-- Rendez-vous : réservé par l'assuré (espace) ou pour lui (agent, guichet), consentement, rappel, annulation,
-- remboursement du ticket modérateur payé à la structure, orientation vers les urgences, confirmation par code
ALTER TABLE rendez_vous ADD COLUMN reserve_par_type varchar(10) NOT NULL DEFAULT 'ASSURE' CHECK (reserve_par_type IN ('ASSURE', 'AGENT'));
-- L'assuré qui réserve dans son espace n'a pas de compte utilisateur : il est tracé par son tiers
ALTER TABLE rendez_vous ALTER COLUMN reserve_par DROP NOT NULL;
ALTER TABLE rendez_vous ADD COLUMN reserve_par_tiers_id uuid REFERENCES tiers(id);
ALTER TABLE rendez_vous ADD CONSTRAINT rendez_vous_reserve_par_ck CHECK ((reserve_par IS NULL) <> (reserve_par_tiers_id IS NULL));
ALTER TABLE rendez_vous ADD COLUMN motif varchar(300);
ALTER TABLE rendez_vous ADD COLUMN montant_tm bigint NOT NULL DEFAULT 0 CHECK (montant_tm >= 0);
ALTER TABLE rendez_vous ADD COLUMN remboursement_tm varchar(12) CHECK (remboursement_tm IN ('A_REMBOURSER', 'REMBOURSE'));
ALTER TABLE rendez_vous ADD COLUMN rappel_le timestamptz;
ALTER TABLE rendez_vous ADD COLUMN annule_le timestamptz;
ALTER TABLE rendez_vous ADD COLUMN motif_annulation varchar(300);
ALTER TABLE rendez_vous ADD COLUMN consentement_le timestamptz;
ALTER TABLE rendez_vous ADD COLUMN orientation varchar(300);
ALTER TABLE rendez_vous ADD COLUMN confirme_par_assure_le timestamptz;
-- Appel en cours (le journal d'appel, inaltérable, est écrit complet à la fin de l'appel)
ALTER TABLE rendez_vous ADD COLUMN appel_en_cours jsonb;
ALTER TABLE rendez_vous ADD CONSTRAINT rendez_vous_carte_fk FOREIGN KEY (carte_assure_id) REFERENCES carte_assure(id);
ALTER TABLE rendez_vous ADD CONSTRAINT rendez_vous_pec_fk FOREIGN KEY (prise_en_charge_id) REFERENCES prise_en_charge(id);
CREATE UNIQUE INDEX rendez_vous_creneau_uk ON rendez_vous (creneau_id) WHERE statut <> 'ANNULE';

-- Journal d'appel : WhatsApp vidéo ou bascule sur appel téléphonique (motif tracé)
ALTER TABLE appel_teleconsultation ADD CONSTRAINT appel_canal_ck CHECK (canal IN ('WHATSAPP_VIDEO', 'TELEPHONE'));
ALTER TABLE appel_teleconsultation ADD CONSTRAINT appel_rdv_fk FOREIGN KEY (rendez_vous_id) REFERENCES rendez_vous(id);
ALTER TABLE appel_teleconsultation ADD COLUMN motif_bascule varchar(300);
CREATE INDEX appel_rdv_idx ON appel_teleconsultation (rendez_vous_id);

-- Down Migration

DROP INDEX appel_rdv_idx;
ALTER TABLE appel_teleconsultation DROP COLUMN motif_bascule;
ALTER TABLE appel_teleconsultation DROP CONSTRAINT appel_rdv_fk;
ALTER TABLE appel_teleconsultation DROP CONSTRAINT appel_canal_ck;
DROP INDEX rendez_vous_creneau_uk;
ALTER TABLE rendez_vous DROP CONSTRAINT rendez_vous_pec_fk;
ALTER TABLE rendez_vous DROP CONSTRAINT rendez_vous_carte_fk;
ALTER TABLE rendez_vous DROP COLUMN appel_en_cours;
ALTER TABLE rendez_vous DROP COLUMN confirme_par_assure_le;
ALTER TABLE rendez_vous DROP COLUMN orientation;
ALTER TABLE rendez_vous DROP COLUMN consentement_le;
ALTER TABLE rendez_vous DROP COLUMN motif_annulation;
ALTER TABLE rendez_vous DROP COLUMN annule_le;
ALTER TABLE rendez_vous DROP COLUMN rappel_le;
ALTER TABLE rendez_vous DROP COLUMN remboursement_tm;
ALTER TABLE rendez_vous DROP COLUMN montant_tm;
ALTER TABLE rendez_vous DROP COLUMN motif;
ALTER TABLE rendez_vous DROP CONSTRAINT rendez_vous_reserve_par_ck;
ALTER TABLE rendez_vous DROP COLUMN reserve_par_tiers_id;
ALTER TABLE rendez_vous ALTER COLUMN reserve_par SET NOT NULL;
ALTER TABLE rendez_vous DROP COLUMN reserve_par_type;
DROP INDEX creneau_debut_idx;
DROP INDEX creneau_uk;
ALTER TABLE creneau DROP CONSTRAINT creneau_duree_ck;
ALTER TABLE creneau DROP COLUMN motif_indisponibilite;
