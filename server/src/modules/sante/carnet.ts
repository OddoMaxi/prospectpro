/**
 * Carnet de santé numérique et secret médical (CDC § 9.10 ; SAN-RG-036, 050 à 056 ; CA-SAN-04, 12, 13, 14, 29).
 *
 * - Un carnet unique par personne couverte, fait de ses entrées (consultations, diagnostics, prescriptions, examens,
 *   résultats, allergies, antécédents, traitements), créé à la première écriture. Contenu chiffré (AES-256-GCM, clé du
 *   domaine « santé ») ; entrées inaltérables.
 * - Accès d'un professionnel agréé, quelle que soit sa structure, pendant une prise en charge de sa structure, avec le
 *   code de l'assuré et pour la durée d'accès (24 heures, séjour d'hospitalisation plus 24 heures) ; vue selon sa
 *   profession : médecin, chirurgien-dentiste, sage-femme : carnet complet ; pharmacien : ordonnances, allergies,
 *   traitements ; exécutant : bons d'examens, ses résultats, allergies.
 * - Accès d'urgence : motif obligatoire, masquage levé, alerte au médecin-conseil, assuré notifié.
 * - Gestionnaires de la Compagnie : jamais ; tentative refusée et journalisée. Le médecin-conseil voit tout, avec motif.
 * - Tout accès est journalisé (empreinte chaînée par personne) ; l'assuré consulte la liste des accès, masque ses
 *   entrées sensibles, exporte son carnet (lui seul ; le représentant pour un mineur, l'assuré lui-même à sa majorité).
 */
import { createHash, randomUUID } from 'node:crypto';
import type { Executant } from '../../db/pool.js';
import type { Acteur } from '../../noyau/acteur.js';
import { ErreurMetier, exiger, interdit, nonTrouve } from '../../noyau/erreurs.js';
import { age, aujourdhui } from '../../noyau/dates.js';
import type { MoteurChiffrement } from '../../moteurs/chiffrement.js';
import { notifier } from '../../moteurs/notifications.js';
import { pdfNonConserve } from '../../moteurs/documents.js';
import { valeurParametre } from '../../moteurs/parametres.js';
import { Refus } from '../auth/service.js';
import { leverAlerte } from '../conformite/alertes.js';
import { controlerDroit } from '../habilitations/droits.js';
import { pecDeLaStructure, type Pec, type Professionnel } from './prisesEnCharge.js';

let moteur: MoteurChiffrement | null = null;
/** Le moteur de chiffrement est fourni au démarrage (app.ts) et par les tests. */
export function configurerCarnet(m: MoteurChiffrement) { moteur = m; }
export const chiffreur = () => { if (!moteur) throw new ErreurMetier('CHIFFREMENT_ABSENT', 'Chiffrement du carnet non configuré', 500); return moteur; };
const AAD = (id: string) => ({ table: 'carnet_entree', colonne: 'contenu', id });

export type TypeEntree = 'CONSULTATION' | 'DIAGNOSTIC' | 'ANTECEDENT' | 'ALLERGIE' | 'TRAITEMENT' | 'ORDONNANCE' | 'BON_EXAMEN' | 'RESULTAT' | 'NOTE';
type Vue = 'COMPLETE' | 'EXECUTANT' | 'PHARMACIEN';
export const LIBELLES_ENTREE: Record<TypeEntree, string> = {
  CONSULTATION: 'Consultation', DIAGNOSTIC: 'Diagnostic', ANTECEDENT: 'Antécédent', ALLERGIE: 'Allergie', TRAITEMENT: 'Traitement en cours', ORDONNANCE: 'Ordonnance',
  BON_EXAMEN: 'Bon d\'examens', RESULTAT: 'Résultat d\'examen', NOTE: 'Note',
};
/** Vue la plus restreinte qui voit l'entrée (les allergies sont vues de tous). */
const VUE_MINIMALE: Record<TypeEntree, Vue> = {
  CONSULTATION: 'COMPLETE', DIAGNOSTIC: 'COMPLETE', ANTECEDENT: 'COMPLETE', NOTE: 'COMPLETE', ALLERGIE: 'COMPLETE',
  TRAITEMENT: 'PHARMACIEN', ORDONNANCE: 'PHARMACIEN', BON_EXAMEN: 'EXECUTANT', RESULTAT: 'EXECUTANT',
};
const vueDe = (profession: string): Vue => (['MEDECIN', 'CHIRURGIEN_DENTISTE', 'SAGE_FEMME'].includes(profession) ? 'COMPLETE' : profession === 'PHARMACIEN' ? 'PHARMACIEN' : 'EXECUTANT');

interface EntreeBrute {
  id: string; cree_le: string; type: TypeEntree; contenu: Buffer; prise_en_charge_id: string | null; auteur_id: string; auteur: string; structure: string | null; prestataire_id: string | null;
  vue_minimale: Vue; sensible: boolean; categorie: string | null; masque: boolean; ordonnance_id: string | null; bon_examen_id: string | null;
}

// ---------------------------------------------------------------- écriture

/** Entrée chiffrée ; appelée aussi par les ordonnances et les bons (SAN-RG-050 : le carnet naît à la première entrée). */
export async function ajouterEntree(q: Executant, d: {
  tiersId: string; type: TypeEntree; contenu: Record<string, unknown>; pecId?: string | null; auteurId: string; prestataireId?: string | null; categorie?: string | null; ordonnanceId?: string; bonId?: string;
}) {
  const id = randomUUID();
  const chiffre = await chiffreur().chiffrer(q, 'sante', JSON.stringify(d.contenu), AAD(id));
  await q.query(
    `INSERT INTO carnet_entree (id, tiers_id, type, contenu, prise_en_charge_id, auteur_id, vue_minimale, sensible, masque, prestataire_id, categorie, ordonnance_id, bon_examen_id)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,false,$9,$10,$11,$12)`,
    [id, d.tiersId, d.type, chiffre, d.pecId ?? null, d.auteurId, VUE_MINIMALE[d.type], !!d.categorie, d.prestataireId ?? null, d.categorie ?? null, d.ordonnanceId ?? null, d.bonId ?? null]);
  return id;
}

async function categoriesSensibles(q: Executant) {
  return (await valeurParametre(q, 'SAN_CATEGORIES_SENSIBLES')).split(',').map(x => x.trim().toUpperCase()).filter(Boolean);
}

/** Accès du professionnel à la prise en charge pour écrire ou lire : code vérifié ou urgence, dans la durée d'accès. */
async function accesPec(q: Executant, acteur: Acteur, pecId: string) {
  const { pro, pec } = await pecDeLaStructure(q, acteur, pecId, false);
  const r = (await q.query<{ tiers_id: string; ouvert: boolean; urgence: boolean; motif_urgence: string | null }>(
    `SELECT pa.tiers_id, p.acces_carnet_jusqu_au > now() AND p.statut IN ('OUVERTE', 'PROVISOIRE', 'CLOTUREE') AS ouvert, p.type = 'URGENCE' AS urgence, p.motif_urgence
       FROM prise_en_charge p JOIN police_assure pa ON pa.id = p.police_assure_id WHERE p.id = $1`, [pecId])).rows[0]!;
  return { pro, pec, ...r };
}

/** Le praticien inscrit au carnet : consultation, diagnostic (CIM-10), antécédent, allergie, traitement, note. */
export async function ecrire(q: Executant, acteur: Acteur, pecId: string, d: { type: 'CONSULTATION' | 'DIAGNOSTIC' | 'ANTECEDENT' | 'ALLERGIE' | 'TRAITEMENT' | 'NOTE'; texte: string; code?: string; categorie?: string }) {
  const a = await accesPec(q, acteur, pecId);
  exiger(a.ouvert, 'ACCES_CARNET_EXPIRE', 'Accès au carnet terminé pour cette prise en charge');
  exiger(a.pec.code_assure_verifie || a.urgence, 'CODE_REQUIS', 'Prise en charge ouverte avec le code de l\'assuré requise');
  exiger(d.type === 'ALLERGIE' || vueDe(a.pro.profession) === 'COMPLETE', 'VUE_INSUFFISANTE', 'Seul le praticien (médecin, chirurgien-dentiste, sage-femme) écrit au carnet ; tout professionnel signale une allergie');
  exiger(d.texte?.trim() || d.code, 'CONTENU_REQUIS', 'Contenu obligatoire');
  let libelle: string | null = null, categorie = d.categorie?.toUpperCase() || null;
  if (d.type === 'DIAGNOSTIC') {
    exiger(d.code?.trim(), 'CODE_CIM_REQUIS', 'Code CIM-10 du diagnostic obligatoire');
    const x = (await q.query<{ libelle: string; categorie_sensible: boolean }>('SELECT libelle, categorie_sensible FROM diagnostic WHERE code = $1 AND supprime_le IS NULL', [d.code!.trim().toUpperCase()])).rows[0];
    if (!x) throw new ErreurMetier('DIAGNOSTIC_INCONNU', `Code CIM-10 ${d.code} absent de la codification`, 422);
    libelle = x.libelle;
    if (x.categorie_sensible && !categorie) categorie = 'AUTRE_SENSIBLE';
  }
  if (categorie) exiger([...await categoriesSensibles(q), 'AUTRE_SENSIBLE'].includes(categorie), 'CATEGORIE_INCONNUE', 'Catégorie sensible inconnue');
  const id = await ajouterEntree(q, { tiersId: a.tiers_id, type: d.type, pecId, auteurId: acteur.utilisateurId!, prestataireId: a.pro.prestataireId, categorie,
    contenu: { texte: d.texte?.trim() ?? '', ...(d.code ? { code: d.code.trim().toUpperCase(), libelle } : {}) } });
  return { id, sensible: !!categorie };
}

/** SAN-RG-036 : l'exécutant dépose le résultat d'un examen ; le prescripteur et l'assuré sont notifiés (CA-SAN-14). */
export async function deposerResultat(q: Executant, acteur: Acteur, pecId: string, d: { bonId?: string; examen: string; texte: string }) {
  const a = await accesPec(q, acteur, pecId);
  exiger(a.ouvert, 'ACCES_CARNET_EXPIRE', 'Accès au carnet terminé pour cette prise en charge');
  exiger(d.texte?.trim() && d.examen?.trim(), 'CONTENU_REQUIS', 'Examen et résultat obligatoires');
  let prescripteur: { tiers_id: string; telephone: string | null; numero: string } | undefined;
  if (d.bonId) {
    prescripteur = (await q.query<{ tiers_id: string; telephone: string | null; numero: string }>(
      `SELECT u.tiers_id, t.telephone, b.numero FROM bon_examen b JOIN utilisateur u ON u.id = b.prescripteur_id JOIN tiers t ON t.id = u.tiers_id
        WHERE b.id = $1 AND b.police_assure_id = $2`, [d.bonId, a.pec.police_assure_id])).rows[0];
    if (!prescripteur) throw nonTrouve('Bon d\'examen de l\'assuré');
  }
  const id = await ajouterEntree(q, { tiersId: a.tiers_id, type: 'RESULTAT', pecId, auteurId: acteur.utilisateurId!, prestataireId: a.pro.prestataireId, bonId: d.bonId,
    contenu: { examen: d.examen.trim(), texte: d.texte.trim(), structure: a.pro.prestataire } });
  const assure = (await q.query<{ nom: string; telephone: string | null }>(`SELECT trim(COALESCE(prenoms, '') || ' ' || nom) AS nom, telephone FROM tiers WHERE id = $1`, [a.tiers_id])).rows[0]!;
  if (prescripteur?.telephone) await notifier(q, { tiersId: prescripteur.tiers_id, code: 'RESULTAT_PRESCRIPTEUR', canal: 'SMS', adresse: prescripteur.telephone, objet: { type: 'carnet_entree', id },
    variables: { bon: prescripteur.numero, structure: a.pro.prestataire } }).catch(() => undefined);
  if (assure.telephone) await notifier(q, { tiersId: a.tiers_id, code: 'RESULTAT_ASSURE', canal: 'SMS', adresse: assure.telephone, objet: { type: 'carnet_entree', id },
    variables: { examen: d.examen.trim(), structure: a.pro.prestataire } }).catch(() => undefined);
  return { id };
}

// ---------------------------------------------------------------- journal des accès (SAN-RG-054)

async function journaliserAcces(q: Executant, d: { tiersId: string; utilisateurId: string; pecId?: string | null; prestataireId?: string | null; urgence: boolean; motif?: string | null; vue: string | null; refuse: boolean }) {
  const prec = (await q.query<{ empreinte: string }>('SELECT empreinte FROM journal_acces_carnet WHERE tiers_id = $1 ORDER BY horodatage DESC, cree_le DESC LIMIT 1', [d.tiersId])).rows[0]?.empreinte ?? '';
  const horodatage = new Date().toISOString();
  const empreinte = createHash('sha256').update(JSON.stringify([prec, d.tiersId, d.utilisateurId, d.pecId ?? null, d.urgence, d.motif ?? null, d.vue, d.refuse, horodatage])).digest('hex');
  await q.query(
    `INSERT INTO journal_acces_carnet (tiers_id, utilisateur_id, prise_en_charge_id, acces_urgence, motif, horodatage, empreinte, prestataire_id, vue, refuse) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
    [d.tiersId, d.utilisateurId, d.pecId ?? null, d.urgence, d.motif?.slice(0, 300) ?? null, horodatage, empreinte, d.prestataireId ?? null, d.vue, d.refuse]);
}

// ---------------------------------------------------------------- lecture

async function entrees(q: Executant, tiersId: string) {
  return (await q.query<EntreeBrute>(
    `SELECT e.id, e.cree_le, e.type, e.contenu, e.prise_en_charge_id, e.auteur_id, trim(COALESCE(ta.prenoms, '') || ' ' || ta.nom) AS auteur, ts.nom AS structure, e.prestataire_id,
            e.vue_minimale, e.sensible, e.categorie, e.ordonnance_id, e.bon_examen_id,
            COALESCE((SELECT m.masque FROM carnet_masquage m WHERE m.entree_id = e.id ORDER BY m.cree_le DESC LIMIT 1), false) AS masque
       FROM carnet_entree e JOIN utilisateur u ON u.id = e.auteur_id JOIN tiers ta ON ta.id = u.tiers_id LEFT JOIN prestataire p ON p.id = e.prestataire_id LEFT JOIN tiers ts ON ts.id = p.tiers_id
      WHERE e.tiers_id = $1 ORDER BY e.cree_le DESC`, [tiersId])).rows;
}

async function dechiffrer(q: Executant, e: EntreeBrute) {
  const contenu = JSON.parse(await chiffreur().dechiffrer(q, 'sante', e.contenu, AAD(e.id))) as Record<string, unknown>;
  return { id: e.id, date: e.cree_le, type: e.type, libelle: LIBELLES_ENTREE[e.type], auteur: e.auteur, structure: e.structure, sensible: e.sensible, categorie: e.categorie, masque: e.masque, contenu };
}

/** Ce que voit la vue d'un professionnel ; les entrées sensibles masquées ne le sont pas pour leur auteur ni en urgence. */
function visible(e: EntreeBrute, vue: Vue, pro: Professionnel, urgence: boolean) {
  if (e.masque && !urgence && e.auteur_id !== pro.utilisateurId) return false;
  if (vue === 'COMPLETE' || e.type === 'ALLERGIE') return true;
  if (vue === 'PHARMACIEN') return ['ORDONNANCE', 'TRAITEMENT'].includes(e.type);
  // Exécutant : les bons d'examens, et les résultats de sa structure
  return e.type === 'BON_EXAMEN' || (e.type === 'RESULTAT' && e.prestataire_id === pro.prestataireId);
}

/**
 * SAN-RG-051 : carnet de l'assuré d'une prise en charge, selon la vue du professionnel, historique de toutes les
 * structures compris (CA-SAN-12). Accès d'urgence (motif) : masquage levé, médecin-conseil alerté, assuré notifié.
 */
export async function lireCarnet(q: Executant, acteur: Acteur, pecId: string, d: { urgence?: string } = {}) {
  const a = await accesPec(q, acteur, pecId);
  exiger(a.ouvert, 'ACCES_CARNET_EXPIRE', 'Accès au carnet terminé : il est ouvert pendant la prise en charge et pour une durée limitée');
  exiger(a.pec.code_assure_verifie || a.urgence || d.urgence, 'CODE_REQUIS', 'Accès au carnet avec le code de l\'assuré, ou accès d\'urgence motivé');
  const urgence = !!d.urgence?.trim() || (a.urgence && !a.pec.code_assure_verifie);
  if (d.urgence !== undefined) exiger(d.urgence.trim().length >= 3, 'MOTIF_REQUIS', 'Motif de l\'accès d\'urgence obligatoire');
  const vue = vueDe(a.pro.profession);
  const motif = d.urgence?.trim() || (urgence ? a.motif_urgence : null);
  await journaliserAcces(q, { tiersId: a.tiers_id, utilisateurId: acteur.utilisateurId!, pecId, prestataireId: a.pro.prestataireId, urgence, motif, vue, refuse: false });
  if (urgence) await signalerUrgence(q, acteur, a.pec, a.tiers_id, a.pro, motif ?? 'Urgence');
  const liste = (await entrees(q, a.tiers_id)).filter(e => visible(e, vue, a.pro, urgence));
  return { vue, urgence, entrees: await Promise.all(liste.map(e => dechiffrer(q, e))) };
}

/** Une alerte et une notification par prise en charge, au premier accès d'urgence. */
async function signalerUrgence(q: Executant, acteur: Acteur, pec: Pec, tiersId: string, pro: Professionnel, motif: string) {
  const deja = await q.query('SELECT 1 FROM journal_acces_carnet WHERE prise_en_charge_id = $1 AND acces_urgence', [pec.id]);
  if ((deja.rowCount ?? 0) > 1) return;
  await leverAlerte(q, acteur, { type: 'ACCES_URGENCE_CARNET', objet: { type: 'prise_en_charge', id: pec.id }, gravite: 'MOYENNE',
    description: `Accès d'urgence au carnet par ${pro.prestataire} : ${motif}`.slice(0, 500), donnees: { priseEnCharge: pec.numero } });
  const t = (await q.query<{ nom: string; telephone: string | null }>(`SELECT trim(COALESCE(prenoms, '') || ' ' || nom) AS nom, telephone FROM tiers WHERE id = $1`, [tiersId])).rows[0]!;
  if (t.telephone) await notifier(q, { tiersId, code: 'ACCES_URGENCE_CARNET', canal: 'SMS', adresse: t.telephone, objet: { type: 'prise_en_charge', id: pec.id },
    variables: { assure: t.nom, structure: pro.prestataire } }).catch(() => undefined);
}

/**
 * Back-office : seul le médecin-conseil lit un carnet (complet, masquage compris), avec motif ; toute autre tentative
 * est refusée et journalisée (CA-SAN-04).
 */
export async function carnetPourCompagnie(q: Executant, acteur: Acteur, tiersId: string, motif: string) {
  const t = await q.query('SELECT 1 FROM tiers WHERE id = $1', [tiersId]);
  if (!t.rowCount) throw nonTrouve('Personne');
  const autorise = await controlerDroit(q, acteur.utilisateurId!, 'ACCORD_PREALABLE', 'VALIDER').then(() => true, () => false);
  await journaliserAcces(q, { tiersId, utilisateurId: acteur.utilisateurId!, urgence: false, motif, vue: autorise ? 'MEDECIN_CONSEIL' : null, refuse: !autorise });
  if (!autorise) return new Refus(interdit('Carnet de santé réservé au praticien en charge et au médecin-conseil : tentative journalisée'));
  exiger(motif?.trim().length >= 3, 'MOTIF_REQUIS', 'Motif de la consultation obligatoire');
  return { entrees: await Promise.all((await entrees(q, tiersId)).map(e => dechiffrer(q, e))) };
}

// ---------------------------------------------------------------- espace de l'assuré (SAN-RG-053 à 056)

/** Personnes dont le client gère le carnet : lui-même ; les mineurs de ses polices (SAN-RG-055). */
export async function carnetsGeres(q: Executant, clientTiersId: string) {
  const r = (await q.query<{ tiers_id: string; nom: string; date_naissance: string | null }>(
    `SELECT DISTINCT pa.tiers_id, trim(COALESCE(t.prenoms, '') || ' ' || t.nom) AS nom, t.date_naissance::text FROM police_assure pa JOIN police p ON p.id = pa.police_id JOIN tiers t ON t.id = pa.tiers_id
      WHERE (pa.tiers_id = $1 OR p.souscripteur_id = $1) AND pa.date_sortie IS NULL`, [clientTiersId])).rows;
  return r.filter(x => x.tiers_id === clientTiersId || (x.date_naissance !== null && age(x.date_naissance, aujourdhui()) < 18));
}

async function exigerGere(q: Executant, clientTiersId: string, tiersId: string) {
  if (!(await carnetsGeres(q, clientTiersId)).some(x => x.tiers_id === tiersId)) throw interdit('Carnet d\'une autre personne (un enfant majeur gère lui-même son carnet)');
}

export async function carnetDuClient(q: Executant, clientTiersId: string, tiersId: string) {
  await exigerGere(q, clientTiersId, tiersId);
  const liste = await Promise.all((await entrees(q, tiersId)).map(e => dechiffrer(q, e)));
  const acces = (await q.query(
    `SELECT j.horodatage, j.acces_urgence, j.motif, j.refuse, j.vue, ts.nom AS structure, CASE WHEN j.vue = 'MEDECIN_CONSEIL' THEN 'Médecin-conseil de la Compagnie'
            WHEN j.refuse THEN 'Compagnie (accès refusé)' ELSE trim(COALESCE(t.prenoms, '') || ' ' || t.nom) END AS qui
       FROM journal_acces_carnet j JOIN utilisateur u ON u.id = j.utilisateur_id JOIN tiers t ON t.id = u.tiers_id LEFT JOIN prestataire p ON p.id = j.prestataire_id LEFT JOIN tiers ts ON ts.id = p.tiers_id
      WHERE j.tiers_id = $1 ORDER BY j.horodatage DESC LIMIT 200`, [tiersId])).rows;
  return { entrees: liste, acces };
}

/** SAN-RG-056 : l'assuré masque (ou démasque) une entrée sensible ; levable en urgence, toujours vue du médecin-conseil. */
export async function masquer(q: Executant, clientTiersId: string, entreeId: string, masque: boolean) {
  const e = (await q.query<{ tiers_id: string; sensible: boolean }>('SELECT tiers_id, sensible FROM carnet_entree WHERE id = $1', [entreeId])).rows[0];
  if (!e) throw nonTrouve('Entrée du carnet');
  await exigerGere(q, clientTiersId, e.tiers_id);
  exiger(e.sensible, 'NON_SENSIBLE', 'Seules les entrées de catégorie sensible peuvent être masquées');
  await q.query('INSERT INTO carnet_masquage (entree_id, tiers_id, masque) VALUES ($1,$2,$3)', [entreeId, clientTiersId, masque]);
}

/** SAN-RG-053 : export par l'assuré seul, rendu à la demande et jamais conservé en clair. */
export async function exporterCarnet(q: Executant, clientTiersId: string, tiersId: string) {
  const { entrees: liste } = await carnetDuClient(q, clientTiersId, tiersId);
  const p = (await q.query<{ nom: string }>(`SELECT trim(COALESCE(prenoms, '') || ' ' || nom) AS nom FROM tiers WHERE id = $1`, [tiersId])).rows[0]!;
  const texte = (c: Record<string, unknown>) => [c.code ? `${c.code} ${c.libelle ?? ''}` : '', c.examen ?? '', c.texte ?? '', Array.isArray(c.lignes) ? (c.lignes as { medicament: string; posologie: string }[]).map(l => `${l.medicament} (${l.posologie})`).join(', ') : '']
    .filter(Boolean).join(' – ');
  return pdfNonConserve(q, 'CARNET_SANTE', { assure: p.nom, lignes: liste.map(e => ({ date: new Date(e.date).toISOString().slice(0, 10).split('-').reverse().join('/'), type: e.libelle, auteur: `${e.auteur}${e.structure ? `, ${e.structure}` : ''}`, detail: texte(e.contenu).replace(/\|/g, '/') })) },
    `Export du carnet de ${p.nom}`);
}
