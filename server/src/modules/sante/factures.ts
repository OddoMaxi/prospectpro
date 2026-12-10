/**
 * Factures et paiement des prestataires (CDC § 9.9 ; SAN-RG-008, 040 à 046 ; CA-SAN-06, 07, 10, 19).
 *
 * - À la clôture d'une prise en charge, la facture de la prestation est générée (part de la Compagnie) et contrôlée :
 *   délai de facturation (45 jours), doublon probable ; les droits, tarifs, nomenclature, accords et plafonds sont
 *   déjà contrôlés en temps réel à la prise en charge. Conforme, rejetée avec motif (compteurs rendus) ou à examiner.
 * - Le 1er du mois, une facture mensuelle unique par structure regroupe ses prestations conformes du mois écoulé,
 *   détaillée par professionnel, payée sur le compte de la structure. Le prestataire la vérifie, conteste une ligne ou
 *   la soumet ; échéance de paiement à 30 jours (paramètre), alerte à J-5.
 * - Validation selon les délégations (gestionnaire santé, DAF) : dette envers le prestataire (EVT-08, journal SAN).
 *   Paiement par la chaîne de paiement : EVT-09, lettrage, avis de paiement.
 * - Clôture comptable : prestations validées pas encore reprises dans une facture mensuelle validée, provisionnées
 *   (provision pour sinistres à payer, SAN-RG-045).
 */
import type { Executant } from '../../db/pool.js';
import type { Acteur } from '../../noyau/acteur.js';
import { ErreurMetier, exiger, interdit, nonTrouve } from '../../noyau/erreurs.js';
import { ajouterJours, aujourdhui } from '../../noyau/dates.js';
import { journaliser } from '../../moteurs/audit.js';
import { genererDocument } from '../../moteurs/documents.js';
import { notifier } from '../../moteurs/notifications.js';
import { prochaineValeur } from '../../moteurs/numerotation.js';
import { entier } from '../../moteurs/parametres.js';
import { publier } from '../../moteurs/evenements.js';
import { enregistrerOperation, soumettre } from '../../moteurs/validation.js';
import { comptabiliser, lettrer } from '../comptabilite/moteur.js';
import { attribuerRole } from '../referentiels/roles.js';
import { enregistrerExecution, ordonnerPaiement } from '../finances/paiements.js';
import { restituer, type Reservation } from './droits.js';
import { structureDe } from './prestataires.js';

export const OPERATION_FACTURE = 'FACTURE_PRESTATAIRE';
const gnf = (n: number) => `${n.toLocaleString('fr-FR').replace(/ /g, ' ')} GNF`;
const fr = (d: string) => d.slice(0, 10).split('-').reverse().join('/');
const finDuMois = (mois: string) => { const [a, m] = mois.split('-').map(Number); return new Date(Date.UTC(a!, m!, 0)).toISOString().slice(0, 10); };

// ---------------------------------------------------------------- facture de prestation (SAN-RG-040, 046)

/** Lignes facturables (actes et médicaments validés) d'une prise en charge. */
async function lignesDeLaPec(q: Executant, pecId: string) {
  return (await q.query<{ nature: 'ACTE' | 'DISPENSATION'; id: string; code: string; montant: string; part_compagnie: string; reste: string; reservation: Reservation | null }>(
    `SELECT 'ACTE' AS nature, id, acte_code AS code, montant, part_compagnie, ticket_moderateur + part_non_couverte AS reste, reservation FROM acte WHERE prise_en_charge_id = $1 AND statut = 'VALIDE'
     UNION ALL SELECT 'DISPENSATION', d.id, m.code, d.montant, d.part_compagnie, d.ticket_moderateur + d.part_non_couverte, d.reservation FROM dispensation d JOIN medicament m ON m.id = d.medicament_delivre_id
      WHERE d.prise_en_charge_id = $1 AND d.statut = 'VALIDE'`, [pecId])).rows;
}

async function rendreCompteurs(q: Executant, pecId: string) {
  for (const l of await lignesDeLaPec(q, pecId)) if (l.reservation) await restituer(q, l.reservation, Number(l.part_compagnie));
}

/**
 * Générée à la clôture : sans part de la Compagnie (consultation de contrôle), pas de facture (CA-SAN-17) ; au-delà du
 * délai de facturation, rejetée et compteurs rendus (CA-SAN-19) ; doublon probable : à examiner.
 */
export async function genererFacturePrestation(q: Executant, acteur: Acteur, pecId: string) {
  const p = (await q.query<{ numero: string; prestataire_id: string; ouverte_par: string; police_assure_id: string; date_acte: string }>(
    'SELECT numero, prestataire_id, ouverte_par, police_assure_id, ouverte_le::date::text AS date_acte FROM prise_en_charge WHERE id = $1', [pecId])).rows[0]!;
  const lignes = await lignesDeLaPec(q, pecId);
  const compagnie = lignes.reduce((s, l) => s + Number(l.part_compagnie), 0);
  if (compagnie === 0) return null;
  const total = lignes.reduce((s, l) => s + Number(l.montant), 0);
  const reste = lignes.reduce((s, l) => s + Number(l.reste), 0);
  let statut: 'CONFORME' | 'REJETEE' | 'A_EXAMINER' = 'CONFORME', motif: string | null = null;
  const delai = await entier(q, 'SAN_FACTURATION_DELAI_JOURS');
  if (p.date_acte < ajouterJours(aujourdhui(), -delai)) { statut = 'REJETEE'; motif = `Délai de facturation dépassé (${delai} jours après l'acte)`; }
  else {
    const codes = lignes.map(l => l.code).sort();
    const doublons = (await q.query<{ codes: string[] }>(
      `SELECT ARRAY(SELECT x FROM (SELECT a.acte_code AS x FROM acte a WHERE a.prise_en_charge_id = f.prise_en_charge_id AND a.statut = 'VALIDE'
                                   UNION ALL SELECT m.code FROM dispensation d JOIN medicament m ON m.id = d.medicament_delivre_id WHERE d.prise_en_charge_id = f.prise_en_charge_id AND d.statut = 'VALIDE') y ORDER BY x) AS codes
         FROM facture_prestation f WHERE f.police_assure_id = $1 AND f.prestataire_id = $2 AND f.date_acte = $3 AND f.statut_controle <> 'REJETEE'`,
      [p.police_assure_id, p.prestataire_id, p.date_acte])).rows;
    if (doublons.some(d => d.codes.join() === codes.join())) { statut = 'A_EXAMINER'; motif = 'Doublon probable : mêmes actes, même assuré, même jour, même structure'; }
  }
  const r = await q.query<{ id: string }>(
    `INSERT INTO facture_prestation (numero, prise_en_charge_id, prestataire_id, professionnel_id, date_acte, montant_compagnie, montant_total, reste_assure, police_assure_id, statut_controle, motif_rejet)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) RETURNING id`,
    [`F${p.numero}`, pecId, p.prestataire_id, p.ouverte_par, p.date_acte, compagnie, total, reste, p.police_assure_id, statut, motif]);
  if (statut === 'REJETEE') await rendreCompteurs(q, pecId);
  await journaliser(q, { ...acteur.trace(), action: 'CREATION', objetType: 'facture_prestation', objetId: r.rows[0]!.id, apres: { numero: `F${p.numero}`, montant: compagnie, statut, motif } });
  return { id: r.rows[0]!.id, numero: `F${p.numero}`, montantCompagnie: compagnie, statut, motif };
}

/** SAN-RG-040 : ligne à examiner décidée par le gestionnaire santé (ou le médecin-conseil) ; rejet motivé, compteurs rendus. */
export async function examinerLigne(q: Executant, acteur: Acteur, factureId: string, d: { decision: 'CONFORME' | 'REJETEE'; motif: string }) {
  const f = (await q.query<{ statut_controle: string; prise_en_charge_id: string; facture_mensuelle_id: string | null }>(
    'SELECT statut_controle, prise_en_charge_id, facture_mensuelle_id FROM facture_prestation WHERE id = $1 FOR UPDATE', [factureId])).rows[0];
  if (!f) throw nonTrouve('Facture de prestation');
  exiger(f.statut_controle === 'A_EXAMINER', 'STATUT_INVALIDE', 'Ligne déjà contrôlée');
  exiger(d.motif?.trim(), 'MOTIF_REQUIS', 'Motif obligatoire');
  await q.query('UPDATE facture_prestation SET statut_controle = $2, motif_rejet = $3, examinee_par = $4, examinee_le = now() WHERE id = $1',
    [factureId, d.decision, d.motif.trim().slice(0, 300), acteur.utilisateurId]);
  if (d.decision === 'REJETEE') await rendreCompteurs(q, f.prise_en_charge_id);
  await journaliser(q, { ...acteur.trace(), action: 'VALIDATION', objetType: 'facture_prestation', objetId: factureId, apres: d });
}

// ---------------------------------------------------------------- facture mensuelle (SAN-RG-041, CA-SAN-06, 10)

/**
 * Le 1er du mois : pour chaque structure, une facture mensuelle unique regroupant ses prestations conformes jusqu'à la
 * fin du mois écoulé, pas encore facturées ; détaillée par professionnel ; le prestataire est prévenu.
 */
export async function etablirFacturesMensuelles(q: Executant, acteur: Acteur, mois: string) {
  exiger(/^\d{4}-(0[1-9]|1[0-2])$/.test(mois), 'MOIS_INVALIDE', 'Mois au format AAAA-MM');
  const fin = finDuMois(mois);
  const structures = (await q.query<{ prestataire_id: string }>(
    `SELECT DISTINCT f.prestataire_id FROM facture_prestation f WHERE f.statut_controle = 'CONFORME' AND f.facture_mensuelle_id IS NULL AND f.date_acte <= $1
        AND NOT EXISTS (SELECT 1 FROM facture_mensuelle m WHERE m.prestataire_id = f.prestataire_id AND m.mois = $2)`, [fin, mois])).rows;
  const creees: { id: string; numero: string; prestataire: string; montant: number }[] = [];
  for (const s of structures) {
    const { valeur } = await prochaineValeur(q, 'FACTURE_MENSUELLE', mois.replace('-', ''), 999_999);
    const numero = `FM${mois.replace('-', '')}${String(valeur).padStart(6, '0')}`;
    const id = (await q.query<{ id: string }>(`INSERT INTO facture_mensuelle (numero, prestataire_id, mois, montant, statut) VALUES ($1,$2,$3,0,'GENEREE') RETURNING id`, [numero, s.prestataire_id, mois])).rows[0]!.id;
    await q.query(`UPDATE facture_prestation SET facture_mensuelle_id = $1 WHERE prestataire_id = $2 AND statut_controle = 'CONFORME' AND facture_mensuelle_id IS NULL AND date_acte <= $3`, [id, s.prestataire_id, fin]);
    const montant = await recalculer(q, id);
    await documenter(q, acteur, id);
    const t = (await q.query<{ nom: string; telephone: string | null; tiers_id: string }>(
      `SELECT t.nom, t.telephone, t.id AS tiers_id FROM prestataire p JOIN tiers t ON t.id = p.tiers_id WHERE p.id = $1`, [s.prestataire_id])).rows[0]!;
    if (t.telephone) await notifier(q, { tiersId: t.tiers_id, code: 'FACTURE_MENSUELLE_GENEREE', canal: 'SMS', adresse: t.telephone, objet: { type: 'facture_mensuelle', id },
      variables: { numero, mois: fr(`${mois}-01`).slice(3), montant: gnf(montant) } }).catch(() => undefined);
    await journaliser(q, { ...acteur.trace(), action: 'CREATION', objetType: 'facture_mensuelle', objetId: id, apres: { numero, mois, montant } });
    creees.push({ id, numero, prestataire: t.nom, montant });
  }
  return creees;
}

async function recalculer(q: Executant, factureId: string) {
  const m = Number((await q.query<{ m: string }>('SELECT COALESCE(sum(montant_compagnie), 0) AS m FROM facture_prestation WHERE facture_mensuelle_id = $1', [factureId])).rows[0]!.m);
  await q.query('UPDATE facture_mensuelle SET montant = $2 WHERE id = $1', [factureId, m]);
  return m;
}

/** Document de la facture mensuelle, détaillé par professionnel (CA-SAN-10). */
async function documenter(q: Executant, acteur: Acteur, factureId: string) {
  const f = await lireFacture(q, factureId);
  const lignes = await lignesDeFacture(q, factureId);
  const parPro = new Map<string, { professionnel: string; nombre: number; montant: number }>();
  for (const l of lignes) {
    const x = parPro.get(l.professionnel) ?? { professionnel: l.professionnel, nombre: 0, montant: 0 };
    x.nombre += 1; x.montant += Number(l.montant_compagnie); parPro.set(l.professionnel, x);
  }
  const doc = await genererDocument(q, acteur, { modeleCode: 'FACTURE_MENSUELLE', typeDocument: 'FACTURE_MENSUELLE', objet: { type: 'facture_mensuelle', id: factureId }, variables: {
    numero: f.numero, prestataire: f.prestataire, mois: fr(`${f.mois}-01`).slice(3), montant: gnf(Number(f.montant)),
    professionnels: [...parPro.values()].map(x => ({ professionnel: x.professionnel, nombre: String(x.nombre), montant: gnf(x.montant) })),
    lignes: lignes.map(l => ({ numero: l.numero, date: fr(l.date_acte), assure: l.assure, professionnel: l.professionnel, montant: gnf(Number(l.montant_compagnie)) })),
  } });
  await q.query('UPDATE facture_mensuelle SET document_id = $2 WHERE id = $1', [factureId, doc.id]);
}

interface FactureMensuelle { id: string; numero: string; prestataire_id: string; prestataire: string; tiers_id: string; mois: string; montant: string; statut: string; soumise_le: string | null; echeance_paiement: string | null; demande_validation_id: string | null; ordre_paiement_id: string | null; ecriture_id: string | null; document_id: string | null }
async function lireFacture(q: Executant, id: string, verrou = false): Promise<FactureMensuelle> {
  const f = (await q.query<FactureMensuelle>(
    `SELECT m.id, m.numero, m.prestataire_id, t.nom AS prestataire, t.id AS tiers_id, m.mois, m.montant, m.statut, m.soumise_le, m.echeance_paiement::text, m.demande_validation_id,
            m.ordre_paiement_id, m.ecriture_id, m.document_id
       FROM facture_mensuelle m JOIN prestataire p ON p.id = m.prestataire_id JOIN tiers t ON t.id = p.tiers_id WHERE m.id = $1${verrou ? ' FOR UPDATE OF m' : ''}`, [id])).rows[0];
  if (!f) throw nonTrouve('Facture mensuelle');
  return f;
}

async function lignesDeFacture(q: Executant, factureId: string) {
  return (await q.query<{ id: string; numero: string; date_acte: string; montant_compagnie: string; montant_total: string; reste_assure: string; assure: string; professionnel: string; pec: string; contestation: string | null; contestation_decision: string | null }>(
    `SELECT f.id, f.numero, f.date_acte::text, f.montant_compagnie, f.montant_total, f.reste_assure, trim(COALESCE(t.prenoms, '') || ' ' || t.nom) AS assure,
            trim(COALESCE(tp.prenoms, '') || ' ' || tp.nom) AS professionnel, p.numero AS pec,
            (SELECT c.motif FROM contestation_ligne c WHERE c.facture_prestation_id = f.id AND c.facture_mensuelle_id = $1 ORDER BY c.cree_le DESC LIMIT 1) AS contestation,
            (SELECT c.decision FROM contestation_ligne c WHERE c.facture_prestation_id = f.id AND c.facture_mensuelle_id = $1 ORDER BY c.cree_le DESC LIMIT 1) AS contestation_decision
       FROM facture_prestation f JOIN police_assure pa ON pa.id = f.police_assure_id JOIN tiers t ON t.id = pa.tiers_id JOIN utilisateur u ON u.id = f.professionnel_id
       JOIN tiers tp ON tp.id = u.tiers_id JOIN prise_en_charge p ON p.id = f.prise_en_charge_id
      WHERE f.facture_mensuelle_id = $1 ORDER BY f.date_acte, f.numero`, [factureId])).rows;
}

/** Administrateur du prestataire : sa propre facture seulement. */
async function factureDeMaStructure(q: Executant, acteur: Acteur, factureId: string) {
  const s = await structureDe(q, acteur.utilisateurId!);
  const f = await lireFacture(q, factureId, true);
  if (f.prestataire_id !== s.id) throw nonTrouve('Facture de votre structure');
  return f;
}

/** SAN-RG-041 : le prestataire conteste une ligne ; la facture attend la décision de la Compagnie. */
export async function contesterLigne(q: Executant, acteur: Acteur, factureId: string, ligneId: string, motif: string) {
  const f = await factureDeMaStructure(q, acteur, factureId);
  exiger(['GENEREE', 'CONTESTEE'].includes(f.statut), 'STATUT_INVALIDE', 'Seule une facture non soumise se conteste');
  exiger(motif?.trim(), 'MOTIF_REQUIS', 'Motif obligatoire');
  const l = await q.query('SELECT 1 FROM facture_prestation WHERE id = $1 AND facture_mensuelle_id = $2', [ligneId, factureId]);
  if (!l.rowCount) throw nonTrouve('Ligne de la facture');
  const r = await q.query<{ id: string }>('INSERT INTO contestation_ligne (facture_prestation_id, facture_mensuelle_id, motif) VALUES ($1,$2,$3) RETURNING id', [ligneId, factureId, motif.trim()]);
  await q.query(`UPDATE facture_mensuelle SET statut = 'CONTESTEE' WHERE id = $1`, [factureId]);
  await journaliser(q, { ...acteur.trace(), action: 'CREATION', objetType: 'contestation_ligne', objetId: r.rows[0]!.id, apres: { facture: f.numero, ligne: ligneId, motif } });
  return { id: r.rows[0]!.id };
}

/**
 * Le gestionnaire santé décide : acceptée, la ligne sort de la facture et repasse à examiner ; rejetée, elle reste.
 * Sans contestation en cours, la facture redevient à soumettre.
 */
export async function deciderContestation(q: Executant, acteur: Acteur, contestationId: string, d: { decision: 'ACCEPTEE' | 'REJETEE'; motif: string }) {
  const c = (await q.query<{ facture_prestation_id: string; facture_mensuelle_id: string; decision: string | null }>(
    'SELECT facture_prestation_id, facture_mensuelle_id, decision FROM contestation_ligne WHERE id = $1 FOR UPDATE', [contestationId])).rows[0];
  if (!c) throw nonTrouve('Contestation');
  exiger(!c.decision, 'DEJA_DECIDEE', 'Contestation déjà décidée', 409);
  exiger(d.motif?.trim(), 'MOTIF_REQUIS', 'Motif obligatoire');
  await lireFacture(q, c.facture_mensuelle_id, true);
  await q.query('UPDATE contestation_ligne SET decision = $2, decide_par = $3, decide_le = now(), motif_decision = $4 WHERE id = $1', [contestationId, d.decision, acteur.utilisateurId, d.motif.trim()]);
  if (d.decision === 'ACCEPTEE') {
    await q.query(`UPDATE facture_prestation SET facture_mensuelle_id = NULL, statut_controle = 'A_EXAMINER', motif_rejet = $2 WHERE id = $1`, [c.facture_prestation_id, `Contestée par le prestataire : ${d.motif.trim()}`.slice(0, 300)]);
    await recalculer(q, c.facture_mensuelle_id);
    await documenter(q, acteur, c.facture_mensuelle_id);
  }
  const encours = await q.query('SELECT 1 FROM contestation_ligne WHERE facture_mensuelle_id = $1 AND decision IS NULL', [c.facture_mensuelle_id]);
  if (!encours.rowCount) await q.query(`UPDATE facture_mensuelle SET statut = 'GENEREE' WHERE id = $1 AND statut = 'CONTESTEE'`, [c.facture_mensuelle_id]);
  await journaliser(q, { ...acteur.trace(), action: 'VALIDATION', objetType: 'contestation_ligne', objetId: contestationId, apres: d });
}

/** Le prestataire soumet sa facture : échéance de paiement à 30 jours, circuit de validation (SAN-RG-042, 043). */
export async function soumettreFacture(q: Executant, acteur: Acteur, factureId: string) {
  const f = await factureDeMaStructure(q, acteur, factureId);
  exiger(f.statut === 'GENEREE', 'STATUT_INVALIDE', f.statut === 'CONTESTEE' ? 'Contestation en cours : attendez la décision de la Compagnie' : 'Facture déjà soumise');
  const montant = await recalculer(q, factureId);
  exiger(montant > 0, 'FACTURE_VIDE', 'Facture sans ligne');
  const echeance = ajouterJours(aujourdhui(), await entier(q, 'SAN_DELAI_PAIEMENT_PRESTATAIRES_JOURS'));
  const demande = await soumettre(q, acteur, { typeOperation: OPERATION_FACTURE, objetType: 'facture_mensuelle', objetId: factureId, montant,
    donnees: { numero: f.numero, prestataire: f.prestataire, mois: f.mois, montant, echeance } });
  await q.query(`UPDATE facture_mensuelle SET statut = 'SOUMISE', soumise_le = now(), echeance_paiement = $2, demande_validation_id = $3 WHERE id = $1`, [factureId, echeance, demande.id]);
  await journaliser(q, { ...acteur.trace(), action: 'MODIFICATION', objetType: 'facture_mensuelle', objetId: factureId, apres: { statut: 'SOUMISE', echeance } });
  return { echeance, demandeValidation: demande.id };
}

/** Auxiliaire du prestataire (rôle PRESTATAIRE, collectif 4681). */
async function auxiliairePrestataire(q: Executant, acteur: Acteur, tiersId: string) {
  const lire = async () => (await q.query<{ id: string; collectif_id: string }>(
    `SELECT a.id, a.collectif_id FROM tiers_role tr JOIN compte_auxiliaire a ON a.id = tr.compte_auxiliaire_id WHERE tr.tiers_id = $1 AND tr.role = 'PRESTATAIRE' AND tr.date_fin IS NULL`, [tiersId])).rows[0];
  let a = await lire();
  if (!a) { await attribuerRole(q, acteur, { tiersId, role: 'PRESTATAIRE' }); a = await lire(); }
  if (!a) throw new ErreurMetier('COMPTE_PRESTATAIRE_ABSENT', 'Prestataire sans compte auxiliaire', 422);
  return a;
}

// SAN-RG-042 : la validation constate la dette envers le prestataire (EVT-08), par branche
enregistrerOperation(OPERATION_FACTURE, {
  administrative: false,
  async appliquer(q, demande, acteur) {
    const f = await lireFacture(q, demande.objet_id, true);
    // FIN-RG-082 : chaque ligne de branche est ventilée police par police (produit, branche, bureau) et sur le prestataire
    const parPolice = (await q.query<{ compte_id: string; police_id: string; montant: string }>(
      `SELECT b.compte_sinistres_id AS compte_id, po.id AS police_id, sum(fp.montant_compagnie) AS montant FROM facture_prestation fp JOIN police_assure pa ON pa.id = fp.police_assure_id
         JOIN police po ON po.id = pa.police_id JOIN produit pr ON pr.id = po.produit_id JOIN branche_comptable b ON b.code = pr.branche_bcrg
        WHERE fp.facture_mensuelle_id = $1 GROUP BY b.compte_sinistres_id, po.id`, [f.id])).rows;
    const branches = [...new Set(parPolice.map(x => x.compte_id))].map(compte_id => {
      const l = parPolice.filter(x => x.compte_id === compte_id);
      return { compte_id, montant: l.reduce((s, x) => s + Number(x.montant), 0), parts: l.map(x => ({ contexte: { policeId: x.police_id, prestataireId: f.prestataire_id }, montant: Number(x.montant) })) };
    });
    const aux = await auxiliairePrestataire(q, acteur, f.tiers_id);
    const [e] = await comptabiliser(q, acteur, { codeEvt: 'EVT-08', reference: f.numero, pieceDocumentId: f.document_id!, libelle: { prestataire: f.prestataire },
      montants: { MONTANT: Number(f.montant) },
      comptes: { SINISTRES_BRANCHE: branches.map(b => ({ compteId: b.compte_id, montant: b.montant, parts: b.parts })), PRESTATAIRE: { compteId: aux.collectif_id, auxiliaireId: aux.id, echeance: f.echeance_paiement ?? undefined } } });
    await q.query(`UPDATE facture_mensuelle SET statut = 'VALIDEE', valide_le = now(), ecriture_id = $2 WHERE id = $1`, [f.id, e!.id]);
    await journaliser(q, { ...acteur.trace(), action: 'VALIDATION', objetType: 'facture_mensuelle', objetId: f.id, apres: { statut: 'VALIDEE', ecriture: e!.id } });
    await publier(q, acteur, { type: 'FACTURE_MENSUELLE_VALIDEE', objet: { type: 'facture_mensuelle', id: f.id }, charge: { montant: Number(f.montant), prestataire: f.prestataire_id }, cleIdempotence: `facture-mensuelle:${f.id}:validee` });
  },
  async rejeter(q, demande, acteur) {
    // Rejet : la facture revient au prestataire, à corriger (contestation) ou à soumettre de nouveau
    await q.query(`UPDATE facture_mensuelle SET statut = 'GENEREE', soumise_le = NULL, echeance_paiement = NULL, demande_validation_id = NULL WHERE id = $1`, [demande.objet_id]);
    await journaliser(q, { ...acteur.trace(), action: 'REJET', objetType: 'facture_mensuelle', objetId: demande.objet_id });
  },
});

// ---------------------------------------------------------------- paiement (SAN-RG-043, 044)

/** Ordonnancement du paiement sur les coordonnées vérifiées de la structure (jamais d'un professionnel, CA-SAN-10). */
export async function ordonnerPaiementFacture(q: Executant, acteur: Acteur, factureId: string) {
  const f = await lireFacture(q, factureId, true);
  exiger(f.statut === 'VALIDEE', 'FACTURE_NON_VALIDEE', 'La facture est payée après sa validation');
  const c = (await q.query<{ id: string }>(`SELECT id FROM coordonnee_paiement WHERE tiers_id = $1 AND statut = 'VERIFIEE' AND supprime_le IS NULL ORDER BY cree_le DESC LIMIT 1`, [f.tiers_id])).rows[0];
  exiger(c, 'COORDONNEE_ABSENTE', 'Aucune coordonnée de paiement vérifiée pour la structure');
  const o = await ordonnerPaiement(q, acteur, { type: 'PRESTATAIRE', beneficiaireTiersId: f.tiers_id, coordonneeId: c.id, montant: Number(f.montant), objet: { type: 'facture_mensuelle', id: f.id },
    donnees: { libelle: `Facture mensuelle ${f.numero} (${fr(`${f.mois}-01`).slice(3)})`, reference: f.numero } });
  await q.query(`UPDATE facture_mensuelle SET statut = 'ORDONNANCEE', ordre_paiement_id = $2 WHERE id = $1`, [f.id, o.ordreId]);
  return o;
}

// EVT-09 : paiement du prestataire, lettré avec la dette de la facture
enregistrerExecution('PRESTATAIRE', async (q, acteur, ordre, tresorerie, avisDocumentId) => {
  const f = await lireFacture(q, ordre.objet_id, true);
  const aux = await auxiliairePrestataire(q, acteur, f.tiers_id);
  const [e] = await comptabiliser(q, acteur, { codeEvt: 'EVT-09', reference: f.numero, pieceDocumentId: avisDocumentId, journalTresorerie: tresorerie.journal, libelle: { prestataire: f.prestataire },
    montants: { MONTANT: ordre.montant }, comptes: { PRESTATAIRE: { compteId: aux.collectif_id, auxiliaireId: aux.id }, TRESORERIE: { compteId: tresorerie.compteId } } });
  const dette = (await q.query<{ id: string; credit: string }>('SELECT id, credit FROM ligne_ecriture WHERE ecriture_id = $1 AND compte_auxiliaire_id = $2', [f.ecriture_id, aux.id])).rows[0];
  const reglement = (await q.query<{ id: string }>('SELECT id FROM ligne_ecriture WHERE ecriture_id = $1 AND compte_auxiliaire_id = $2', [e!.id, aux.id])).rows[0]!;
  if (dette && Number(dette.credit) === ordre.montant) await lettrer(q, aux.id, [dette.id, reglement.id], 'AUTOMATIQUE', null);
  await q.query(`UPDATE facture_mensuelle SET statut = 'PAYEE', paye_le = now() WHERE id = $1`, [f.id]);
  return { ecritureId: e!.id, libelle: `Facture mensuelle ${f.numero}` };
});

/** CA-SAN-07 : factures soumises non payées dont l'échéance est à 5 jours ou moins (alerte à la Trésorerie). */
export async function echeancesProches(q: Executant) {
  const jours = await entier(q, 'SAN_ALERTE_PAIEMENT_JOURS');
  return (await q.query<{ id: string; numero: string; prestataire: string; montant: string; echeance_paiement: string; statut: string }>(
    `SELECT m.id, m.numero, t.nom AS prestataire, m.montant, m.echeance_paiement::text, m.statut FROM facture_mensuelle m JOIN prestataire p ON p.id = m.prestataire_id JOIN tiers t ON t.id = p.tiers_id
      WHERE m.statut IN ('SOUMISE', 'VALIDEE', 'ORDONNANCEE') AND m.echeance_paiement <= current_date + $1::int ORDER BY m.echeance_paiement`, [jours])).rows;
}

// ---------------------------------------------------------------- provision (SAN-RG-045)

/**
 * Prestations validées (conformes ou à examiner) dont la dette n'est pas encore constatée par une facture mensuelle
 * validée, à la date d'arrêté : reprises dans la provision pour sinistres à payer.
 */
export async function prestationsAProvisionner(q: Executant, fin: string) {
  return (await q.query<{ prestataire_id: string; prestataire: string; montant: string; nombre: number }>(
    `SELECT f.prestataire_id, t.nom AS prestataire, sum(f.montant_compagnie)::bigint AS montant, count(*)::int AS nombre FROM facture_prestation f
       JOIN prestataire p ON p.id = f.prestataire_id JOIN tiers t ON t.id = p.tiers_id LEFT JOIN facture_mensuelle m ON m.id = f.facture_mensuelle_id
      WHERE f.statut_controle <> 'REJETEE' AND f.date_acte <= $1 AND (m.id IS NULL OR m.statut IN ('GENEREE', 'SOUMISE', 'CONTESTEE'))
      GROUP BY f.prestataire_id, t.nom ORDER BY t.nom`, [fin])).rows;
}

// ---------------------------------------------------------------- consultation

export async function facturesDeMaStructure(q: Executant, acteur: Acteur) {
  const s = await structureDe(q, acteur.utilisateurId!);
  const factures = (await q.query(`SELECT id, numero, mois, montant, statut, soumise_le, echeance_paiement, document_id, paye_le FROM facture_mensuelle WHERE prestataire_id = $1 ORDER BY mois DESC`, [s.id])).rows;
  const enAttente = (await q.query(
    `SELECT f.id, f.numero, f.date_acte, f.montant_compagnie, f.statut_controle, f.motif_rejet FROM facture_prestation f WHERE f.prestataire_id = $1 AND f.facture_mensuelle_id IS NULL ORDER BY f.date_acte DESC LIMIT 200`, [s.id])).rows;
  return { factures, prestations: enAttente };
}

export async function ficheFacture(q: Executant, factureId: string) {
  const f = await lireFacture(q, factureId);
  const lignes = await lignesDeFacture(q, factureId);
  const contestations = (await q.query(`SELECT c.id, c.facture_prestation_id, c.motif, c.decision, c.motif_decision, c.cree_le FROM contestation_ligne c WHERE c.facture_mensuelle_id = $1 ORDER BY c.cree_le`, [factureId])).rows;
  const parProfessionnel = Object.values(lignes.reduce<Record<string, { professionnel: string; nombre: number; montant: number }>>((acc, l) => {
    const x = acc[l.professionnel] ??= { professionnel: l.professionnel, nombre: 0, montant: 0 };
    x.nombre += 1; x.montant += Number(l.montant_compagnie); return acc;
  }, {}));
  return { ...f, lignes, contestations, parProfessionnel };
}

export async function ficheFactureDeMaStructure(q: Executant, acteur: Acteur, factureId: string) {
  const s = await structureDe(q, acteur.utilisateurId!);
  const f = await ficheFacture(q, factureId);
  if (f.prestataire_id !== s.id) throw interdit('Facture d\'une autre structure');
  return f;
}

/** SA-02 et SA-05 : factures mensuelles et lignes à examiner (back-office). */
export async function listerFactures(q: Executant, f: { statut?: string } = {}) {
  return (await q.query(
    `SELECT m.id, m.numero, t.nom AS prestataire, m.mois, m.montant, m.statut, m.soumise_le, m.echeance_paiement, m.ordre_paiement_id,
            (SELECT count(*)::int FROM facture_prestation f WHERE f.facture_mensuelle_id = m.id) AS lignes,
            (SELECT count(*)::int FROM contestation_ligne c WHERE c.facture_mensuelle_id = m.id AND c.decision IS NULL) AS contestations
       FROM facture_mensuelle m JOIN prestataire p ON p.id = m.prestataire_id JOIN tiers t ON t.id = p.tiers_id
      WHERE ($1::text IS NULL OR m.statut = $1) ORDER BY m.mois DESC, t.nom LIMIT 300`, [f.statut ?? null])).rows;
}

export async function lignesAExaminer(q: Executant) {
  return (await q.query(
    `SELECT f.id, f.numero, f.date_acte, f.montant_compagnie, f.montant_total, f.motif_rejet, t.nom AS prestataire, p.numero AS pec, trim(COALESCE(ta.prenoms, '') || ' ' || ta.nom) AS assure
       FROM facture_prestation f JOIN prestataire s ON s.id = f.prestataire_id JOIN tiers t ON t.id = s.tiers_id JOIN prise_en_charge p ON p.id = f.prise_en_charge_id
       JOIN police_assure pa ON pa.id = f.police_assure_id JOIN tiers ta ON ta.id = pa.tiers_id
      WHERE f.statut_controle = 'A_EXAMINER' ORDER BY f.date_acte`)).rows;
}
