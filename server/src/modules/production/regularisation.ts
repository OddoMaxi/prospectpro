/**
 * Contrats collectifs : régularisations, exclusions, abandon d'une proposition (CDC § 8.6 ; PROD-RG-031, 033, 034, 038 ;
 * CA-PROD-09, 10, 14, 21).
 *
 * - Le 1er du mois, pour le mois écoulé : prime des entrées et ristourne des sorties au prorata au jour près jusqu'à
 *   l'échéance (tarif annuel du collège / 365), différence de prime des changements de collège ; taxes sur le solde.
 * - Solde dû : appel de régularisation payable sous 15 jours (paramètre), quittance « à terme légal » (EVT-20) : suivie
 *   en créance, exclue du contrôle des quittances non soldées ; impayée, elle suit l'article 30 (relance, mise en demeure,
 *   suspension) sans bloquer les cartes avant son terme (CA-PROD-14, 21).
 * - Solde en faveur du souscripteur : avis de remboursement (EVT-20 en sens inverse), remboursé par virement après
 *   validation (chaîne de paiement).
 * - Exclusion d'un adhérent (art. 221), motivée et tracée ; abandon d'une proposition avec remboursement des virements
 *   restés en attente (EVT-24).
 */
import type { Executant } from '../../db/pool.js';
import type { Acteur } from '../../noyau/acteur.js';
import { ErreurMetier, exiger, interdit, nonTrouve } from '../../noyau/erreurs.js';
import { ajouterJours, aujourdhui, dateValide } from '../../noyau/dates.js';
import { journaliser } from '../../moteurs/audit.js';
import { attribuer } from '../../moteurs/numerotation.js';
import { notifier } from '../../moteurs/notifications.js';
import { entier } from '../../moteurs/parametres.js';
import { genererDocument } from '../../moteurs/documents.js';
import { comptabiliser, lettrer } from '../comptabilite/moteur.js';
import { taxesSur } from '../catalogue/service.js';
import { enregistrerExecution, ordonnerPaiement } from '../finances/paiements.js';
import { leverMiseEnDemeure } from './nonPaiement.js';
import { calculerCommissions } from './emission.js';
import { compteCommissions } from './avenants.js';
import { compteClientCollectif } from './collectif.js';
import { declarerSortie, type Auteur } from './effectif.js';

const gnf = (n: number) => `${n.toLocaleString('fr-FR').replace(/ /g, ' ')} GNF`;
const fr = (d: string) => d.slice(0, 10).split('-').reverse().join('/');
const finDuMois = (mois: string) => { const [a, m] = mois.split('-').map(Number); return new Date(Date.UTC(a!, m!, 0)).toISOString().slice(0, 10); };
const jours = (de: string, a: string) => Math.round((Date.parse(`${a}T00:00:00Z`) - Date.parse(`${de}T00:00:00Z`)) / 86_400_000);

interface Ligne { mouvementId: string; adhesion: string; nom: string; type: string; date: string; personnes: number; jours: number; montant: number }

/**
 * Montants des mouvements appliqués, non encore régularisés, jusqu'à la fin du mois : prorata au jour près jusqu'à la fin
 * de la période de garantie (entrée : du jour d'effet inclus ; sortie : après le jour de sortie ; changement de collège :
 * différence de tarif du jour d'effet inclus).
 */
export async function calculerRegularisation(q: Executant, policeId: string, mois: string) {
  const fin = finDuMois(mois);
  const mvts = (await q.query<{ id: string; adhesion_id: string; nom: string; type: string; date_effet: string; college_id: string; college_cible_id: string | null; ancien_college_id: string | null }>(
    `SELECT m.id, m.adhesion_id, trim(COALESCE(t.prenoms, '') || ' ' || t.nom) AS nom, m.type, m.date_effet::text, ad.college_id, m.college_cible_id,
            (SELECT m2.college_cible_id FROM mouvement_effectif m2 WHERE m2.adhesion_id = m.adhesion_id AND m2.type = 'CHANGEMENT_COLLEGE' AND m2.applique_le IS NOT NULL AND m2.date_effet < m.date_effet
              ORDER BY m2.date_effet DESC LIMIT 1) AS ancien_college_id
       FROM mouvement_effectif m JOIN adhesion ad ON ad.id = m.adhesion_id JOIN tiers t ON t.id = ad.tiers_id
      WHERE ad.police_id = $1 AND m.regularisation_id IS NULL AND m.applique_le IS NOT NULL AND m.date_effet <= $2 AND m.motif IS DISTINCT FROM 'Remplacé par un nouveau changement'
      ORDER BY m.date_effet, m.declare_le`, [policeId, fin])).rows;
  const tarif = new Map((await q.query<{ id: string; tarif_adulte: string; tarif_enfant: string }>('SELECT id, tarif_adulte, tarif_enfant FROM college WHERE police_id = $1', [policeId])).rows
    .map(c => [c.id, { adulte: Number(c.tarif_adulte), enfant: Number(c.tarif_enfant) }]));
  const lignes: Ligne[] = [];
  for (const m of mvts) {
    const per = (await q.query<{ date_fin: string }>('SELECT date_fin::text FROM police_periode WHERE police_id = $1 AND date_debut <= $2 AND date_fin >= $2', [policeId, m.date_effet])).rows[0];
    if (!per) continue;
    const pers = (await q.query<{ qualite: string }>(
      m.type === 'SORTIE' ? `SELECT qualite FROM police_assure WHERE adhesion_id = $1 AND date_sortie = $2`
        : m.type === 'ENTREE' ? `SELECT qualite FROM police_assure WHERE adhesion_id = $1 AND date_entree = $2`
          : `SELECT qualite FROM police_assure WHERE adhesion_id = $1 AND date_entree <= $2 AND (date_sortie IS NULL OR date_sortie > $2)`, [m.adhesion_id, m.date_effet])).rows;
    const annuel = (collegeId: string) => pers.reduce((s, p) => s + (p.qualite === 'ENFANT' ? tarif.get(collegeId)!.enfant : tarif.get(collegeId)!.adulte), 0);
    let j: number, montant: number;
    if (m.type === 'ENTREE') { j = jours(m.date_effet, per.date_fin) + 1; montant = Math.round(annuel(m.college_id) * j / 365); }
    else if (m.type === 'SORTIE') { j = jours(m.date_effet, per.date_fin); montant = -Math.round(annuel(m.college_id) * j / 365); }
    else {
      j = jours(m.date_effet, per.date_fin) + 1;
      const ancien = m.ancien_college_id ?? (await q.query<{ c: string }>(
        `SELECT COALESCE((SELECT college_cible_id FROM mouvement_effectif WHERE adhesion_id = $1 AND type = 'CHANGEMENT_COLLEGE' AND applique_le IS NOT NULL AND id <> $2 AND date_effet < $3 ORDER BY date_effet DESC LIMIT 1), $4) AS c`,
        [m.adhesion_id, m.id, m.date_effet, m.college_id === m.college_cible_id ? null : m.college_id])).rows[0]!.c;
      const depart = ancien && ancien !== m.college_cible_id ? ancien : null;
      montant = depart ? Math.round((annuel(m.college_cible_id!) - annuel(depart)) * j / 365) : 0;
    }
    lignes.push({ mouvementId: m.id, adhesion: m.adhesion_id, nom: m.nom, type: m.type, date: m.date_effet, personnes: pers.length, jours: j, montant });
  }
  const entrees = lignes.filter(l => l.montant > 0).reduce((s, l) => s + l.montant, 0);
  const sorties = -lignes.filter(l => l.montant < 0).reduce((s, l) => s + l.montant, 0);
  return { lignes, entrees, sorties, net: entrees - sorties };
}

interface Police { id: string; numero: string; souscripteur_id: string; souscripteur: string; telephone: string | null; produit_id: string; branche: string; bureau: string }
async function police(q: Executant, id: string): Promise<Police> {
  const p = (await q.query<Police>(
    `SELECT p.id, p.numero, p.souscripteur_id, t.nom AS souscripteur, t.telephone, p.produit_id, pr.branche_bcrg AS branche, b.code AS bureau
       FROM police p JOIN tiers t ON t.id = p.souscripteur_id JOIN produit pr ON pr.id = p.produit_id JOIN bureau b ON b.id = p.bureau_gestion_id WHERE p.id = $1`, [id])).rows[0];
  if (!p) throw nonTrouve('Police');
  return p;
}

/** Régularisation d'un contrat pour un mois : appel à terme légal (solde dû) ou avis de remboursement (solde en faveur). */
export async function etablirRegularisation(q: Executant, acteur: Acteur, policeId: string, mois: string) {
  const deja = await q.query('SELECT 1 FROM regularisation WHERE police_id = $1 AND mois = $2', [policeId, mois]);
  if (deja.rowCount) return null;
  const c = await calculerRegularisation(q, policeId, mois);
  if (!c.lignes.length) return null;
  const p = await police(q, policeId);
  const signe = Math.sign(c.net);
  const taxes = c.net === 0 ? [] : (await taxesSur(q, p.produit_id, Math.abs(c.net), 0, finDuMois(mois))).map(t => ({ ...t, montant: signe * t.montant }));
  const totalTaxes = taxes.reduce((s, t) => s + t.montant, 0);
  const total = c.net + totalTaxes;
  const id = crypto.randomUUID();
  const statut = total > 0 ? 'A_PAYER' : total < 0 ? 'A_REMBOURSER' : 'NULLE';
  await q.query(`INSERT INTO regularisation (id, police_id, mois, prime_entrees, ristourne_sorties, solde_net, taxes, detail, statut) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
    [id, policeId, mois, c.entrees, c.sorties, c.net, totalTaxes, JSON.stringify(c.lignes), statut]);
  await q.query('UPDATE mouvement_effectif SET regularisation_id = $2 WHERE id = ANY($1)', [c.lignes.map(l => l.mouvementId), id]);
  if (total === 0) return { regularisationId: id, statut, total };

  const echeance = ajouterJours(aujourdhui(), await entier(q, 'PROD_REGULARISATION_DELAI_JOURS'));
  const lignesDoc = c.lignes.map(l => ({ adherent: l.nom, mouvement: { ENTREE: 'Entrée', SORTIE: 'Sortie', CHANGEMENT_COLLEGE: 'Changement de collège' }[l.type] ?? l.type, date: fr(l.date),
    personnes: String(l.personnes), jours: String(l.jours), montant: gnf(l.montant) }));
  const doc = await genererDocument(q, acteur, { modeleCode: 'REGULARISATION', typeDocument: total > 0 ? 'APPEL_REGULARISATION' : 'AVIS_REMBOURSEMENT', objet: { type: 'police', id: policeId }, variables: {
    titre: total > 0 ? 'Appel de prime de régularisation' : 'Avis de remboursement', police: p.numero, souscripteur: p.souscripteur, mois: fr(`${mois}-01`).slice(3), lignes: lignesDoc,
    entrees: gnf(c.entrees), sorties: gnf(c.sorties), taxes: gnf(totalTaxes), total: gnf(Math.abs(total)),
    conclusion: total > 0 ? `Montant à payer par virement avant le ${fr(echeance)}. Les entrées sont couvertes dès leur date d'effet ; une régularisation impayée suit la procédure légale de non-paiement (article 30).`
      : 'Ce solde en votre faveur vous est remboursé par virement après validation.' } });
  // EVT-20 : constatation (entrées en primes, sorties en annulations par branche, taxes sur le solde)
  const branche = (await q.query<{ compte_primes_id: string; compte_annulations_id: string }>('SELECT compte_primes_id, compte_annulations_id FROM branche_comptable WHERE code = $1', [p.branche])).rows[0]!;
  const client = await compteClientCollectif(q, acteur, p.souscripteur_id, aujourdhui());
  const quittanceId = crypto.randomUUID();
  const numero = await attribuer(q, acteur, { type: 'QUITTANCE', codeBureau: p.bureau, annee: Number(aujourdhui().slice(0, 4)) }, { type: 'quittance', id: quittanceId });
  const [e] = await comptabiliser(q, acteur, { codeEvt: 'EVT-20', reference: numero, pieceDocumentId: doc.id, libelle: { police: p.numero, mois },
    montants: { TOTAL: total, ENTREES: c.entrees, SORTIES: c.sorties, ENCAISSE: 0, REMBOURSE: 0, COMMISSION: 0 },
    comptes: { CLIENT: { ...client, echeance: total > 0 ? echeance : undefined }, PRIMES_BRANCHE: { compteId: branche.compte_primes_id }, ANNULATIONS_BRANCHE: { compteId: branche.compte_annulations_id },
      TAXES: taxes.map(t => ({ compteId: t.compteId, montant: t.montant, codeTaxeId: t.codeTaxeId })), COMMISSIONS_A_PAYER: [] } });
  const fin = (await q.query<{ f: string }>('SELECT max(date_fin)::text AS f FROM police_periode WHERE police_id = $1', [policeId])).rows[0]!.f;
  await q.query(
    `INSERT INTO quittance (id, numero, police_id, type, periode_debut, periode_fin, prime_nette, accessoires, taxes, prime_totale, mode_paiement, statut, ecriture_constatation_id)
     VALUES ($1,$2,$3,'REGULARISATION',$4,$5,$6,0,$7,$8,$9,$10,$11)`,
    [quittanceId, numero, policeId, `${mois}-01`, fin, c.net, totalTaxes, total, total > 0 ? 'A_REGLER' : 'REMBOURSEMENT', total > 0 ? 'A_TERME_LEGAL' : 'SOLDEE', e!.id]);
  let appelId: string | null = null;
  if (total > 0) {
    appelId = crypto.randomUUID();
    const numeroAppel = await attribuer(q, acteur, { type: 'APPEL_PRIME', annee: Number(aujourdhui().slice(0, 4)) }, { type: 'appel_prime', id: appelId });
    await q.query(`INSERT INTO appel_prime (id, numero, police_id, type, montant, detail_colleges, echeance, montant_recu, statut, document_id, quittance_id, detail) VALUES ($1,$2,$3,'REGULARISATION',$4,'[]',$5,0,'A_TERME_LEGAL',$6,$7,$8)`,
      [appelId, numeroAppel, policeId, total, echeance, doc.id, quittanceId, JSON.stringify({ primeNette: c.net, accessoires: 0, taxes: [], total })]);
  }
  await q.query('UPDATE regularisation SET appel_prime_id = $2, quittance_id = $3, document_id = $4 WHERE id = $1', [id, appelId, quittanceId, doc.id]);
  if (p.telephone) await notifier(q, { tiersId: p.souscripteur_id, code: total > 0 ? 'REGULARISATION_A_PAYER' : 'REGULARISATION_A_REMBOURSER', canal: 'SMS', adresse: p.telephone, objet: { type: 'police', id: policeId },
    variables: { police: p.numero, mois: fr(`${mois}-01`).slice(3), montant: gnf(Math.abs(total)), echeance: fr(echeance) } }).catch(() => undefined);
  await journaliser(q, { ...acteur.trace(), action: 'CREATION', objetType: 'regularisation', objetId: id, apres: { mois, entrees: c.entrees, sorties: c.sorties, net: c.net, taxes: totalTaxes, total } });
  return { regularisationId: id, statut, total, appelId, quittance: numero };
}

/** Traitement du 1er du mois : régularisation de chaque contrat collectif pour le mois écoulé. */
export async function etablirRegularisations(q: Executant, acteur: Acteur, mois: string) {
  exiger(/^\d{4}-(0[1-9]|1[0-2])$/.test(mois), 'MOIS_INVALIDE', 'Mois au format AAAA-MM');
  const polices = (await q.query<{ id: string }>(
    `SELECT DISTINCT ad.police_id AS id FROM mouvement_effectif m JOIN adhesion ad ON ad.id = m.adhesion_id JOIN police p ON p.id = ad.police_id
      WHERE m.regularisation_id IS NULL AND m.applique_le IS NOT NULL AND m.date_effet <= $1 AND p.statut IN ('ACTIVE', 'SUSPENDUE')`, [finDuMois(mois)])).rows;
  const r = [];
  for (const p of polices) { const x = await etablirRegularisation(q, acteur, p.id, mois); if (x) r.push(x); }
  return r;
}

/** Appel de régularisation payé intégralement (virements affectés depuis les encaissements en attente) : EVT-20 ENC et COM. */
export async function reglerRegularisation(q: Executant, acteur: Acteur, appelId: string) {
  const a = (await q.query<{ police_id: string; quittance_id: string; montant: string; numero: string }>('SELECT police_id, quittance_id, montant, numero FROM appel_prime WHERE id = $1', [appelId])).rows[0]!;
  const qt = (await q.query<{ id: string; numero: string; prime_nette: string; ecriture_constatation_id: string }>('SELECT id, numero, prime_nette, ecriture_constatation_id FROM quittance WHERE id = $1 FOR UPDATE', [a.quittance_id])).rows[0]!;
  const p = await police(q, a.police_id);
  const client = await compteClientCollectif(q, acteur, p.souscripteur_id, aujourdhui());
  const titulaire = (await q.query<{ intervenant_id: string }>(`SELECT intervenant_id FROM police_intervenant WHERE police_id = $1 AND qualite = 'TITULAIRE' AND date_fin IS NULL ORDER BY date_debut DESC LIMIT 1`, [p.id])).rows[0];
  const commissions = titulaire ? await calculerCommissions(q, { produitId: p.produit_id, dateEffet: aujourdhui(), assiette: Number(qt.prime_nette), titulaireId: titulaire.intervenant_id, assuresEtSouscripteur: [p.souscripteur_id] }) : [];
  const attente = (await q.query<{ id: string }>(`SELECT id FROM compte WHERE numero = rpad('471', 8, '0')`)).rows[0]!;
  const piece = (await q.query<{ piece_justificative_id: string }>('SELECT piece_justificative_id FROM ecriture WHERE id = $1', [qt.ecriture_constatation_id])).rows[0]!.piece_justificative_id;
  const ecritures = await comptabiliser(q, acteur, { codeEvt: 'EVT-20', reference: qt.numero, pieceDocumentId: piece, libelle: { police: p.numero, mois: a.numero },
    montants: { TOTAL: 0, ENTREES: 0, SORTIES: 0, ENCAISSE: Number(a.montant), REMBOURSE: 0, COMMISSION: commissions.reduce((s, c) => s + c.montant, 0) },
    comptes: { CLIENT: client, TRESORERIE: { compteId: attente.id }, TAXES: [],
      COMMISSIONS_A_PAYER: await Promise.all(commissions.filter(c => c.montant > 0).map(async c => ({ ...(await compteCommissions(q, c.intervenantId)), montant: c.montant }))) } });
  const enc = ecritures.find(e => e.journal === 'ENC')!, com = ecritures.find(e => e.journal === 'COM');
  for (const c of commissions.filter(x => x.montant > 0)) {
    await q.query(`INSERT INTO commission (police_id, quittance_id, intervenant_id, type, assiette, taux, montant, statut, ecriture_id) VALUES ($1,$2,$3,'COMMISSION',$4,$5,$6,'DUE',$7)`,
      [p.id, qt.id, c.intervenantId, Number(qt.prime_nette), c.taux, c.montant, com!.id]);
  }
  const lignesClient = (await q.query<{ id: string }>('SELECT id FROM ligne_ecriture WHERE ecriture_id = ANY($1) AND compte_auxiliaire_id = $2 AND lettrage_id IS NULL', [[qt.ecriture_constatation_id, enc.id], client.auxiliaireId])).rows.map(r => r.id);
  if (lignesClient.length === 2) await lettrer(q, client.auxiliaireId!, lignesClient, 'AUTOMATIQUE', null);
  await q.query(`UPDATE quittance SET statut = 'SOLDEE', mode_paiement = 'VIREMENT', ecriture_perception_id = $2 WHERE id = $1`, [qt.id, enc.id]);
  await q.query(`UPDATE encaissement_attente SET statut = 'AFFECTE', affecte_a = $2 WHERE appel_prime_id = $1 AND statut = 'EN_ATTENTE'`, [appelId, p.id]);
  await q.query(`UPDATE regularisation SET statut = 'PAYEE' WHERE appel_prime_id = $1`, [appelId]);
  const levee = await leverMiseEnDemeure(q, acteur, qt.id);
  await journaliser(q, { ...acteur.trace(), action: 'MODIFICATION', objetType: 'appel_prime', objetId: appelId, apres: { regle: qt.numero, miseEnDemeure: levee?.statut ?? null } });
  return { quittance: qt.numero, reprise: levee?.statut === 'LEVEE' ? levee.reprise : null };
}

/** Solde en faveur du souscripteur : remboursement ordonnancé sur ses coordonnées vérifiées (validation, puis Trésorerie). */
export async function ordonnerRemboursementRegularisation(q: Executant, acteur: Acteur, regularisationId: string) {
  const r = (await q.query<{ police_id: string; statut: string; solde_net: string; taxes: string; mois: string }>('SELECT police_id, statut, solde_net, taxes, mois FROM regularisation WHERE id = $1 FOR UPDATE', [regularisationId])).rows[0];
  if (!r) throw nonTrouve('Régularisation');
  exiger(r.statut === 'A_REMBOURSER', 'STATUT_INVALIDE', 'Aucun remboursement à ordonnancer');
  const p = await police(q, r.police_id);
  const c = (await q.query<{ id: string }>(`SELECT id FROM coordonnee_paiement WHERE tiers_id = $1 AND statut = 'VERIFIEE' AND supprime_le IS NULL ORDER BY cree_le DESC LIMIT 1`, [p.souscripteur_id])).rows[0];
  exiger(c, 'COORDONNEE_ABSENTE', 'Aucune coordonnée de paiement vérifiée pour le souscripteur');
  const montant = -(Number(r.solde_net) + Number(r.taxes));
  const o = await ordonnerPaiement(q, acteur, { type: 'RIST', beneficiaireTiersId: p.souscripteur_id, coordonneeId: c.id, montant, objet: { type: 'police', id: p.id },
    donnees: { libelle: `Remboursement de la régularisation de ${fr(`${r.mois}-01`).slice(3)} – police ${p.numero}`, reference: p.numero } });
  await q.query(`UPDATE regularisation SET statut = 'REMBOURSEMENT_ORDONNANCE', ordre_paiement_id = $2 WHERE id = $1`, [regularisationId, o.ordreId]);
  return o;
}

// ---------------------------------------------------------------- exclusion d'un adhérent (PROD-RG-038, art. 221)

/**
 * Exclusion motivée : rupture du lien (sortie de l'effectif, fin d'adhésion au groupement), fraude prouvée par la
 * Compagnie, ou non-paiement de sa part par l'adhérent (groupement) : mise en demeure du souscripteur au plus tôt
 * 10 jours après l'échéance, exclusion refusée avant 40 jours après son envoi. Prestations acquises maintenues.
 */
export async function exclureAdherent(q: Executant, acteur: Acteur, auteur: Auteur, adhesionId: string, d: {
  motif: 'RUPTURE_LIEN' | 'FRAUDE' | 'NON_PAIEMENT_PART'; justification: string; dateEffet: string; echeancePart?: string; miseEnDemeureLe?: string;
}) {
  exiger(d.justification?.trim(), 'MOTIF_REQUIS', 'Exclusion motivée');
  if (d.motif === 'FRAUDE') exiger('utilisateurId' in auteur, 'INTERDIT', 'La fraude est établie par la Compagnie', 403);
  if (d.motif === 'NON_PAIEMENT_PART') {
    exiger(d.echeancePart && dateValide(d.echeancePart) && d.miseEnDemeureLe && dateValide(d.miseEnDemeureLe), 'DATES_REQUISES', 'Échéance de la part et date d\'envoi de la mise en demeure recommandée');
    exiger(d.miseEnDemeureLe! >= ajouterJours(d.echeancePart!, 10), 'MISE_EN_DEMEURE_PREMATUREE', 'La mise en demeure est envoyée au plus tôt 10 jours après l\'échéance (art. 221)');
    exiger(aujourdhui() >= ajouterJours(d.miseEnDemeureLe!, 40), 'EXCLUSION_PREMATUREE', `Exclusion possible à partir du ${fr(ajouterJours(d.miseEnDemeureLe!, 40))} (40 jours après l'envoi de la mise en demeure)`);
  }
  const libelle = { RUPTURE_LIEN: 'Rupture du lien avec le souscripteur', FRAUDE: 'Fraude prouvée', NON_PAIEMENT_PART: 'Non-paiement de la part de l\'adhérent' }[d.motif];
  const r = await declarerSortie(q, acteur, auteur, adhesionId, { dateEffet: d.dateEffet, motif: `Exclusion – ${libelle} : ${d.justification.trim()}`.slice(0, 200) });
  await q.query('UPDATE adhesion SET exclusion_motif = $2, echeance_part = $3, mise_en_demeure_le = $4 WHERE id = $1', [adhesionId, `${libelle} : ${d.justification.trim()}`.slice(0, 200), d.echeancePart ?? null, d.miseEnDemeureLe ?? null]);
  await journaliser(q, { ...acteur.trace(), action: 'MODIFICATION', objetType: 'adhesion', objetId: adhesionId, apres: { exclusion: d.motif, justification: d.justification } });
  return r;
}

// ---------------------------------------------------------------- abandon d'une proposition (PROD-RG-031, EVT-24)

/** Proposition abandonnée : appels annulés, virements partiels en attente remboursés au souscripteur (EVT-24). */
export async function abandonnerProposition(q: Executant, acteur: Acteur, policeId: string, motif: string) {
  exiger(motif?.trim(), 'MOTIF_REQUIS', 'Abandon motivé');
  const p = (await q.query<{ statut: string; contrat_collectif: boolean; souscripteur_id: string; numero: string }>('SELECT statut, contrat_collectif, souscripteur_id, numero FROM police WHERE id = $1 FOR UPDATE', [policeId])).rows[0];
  if (!p?.contrat_collectif) throw nonTrouve('Contrat collectif');
  exiger(p.statut === 'PROPOSITION', 'CONTRAT_EMIS', 'Seule une proposition non émise peut être abandonnée');
  await q.query(`UPDATE appel_prime SET statut = 'ANNULE' WHERE police_id = $1 AND statut IN ('EMIS', 'PARTIELLEMENT_PAYE')`, [policeId]);
  await q.query(`UPDATE police SET statut = 'ANNULEE' WHERE id = $1`, [policeId]);
  const attente = (await q.query<{ id: string; montant: string; reference_externe: string }>(
    `SELECT e.id, e.montant, e.reference_externe FROM encaissement_attente e JOIN appel_prime a ON a.id = e.appel_prime_id WHERE a.police_id = $1 AND e.statut = 'EN_ATTENTE' FOR UPDATE OF e`, [policeId])).rows;
  const ordres = [];
  if (attente.length) {
    const c = (await q.query<{ id: string }>(`SELECT id FROM coordonnee_paiement WHERE tiers_id = $1 AND statut = 'VERIFIEE' AND supprime_le IS NULL ORDER BY cree_le DESC LIMIT 1`, [p.souscripteur_id])).rows[0];
    exiger(c, 'COORDONNEE_ABSENTE', 'Virements à rembourser : saisissez et faites vérifier les coordonnées bancaires du souscripteur');
    for (const e of attente) {
      const o = await ordonnerPaiement(q, acteur, { type: 'REMBOURSEMENT_ATTENTE', beneficiaireTiersId: p.souscripteur_id, coordonneeId: c.id, montant: Number(e.montant), objet: { type: 'encaissement_attente', id: e.id },
        donnees: { libelle: `Remboursement du virement ${e.reference_externe} (proposition ${p.numero} abandonnée)`, reference: e.reference_externe } });
      await q.query('UPDATE encaissement_attente SET ordre_paiement_id = $2 WHERE id = $1', [e.id, o.ordreId]);
      ordres.push(o);
    }
  }
  await journaliser(q, { ...acteur.trace(), action: 'MODIFICATION', objetType: 'police', objetId: policeId, apres: { abandon: motif, remboursements: ordres.length } });
  return { remboursements: ordres };
}

// EVT-24 : remboursement d'un virement resté en encaissements en attente
enregistrerExecution('REMBOURSEMENT_ATTENTE', async (q, acteur, ordre, tresorerie, avisDocumentId) => {
  const e = (await q.query<{ reference_externe: string; statut: string }>('SELECT reference_externe, statut FROM encaissement_attente WHERE id = $1 FOR UPDATE', [ordre.objet_id])).rows[0];
  if (!e || e.statut !== 'EN_ATTENTE') throw new ErreurMetier('ENCAISSEMENT_AFFECTE', 'Virement déjà affecté ou remboursé', 409);
  const [x] = await comptabiliser(q, acteur, { codeEvt: 'EVT-24', reference: `RMB ${e.reference_externe}`.slice(0, 60), pieceDocumentId: avisDocumentId, journalTresorerie: tresorerie.journal,
    libelle: { reference: e.reference_externe }, montants: { MONTANT: ordre.montant }, comptes: { TRESORERIE: { compteId: tresorerie.compteId } } });
  await q.query(`UPDATE encaissement_attente SET statut = 'REMBOURSE' WHERE id = $1`, [ordre.objet_id]);
  return { ecritureId: x!.id, libelle: `Remboursement du virement ${e.reference_externe}` };
});

// ---------------------------------------------------------------- consultation

export async function regularisationsDe(q: Executant, policeId: string) {
  return (await q.query(
    `SELECT r.id, r.mois, r.prime_entrees, r.ristourne_sorties, r.solde_net, r.taxes, r.statut, r.document_id, r.detail, a.numero AS appel, a.echeance, a.statut AS statut_appel, a.montant_recu
       FROM regularisation r LEFT JOIN appel_prime a ON a.id = r.appel_prime_id WHERE r.police_id = $1 ORDER BY r.mois DESC`, [policeId])).rows;
}

