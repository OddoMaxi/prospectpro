/**
 * Instruction, évaluation et décision des sinistres (CDC § 10.4 ; SIN-RG-020 à 025 ; CA-SIN-01, 03).
 *
 * - À l'ouverture : contrôles automatiques par le moteur de droits (police active à la date, victime couverte, garantie
 *   souscrite, consentement décès, carence, doublon) ; un contrôle bloquant ouvre le dossier avec une alerte et un rejet
 *   proposé, jamais un rejet automatique (CA-SIN-01). Sinistre précoce signalé. Provision constituée selon le barème.
 * - Réévaluation de la provision motivée et historisée ; au-delà du seuil, validée selon les délégations (SIN-RG-021).
 * - Expertise médicale : demande, conclusions chiffrées (secret médical), facture d'achat rattachée (SIN-RG-022).
 * - Calcul par garantie : capital, capital × taux, indemnité journalière × jours, forfait, frais au taux dans le plafond.
 * - Décision (acceptation ou rejet) instruite par le gestionnaire, validée selon les délégations : second gestionnaire,
 *   puis DAF et Direction générale au-delà des seuils (CA-SIN-03). Délai cible en jours ouvrables depuis le dossier complet.
 * - Rejet : lettre motivée (motif, clause, voies de recours), SMS ; le déclarant peut former une réclamation (SIN-RG-025).
 */
import type { Executant } from '../../db/pool.js';
import { Acteur } from '../../noyau/acteur.js';
import { exiger, interdit, nonTrouve } from '../../noyau/erreurs.js';
import { ajouterJours, aujourdhui } from '../../noyau/dates.js';
import { journaliser } from '../../moteurs/audit.js';
import { notifier } from '../../moteurs/notifications.js';
import { entier } from '../../moteurs/parametres.js';
import { genererDocument } from '../../moteurs/documents.js';
import { enregistrerOperation, soumettre } from '../../moteurs/validation.js';
import { droitsSinistre } from '../sante/droits.js';
import { chiffreur } from '../sante/carnet.js';
import { enregistrerReclamation } from '../reclamations/service.js';
import { GARANTIES_DU_TYPE, joursOuvrables, LIBELLES_TYPE, type TypeSinistre } from './declaration.js';

const gnf = (n: number) => `${n.toLocaleString('fr-FR').replace(/\s/g, ' ')} GNF`;
const fr = (d: string) => d.slice(0, 10).split('-').reverse().join('/');
const OUVERTS = ['DECLARE', 'INCOMPLET', 'EN_INSTRUCTION', 'ROUVERT'];

// ---------------------------------------------------------------- ouverture (SIN-RG-020, 021)

interface GarantieCalcul { sg_id: string; type: string; libelle: string; plafond: string | null; capital: string | null; indemnite_journaliere: string | null; taux_prise_en_charge: string; mode_calcul: string }
const garantiesDuDossier = async (q: Executant, sinistreId: string) => (await q.query<GarantieCalcul>(
  `SELECT sg.id AS sg_id, g.type, g.libelle, g.plafond, g.capital, g.indemnite_journaliere, g.taux_prise_en_charge, g.mode_calcul
     FROM sinistre_garantie sg JOIN garantie g ON g.id = sg.garantie_id WHERE sg.sinistre_id = $1 AND sg.supprime_le IS NULL ORDER BY g.code`, [sinistreId])).rows;

/** Provision d'ouverture selon le barème par garantie (paramètres SIN_PROVISION_*). */
async function bareme(q: Executant, g: GarantieCalcul) {
  switch (g.type) {
    case 'FRAIS_SOINS': return Math.min(await entier(q, 'SIN_PROVISION_FRAIS_SOINS'), g.plafond === null ? Infinity : Number(g.plafond));
    case 'INCAPACITE_TEMPORAIRE': return Number(g.indemnite_journaliere ?? 0) * await entier(q, 'SIN_PROVISION_JOURS_IT');
    case 'INCAPACITE_PERMANENTE': return Math.round(Number(g.capital ?? 0) * await entier(q, 'SIN_PROVISION_TAUX_IP_POURCENT') / 100);
    default: return Number(g.capital ?? 0);
  }
}

/** Journal des provisions (ajout seul) : seule une valeur appliquée y est inscrite. */
async function mouvementer(q: Executant, sinistreId: string, nouvelle: number, motif: string, auteurId: string | null, demandeId: string | null = null) {
  const s = (await q.query<{ provision_courante: string }>('SELECT provision_courante FROM sinistre WHERE id = $1', [sinistreId])).rows[0]!;
  await q.query('INSERT INTO mouvement_provision (sinistre_id, ancienne_valeur, nouvelle_valeur, motif, auteur_id, demande_validation_id) VALUES ($1,$2,$3,$4,$5,$6)',
    [sinistreId, s.provision_courante, nouvelle, motif.slice(0, 300), auteurId, demandeId]);
  await q.query('UPDATE sinistre SET provision_courante = $2 WHERE id = $1', [sinistreId, nouvelle]);
}

/** Contrôles automatiques et provision d'ouverture : appelé à la création du dossier. */
export async function ouvrirInstruction(q: Executant, sinistreId: string) {
  const s = (await q.query<{ police_id: string; victime_id: string; type: TypeSinistre; date_evenement: string; doublon_probable_de: string | null; doublon: string | null }>(
    `SELECT s.police_id, s.victime_id, s.type, s.date_evenement::text, s.doublon_probable_de, (SELECT x.numero FROM sinistre x WHERE x.id = s.doublon_probable_de) AS doublon FROM sinistre s WHERE s.id = $1`, [sinistreId])).rows[0];
  if (!s) throw nonTrouve('Dossier de sinistre');
  const d = await droitsSinistre(q, { policeId: s.police_id, tiersId: s.victime_id, date: s.date_evenement, typesGarantie: GARANTIES_DU_TYPE[s.type] });
  const controles: { code: string; libelle: string; ok: boolean; detail?: string }[] = [...d.controles,
    { code: 'DOUBLON', libelle: 'Pas de doublon de déclaration', ok: !s.doublon_probable_de, detail: s.doublon ? `Doublon probable du dossier ${s.doublon}` : undefined }];
  // CA-SIN-01 : un contrôle de droits non satisfait propose le rejet, sans rejeter automatiquement (SIN-RG-036)
  const bloquant = controles.find(c => !c.ok && c.code !== 'DOUBLON');
  const precoce = !!d.dateEntree && s.date_evenement < ajouterJours(d.dateEntree, await entier(q, 'SIN_PRECOCE_JOURS'));
  await q.query('UPDATE sinistre SET controles = $2, rejet_propose = $3, precoce = $4 WHERE id = $1',
    [sinistreId, JSON.stringify(controles), bloquant ? `${bloquant.libelle} : non (${bloquant.detail ?? 'contrôle non satisfait'})`.slice(0, 300) : null, precoce]);
  let provision = 0;
  for (const g of await garantiesDuDossier(q, sinistreId)) provision += await bareme(q, g);
  if (provision > 0) await mouvementer(q, sinistreId, provision, 'Provision d\'ouverture (barème par garantie)', null);
  return { controles, rejetPropose: !!bloquant, precoce, provision };
}

// ---------------------------------------------------------------- provision (SIN-RG-021)

const OP_PROVISION = 'REEVALUATION_PROVISION';

async function dossierOuvert(q: Executant, sinistreId: string) {
  const s = (await q.query<{ statut: string; provision_courante: string; numero: string; dossier_complet_le: string | null; demande_decision_id: string | null }>(
    'SELECT statut, provision_courante, numero, dossier_complet_le, demande_decision_id FROM sinistre WHERE id = $1 FOR UPDATE', [sinistreId])).rows[0];
  if (!s) throw nonTrouve('Dossier de sinistre');
  return s;
}

/** Réévaluation motivée ; au-delà du seuil, soumise à validation (la provision alimente la PSAP). */
export async function reevaluerProvision(q: Executant, acteur: Acteur, sinistreId: string, d: { montant: number; motif: string }) {
  const s = await dossierOuvert(q, sinistreId);
  exiger([...OUVERTS, 'EN_DECISION', 'ACCEPTE'].includes(s.statut), 'DOSSIER_CLOS', 'Dossier clos ou rejeté');
  exiger(Number.isInteger(d.montant) && d.montant >= 0, 'MONTANT_INVALIDE', 'Montant invalide');
  exiger(d.motif?.trim(), 'MOTIF_REQUIS', 'Motif obligatoire');
  const attente = await q.query(`SELECT 1 FROM demande_validation WHERE type_operation = $1 AND objet_id = $2 AND statut = 'EN_ATTENTE'`, [OP_PROVISION, sinistreId]);
  exiger(!attente.rowCount, 'REEVALUATION_EN_ATTENTE', 'Une réévaluation attend déjà sa validation', 409);
  const ecart = Math.abs(d.montant - Number(s.provision_courante));
  exiger(ecart > 0, 'SANS_CHANGEMENT', 'La provision est déjà de ce montant');
  if (ecart > await entier(q, 'SIN_SEUIL_REEVALUATION_PROVISION')) {
    // Au-delà du seuil : la nouvelle valeur n'est inscrite au journal qu'à la validation
    const dem = await soumettre(q, acteur, { typeOperation: OP_PROVISION, objetType: 'sinistre', objetId: sinistreId, montant: ecart, donnees: { numero: s.numero, ancienne: Number(s.provision_courante), nouvelle: d.montant, motif: d.motif.trim() } });
    return { aValider: true, demandeId: dem.id };
  }
  await mouvementer(q, sinistreId, d.montant, d.motif.trim(), acteur.utilisateurId);
  await journaliser(q, { ...acteur.trace(), action: 'MODIFICATION', objetType: 'sinistre', objetId: sinistreId, avant: { provision: Number(s.provision_courante) }, apres: { provision: d.montant, motif: d.motif } });
  return { aValider: false };
}

enregistrerOperation(OP_PROVISION, {
  administrative: false,
  async appliquer(q, demande) {
    const { nouvelle, motif } = demande.donnees as { nouvelle: number; motif: string };
    await mouvementer(q, demande.objet_id, nouvelle, motif, demande.initiateur_id, demande.id);
  },
});

// ---------------------------------------------------------------- expertise (SIN-RG-022)

const CONTEXTE = (id: string) => ({ table: 'expertise', colonne: 'conclusions', id });

export async function demanderExpertise(q: Executant, acteur: Acteur, sinistreId: string, d: { expertTiersId: string; objet: string }) {
  const s = await dossierOuvert(q, sinistreId);
  exiger(OUVERTS.includes(s.statut), 'STATUT_INVALIDE', 'Dossier en instruction requis');
  exiger(d.objet?.trim(), 'OBJET_REQUIS', 'Objet de l\'expertise obligatoire');
  const t = await q.query(`SELECT 1 FROM tiers WHERE id = $1 AND nature = 'PHYSIQUE'`, [d.expertTiersId]);
  exiger(t.rowCount, 'EXPERT_INCONNU', 'Expert introuvable');
  const id = (await q.query<{ id: string }>('INSERT INTO expertise (sinistre_id, expert_tiers_id, objet) VALUES ($1,$2,$3) RETURNING id', [sinistreId, d.expertTiersId, d.objet.trim().slice(0, 300)])).rows[0]!.id;
  await q.query(`UPDATE sinistre SET statut = 'EN_INSTRUCTION' WHERE id = $1 AND statut = 'DECLARE'`, [sinistreId]);
  await journaliser(q, { ...acteur.trace(), action: 'CREATION', objetType: 'expertise', objetId: id, apres: { sinistre: sinistreId, objet: d.objet } });
  return { id };
}

/** Conclusions de l'expert : chiffrées (données de santé), lues par les seuls gestionnaires sinistres et médecins-conseils. */
export async function enregistrerConclusions(q: Executant, acteur: Acteur, expertiseId: string, texte: string) {
  exiger(texte?.trim(), 'CONCLUSIONS_REQUISES', 'Conclusions obligatoires');
  const e = (await q.query<{ conclusions_le: string | null }>('SELECT conclusions_le FROM expertise WHERE id = $1 FOR UPDATE', [expertiseId])).rows[0];
  if (!e) throw nonTrouve('Expertise');
  exiger(!e.conclusions_le, 'DEJA_CONCLUE', 'Conclusions déjà enregistrées', 409);
  const chiffre = await chiffreur().chiffrer(q, 'sante', texte.trim(), CONTEXTE(expertiseId));
  await q.query('UPDATE expertise SET conclusions = $2, conclusions_le = now() WHERE id = $1', [expertiseId, chiffre]);
  await journaliser(q, { ...acteur.trace(), action: 'MODIFICATION', objetType: 'expertise', objetId: expertiseId, apres: { conclusions: 'enregistrées (chiffrées)' } });
}

/** Facture de l'expert : facture d'achat (EVT-15) rattachée au dossier (doublon D9). */
export async function rattacherFactureExpertise(q: Executant, acteur: Acteur, expertiseId: string, ficheImputationId: string) {
  const f = await q.query('SELECT 1 FROM fiche_imputation WHERE id = $1 AND supprime_le IS NULL', [ficheImputationId]);
  exiger(f.rowCount, 'FACTURE_INCONNUE', 'Facture d\'achat introuvable');
  const r = await q.query('UPDATE expertise SET facture_achat_id = $2 WHERE id = $1 AND facture_achat_id IS NULL', [expertiseId, ficheImputationId]);
  exiger(r.rowCount, 'DEJA_RATTACHEE', 'Expertise introuvable ou facture déjà rattachée', 409);
  await journaliser(q, { ...acteur.trace(), action: 'MODIFICATION', objetType: 'expertise', objetId: expertiseId, apres: { facture: ficheImputationId } });
}

async function exigerSecretMedical(q: Executant, utilisateurId: string | null) {
  const r = await q.query(
    `SELECT 1 FROM utilisateur_profil up JOIN profil p ON p.id = up.profil_id WHERE up.utilisateur_id = $1 AND p.code IN ('GEST_SINISTRES', 'MEDECIN_CONSEIL')
        AND up.supprime_le IS NULL AND up.date_debut <= current_date AND (up.date_fin IS NULL OR up.date_fin >= current_date)`, [utilisateurId]);
  if (!r.rowCount) throw interdit('Conclusions médicales réservées aux gestionnaires sinistres et aux médecins-conseils');
}

export async function expertisesDuDossier(q: Executant, acteur: Acteur, sinistreId: string) {
  const l = (await q.query<{ id: string; expert: string; objet: string; demandee_le: string; conclusions_le: string | null; conclusions: Buffer | null; facture_achat_id: string | null }>(
    `SELECT e.id, trim(COALESCE(t.prenoms, '') || ' ' || t.nom) AS expert, e.objet, e.demandee_le, e.conclusions_le, e.conclusions, e.facture_achat_id
       FROM expertise e JOIN tiers t ON t.id = e.expert_tiers_id WHERE e.sinistre_id = $1 AND e.supprime_le IS NULL ORDER BY e.demandee_le`, [sinistreId])).rows;
  let lecteur = true;
  try { await exigerSecretMedical(q, acteur.utilisateurId); } catch { lecteur = false; }
  return Promise.all(l.map(async e => ({ ...e, conclusions: e.conclusions && lecteur ? await chiffreur().dechiffrer(q, 'sante', e.conclusions, CONTEXTE(e.id)) : e.conclusions ? 'Réservé au secret médical' : null })));
}

// ---------------------------------------------------------------- calcul (SIN-RG-023)

/** Montant d'une garantie mise en jeu, selon son mode de calcul. */
export async function calculerGarantie(q: Executant, acteur: Acteur, sinistreGarantieId: string, d: { tauxIncapacite?: number; joursIncapacite?: number; fraisReels?: number }) {
  const g = (await q.query<GarantieCalcul & { sinistre_id: string }>(
    `SELECT sg.id AS sg_id, sg.sinistre_id, g.type, g.libelle, g.plafond, g.capital, g.indemnite_journaliere, g.taux_prise_en_charge, g.mode_calcul
       FROM sinistre_garantie sg JOIN garantie g ON g.id = sg.garantie_id WHERE sg.id = $1`, [sinistreGarantieId])).rows[0];
  if (!g) throw nonTrouve('Garantie du dossier');
  const s = await dossierOuvert(q, g.sinistre_id);
  exiger(OUVERTS.includes(s.statut), 'STATUT_INVALIDE', 'Le calcul se fait pendant l\'instruction');
  let montant: number, detail: string;
  switch (g.type) {
    case 'INCAPACITE_PERMANENTE': {
      exiger(d.tauxIncapacite !== undefined && d.tauxIncapacite > 0 && d.tauxIncapacite <= 1, 'TAUX_REQUIS', 'Taux d\'incapacité (entre 0 et 100 %) requis');
      montant = Math.round(Number(g.capital) * d.tauxIncapacite!);
      detail = `Capital ${gnf(Number(g.capital))} × taux ${Math.round(d.tauxIncapacite! * 1000) / 10} %`;
      break;
    }
    case 'INCAPACITE_TEMPORAIRE': {
      exiger(Number.isInteger(d.joursIncapacite) && d.joursIncapacite! > 0, 'JOURS_REQUIS', 'Nombre de jours d\'incapacité requis');
      montant = Number(g.indemnite_journaliere) * d.joursIncapacite!;
      detail = `Indemnité journalière ${gnf(Number(g.indemnite_journaliere))} × ${d.joursIncapacite} jour(s)`;
      break;
    }
    case 'FRAIS_SOINS': {
      exiger(Number.isInteger(d.fraisReels) && d.fraisReels! >= 0, 'FRAIS_REQUIS', 'Montant des frais justifiés requis');
      const brut = Math.round(d.fraisReels! * Number(g.taux_prise_en_charge));
      montant = g.plafond === null ? brut : Math.min(brut, Number(g.plafond));
      detail = `Frais ${gnf(d.fraisReels!)} × ${Math.round(Number(g.taux_prise_en_charge) * 100)} %${montant < brut ? `, limités au plafond de ${gnf(Number(g.plafond))}` : ''}`;
      break;
    }
    default:
      // Décès (capital, réparti entre les bénéficiaires selon les quotités à l'offre) ; frais funéraires au forfait
      montant = Number(g.capital ?? 0);
      detail = g.type === 'DECES' ? `Capital décès ${gnf(montant)}, réparti selon les quotités des bénéficiaires` : `Forfait ${gnf(montant)}`;
  }
  await q.query('UPDATE sinistre_garantie SET montant_calcule = $2, taux_incapacite = $3, jours_incapacite = $4, frais_reels = $5, detail_calcul = $6 WHERE id = $1',
    [sinistreGarantieId, montant, d.tauxIncapacite ?? null, d.joursIncapacite ?? null, d.fraisReels ?? null, detail.slice(0, 300)]);
  await q.query(`UPDATE sinistre SET statut = 'EN_INSTRUCTION' WHERE id = $1 AND statut = 'DECLARE'`, [g.sinistre_id]);
  await journaliser(q, { ...acteur.trace(), action: 'MODIFICATION', objetType: 'sinistre_garantie', objetId: sinistreGarantieId, apres: { montant, detail } });
  return { montant, detail };
}

// ---------------------------------------------------------------- décision (SIN-RG-024, 025 ; CA-SIN-03)

const OP_DECISION = 'DECISION_SINISTRE';
interface Proposition { decision: 'ACCEPTE' | 'REJETE'; motif: string; clause?: string; montant: number }

/** La décision est instruite par le gestionnaire et soumise au circuit de délégation selon son montant. */
export async function proposerDecision(q: Executant, acteur: Acteur, sinistreId: string, d: { decision: 'ACCEPTE' | 'REJETE'; motif: string; clause?: string }) {
  const s = await dossierOuvert(q, sinistreId);
  exiger(OUVERTS.includes(s.statut), 'STATUT_INVALIDE', 'Dossier en instruction requis (une décision est peut-être déjà en cours)');
  exiger(d.motif?.trim(), 'MOTIF_REQUIS', 'Motif obligatoire');
  const doublon = (await q.query<{ x: boolean }>('SELECT doublon_probable_de IS NOT NULL AND doublon_decision IS NULL AS x FROM sinistre WHERE id = $1', [sinistreId])).rows[0]!.x;
  exiger(!doublon, 'DOUBLON_A_TRANCHER', 'Tranchez d\'abord le doublon probable');
  let montant: number;
  if (d.decision === 'ACCEPTE') {
    exiger(s.dossier_complet_le, 'DOSSIER_INCOMPLET', 'Dossier incomplet : la décision attend les pièces exigées');
    const g = await q.query<{ montant_calcule: string | null }>('SELECT montant_calcule FROM sinistre_garantie WHERE sinistre_id = $1 AND supprime_le IS NULL', [sinistreId]);
    exiger(g.rowCount && g.rows.every(x => x.montant_calcule !== null), 'CALCUL_INCOMPLET', 'Calculez chaque garantie mise en jeu');
    // Après une réouverture, seule la part non encore accordée est décidée
    const accorde = Number((await q.query<{ n: string }>(`SELECT COALESCE(sum(montant_total), 0) AS n FROM decision_sinistre WHERE sinistre_id = $1 AND decision = 'ACCEPTE'`, [sinistreId])).rows[0]!.n);
    montant = g.rows.reduce((t, x) => t + Number(x.montant_calcule), 0) - accorde;
    exiger(montant > 0, 'MONTANT_NUL', 'Indemnité nulle : proposez un rejet motivé');
  } else {
    exiger(d.clause?.trim(), 'CLAUSE_REQUISE', 'Clause du contrat invoquée obligatoire');
    // Le montant en jeu d'un rejet est la provision du dossier
    montant = Number(s.provision_courante);
  }
  const p: Proposition = { decision: d.decision, motif: d.motif.trim(), clause: d.clause?.trim(), montant };
  const dem = await soumettre(q, acteur, { typeOperation: OP_DECISION, objetType: 'sinistre', objetId: sinistreId, montant, donnees: { ...p, numero: s.numero } as unknown as Record<string, unknown> });
  await q.query(`UPDATE sinistre SET statut = 'EN_DECISION', demande_decision_id = $2 WHERE id = $1`, [sinistreId, dem.id]);
  return { demandeId: dem.id, niveaux: dem.niveaux_requis, montant };
}

async function declarantDe(q: Executant, sinistreId: string) {
  return (await q.query<{ tiers_id: string; telephone: string | null; nom: string; numero: string; police: string; victime: string; type: TypeSinistre; date_evenement: string }>(
    `SELECT d.tiers_id, t.telephone, trim(COALESCE(t.prenoms, '') || ' ' || t.nom) AS nom, s.numero, p.numero AS police, trim(COALESCE(v.prenoms, '') || ' ' || v.nom) AS victime, s.type, s.date_evenement::text
       FROM sinistre s JOIN declarant d ON d.id = s.declarant_id JOIN tiers t ON t.id = d.tiers_id JOIN police p ON p.id = s.police_id JOIN tiers v ON v.id = s.victime_id WHERE s.id = $1`, [sinistreId])).rows[0]!;
}

enregistrerOperation(OP_DECISION, {
  administrative: false,
  async appliquer(q, demande, acteur) {
    const p = demande.donnees as unknown as Proposition;
    const id = demande.objet_id;
    const x = await declarantDe(q, id);
    let lettre: string | null = null;
    if (p.decision === 'REJETE') {
      lettre = (await genererDocument(q, acteur, { modeleCode: 'LETTRE_REJET_SINISTRE', typeDocument: 'LETTRE_REJET_SINISTRE', objet: { type: 'sinistre', id }, variables: {
        numero: x.numero, declarant: x.nom, police: x.police, victime: x.victime, type: LIBELLES_TYPE[x.type], date: fr(x.date_evenement), motif: p.motif, clause: p.clause ?? '—',
      } })).id;
    }
    await q.query('INSERT INTO decision_sinistre (sinistre_id, decision, montant_total, motif, clause, demande_validation_id, lettre_document_id) VALUES ($1,$2,$3,$4,$5,$6,$7)',
      [id, p.decision, p.decision === 'ACCEPTE' ? p.montant : 0, p.motif, p.clause ?? null, demande.id, lettre]);
    await q.query('UPDATE sinistre SET statut = $2, demande_decision_id = NULL, motif_cloture = $3 WHERE id = $1', [id, p.decision, p.decision === 'REJETE' ? `Rejet : ${p.motif}`.slice(0, 300) : null]);
    // La provision suit la décision : montant accepté, ou nulle après un rejet
    await mouvementer(q, id, p.decision === 'ACCEPTE' ? p.montant : 0, p.decision === 'ACCEPTE' ? 'Décision d\'acceptation' : 'Décision de rejet', acteur.utilisateurId);
    if (x.telephone) await notifier(q, { tiersId: x.tiers_id, code: p.decision === 'ACCEPTE' ? 'SINISTRE_ACCEPTE' : 'SINISTRE_REJETE', canal: 'SMS', adresse: x.telephone, objet: { type: 'sinistre', id },
      variables: { numero: x.numero, montant: gnf(p.montant), motif: p.motif } }).catch(() => undefined);
  },
  async rejeter(q, demande) {
    await q.query(`UPDATE sinistre SET statut = 'EN_INSTRUCTION', demande_decision_id = NULL WHERE id = $1 AND statut = 'EN_DECISION'`, [demande.objet_id]);
  },
});

/** SIN-RG-025 : réclamation du déclarant contre un rejet, réexaminée dans le module unique des réclamations (§ 8.10). */
export async function contesterRejet(q: Executant, acteur: Acteur, d: { tiersId: string; sinistreId: string; description: string; canal?: 'APPLICATION' | 'SMS' | 'WHATSAPP' | 'COURRIER' }) {
  const s = (await q.query<{ statut: string; tiers_id: string; numero: string }>('SELECT s.statut, d.tiers_id, s.numero FROM sinistre s JOIN declarant d ON d.id = s.declarant_id WHERE s.id = $1', [d.sinistreId])).rows[0];
  if (!s) throw nonTrouve('Dossier de sinistre');
  exiger(s.tiers_id === d.tiersId, 'INTERDIT', 'Seul le déclarant conteste la décision', 403);
  exiger(s.statut === 'REJETE', 'STATUT_INVALIDE', 'Seul un rejet se conteste');
  const deja = await q.query(`SELECT 1 FROM reclamation WHERE objet_type = 'sinistre' AND objet_id = $1 AND statut NOT IN ('REPONDUE', 'CLOSE') AND supprime_le IS NULL`, [d.sinistreId]);
  exiger(!deja.rowCount, 'RECLAMATION_EN_COURS', 'Une réclamation est déjà en cours pour ce dossier', 409);
  return enregistrerReclamation(q, acteur, { tiersId: d.tiersId, canal: d.canal ?? 'APPLICATION', objet: 'SINISTRE', objetType: 'sinistre', objetId: d.sinistreId, description: `Dossier ${s.numero} : ${d.description.trim()}` });
}

// ---------------------------------------------------------------- suivi

/** Délai de décision (SIN-RG-024) : jours ouvrables écoulés depuis le dossier complet. */
export async function delaiDecision(q: Executant, dossierCompletLe: string | null) {
  if (!dossierCompletLe) return null;
  const jours = await joursOuvrables(q, new Date(dossierCompletLe).toISOString().slice(0, 10), aujourdhui());
  return { jours, cible: await entier(q, 'SIN_DELAI_DECISION_JOURS') };
}

export async function instructionDuDossier(q: Executant, acteur: Acteur, sinistreId: string) {
  const s = (await q.query<{ controles: unknown; rejet_propose: string | null; precoce: boolean; dossier_complet_le: string | null; demande_decision_id: string | null }>(
    'SELECT controles, rejet_propose, precoce, dossier_complet_le, demande_decision_id FROM sinistre WHERE id = $1', [sinistreId])).rows[0];
  if (!s) throw nonTrouve('Dossier de sinistre');
  const provisions = (await q.query(
    `SELECT m.cree_le, m.ancienne_valeur, m.nouvelle_valeur, m.motif, 'APPLIQUE' AS statut, (SELECT u.identifiant FROM utilisateur u WHERE u.id = m.auteur_id) AS auteur
       FROM mouvement_provision m WHERE m.sinistre_id = $1
     UNION ALL
     SELECT dv.cree_le, (dv.donnees->>'ancienne')::bigint, (dv.donnees->>'nouvelle')::bigint, dv.donnees->>'motif', CASE dv.statut WHEN 'EN_ATTENTE' THEN 'A_VALIDER' ELSE dv.statut END,
            (SELECT u.identifiant FROM utilisateur u WHERE u.id = dv.initiateur_id)
       FROM demande_validation dv WHERE dv.type_operation = 'REEVALUATION_PROVISION' AND dv.objet_id = $1 AND dv.statut <> 'VALIDE'
     ORDER BY 1`, [sinistreId])).rows;
  const decisions = (await q.query(
    `SELECT d.cree_le, d.decision, d.montant_total, d.motif, d.clause, d.lettre_document_id, dv.statut AS validation
       FROM decision_sinistre d JOIN demande_validation dv ON dv.id = d.demande_validation_id WHERE d.sinistre_id = $1 ORDER BY d.cree_le`, [sinistreId])).rows;
  const enCours = s.demande_decision_id ? (await q.query(
    `SELECT dv.id, dv.montant, dv.niveaux_requis, dv.donnees, (SELECT count(*)::int FROM validation_etape e WHERE e.demande_validation_id = dv.id) AS niveaux_valides
       FROM demande_validation dv WHERE dv.id = $1`, [s.demande_decision_id])).rows[0] : null;
  const reclamations = (await q.query(`SELECT numero, statut, echeance, reponse FROM reclamation WHERE objet_type = 'sinistre' AND objet_id = $1 ORDER BY cree_le`, [sinistreId])).rows;
  return { controles: s.controles, rejet_propose: s.rejet_propose, precoce: s.precoce, delai: await delaiDecision(q, s.dossier_complet_le), provisions, decisions, decision_en_cours: enCours,
    expertises: await expertisesDuDossier(q, acteur, sinistreId), reclamations };
}
