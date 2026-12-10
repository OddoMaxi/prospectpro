# Prospect Pro – Cahier de recette des lots 1 à 5

Version 1.1 – sous-lots 5.6 et 5.7 (analytique). Référentiel : cahier des charges V1.4, dictionnaire des données 1.1, maquettes V1.4. L'application installable (Flutter) est hors périmètre : elle sera recettée à la fin du projet ; l'application agent est recettée dans sa version web.

## 1. Résultat

| Élément | Résultat |
|---|---|
| Tests automatisés (serveur, base PostgreSQL réelle) | 298 tests, tous réussis |
| Critères d'acceptation du CDC (CA-*) | 154 sur 154 vérifiés par un test nommé (CA-FIN-16 couvert par le sous-lot analytique 5.7) |
| Contrôles d'intégrité sur le jeu d'essai | 15 contrôles : 0 anomalie, 1 alerte (alerte de conformité forte laissée ouverte par le jeu d'essai) |
| Application web | Compilation et construction sans erreur ; écrans vérifiés par l'API, à parcourir par l'équipe de recette (§ 4) |

Compléments réalisés pendant la recette :

- **CA-FIN-04** : une opération bloquée faute de schéma comptable est désormais consignée et signalée au chef comptable sur son accueil, jusqu'au paramétrage du schéma. Avant, l'opération était refusée sans alerte.
- **CA-FIN-12, REF-RG-002** : fusion de doublons depuis la fiche tiers, validée par la DAF.
  - Les soldes des comptes auxiliaires sont transférés à la fiche conservée par une écriture tracée (EVT-28, journal AUT), accompagnée d'un procès-verbal.
  - La fiche fusionnée est mise en sommeil, et les écritures d'origine restent intactes.
  - La fusion est refusée si la fiche porte un contrat ou un sinistre en cours, ou s'il s'agit d'un intervenant du réseau.
- **CA-FIN-30, FIN-RG-077** : monnaie de tenue paramétrée (libellé, code ISO, décimales, séparateurs). Le code et les décimales sont figés dès la première écriture ; les séparateurs restent modifiables.
- **Contrôles d'intégrité en lecture seule** : écran Administration › Exploitation, et `npm run recette` en ligne de commande (code de sortie 1 en cas d'anomalie). Ils vérifient :
  - la balance et les pièces équilibrées, les collectifs portés par des auxiliaires, la numérotation continue ;
  - le scellement des lots, la chaîne du journal d'audit ;
  - les comptes de production égaux au collectif comptable ;
  - les quittances et cartes des polices en cours ;
  - les événements en échec et les opérations bloquées ;
  - la fiche de la Compagnie, la cohérence des suspensions de criblage, les alertes fortes ouvertes.

## 2. Rejouer la recette

1. **Tests automatisés** : `cd server && npm test`. La base de test est vidée et réinstallée à chaque fichier.
2. **Jeu d'essai sur la base de développement** : `npm run jeu-essai -- --confirmer`. Il est refusé en production et exige « dev » dans le nom de la base. Le mot de passe de tous les comptes est `Motdepasse#2026`.
3. **Contrôles d'intégrité** : `npm run recette`, ou le bouton « Lancer les contrôles » de l'écran Exploitation (droit AUDIT). Ces contrôles sont sans écriture : on peut les passer sur la base de production.
4. **Parcours manuels** : § 4, avec les comptes du jeu d'essai.

## 3. Matrice de traçabilité des critères d'acceptation

Chaque critère du CDC est relié au test qui le vérifie (`fichier:ligne` dans `server/test`). Un même test peut couvrir plusieurs critères.

### Organisation et habilitations (chapitre 3) – 6 / 6

| Critère | Scénario | Résultat attendu | Vérifié par |
|---|---|---|---|
| CA-ORG-01 | Fusion de deux services avec simulation puis validation | Utilisateurs et tâches transférés ; anciens services INACTIFS et visibles dans l’historique | `organisation.test.ts:42` |
| CA-ORG-02 | Organigramme demandé à une date passée | Structure de l’époque restituée | `organisation.test.ts:27` |
| CA-ORG-03 | Utilisateur limité au bureau direct 01 | Aucune donnée des autres bureaux accessible, y compris par appel direct au serveur | `habilitations.test.ts:94`, `http.test.ts:45` |
| CA-ORG-04 | Attribution de deux profils incompatibles | Attribution refusée | `habilitations.test.ts:28` |
| CA-ORG-05 | Administrateur tentant de valider un paiement | Action refusée | `habilitations.test.ts:46` |
| CA-ORG-06 | Fin d’un intérim | Droits délégués retirés automatiquement | `habilitations.test.ts:76` |

### Référentiels (chapitre 5) – 9 / 9

| Critère | Scénario | Résultat attendu | Vérifié par |
|---|---|---|---|
| CA-REF-01 | Création d’un tiers déjà existant (même pièce d’identité) | Création bloquée, fiche existante proposée | `moteurs.test.ts:137` |
| CA-REF-02 | Attribution du rôle prestataire | Compte auxiliaire créé automatiquement sous le bon collectif | `referentiels.test.ts:76` |
| CA-REF-03 | Modification du tarif avec date d’effet future | Polices en cours inchangées ; nouvelles souscriptions et renouvellements au nouveau tarif à partir de la date | `referentiels.test.ts:249` |
| CA-REF-04 | Quotités de bénéficiaires totalisant 95 % | Enregistrement refusé | `referentiels.test.ts:266` |
| CA-REF-05 | Émission d’une police alors que le RCCM de la fiche société n’est pas renseigné | Émission refusée, information manquante affichée | `referentiels.test.ts:39` |
| CA-REF-06 | Augmentation du capital au 01/07, puis réimpression d’une quittance de mars | La quittance de mars porte l’ancien capital ; les documents émis depuis le 01/07 portent le nouveau | `referentiels.test.ts:52` |
| CA-REF-07 | Déclaration d’un cinquième conjoint, ou d’une personne déjà conjoint d’un autre assuré principal | Refusée | `referentiels.test.ts:120` |
| CA-REF-08 | Garantie décès demandée pour un enfant de 9 ans | Refusée (art. 194) | `referentiels.test.ts:273` |
| CA-REF-09 | Enfant atteignant 21 ans sans justificatif de scolarité | Notification, puis sortie de la couverture à l’échéance suivante | `referentiels.test.ts:153` |

### Numérotation (chapitre 6) – 9 / 9

| Critère | Scénario | Résultat attendu | Vérifié par |
|---|---|---|---|
| CA-NUM-01 | Polices successives même bureau, même produit, même année | Séquences 000001, 000002… sans trou ni doublon | `moteurs.test.ts:37` |
| CA-NUM-02 | Deux produits différents d’un même bureau | Séquences indépendantes | `moteurs.test.ts:37` |
| CA-NUM-03 | Première police de l’année suivante | Séquence 000001, année mise à jour | `moteurs.test.ts:37` |
| CA-NUM-04 | Cent émissions simultanées sur la même combinaison | Cent numéros distincts et consécutifs | `moteurs.test.ts:53` |
| CA-NUM-05 | Échec de la transaction d’émission | Séquence non consommée | `moteurs.test.ts:45` |
| CA-NUM-06 | Saisie de 101010001252605 | Rejet : clé incorrecte | `moteurs.test.ts:25` |
| CA-NUM-07 | Police annulée puis nouvelle émission | L’ancien numéro n’est pas réattribué | `production.test.ts:193` |
| CA-NUM-08 | Compteur à 999 999 | Émission bloquée, alerte administrateur | `moteurs.test.ts:60` |
| CA-NUM-09 | Carte du 3e enfant de l’adhérent 00412 d’un contrat collectif | N° 201030000012696-00412-03 | `moteurs.test.ts:30` |

### Réseau commercial (chapitre 7) – 24 / 24

| Critère | Scénario | Résultat attendu | Vérifié par |
|---|---|---|---|
| CA-COM-01 | Agent sans identification validée ou sans bureau direct actif | Activation de l’émission impossible | `commercial.test.ts:65` |
| CA-COM-02 | Compte de production bancaire déclaré non confirmé | Solde inchangé, aucune écriture | `commercial.test.ts:113` |
| CA-COM-03 | Solde 10 000 000, prime 6 090 000 | Police émise, solde 3 910 000, écritures EVT-02 générées sans intervention, équilibrées et lettrées | `production.test.ts:114` |
| CA-COM-04 | Solde 3 910 000, prime 6 090 000 | Émission refusée, manque de 2 180 000 affiché, aucune écriture | `commercial.test.ts:131`, `production.test.ts:140` |
| CA-COM-05 | Deux émissions simultanées pour un solde couvrant une seule police | Une police émise, l’autre refusée, solde jamais négatif | `commercial.test.ts:140` |
| CA-COM-06 | Annulation dans le délai, après double validation | Contre-passations automatiques, compte de production recrédité, commission reprise, numéro non réutilisé | `production.test.ts:193` |
| CA-COM-07 | Demande de remboursement puis tentative d’émission | Émission refusée (compte de production GELÉ) ; montant remboursé = solde à la date de la demande | `commercial.test.ts:172` |
| CA-COM-08 | Départ d’un agent général | Portefeuille cédé ou réaffecté, numéros inchangés, cartes bloquées | `reseau.test.ts:148` |
| CA-COM-09 | Agent général à deux bureaux, compte de production du bureau 07 insuffisant, compte de production du bureau 12 suffisant | Émission au bureau 07 refusée ; aucun prélèvement sur le compte de production du bureau 12 | `commercial.test.ts:149` |
| CA-COM-10 | Dossier préparé par un junior | Corbeille de son agent général ; émission sur le compte de production du bureau de l’agent | `production.test.ts:159` |
| CA-COM-11 | Police de 1 000 000 de prime nette, clé 70 % agent général / 30 % junior, taux 10 % | Deux commissions : 70 000 et 30 000 ; deux ordres de paiement distincts | `production.test.ts:159` |
| CA-COM-12 | Renouvellement payé 35 jours avant l’échéance | Prime de renouvellement anticipé constatée (EVT-07) | `renouvellement.test.ts:90` |
| CA-COM-13 | Code prescripteur demandé « KARAMOKO » alors que « KARAMOKA » existe | Refusé (un seul caractère d’écart) | `reseau.test.ts:61` |
| CA-COM-14 | Client actif d’un agent qui souscrit en ligne avec un code prescripteur | Titulaire inchangé | `en-ligne.test.ts:122` |
| CA-COM-15 | Junior qui cède son portefeuille à un junior d’un autre réseau | Refusé | `reseau.test.ts:122` |
| CA-COM-16 | Sortie d’un junior | Compte et carte professionnelle bloqués automatiquement | `commercial.test.ts:199`, `reseau.test.ts:101` |
| CA-COM-17 | Émission à 10 h, demande de restitution du compte de production à 11 h | Demande refusée jusqu’à la fin du délai d’annulation ; heure de recevabilité affichée | `commercial.test.ts:165` |
| CA-COM-18 | Prospect enregistré par un junior il y a 20 jours, qui souscrit en ligne avec un code prescripteur | Titulaire : l’agent général du junior ; apporteur : le junior ; prescripteur rémunéré ; émission par la cellule | `en-ligne.test.ts:134` |
| CA-COM-19 | Code « KARAM0KO » (chiffre zéro) demandé alors que « KARAMOKO » existe | Refusé (homoglyphe) | `reseau.test.ts:61` |
| CA-COM-20 | Fin de mois : 18 commissions acquises par l’agent général, 6 par son junior | Deux factures établies, chacune à valider par son commercial ; paiements séparés | `remuneration.test.ts:62` |
| CA-COM-21 | Facture de 8 505 000 payée en deux fractions de 5 000 000 et 3 505 000 | Statut PARTIELLEMENT PAYÉE puis PAYÉE ; deux avis ; retenue répartie au prorata ; tout payé sous 30 jours | `remuneration.test.ts:87` |
| CA-COM-22 | Mandat d’affectation de l’agent général pour sa facture de novembre | Compte de production crédité du net (EVT-27) ; aucune sortie de trésorerie | `remuneration.test.ts:111` |
| CA-COM-23 | Renouvellement préparé par trois versements programmés | Aucune commission sur les versements ; commission constatée le jour du renouvellement, sur la prime complète | `renouvellement.test.ts:90` |
| CA-COM-24 | Premier approvisionnement inférieur au montant minimum paramétré | Refusé ; montant minimum affiché | `commercial.test.ts:89` |

### Production (chapitre 8) – 24 / 24

| Critère | Scénario | Résultat attendu | Vérifié par |
|---|---|---|---|
| CA-PROD-01 | Quotités des bénéficiaires différentes de 100 % | Émission impossible | `production.test.ts:102` |
| CA-PROD-02 | Émission réussie | Bulletin, conditions générales, quittance et attestation générés et envoyés au client | `production.test.ts:114` |
| CA-PROD-03 | Renouvellement par paiement direct du client | Police renouvelée, compte de production de l’agent inchangé, commissions constatées selon la clé de répartition | `renouvellement.test.ts:21` |
| CA-PROD-04 | Échéance dépassée sans paiement | Police ÉCHUE, cartes bloquées, aucune écriture | `renouvellement.test.ts:60` |
| CA-PROD-05 | Paiement au 20e jour après l’échéance | Même numéro, période commençant à la date du paiement, cartes réactivées | `renouvellement.test.ts:70` |
| CA-PROD-06 | Paiement au 31e jour | Renouvellement refusé, nouvelle souscription proposée | `renouvellement.test.ts:78` |
| CA-PROD-07 | Ajout d’un enfant à mi-période | Prime au prorata au jour près, carte émise après paiement | `avenants.test.ts:23` |
| CA-PROD-08 | Contrat collectif : appel de prime émis, virement non encore reçu | Aucune police émise, aucune carte active | `collectif.test.ts:76` |
| CA-PROD-09 | Entrée au 16/03 d’un adhérent, prime annuelle 3 650 000, échéance 31/12 | Prime de régularisation de 2 910 000 (291 jours sur 365) | `regularisation.test.ts:47` |
| CA-PROD-10 | Sortie au 30/09 du même adhérent | Carte bloquée au 30/09, ristourne de 920 000 (92 jours) reprise dans la régularisation | `regularisation.test.ts:47` |
| CA-PROD-11 | Adhérent n’ayant pas donné son consentement | Garantie décès non accordée ; garanties santé actives | `effectif.test.ts:88` |
| CA-PROD-12 | Modification de la quotité d’un bénéficiaire ayant accepté, sans son accord | Refusée | `avenants.test.ts:42` |
| CA-PROD-13 | Un adhérent tente de modifier la clause bénéficiaire (délégation désactivée) | Refusé | `effectif.test.ts:104` |
| CA-PROD-14 | Régularisation due le 15/04, impayée | Relance le 15/04 ; mise en demeure générée le 25/04 ; cartes actives jusqu’à 30 jours après l’envoi, puis contrat suspendu | `impayes.test.ts:57`, `regularisation.test.ts:71` |
| CA-PROD-15 | Paiement reçu pendant la suspension | Cartes réactivées le lendemain à midi ; soins de la période de suspension non couverts | `impayes.test.ts:81` |
| CA-PROD-16 | Exclusion pour non-paiement demandée 25 jours après la mise en demeure du souscripteur | Refusée (délai de 40 jours, art. 221) | `regularisation.test.ts:94` |
| CA-PROD-17 | Souscription en ligne payée puis rejetée par la cellule | Remboursement automatique, aucune police | `en-ligne.test.ts:108` |
| CA-PROD-18 | Prime de renouvellement 2 400 000 ; trois versements de 800 000, le dernier 40 jours avant l’échéance | Renouvellement automatique à l’échéance ; prime de renouvellement anticipé versée | `renouvellement.test.ts:90` |
| CA-PROD-19 | Versements cumulés de 1 500 000 à l’échéance pour une prime de 2 400 000 | Pas de renouvellement ; avance conservée ; remboursement possible sur demande | `renouvellement.test.ts:110` |
| CA-PROD-20 | Entrée dans un contrat d’entreprise d’une personne qui n’est pas salariée | Refusée (lien de même nature) | `collectif.test.ts:57` |
| CA-PROD-21 | Régularisation de 2 910 000 émise le 01/04, impayée en fin de journée | Quittance à terme légal suivie en créance ; la clôture de journée n’est pas bloquée | `regularisation.test.ts:71` |
| CA-PROD-22 | Date de naissance corrigée en cours de période, faisant changer de tranche de tarif | Avenant de correction, différence au prorata, même numéro, carences conservées | `vie-contrat.test.ts:51` |
| CA-PROD-23 | Émission au bureau avec acceptation par code | Dossier de preuve rattaché à la police ; aucun document papier demandé | `production.test.ts:114` |
| CA-PROD-24 | Demande de renonciation dans le délai, sans prestation | Police annulée, prime intégralement remboursée | `vie-contrat.test.ts:168` |

### Santé (chapitre 9) – 32 / 32

| Critère | Scénario | Résultat attendu | Vérifié par |
|---|---|---|---|
| CA-SAN-01 | Carte d’une police suspendue | Prise en charge refusée, motif affiché | `sante-cartes.test.ts:37` |
| CA-SAN-02 | Garantie maternité pendant la carence | Prise en charge refusée | `sante-droits.test.ts:60` |
| CA-SAN-03 | 9e consultation pour une formule limitée à 8 actes | Prise en charge refusée, assuré informé | `sante-droits.test.ts:84` |
| CA-SAN-04 | Gestionnaire de la Compagnie consultant un carnet | Accès refusé, tentative journalisée | `sante-carnet.test.ts:102` |
| CA-SAN-05 | Ordonnance servie en totalité puis présentée dans une autre pharmacie | Dispensation refusée | `sante-ordonnances.test.ts:78` |
| CA-SAN-06 | 1er du mois | Une facture mensuelle par prestataire, égale à la somme de ses prestations validées du mois précédent | `sante-factures.test.ts:82` |
| CA-SAN-07 | Facture soumise depuis 25 jours, non payée (J-5 avant l’échéance de 30 jours) | Alerte à la Trésorerie | `sante-factures.test.ts:82` |
| CA-SAN-08 | L’administrateur d’une clinique tente d’ajouter un droit au profil « médecin prescripteur » | Refusé : les droits des profils sont fixés par la Compagnie par type de prestataire | `sante-prestataires.test.ts:89` |
| CA-SAN-09 | Trois médecins d’un même centre ouvrent chacun une prise en charge au même moment | Trois prises en charge traitées en parallèle, chacune au nom de son médecin | `sante-prises-en-charge.test.ts:96` |
| CA-SAN-10 | Facture mensuelle d’un centre de trois médecins | Une seule facture au nom du centre, détaillée par médecin, payée sur le compte du centre | `sante-factures.test.ts:82` |
| CA-SAN-11 | Désactivation d’un pharmacien par l’administrateur, puis fin de l’agrément de la pharmacie | Sessions du pharmacien fermées immédiatement ; à la fin de l’agrément, tous les comptes désactivés | `sante-prestataires.test.ts:115` |
| CA-SAN-12 | Assuré soigné au centre A en mars, puis au centre B en avril | Le médecin agréé du centre B voit au carnet l’historique du centre A pendant sa prise en charge | `sante-carnet.test.ts:67` |
| CA-SAN-13 | Médecin non encore agréé par la Compagnie | Compte non activable, aucun accès au carnet | `sante-carnet.test.ts:102`, `sante-prestataires.test.ts:89` |
| CA-SAN-14 | Bon d’analyse prescrit au centre A, réalisé au laboratoire L | Résultats déposés au carnet, prescripteur notifié, facture due au laboratoire L | `sante-carnet.test.ts:67`, `sante-ordonnances.test.ts:134` |
| CA-SAN-15 | Médecin absent : un confrère de la même structure poursuit la prise en charge | Poursuite autorisée, actions tracées au nom du confrère | `sante-prises-en-charge.test.ts:96` |
| CA-SAN-16 | Ordonnance du 02/03 présentée en pharmacie le 10/03 | Dispensation refusée (validité de 7 jours dépassée) | `sante-ordonnances.test.ts:107` |
| CA-SAN-17 | Deuxième consultation chez le même médecin 5 jours après la première | Consultation de contrôle : aucune facture, aucun acte décompté | `sante-prises-en-charge.test.ts:110` |
| CA-SAN-18 | Traitement prescrit pour 3 mois | Accord préalable exigé | `sante-ordonnances.test.ts:120` |
| CA-SAN-19 | Prestation transmise 50 jours après l’acte | Rejetée (délai de facturation) | `sante-factures.test.ts:65` |
| CA-SAN-20 | Assuré n’ayant pas déclaré son groupe sanguin | Aucune mention de groupe sanguin sur la carte | `sante-cartes.test.ts:51` |
| CA-SAN-21 | Rendez-vous de téléconsultation d’un assuré dont la police est suspendue | Réservation refusée, motif affiché | `sante-teleconsultation.test.ts:77` |
| CA-SAN-22 | Médecin agréé non habilité à la téléconsultation | N’apparaît pas dans l’agenda de réservation | `sante-teleconsultation.test.ts:77` |
| CA-SAN-23 | Structure suspendue | Retirée immédiatement de l’annuaire | `sante-annuaire.test.ts:43` |
| CA-SAN-24 | Assuré ayant eu 8 prestations dont 3 en pharmacie, formule à 8 actes | Neuvième prestation refusée | `sante-droits.test.ts:84` |
| CA-SAN-25 | WhatsApp indisponible pendant une téléconsultation | Bascule sur appel téléphonique, tracée | `sante-teleconsultation.test.ts:114` |
| CA-SAN-26 | Prise en charge demandée par SMS en l’absence d’internet | Réponse sur les droits, code envoyé à l’assuré, numéro provisoire | `sante-annuaire.test.ts:62` |
| CA-SAN-27 | Assuré inconscient admis aux urgences | Prise en charge d’urgence ouverte sans code, provisoire 72 h, médecin-conseil alerté | `sante-prises-en-charge.test.ts:158` |
| CA-SAN-28 | Salarié couvert par le contrat de son entreprise et par un contrat familial, consultation de 500 000 | Collectif d’abord, familial en complément ; total payé au prestataire ≤ 500 000 | `sante-cumul.test.ts:53` |
| CA-SAN-29 | Pharmacien ouvrant le carnet pendant une dispensation | Ordonnances, allergies et traitements en cours visibles ; diagnostics non visibles | `sante-carnet.test.ts:67` |
| CA-SAN-30 | Téléconsultation clôturée sans journal d’appel | Facture non générée, alerte au service médical | `sante-teleconsultation.test.ts:135` |
| CA-SAN-31 | Acte qualifié « accident » sans déclaration rattachée dans le délai | Prise en charge soumise au médecin-conseil | `sante-prises-en-charge.test.ts:205` |
| CA-SAN-32 | Deuxième consultation de même spécialité 3 jours après, dans une autre structure | Facturable et décomptée ; alerte au service médical | `sante-prises-en-charge.test.ts:110` |

### Sinistres (chapitre 10) – 12 / 12

| Critère | Scénario | Résultat attendu | Vérifié par |
|---|---|---|---|
| CA-SIN-01 | Déclaration pour un accident survenu pendant la suspension de la police | Ouverture avec alerte « police non active à la date » et rejet proposé | `sinistre-instruction.test.ts:51`, `sinistre-instruction.test.ts:52` |
| CA-SIN-02 | Dossier incomplet | Accusé listant les pièces manquantes, relances automatiques | `sinistre-declaration.test.ts:162` |
| CA-SIN-03 | Décision au-delà du seuil du gestionnaire | Validation par le niveau supérieur exigée | `sinistre-instruction.test.ts:113`, `sinistre-instruction.test.ts:133` |
| CA-SIN-04 | Capital décès de 346 500 000 avec quotités 30 % et 4 × 17,5 % | Cinq dettes : une de 103 950 000 et quatre de 60 637 500 | `sinistre-reglement.test.ts:89`, `sinistre-reglement.test.ts:90` |
| CA-SIN-05 | Paiement exécuté pour tous les bénéficiaires | Dossier clôturé, provision à zéro | `sinistre-reglement.test.ts:89`, `sinistre-reglement.test.ts:95` |
| CA-SIN-06 | Salarié d’une entreprise déclarant lui-même le décès d’un collègue | Refusé : seuls les représentants habilités déclarent | `sinistre-declaration.test.ts:109`, `sinistre-declaration.test.ts:110` |
| CA-SIN-07 | Deuxième déclaration de décès pour la même personne | Refusée, renvoi au dossier existant | `sinistre-declaration.test.ts:75`, `sinistre-declaration.test.ts:109`, `sinistre-declaration.test.ts:121` |
| CA-SIN-08 | Deux déclarations simultanées du même accident | Un seul dossier créé | `sinistre-declaration.test.ts:75`, `sinistre-declaration.test.ts:76` |
| CA-SIN-09 | Décès déclaré, acte de décès non encore reçu | Carte du défunt bloquée immédiatement, cartes des ayants droit actives, adhérent toujours dans l’effectif | `sinistre-declaration.test.ts:109`, `sinistre-declaration.test.ts:121` |
| CA-SIN-10 | Déclaration de décès reconnue erronée | Blocage levé, alerte à la Conformité | `sinistre-declaration.test.ts:147` |
| CA-SIN-11 | Accident de la circulation avec tiers responsable identifié, indemnité de 15 000 000 versée | Recours ouvert pour 15 000 000 ; encaissement passé en EVT-25 | `sinistre-reglement.test.ts:146`, `sinistre-reglement.test.ts:147` |
| CA-SIN-12 | Décès d’un parent seul représentant d’un bénéficiaire mineur | Part du mineur conservée en compte jusqu’au dépôt de la décision désignant le tuteur | `sinistre-reglement.test.ts:89`, `sinistre-reglement.test.ts:95` |

### Finances et comptabilité (chapitre 11) – 34 / 34

| Critère | Scénario | Résultat attendu | Vérifié par |
|---|---|---|---|
| CA-FIN-01 | Émission d’une police | Trois écritures générées, équilibrées, numérotées, avec quittance jointe, sans aucune saisie | `production.test.ts:114` |
| CA-FIN-02 | Tentative de modification d’une écriture automatique | Refusée ; seule la contre-passation validée est possible | `comptabilite.test.ts:111`, `comptabilite.test.ts:127` |
| CA-FIN-03 | Écriture manuelle non validée | Absente des soldes, de la balance et des états | `finances.test.ts:40` |
| CA-FIN-04 | Schéma comptable manquant pour un événement | Événement bloqué, alerte au chef comptable | `comptabilite.test.ts:96` |
| CA-FIN-05 | Quittance ordinaire non soldée en fin de journée | Anomalie listée ; clôture de période bloquée tant qu’elle n’est pas levée ; journée basculée normalement | `finances.test.ts:114` |
| CA-FIN-06 | Clôture au 31/12 du cas 5 | Provisions 4 330 959 et 18 700 000 comptabilisées, reprises au 01/01 | `cloture-exercice.test.ts:47`, `finances.test.ts:125` |
| CA-FIN-07 | Écriture sur un compte non imputable | Refusée | `comptabilite.test.ts:111` |
| CA-FIN-08 | Création d’un journal « Achats » de type achats en mode manuel | Journal disponible pour la saisie ; écritures visibles seulement après validation | `recette.test.ts:41` |
| CA-FIN-09 | Suppression d’un journal mouvementé | Refusée ; fermeture pour l’avenir proposée | `finances.test.ts:79` |
| CA-FIN-10 | Création d’un compte auxiliaire rattaché à un compte non collectif | Refusée | `recette.test.ts:53` |
| CA-FIN-11 | Comparaison de la balance auxiliaire des fournisseurs et du compte 461 | Soldes identiques | `achats.test.ts:80` |
| CA-FIN-12 | Fusion de deux fiches d’un même fournisseur | Écritures transférées par une écriture tracée, fiche fusionnée en sommeil, écritures d’origine intactes | `recette.test.ts:85` |
| CA-FIN-13 | Même facture saisie avec une taxe paramétrée non récupérable, puis récupérable | Taxe incluse dans la charge, puis portée au compte de taxe récupérable ; total dû au fournisseur identique | `achats.test.ts:69` |
| CA-FIN-14 | Déclaration mensuelle de la taxe sur primes | Montant égal au solde du compte de taxe de la période ; après validation, écriture de liquidation, ordre de paiement et verrouillage de la période fiscale | `achats.test.ts:189`, `finances.test.ts:90` |
| CA-FIN-15 | Saisie sur l’exercice N+1 alors que N n’est pas clôturé | Autorisée (deux exercices ouverts) | `recette.test.ts:58` |
| CA-FIN-16 | Grille de ventilation à 90 % | Enregistrement refusé | `analytique.test.ts:72` |
| CA-FIN-17 | Facture du 10/03 avec le modèle « 30 jours fin de mois » | Échéance calculée au 30/04 | `achats.test.ts:62` |
| CA-FIN-18 | Extourne d’une pièce validée | Pièce inverse générée et liée, pièce d’origine inchangée | `comptabilite.test.ts:127` |
| CA-FIN-19 | Import d’un relevé bancaire | Opérations rapprochées automatiquement, écarts présentés | `rapprochement.test.ts:43` |
| CA-FIN-20 | Saisie dans une période clôturée | Refusée | `finances.test.ts:144` |
| CA-FIN-21 | Ouverture du nouvel exercice | À-nouveaux générés ; comptes de tiers repris en détail pour les écritures non lettrées | `cloture-exercice.test.ts:61` |
| CA-FIN-22 | Facture de 9 000 000 hors taxe + 1 620 000 de taxe non récupérable, imputée au compte 2242, matériel mis en service le 01/10/2026 | Fiche créée automatiquement, valeur d’origine 10 620 000 ; dotation 2026 = 892 274 générée à la clôture | `achats.test.ts:212` |
| CA-FIN-23 | Véhicule de tourisme de 150 000 000 toutes taxes comprises | Dotation comptable sur 150 000 000 ; état fiscal : part non déductible calculée sur 50 000 000 | `achats.test.ts:212` |
| CA-FIN-24 | Imprimante de 3 000 000 hors taxe | Passage direct en charge (matériel sous le seuil), bien suivi à l’inventaire | `achats.test.ts:118` |
| CA-FIN-25 | Cession d’un bien en cours d’année | Dotation complémentaire au jour de la sortie, puis écriture de sortie et plus- ou moins-value | `achats.test.ts:169` |
| CA-FIN-26 | 10 bureaux à 3 500 000 HT en remplacement de 10 bureaux désignés | Passage en charge ; les 10 anciens bureaux sont sortis du registre et liés à la facture | `achats.test.ts:137` |
| CA-FIN-27 | 10 bureaux à 3 500 000 HT pour un nouveau bureau direct | Immobilisation imposée ; 10 fiches créées, amortissement 10 % par an | `achats.test.ts:127` |
| CA-FIN-28 | Poste de travail : bureau 3 500 000 + retour 1 000 000 + caisson 800 000, déclarés « même bien » | Prix global 5 300 000 > seuil : immobilisation imposée | `achats.test.ts:146` |
| CA-FIN-29 | Ligne de 10 bureaux à 3 400 000 avec 2 000 000 de transport sur la facture | Coût unitaire 3 600 000 après répartition, contrôle du seuil sur ce montant | `achats.test.ts:161` |
| CA-FIN-30 | Modification du nombre de décimales de la monnaie après la première écriture | Refusée | `recette.test.ts:65` |
| CA-FIN-31 | Commission de 100 001 répartie 70 / 30 | 70 001 et 30 000 ; somme égale au total | `recette.test.ts:73` |
| CA-FIN-32 | Clôture avec une facture mensuelle soumise non validée de 4 050 000 | Comptée une seule fois dans la provision pour sinistres à payer | `sante-factures.test.ts:82` |
| CA-FIN-33 | Souscription en ligne payée, non encore émise à la clôture de la journée | Montant au compte d’encaissements en attente ; rapprochement de l’opérateur équilibré | `en-ligne.test.ts:72` |
| CA-FIN-34 | Ouverture d’un troisième exercice | Refusée | `cloture-exercice.test.ts:47` |

### Conformité (chapitre 12) – 4 / 4

| Critère | Scénario | Résultat attendu | Vérifié par |
|---|---|---|---|
| CA-CONF-01 | Tiers présent sur une liste de sanctions | Opérations financières suspendues, alerte à la Conformité | `conformite.test.ts:30` |
| CA-CONF-02 | Agent du réseau consultant une déclaration de soupçon | Accès refusé et journalisé | `conformite.test.ts:113` |
| CA-CONF-03 | Trois approvisionnements en espèces juste sous le plafond dans la journée | Alerte de fractionnement | `conformite.test.ts:65` |
| CA-CONF-04 | Demande d’effacement d’un assuré dont les pièces comptables ont moins de dix ans | Données non nécessaires effacées ; données soumises à conservation légale archivées et isolées ; réponse motivée | `conformite.test.ts:137` |

## 4. Parcours de recette manuelle (écrans)

Ces parcours se jouent sur le jeu d'essai (comptes entre parenthèses). Chacun indique ce que l'équipe de recette doit constater.

| N° | Parcours | Compte | À constater |
|---|---|---|---|
| P1 | Connexion, accueil, corbeilles et alertes | direction, comptable, gest.sante | Second facteur, corbeilles propres au profil, alertes du jour (factures à J-5, opérations bloquées, réclamations en retard) |
| P2 | Souscription au bureau dans l'application agent (web) : client, formule, assurés, pièces, déclarations, prime, récapitulatif accepté par code, émission | agent.sow | Prime calculée et jamais saisie ; code SMS ; police, quittance, attestation, carte ; solde du compte de production débité |
| P3 | Dossier d'un junior soumis à l'agent général | junior.barry puis agent.sow | Junior limité à la prospection avant ses contrôles ; dossier dans la corbeille de l'agent ; commission 70 / 30 |
| P4 | Souscription en ligne, paiement par monnaie électronique, émission par la cellule | espace client, canal.digital | Encaissement en attente, émission, remboursement automatique en cas de rejet |
| P5 | Contrat collectif : effectif, appel de prime, régularisation, rapport trimestriel anonyme | gest.production | Aucune carte avant paiement ; régularisation au prorata ; rapport sans données nominatives |
| P6 | Prise en charge santé : vérification des droits, code de l'assuré, actes, ordonnance, pharmacie | dr.camara, ph.diallo | Tarif conventionné, compteurs réservés puis consommés, carnet visible du seul praticien en charge |
| P7 | Facture mensuelle du prestataire, contestation, validation, paiement | admin.clinique, gest.sante, daf, tresorier | Une facture par structure ; alerte J-5 ; exécutant distinct de l'ordonnateur |
| P8 | Sinistre déclaré par un déclarant habilité, pièces, instruction, décision, règlement | gest.sinistres, chef.sinistres, daf | Code du déclarant, relances, provision, quittance d'indemnité acceptée par code, paiement |
| P9 | Clôture de journée et clôture mensuelle, états, éditions | comptable, chef.comptable | Anomalies bloquant la clôture ; PPNA et PSAP ; éditions PDF et Excel ; mention PROVISOIRE |
| P10 | États BCRG et clôture annuelle | chef.comptable, daf | Bilan équilibré, détail jusqu'aux comptes ; à-nouveaux ; bilan d'ouverture = bilan de clôture |
| P11 | Tableaux de bord par département et dématérialisation | direction, gest.sante | Chaque profil ne voit que son tableau ; export Excel |
| P12 | Conformité : import d'une liste de sanctions, correspondance, décision ; vigilance renforcée ; déclaration de soupçon | conformite, agent.sow | Opérations suspendues sans mention des sanctions ; refus journalisé pour l'agent |
| P13 | Données personnelles : demande d'effacement depuis l'espace client, traitement, réponse | espace client, conformite | Refus tant qu'un contrat est en cours ; sinon effacement, archive isolée, réponse PDF |
| P14 | Fusion de doublons d'un fournisseur | comptable, daf | Écriture de transfert tracée, fiche en sommeil, écritures d'origine intactes |
| P15 | Exploitation : contrôles d'intégrité, traitements planifiés | admin | 0 anomalie ; exécution manuelle d'un traitement |
| P16 | Analytique : grille de frais généraux, paramétrage d'un compte, fiche d'imputation ventilée, réimputation, balance analytique | comptable, chef.comptable, daf | Grille à 90 % refusée ; ventilation par plan égale au montant ; pièce validée réimputée après validation ; balance du plan égale aux charges et produits de la balance générale |

## 5. Écarts et réserves

| Réf. | Écart | Proposition |
|---|---|---|
| § 11.6 (FIN-RG-083) | **Budgets par section** : ils restent à l'état « Prévu », comme le CDC l'indique. Les écritures antérieures au sous-lot 5.7 ne sont pas ventilées, ce qui est sans effet tant que la base de production est vide. | Selon la Direction |
| Prestataires externes | SMS, WhatsApp, monnaie électronique, signature certifiée ANDE et fournisseur de listes de sanctions sont simulés | Raccordement dès réception des accès |
| Hébergement | Déploiement continu en attente des accès au serveur (VPS) | Activation dès réception des secrets |
| Application installable | Flutter prévu en fin de projet | Recette dédiée |
| Paramètres à fixer | Seuils et comptes proposés (détail dans `docs/suivi-lot1.md` à `docs/suivi-lot5.md`) : comptes 4162, 7581 et 1301 ; taux des sinistres non déclarés ; délégations ; seuils de conformité ; modèles officiels BCRG ; format du fichier des écritures | Validation par les directions concernées avant la mise en production |

Les écarts propres à chaque sous-lot sont tenus dans les documents de suivi des lots (`docs/suivi-lot1.md` à `docs/suivi-lot5.md`).
