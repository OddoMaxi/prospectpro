/**
 * Prises en charge (CDC § 9.7 et 9.7.1 ; SAN-RG-007, 024, 090 à 092 ; CA-SAN-09, 15, 17, 27, 31, 32).
 *
 * - Vérification : carte scannée (ou numéro saisi), photo depuis le serveur, état, soldes, autres contrats (SAN-RG-093).
 * - Ouverture : code à usage unique envoyé à l'assuré (ou à son représentant pour un mineur), lié à la carte et à la
 *   structure, saisi par le professionnel ; numéro PEC + AAAA + 8 chiffres ; accès temporaire au carnet.
 * - Actes : tarif conventionné, droits évalués, compteurs réservés ; acte non couvert refusé, motif affiché, assuré
 *   informé. Consultation de contrôle (même médecin, ou même structure et même spécialité, dans le délai) : ni facturée
 *   ni décomptée ; dans une autre structure : facturable, alerte au service médical.
 * - Toute prise en charge de la structure peut être poursuivie par un confrère ; chaque action reste à son nom.
 * - Accord préalable du médecin-conseil : l'acte n'est couvert qu'après accord (compteurs réservés pendant l'attente).
 * - Urgence : sans code, motif et photo comparée, provisoire 72 h, médecin-conseil alerté ; confirmée par l'assuré ou
 *   le médecin-conseil, sinon les actes non urgents sont rejetés.
 * - Hospitalisation : devis, durée prévue, accord préalable ; prolongation ; sortie rapprochée du devis (écart au-delà
 *   du seuil soumis au médecin-conseil).
 * - Accident : levée de carence seulement avec une déclaration de sinistre rattachée dans le délai, sinon soumis au
 *   médecin-conseil ; qualifications rapprochées : alerte de fraude.
 * - Clôture : réservé → consommé ; annulation : compteurs libérés.
 */
import { createHash, randomBytes, randomInt, timingSafeEqual } from 'node:crypto';
import type { Executant } from '../../db/pool.js';
import type { Acteur } from '../../noyau/acteur.js';
import { ErreurMetier, exiger, interdit, nonTrouve } from '../../noyau/erreurs.js';
import { ajouterJours, aujourdhui } from '../../noyau/dates.js';
import { journaliser } from '../../moteurs/audit.js';
import { attribuer } from '../../moteurs/numerotation.js';
import { notifier } from '../../moteurs/notifications.js';
import { entier } from '../../moteurs/parametres.js';
import { Refus } from '../auth/service.js';
import { leverAlerte } from '../conformite/alertes.js';
import { destinataire, etat, lireCarte, verifierCarte } from './cartes.js';
import { consommer, evaluerDroits, liberer, reserver, soldes, type Evaluation, type Reservation } from './droits.js';
import { tarifEnVigueur } from './prestataires.js';
import { annulerDispensation } from './ordonnances.js';
import { genererFacturePrestation } from './factures.js';

const OBJET_CODE = 'OUVERTURE_PEC';
const hacher = (code: string, prestataireId: string, sel: string) => createHash('sha256').update(`${sel}:${prestataireId}:${code}`).digest('hex');
const masque = (t: string) => `${t.slice(0, 4)}•••${t.slice(-2)}`;

export type TypeAccord = 'ACTE' | 'HOSPITALISATION' | 'PROLONGATION' | 'ECART_DEVIS' | 'ACCIDENT' | 'URGENCE' | 'TRAITEMENT_LONG';
export const LIBELLES_ACCORD: Record<TypeAccord, string> = {
  ACTE: 'Acte soumis à accord préalable', HOSPITALISATION: 'Hospitalisation', PROLONGATION: 'Prolongation d\'hospitalisation',
  ECART_DEVIS: 'Écart entre la facture et le devis', ACCIDENT: 'Qualification « accident » sans déclaration rattachée', URGENCE: 'Prise en charge d\'urgence à confirmer', TRAITEMENT_LONG: 'Traitement de longue durée',
};

export interface Professionnel { utilisateurId: string; prestataireId: string; prestataire: string; profession: string; specialite: string | null }
export interface Pec {
  id: string; numero: string; type: string; statut: string; carte_assure_id: string; police_assure_id: string; prestataire_id: string; ouverte_le: string;
  code_assure_verifie: boolean; confirmee_le: string | null; provisoire_jusqu_au: string | null; qualification_accident: boolean; accident_statut: string | null; sinistre_id: string | null;
}
interface Acte {
  id: string; acte_code: string; garantie_id: string; statut: string; montant: string; part_compagnie: string; ticket_moderateur: string; part_non_couverte: string;
  reservation: Reservation | null; accord_prealable_id: string | null; urgent: boolean; consultation_controle: boolean; bon_execute_id: string | null;
}

/** Professionnel agréé, actif dans une structure agréée (SAN-RG-006). */
export async function professionnel(q: Executant, acteur: Acteur): Promise<Professionnel> {
  const r = (await q.query<{ prestataire_id: string; prestataire: string; profession: string; specialite: string | null }>(
    `SELECT e.prestataire_id, t.nom AS prestataire, ps.profession, ps.specialite FROM exercice_professionnel e
       JOIN professionnel_sante ps ON ps.id = e.professionnel_id JOIN prestataire p ON p.id = e.prestataire_id JOIN tiers t ON t.id = p.tiers_id
      WHERE e.utilisateur_id = $1 AND e.actif AND ps.statut = 'ACTIF' AND ps.agree_le IS NOT NULL AND p.statut = 'AGREE'`, [acteur.utilisateurId])).rows[0];
  if (!r) throw interdit('Réservé à un professionnel de santé agréé, actif dans une structure agréée');
  return { utilisateurId: acteur.utilisateurId!, prestataireId: r.prestataire_id, prestataire: r.prestataire, profession: r.profession, specialite: r.specialite };
}

async function lirePec(q: Executant, id: string, verrou = false): Promise<Pec> {
  const r = (await q.query<Pec>(
    `SELECT id, numero, type, statut, carte_assure_id, police_assure_id, prestataire_id, ouverte_le, code_assure_verifie, confirmee_le, provisoire_jusqu_au,
            qualification_accident, accident_statut, sinistre_id FROM prise_en_charge WHERE id = $1${verrou ? ' FOR UPDATE' : ''}`, [id])).rows[0];
  if (!r) throw nonTrouve('Prise en charge');
  return r;
}

/** CA-SAN-15 : tout professionnel agréé de la structure poursuit la prise en charge, en son nom. */
export async function pecDeLaStructure(q: Executant, acteur: Acteur, id: string, verrou = true) {
  const pro = await professionnel(q, acteur);
  const pec = await lirePec(q, id, verrou);
  if (pec.prestataire_id !== pro.prestataireId) throw nonTrouve('Prise en charge de votre structure');
  return { pro, pec };
}

const actes = async (q: Executant, pecId: string, statuts?: string[]) => (await q.query<Acte>(
  `SELECT id, acte_code, garantie_id, statut, montant, part_compagnie, ticket_moderateur, part_non_couverte, reservation, accord_prealable_id, urgent, consultation_controle, bon_execute_id
     FROM acte WHERE prise_en_charge_id = $1${statuts ? ' AND statut = ANY($2)' : ''} ORDER BY realise_le, cree_le FOR UPDATE`, statuts ? [pecId, statuts] : [pecId])).rows;

/** Accident retenu pour l'évaluation : déclaration rattachée, confirmation, ou en attente de l'examen (actes retenus). */
export const accidentRetenu = (pec: Pec) => pec.qualification_accident && pec.accident_statut !== 'REQUALIFIE';

// ---------------------------------------------------------------- 1. vérification (§ 9.7, étape 1)

/** Carte, photo, état, soldes, carences en cours, autres contrats actifs (SAN-RG-093), prises en charge ouvertes ici. */
export async function verifier(q: Executant, acteur: Acteur, d: { jeton?: string; numero?: string }) {
  const pro = await professionnel(q, acteur);
  const v = await verifierCarte(q, d);
  const c = await lireCarte(q, v.carteId);
  const s = v.valide ? await soldes(q, c.police_assure_id) : { periode: null, soldes: [] };
  const carences = v.valide ? (await q.query<{ garantie: string; fin: string }>(
    `SELECT g.libelle AS garantie, (pa.date_entree + g.carence_jours)::text AS fin FROM police_assure pa JOIN police p ON p.id = pa.police_id
       LEFT JOIN adhesion ad ON ad.id = pa.adhesion_id LEFT JOIN college co ON co.id = ad.college_id JOIN garantie g ON g.formule_id = COALESCE(co.formule_id, p.formule_id)
      WHERE pa.id = $1 AND g.carence_jours > 0 AND g.supprime_le IS NULL AND pa.date_entree + g.carence_jours > current_date ORDER BY 2`, [c.police_assure_id])).rows : [];
  const autres = (await q.query<{ police: string }>(
    `SELECT p.numero AS police FROM police_assure pa JOIN police p ON p.id = pa.police_id
      WHERE pa.tiers_id = $1 AND pa.id <> $2 AND p.statut = 'ACTIVE' AND (pa.date_sortie IS NULL OR pa.date_sortie > current_date)`, [c.tiers_id, c.police_assure_id])).rows;
  const enCours = (await q.query(
    `SELECT id, numero, type, statut, ouverte_le FROM prise_en_charge WHERE police_assure_id = $1 AND prestataire_id = $2 AND statut IN ('OUVERTE', 'PROVISOIRE') ORDER BY ouverte_le DESC`,
    [c.police_assure_id, pro.prestataireId])).rows;
  await journaliser(q, { ...acteur.trace(), action: 'CONSULTATION', objetType: 'carte_assure', objetId: v.carteId, apres: { prestataire: pro.prestataireId } });
  return { ...v, periode: s.periode, soldes: s.soldes, carences, autresContrats: autres.map(x => x.police), cumul: autres.length > 0, prisesEnChargeEnCours: enCours };
}

// ---------------------------------------------------------------- 2. ouverture par code à usage unique

/** Envoie le code d'ouverture à l'assuré (ou à son représentant) ; il vaut pour cette carte et cette structure, 10 minutes. */
export async function demanderCode(q: Executant, acteur: Acteur, carteId: string) {
  const pro = await professionnel(q, acteur);
  const c = await lireCarte(q, carteId);
  const e = await etat(q, c);
  exiger(e.valide, 'CARTE_INVALIDE', e.motif ?? 'Carte non valide');
  const dest = await destinataire(q, c);
  exiger(dest.telephone, 'TELEPHONE_ABSENT', 'Aucun téléphone pour l\'assuré ou son représentant : prise en charge d\'urgence ou mode dégradé');
  const code = String(randomInt(0, 1_000_000)).padStart(6, '0');
  const sel = randomBytes(8).toString('hex');
  await q.query(`UPDATE code_usage_unique SET expire_le = now() WHERE objet = $1 AND objet_id = $2 AND utilise_le IS NULL AND utilisateur_id IN (SELECT utilisateur_id FROM exercice_professionnel WHERE prestataire_id = $3)`,
    [OBJET_CODE, carteId, pro.prestataireId]);
  await q.query(`INSERT INTO code_usage_unique (tiers_id, utilisateur_id, objet, objet_id, empreinte_code, telephone, expire_le) VALUES ($1,$2,$3,$4,$5,$6, now() + interval '10 minutes')`,
    [dest.tiersId, acteur.utilisateurId, OBJET_CODE, carteId, `${sel}$${hacher(code, pro.prestataireId, sel)}`, dest.telephone]);
  await notifier(q, { tiersId: dest.tiersId, code: 'CODE_PRISE_EN_CHARGE', canal: 'SMS', adresse: dest.telephone!, objet: { type: 'carte_assure', id: carteId },
    variables: { code, assure: c.assure, prestataire: pro.prestataire } });
  return { envoyeA: masque(dest.telephone!) };
}

/** Vérifie le code de la carte pour la structure du professionnel ; un code faux est compté (Refus). */
export async function verifierCode(q: Executant, pro: Professionnel, carteId: string, code: string): Promise<Refus | null> {
  const c = (await q.query<{ id: string; empreinte_code: string; tentatives: number }>(
    `SELECT k.id, k.empreinte_code, k.tentatives FROM code_usage_unique k JOIN exercice_professionnel e ON e.utilisateur_id = k.utilisateur_id
      WHERE k.objet = $1 AND k.objet_id = $2 AND e.prestataire_id = $3 AND k.utilise_le IS NULL AND k.expire_le > now() ORDER BY k.cree_le DESC LIMIT 1 FOR UPDATE OF k`,
    [OBJET_CODE, carteId, pro.prestataireId])).rows[0];
  if (!c || c.tentatives >= 3) return new Refus(new ErreurMetier('CODE_EXPIRE', 'Code expiré ou épuisé : demandez un nouveau code', 401));
  const [sel, h] = c.empreinte_code.split('$') as [string, string];
  const ok = timingSafeEqual(Buffer.from(h), Buffer.from(hacher(code.trim(), pro.prestataireId, sel)));
  await q.query('UPDATE code_usage_unique SET tentatives = tentatives + 1, utilise_le = CASE WHEN $2 THEN now() END WHERE id = $1', [c.id, ok]);
  return ok ? null : new Refus(new ErreurMetier('CODE_INCORRECT', `Code incorrect (${2 - c.tentatives} essai(s) restant(s))`, 401));
}

export async function creerPec(q: Executant, acteur: Acteur, pro: Professionnel, carteId: string, d: {
  type: 'STANDARD' | 'URGENCE' | 'HOSPITALISATION' | 'TELECONSULTATION' | 'MODE_DEGRADE'; codeVerifie: boolean; statut: 'OUVERTE' | 'PROVISOIRE'; motifUrgence?: string; photoComparee?: boolean;
  accident?: { circonstances: string; sinistreId?: string }; accesJusquAu?: string;
}) {
  const c = await lireCarte(q, carteId);
  const e = await etat(q, c);
  exiger(e.valide, 'CARTE_INVALIDE', e.motif ?? 'Carte non valide');
  const heures = await entier(q, 'SAN_ACCES_CARNET_HEURES');
  const urgence = d.type === 'URGENCE' ? await entier(q, 'SAN_PEC_URGENCE_HEURES') : null;
  const numero = await attribuer(q, acteur, { type: 'PEC', annee: Number(aujourdhui().slice(0, 4)) });
  let accidentStatut: string | null = null;
  if (d.accident) {
    exiger(d.accident.circonstances?.trim(), 'CIRCONSTANCES_REQUISES', 'Circonstances de l\'accident obligatoires (SAN-RG-092)');
    accidentStatut = d.accident.sinistreId ? 'RATTACHE' : 'A_EXAMINER';
  }
  const r = await q.query<{ id: string }>(
    `INSERT INTO prise_en_charge (numero, type, carte_assure_id, police_assure_id, prestataire_id, ouverte_par, ouverte_le, code_assure_verifie, motif_urgence, photo_comparee,
       provisoire_jusqu_au, qualification_accident, circonstances_accident, accident_statut, acces_carnet_jusqu_au, statut)
     VALUES ($1,$2,$3,$4,$5,$6,now(),$7,$8,$9, CASE WHEN $10::int IS NULL THEN NULL ELSE now() + make_interval(hours => $10::int) END, $11,$12,$13,
             COALESCE($14::timestamptz, now() + make_interval(hours => $15::int)), $16) RETURNING id`,
    [numero, d.type, carteId, c.police_assure_id, pro.prestataireId, acteur.utilisateurId, d.codeVerifie, d.motifUrgence ?? null, !!d.photoComparee,
      urgence, !!d.accident, d.accident?.circonstances ?? null, accidentStatut, d.accesJusquAu ?? null, heures, d.statut]);
  const id = r.rows[0]!.id;
  if (d.accident?.sinistreId) await rattacher(q, id, c.tiers_id, d.accident.sinistreId);
  await journaliser(q, { ...acteur.trace(), action: 'CREATION', objetType: 'prise_en_charge', objetId: id, apres: { numero, type: d.type, prestataire: pro.prestataireId, codeVerifie: d.codeVerifie, accident: accidentStatut } });
  if (accidentStatut === 'A_EXAMINER') await demanderAccord(q, acteur, id, { type: 'ACCIDENT', motif: d.accident!.circonstances.slice(0, 300) });
  if (d.accident) await controlerAccidents(q, acteur, c.police_assure_id);
  return { id, numero, assure: c.assure, policeAssureId: c.police_assure_id };
}

/** § 9.7, étape 2 : ouverture avec le code de l'assuré. */
export async function ouvrir(q: Executant, acteur: Acteur, d: { carteId: string; code: string; accident?: { circonstances: string; sinistreId?: string } }) {
  const pro = await professionnel(q, acteur);
  const refus = await verifierCode(q, pro, d.carteId, d.code);
  if (refus) return refus;
  return creerPec(q, acteur, pro, d.carteId, { type: 'STANDARD', codeVerifie: true, statut: 'OUVERTE', accident: d.accident });
}

// ---------------------------------------------------------------- urgence (SAN-RG-090, CA-SAN-27)

/** Sans code : médecin agréé, motif obligatoire, photo comparée ; provisoire, compteurs réservés, médecin-conseil alerté. */
export async function ouvrirUrgence(q: Executant, acteur: Acteur, d: { carteId: string; motif: string; photoComparee: boolean; accident?: { circonstances: string; sinistreId?: string } }) {
  const pro = await professionnel(q, acteur);
  exiger(pro.profession === 'MEDECIN', 'MEDECIN_REQUIS', 'Seul un médecin agréé ouvre une prise en charge d\'urgence');
  exiger(d.motif?.trim(), 'MOTIF_REQUIS', 'Motif de l\'urgence obligatoire');
  exiger(d.photoComparee, 'PHOTO_REQUISE', 'Comparez la photo affichée avec le patient avant d\'ouvrir une urgence');
  const p = await creerPec(q, acteur, pro, d.carteId, { type: 'URGENCE', codeVerifie: false, statut: 'PROVISOIRE', motifUrgence: d.motif.trim(), photoComparee: true, accident: d.accident });
  await demanderAccord(q, acteur, p.id, { type: 'URGENCE', motif: d.motif.trim().slice(0, 300) });
  const c = await lireCarte(q, d.carteId);
  const dest = await destinataire(q, c);
  if (dest.telephone) await notifier(q, { tiersId: dest.tiersId, code: 'PEC_URGENCE', canal: 'SMS', adresse: dest.telephone, objet: { type: 'prise_en_charge', id: p.id },
    variables: { assure: c.assure, prestataire: pro.prestataire, numero: p.numero } }).catch(() => undefined);
  return p;
}

/** Confirmation de l'urgence par l'assuré (ou son représentant), avec son code. */
export async function confirmerUrgence(q: Executant, acteur: Acteur, pecId: string, code: string) {
  const { pro, pec } = await pecDeLaStructure(q, acteur, pecId);
  exiger(pec.statut === 'PROVISOIRE', 'STATUT_INVALIDE', 'Prise en charge non provisoire');
  const refus = await verifierCode(q, pro, pec.carte_assure_id, code);
  if (refus) return refus;
  await q.query(`UPDATE prise_en_charge SET statut = 'OUVERTE', code_assure_verifie = true, confirmee_le = now() WHERE id = $1`, [pecId]);
  await q.query(`UPDATE accord_prealable SET statut = 'ACCORDE', decide_le = now(), motivation = 'Confirmée par l''assuré' WHERE prise_en_charge_id = $1 AND type = 'URGENCE' AND statut IN ('DEMANDE', 'COMPLEMENT_DEMANDE')`, [pecId]);
  await journaliser(q, { ...acteur.trace(), action: 'VALIDATION', objetType: 'prise_en_charge', objetId: pecId, apres: { urgence: 'CONFIRMEE_PAR_ASSURE' } });
  return { confirmee: true };
}

/** Urgence non confirmée (délai dépassé ou refus du médecin-conseil) : actes non urgents rejetés, compteurs libérés. */
async function infirmerUrgence(q: Executant, acteur: Acteur, pecId: string, motif: string) {
  for (const a of await actes(q, pecId, ['RESERVE', 'EN_ATTENTE_ACCORD'])) {
    if (!a.urgent) await rejeterActe(q, a, motif);
  }
  // Seule la clôture des actes urgents reste possible : la prise en charge n'est pas confirmée
  await q.query(`UPDATE prise_en_charge SET statut = 'OUVERTE', provisoire_jusqu_au = NULL WHERE id = $1`, [pecId]);
  await journaliser(q, { ...acteur.trace(), action: 'MODIFICATION', objetType: 'prise_en_charge', objetId: pecId, apres: { urgence: 'NON_CONFIRMEE', motif } });
}

/** Traitement planifié : urgences provisoires échues. */
export async function expirerUrgences(q: Executant, acteur: Acteur) {
  const echues = (await q.query<{ id: string }>(`SELECT id FROM prise_en_charge WHERE statut = 'PROVISOIRE' AND provisoire_jusqu_au < now() FOR UPDATE`)).rows;
  for (const p of echues) {
    await q.query(`UPDATE accord_prealable SET statut = 'REFUSE', decide_le = now(), motivation = 'Urgence non confirmée dans le délai' WHERE prise_en_charge_id = $1 AND type = 'URGENCE' AND statut IN ('DEMANDE', 'COMPLEMENT_DEMANDE')`, [p.id]);
    await infirmerUrgence(q, acteur, p.id, 'Urgence non confirmée dans le délai : acte non urgent rejeté');
  }
  return { expirees: echues.length };
}

// ---------------------------------------------------------------- accident (SAN-RG-092, CA-SAN-31)

async function rattacher(q: Executant, pecId: string, tiersId: string, sinistreId: string) {
  const s = (await q.query<{ victime_id: string; date_evenement: string; declare_le: string }>(
    'SELECT victime_id, date_evenement::text, declare_le::date::text AS declare_le FROM sinistre WHERE id = $1 AND supprime_le IS NULL', [sinistreId])).rows[0];
  if (!s) throw nonTrouve('Déclaration de sinistre');
  exiger(s.victime_id === tiersId, 'SINISTRE_AUTRE_VICTIME', 'La déclaration porte sur une autre personne');
  // Délai de déclaration SIN-RG-010 (jours ouvrables ; approché ici en jours calendaires × 7/5)
  const delai = Math.ceil(await entier(q, 'SIN_DELAI_DECLARATION_JOURS') * 7 / 5);
  exiger(s.declare_le <= ajouterJours(s.date_evenement, delai), 'DECLARATION_TARDIVE', 'Déclaration hors délai : la prise en charge est soumise au médecin-conseil');
  await q.query(`UPDATE prise_en_charge SET sinistre_id = $2, accident_statut = 'RATTACHE' WHERE id = $1`, [pecId, sinistreId]);
}

/** Une déclaration d'accident rattachée après coup lève l'examen du médecin-conseil. */
export async function rattacherSinistre(q: Executant, acteur: Acteur, pecId: string, sinistreId: string) {
  const { pec } = await pecDeLaStructure(q, acteur, pecId);
  exiger(pec.qualification_accident && pec.accident_statut === 'A_EXAMINER', 'STATUT_INVALIDE', 'Aucune qualification « accident » en examen');
  const c = await lireCarte(q, pec.carte_assure_id);
  await rattacher(q, pecId, c.tiers_id, sinistreId);
  const accord = (await q.query<{ id: string }>(`SELECT id FROM accord_prealable WHERE prise_en_charge_id = $1 AND type = 'ACCIDENT' AND statut IN ('DEMANDE', 'COMPLEMENT_DEMANDE') FOR UPDATE`, [pecId])).rows[0];
  if (accord) await q.query(`UPDATE accord_prealable SET statut = 'ACCORDE', decide_le = now(), motivation = 'Déclaration de sinistre rattachée' WHERE id = $1`, [accord.id]);
  await libererAttenteAccident(q, pecId);
  await journaliser(q, { ...acteur.trace(), action: 'MODIFICATION', objetType: 'prise_en_charge', objetId: pecId, apres: { sinistre: sinistreId } });
}

/** Actes retenus seulement par l'examen de l'accident : couverts. */
async function libererAttenteAccident(q: Executant, pecId: string) {
  await q.query(`UPDATE acte a SET statut = 'RESERVE' WHERE a.prise_en_charge_id = $1 AND a.statut = 'EN_ATTENTE_ACCORD'
                   AND (a.accord_prealable_id IS NULL OR EXISTS (SELECT 1 FROM accord_prealable x WHERE x.id = a.accord_prealable_id AND x.statut = 'ACCORDE'))`, [pecId]);
}

/** Plusieurs qualifications « accident » rapprochées pour un même assuré : alerte de fraude. */
async function controlerAccidents(q: Executant, acteur: Acteur, policeAssureId: string) {
  const [seuil, jours] = [await entier(q, 'SAN_ALERTE_ACCIDENTS_NOMBRE'), await entier(q, 'SAN_ALERTE_ACCIDENTS_JOURS')];
  const n = Number((await q.query<{ n: string }>(`SELECT count(*) AS n FROM prise_en_charge WHERE police_assure_id = $1 AND qualification_accident AND ouverte_le > now() - make_interval(days => $2)`, [policeAssureId, jours])).rows[0]!.n);
  if (n >= seuil) await leverAlerte(q, acteur, { type: 'ACCIDENTS_REPETES', objet: { type: 'police_assure', id: policeAssureId }, gravite: 'FORTE',
    description: `${n} prises en charge qualifiées « accident » en ${jours} jours pour le même assuré`, donnees: { nombre: n, jours } });
}

// ---------------------------------------------------------------- actes (§ 9.7, étape 4 ; SAN-RG-024)

/** SAN-RG-024 : consultation précédente dans le délai (même médecin, ou même structure et même spécialité, ou ailleurs). */
async function consultationPrecedente(q: Executant, pec: Pec, pro: Professionnel) {
  const jours = await entier(q, 'SAN_CONSULTATION_CONTROLE_JOURS');
  const specialite = pro.specialite ?? pro.profession;
  const r = (await q.query<{ realise_par: string; prestataire_id: string; specialite: string | null }>(
    `SELECT a.realise_par, p.prestataire_id, a.specialite FROM acte a JOIN prise_en_charge p ON p.id = a.prise_en_charge_id JOIN nomenclature_acte n ON n.code = a.acte_code
      WHERE p.police_assure_id = $1 AND p.id <> $2 AND n.famille = 'CONSULTATION' AND a.statut IN ('RESERVE', 'VALIDE') AND NOT a.consultation_controle
        AND a.realise_le > now() - make_interval(days => $3) ORDER BY a.realise_le DESC`, [pec.police_assure_id, pec.id, jours])).rows;
  const controle = r.find(x => x.realise_par === pro.utilisateurId || (x.prestataire_id === pro.prestataireId && (x.specialite ?? '') === specialite));
  const ailleurs = r.find(x => x.prestataire_id !== pro.prestataireId && (x.specialite ?? '') === specialite);
  return { controle: !!controle, ailleurs: !controle && !!ailleurs, jours, specialite };
}

export async function pecDecomptee(q: Executant, pecId: string) {
  return !!(await q.query(`SELECT 1 FROM acte WHERE prise_en_charge_id = $1 AND statut IN ('RESERVE', 'EN_ATTENTE_ACCORD', 'VALIDE') AND NOT consultation_controle AND reservation IS NOT NULL
                             AND (reservation->'mouvements'->0->>'actes')::int > 0
                           UNION ALL SELECT 1 FROM dispensation WHERE prise_en_charge_id = $1 AND statut <> 'ANNULE' AND (reservation->'mouvements'->0->>'actes')::int > 0`, [pecId])).rowCount;
}

export async function informerRefus(q: Executant, pec: Pec, pro: Professionnel, motif: string) {
  const c = await lireCarte(q, pec.carte_assure_id);
  const dest = await destinataire(q, c);
  if (dest.telephone) await notifier(q, { tiersId: dest.tiersId, code: 'PEC_REFUSEE', canal: 'SMS', adresse: dest.telephone, objet: { type: 'prise_en_charge', id: pec.id },
    variables: { assure: c.assure, prestataire: pro.prestataire, motif } }).catch(() => undefined);
}

interface Saisie { acteCode: string; montant?: number; urgent?: boolean; bonId?: string; accordPrealable?: { motif: string; pieces?: string[] } }

/**
 * Saisie d'un acte : tarif conventionné (à défaut, montant présenté), droits évalués, compteurs réservés. Un acte non
 * couvert est refusé : motif affiché, assuré informé (SAN-RG-021, CA-SAN-03).
 */
export async function ajouterActe(q: Executant, acteur: Acteur, pecId: string, d: Saisie) {
  const { pro, pec } = await pecDeLaStructure(q, acteur, pecId);
  exiger(['OUVERTE', 'PROVISOIRE'].includes(pec.statut), 'STATUT_INVALIDE', 'Prise en charge close');
  exiger(pec.code_assure_verifie || (pec.statut === 'PROVISOIRE' && pec.type === 'URGENCE'), pec.type === 'MODE_DEGRADE' ? 'CODE_REQUIS' : 'URGENCE_NON_CONFIRMEE',
    pec.type === 'MODE_DEGRADE' ? 'Prise en charge provisoire : confirmez-la avec le code de l\'assuré (SMS CODE)' : 'Urgence non confirmée : aucun nouvel acte, seule la clôture est possible');
  // SAN-RG-081 : actes du mode dégradé saisis au retour de la connexion, dans le délai paramétré
  if (pec.type === 'MODE_DEGRADE') {
    const heures = await entier(q, 'SAN_SAISIE_DIFFEREE_HEURES');
    exiger(Date.now() - new Date(pec.ouverte_le).getTime() <= heures * 3600_000, 'DELAI_SAISIE_DEPASSE', `Saisie des actes du mode dégradé dans les ${heures} heures suivant l'ouverture`);
  }
  const n = (await q.query<{ famille: string; libelle: string }>('SELECT famille, libelle FROM nomenclature_acte WHERE code = $1', [d.acteCode])).rows[0];
  if (!n) throw new ErreurMetier('ACTE_INCONNU', `Acte ${d.acteCode} absent de la nomenclature`, 422);
  const tarif = await tarifEnVigueur(q, pro.prestataireId, { acteCode: d.acteCode });
  const montant = tarif ?? d.montant;
  exiger(Number.isInteger(montant) && montant! >= 0, 'MONTANT_REQUIS', 'Aucun tarif conventionné pour cet acte : saisissez le montant');

  // SAN-RG-034, 035 : examen sur bon (une fois par bon) ; non prescrit chez un exécutant : accord préalable
  if (d.bonId) await controlerBon(q, pec, d.bonId, d.acteCode);
  const exigerAccord = !d.bonId && EXECUTANTS.includes(pro.profession) && ['ANALYSE', 'IMAGERIE'].includes(n.famille);
  const prec = n.famille === 'CONSULTATION' ? await consultationPrecedente(q, pec, pro) : null;
  const dejaDecompte = await pecDecomptee(q, pecId);
  const e = await evaluerDroits(q, { policeAssureId: pec.police_assure_id, accident: accidentRetenu(pec), dejaDecompte: dejaDecompte || !!prec?.controle, lignes: [{ acteCode: d.acteCode, montant: montant! }] });
  const l = e.lignes[0]!;

  // CA-SAN-17 : consultation de contrôle, ni facturée ni décomptée
  if (prec?.controle) {
    exiger(l.garantieId, 'ACTE_NON_COUVERT', l.motif ?? 'Acte non couvert');
    return inserer(q, acteur, pec, pro, { acteCode: d.acteCode, garantieId: l.garantieId!, montant: montant!, parts: [0, 0, 0], statut: 'RESERVE', motif: `Consultation de contrôle (moins de ${prec.jours} jours) : non facturée`, controle: true, urgent: !!d.urgent });
  }
  if (!e.ouvert || !l.couvert) {
    await informerRefus(q, pec, pro, l.motif ?? e.motif ?? 'Droits fermés');
    return new Refus(new ErreurMetier('ACTE_NON_COUVERT', l.motif ?? e.motif ?? 'Acte non couvert', 422));
  }
  let r: Reservation;
  try { r = await reserver(q, acteur, e, { decompterActe: !dejaDecompte }); } catch (x) {
    if (x instanceof ErreurMetier && x.code === 'PLAFOND_ATTEINT') return new Refus(x);
    throw x;
  }
  const accordRequis = l.accordPrealable || exigerAccord;
  const attente = accordRequis || pec.accident_statut === 'A_EXAMINER';
  const a = await inserer(q, acteur, pec, pro, { acteCode: d.acteCode, garantieId: l.garantieId!, montant: montant!, parts: [l.partCompagnie, l.ticketModerateur, l.partNonCouverte],
    statut: attente ? 'EN_ATTENTE_ACCORD' : 'RESERVE', motif: exigerAccord && !l.accordPrealable ? 'Examen non prescrit : accord préalable' : l.motif, reservation: r, urgent: pec.statut === 'PROVISOIRE' && !!d.urgent, bonId: d.bonId });
  if (d.bonId) await majBon(q, d.bonId);
  if (accordRequis) {
    const accord = await demanderAccord(q, acteur, pecId, { type: 'ACTE', motif: (d.accordPrealable?.motif ?? `${exigerAccord && !l.accordPrealable ? 'Examen non prescrit : ' : ''}${n.libelle} (${d.acteCode})`).slice(0, 300), montant: montant!, pieces: d.accordPrealable?.pieces });
    await q.query('UPDATE acte SET accord_prealable_id = $2 WHERE id = $1', [a.id, accord.id]);
  }
  // CA-SAN-32 : même spécialité dans une autre structure, dans le délai : facturable, alerte au service médical
  if (prec?.ailleurs) await leverAlerte(q, acteur, { type: 'CONSULTATIONS_RAPPROCHEES', objet: { type: 'police_assure', id: pec.police_assure_id }, gravite: 'FAIBLE',
    description: `Consultation de même spécialité (${prec.specialite}) dans une autre structure moins de ${prec.jours} jours après la précédente`, donnees: { priseEnCharge: pec.numero } });
  return { ...a, accordPrealable: accordRequis, evaluation: resume(e) };
}

const resume = (e: Evaluation) => ({ totaux: e.totaux, motif: e.lignes[0]?.motif ?? null, cumul: e.cumul });

async function inserer(q: Executant, acteur: Acteur, pec: Pec, pro: Professionnel, d: {
  acteCode: string; garantieId: string; montant: number; parts: [number, number, number]; statut: string; motif: string | null; reservation?: Reservation; controle?: boolean; urgent: boolean; bonId?: string;
}) {
  const r = await q.query<{ id: string }>(
    `INSERT INTO acte (prise_en_charge_id, acte_code, garantie_id, realise_par, cout_conventionne, montant, part_compagnie, ticket_moderateur, part_non_couverte,
       consultation_controle, statut, motif, reservation, urgent, specialite, bon_execute_id) VALUES ($1,$2,$3,$4,$5,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15) RETURNING id`,
    [pec.id, d.acteCode, d.garantieId, acteur.utilisateurId, d.montant, ...d.parts, !!d.controle, d.statut, d.motif, d.reservation ? JSON.stringify(d.reservation) : null, d.urgent, pro.specialite ?? pro.profession, d.bonId ?? null]);
  await journaliser(q, { ...acteur.trace(), action: 'CREATION', objetType: 'acte', objetId: r.rows[0]!.id, apres: { pec: pec.numero, acte: d.acteCode, montant: d.montant, partCompagnie: d.parts[0], statut: d.statut, controle: !!d.controle } });
  return { id: r.rows[0]!.id, acteCode: d.acteCode, montant: d.montant, partCompagnie: d.parts[0], ticketModerateur: d.parts[1], partNonCouverte: d.parts[2], statut: d.statut, motif: d.motif, consultationControle: !!d.controle };
}

async function rejeterActe(q: Executant, a: Acte, motif: string, statut: 'REJETE' | 'ANNULE' = 'REJETE') {
  if (a.reservation) await liberer(q, a.reservation);
  await q.query('UPDATE acte SET statut = $2, motif = $3 WHERE id = $1', [a.id, statut, motif.slice(0, 300)]);
  if (a.bon_execute_id) await majBon(q, a.bon_execute_id);
}

/** Le professionnel retire un acte saisi par erreur avant la clôture : compteurs libérés. */
export async function retirerActe(q: Executant, acteur: Acteur, pecId: string, acteId: string, motif: string) {
  const { pec } = await pecDeLaStructure(q, acteur, pecId);
  exiger(['OUVERTE', 'PROVISOIRE'].includes(pec.statut), 'STATUT_INVALIDE', 'Prise en charge close');
  const a = (await actes(q, pecId, ['RESERVE', 'EN_ATTENTE_ACCORD'])).find(x => x.id === acteId);
  if (!a) throw nonTrouve('Acte en cours');
  exiger(motif?.trim(), 'MOTIF_REQUIS', 'Motif obligatoire');
  await rejeterActe(q, a, motif, 'ANNULE');
  await journaliser(q, { ...acteur.trace(), action: 'MODIFICATION', objetType: 'acte', objetId: acteId, apres: { motif } });
}

// ---------------------------------------------------------------- bons d'examens exécutés (SAN-RG-034, 035)

const EXECUTANTS = ['BIOLOGISTE', 'RADIOLOGUE', 'KINESITHERAPEUTE', 'OPTICIEN', 'AUTRE'];

/** Bon valide de l'assuré, examen prescrit, pas déjà réalisé sur ce bon. */
async function controlerBon(q: Executant, pec: Pec, bonId: string, acteCode: string) {
  const b = (await q.query<{ police_assure_id: string; statut: string; valide_jusqu_au: string; actes: { acteCode: string }[] }>(
    'SELECT police_assure_id, statut, valide_jusqu_au::text, actes FROM bon_examen WHERE id = $1 FOR UPDATE', [bonId])).rows[0];
  if (!b || b.police_assure_id !== pec.police_assure_id) throw nonTrouve('Bon d\'examen de l\'assuré');
  exiger(b.valide_jusqu_au >= aujourdhui() && b.statut !== 'EXPIREE', 'BON_EXPIRE', `Bon expiré le ${b.valide_jusqu_au.split('-').reverse().join('/')} : une nouvelle prescription est nécessaire`);
  exiger(b.actes.some(x => x.acteCode === acteCode), 'EXAMEN_NON_PRESCRIT', 'Examen absent du bon');
  const deja = await q.query(`SELECT 1 FROM acte WHERE bon_execute_id = $1 AND acte_code = $2 AND statut NOT IN ('ANNULE', 'REJETE')`, [bonId, acteCode]);
  exiger(!deja.rowCount, 'EXAMEN_DEJA_REALISE', 'Examen déjà réalisé sur ce bon', 409);
}

/** Statut du bon d'après les examens réalisés. */
export async function majBon(q: Executant, bonId: string) {
  const b = (await q.query<{ actes: { acteCode: string }[]; statut: string }>('SELECT actes, statut FROM bon_examen WHERE id = $1', [bonId])).rows[0]!;
  const faits = new Set((await q.query<{ acte_code: string }>(`SELECT acte_code FROM acte WHERE bon_execute_id = $1 AND statut NOT IN ('ANNULE', 'REJETE')`, [bonId])).rows.map(x => x.acte_code));
  const statut = faits.size === 0 ? (b.statut === 'EXPIREE' ? 'EXPIREE' : 'EMISE') : b.actes.every(x => faits.has(x.acteCode)) ? 'SERVIE' : 'PARTIELLEMENT_SERVIE';
  await q.query('UPDATE bon_examen SET statut = $2 WHERE id = $1', [bonId, statut]);
}

// ---------------------------------------------------------------- accords préalables (§ 9.7, étape 3 ; tableau 9.6)

export async function demanderAccord(q: Executant, acteur: Acteur, pecId: string, d: { type: TypeAccord; motif: string; montant?: number; pieces?: string[]; donnees?: Record<string, unknown> }) {
  const r = await q.query<{ id: string }>(
    `INSERT INTO accord_prealable (prise_en_charge_id, type, motif, montant_estime, pieces, donnees, demande_le, demande_par, statut) VALUES ($1,$2,$3,$4,$5,$6,now(),$7,'DEMANDE') RETURNING id`,
    [pecId, d.type, d.motif, d.montant ?? null, d.pieces?.length ? JSON.stringify(d.pieces) : null, d.donnees ? JSON.stringify(d.donnees) : null, acteur.utilisateurId]);
  await journaliser(q, { ...acteur.trace(), action: 'CREATION', objetType: 'accord_prealable', objetId: r.rows[0]!.id, apres: { pec: pecId, type: d.type, montant: d.montant ?? null } });
  return { id: r.rows[0]!.id };
}

/** Le prestataire complète une demande (pièces, précisions) à la demande du médecin-conseil. */
export async function completerAccord(q: Executant, acteur: Acteur, accordId: string, d: { pieces?: string[]; precisions: string }) {
  const a = (await q.query<{ prise_en_charge_id: string; statut: string; pieces: string[] | null; donnees: Record<string, unknown> | null }>(
    'SELECT prise_en_charge_id, statut, pieces, donnees FROM accord_prealable WHERE id = $1 FOR UPDATE', [accordId])).rows[0];
  if (!a) throw nonTrouve('Accord préalable');
  await pecDeLaStructure(q, acteur, a.prise_en_charge_id);
  exiger(a.statut === 'COMPLEMENT_DEMANDE', 'STATUT_INVALIDE', 'Aucun complément demandé');
  await q.query(`UPDATE accord_prealable SET statut = 'DEMANDE', pieces = $2, donnees = $3 WHERE id = $1`,
    [accordId, JSON.stringify([...(a.pieces ?? []), ...(d.pieces ?? [])]), JSON.stringify({ ...(a.donnees ?? {}), precisions: d.precisions })]);
  await journaliser(q, { ...acteur.trace(), action: 'MODIFICATION', objetType: 'accord_prealable', objetId: accordId, apres: { complement: true } });
}

/**
 * Décision du médecin-conseil, motivée et tracée. Accord : l'acte (ou l'hospitalisation, l'écart, la prolongation)
 * est couvert ; refus : compteurs libérés, acte rejeté. Accident : confirmé ou requalifié ; urgence : confirmée ou non.
 */
export async function deciderAccord(q: Executant, acteur: Acteur, accordId: string, d: { decision: 'ACCORDE' | 'REFUSE' | 'COMPLEMENT_DEMANDE'; motivation: string }) {
  const a = (await q.query<{ id: string; type: TypeAccord; statut: string; prise_en_charge_id: string; donnees: Record<string, unknown> | null }>(
    'SELECT id, type, statut, prise_en_charge_id, donnees FROM accord_prealable WHERE id = $1 FOR UPDATE', [accordId])).rows[0];
  if (!a) throw nonTrouve('Accord préalable');
  exiger(['DEMANDE', 'COMPLEMENT_DEMANDE'].includes(a.statut), 'DEJA_DECIDE', 'Demande déjà décidée', 409);
  exiger(d.motivation?.trim(), 'MOTIVATION_REQUISE', 'Décision motivée obligatoire');
  const pec = await lirePec(q, a.prise_en_charge_id, true);
  // Le traitement long est décidé sur l'ordonnance, même après la clôture de la consultation qui l'a prescrit
  exiger(a.type === 'TRAITEMENT_LONG' || ['OUVERTE', 'PROVISOIRE'].includes(pec.statut), 'STATUT_INVALIDE', 'Prise en charge close');
  await q.query('UPDATE accord_prealable SET statut = $2, decide_par = $3, decide_le = now(), motivation = $4 WHERE id = $1', [accordId, d.decision, acteur.utilisateurId, d.motivation.trim()]);
  await journaliser(q, { ...acteur.trace(), action: 'VALIDATION', objetType: 'accord_prealable', objetId: accordId, apres: { type: a.type, decision: d.decision, motivation: d.motivation } });
  if (d.decision === 'COMPLEMENT_DEMANDE') return { decision: d.decision };
  const accorde = d.decision === 'ACCORDE';
  const liees = (await actes(q, pec.id, ['EN_ATTENTE_ACCORD'])).filter(x => x.accord_prealable_id === accordId);
  switch (a.type) {
    case 'ACTE': case 'HOSPITALISATION': case 'ECART_DEVIS':
      for (const x of liees) {
        if (!accorde) await rejeterActe(q, x, `Accord préalable refusé : ${d.motivation.trim()}`);
        else if (pec.accident_statut !== 'A_EXAMINER') await q.query(`UPDATE acte SET statut = 'RESERVE' WHERE id = $1`, [x.id]);
      }
      break;
    case 'PROLONGATION':
      if (accorde) await appliquerProlongation(q, acteur, pec, a.donnees as { jours: number; montant: number; acteCode: string });
      break;
    case 'ACCIDENT':
      if (accorde) {
        await q.query(`UPDATE prise_en_charge SET accident_statut = 'CONFIRME' WHERE id = $1`, [pec.id]);
        await libererAttenteAccident(q, pec.id);
      } else {
        await q.query(`UPDATE prise_en_charge SET accident_statut = 'REQUALIFIE' WHERE id = $1`, [pec.id]);
        await reevaluerSansAccident(q, acteur, { ...pec, accident_statut: 'REQUALIFIE' });
      }
      break;
    case 'URGENCE':
      if (accorde) await q.query(`UPDATE prise_en_charge SET statut = 'OUVERTE', confirmee_le = now(), provisoire_jusqu_au = NULL WHERE id = $1`, [pec.id]);
      else await infirmerUrgence(q, acteur, pec.id, `Urgence non retenue par le médecin-conseil : ${d.motivation.trim()}`);
      break;
  }
  return { decision: d.decision };
}

/** Accident requalifié : chaque acte en attente est réévalué sans levée de carence ; non couvert, il est rejeté. */
async function reevaluerSansAccident(q: Executant, acteur: Acteur, pec: Pec) {
  for (const x of await actes(q, pec.id, ['EN_ATTENTE_ACCORD', 'RESERVE'])) {
    if (x.consultation_controle) continue;
    if (x.reservation) await liberer(q, x.reservation);
    const e = await evaluerDroits(q, { policeAssureId: pec.police_assure_id, lignes: [{ acteCode: x.acte_code, montant: Number(x.montant) }] });
    const l = e.lignes[0]!;
    if (!e.ouvert || !l.couvert) {
      await q.query(`UPDATE acte SET statut = 'REJETE', motif = $2, reservation = NULL WHERE id = $1`, [x.id, `Accident non retenu : ${l.motif ?? e.motif}`.slice(0, 300)]);
      if (x.bon_execute_id) await majBon(q, x.bon_execute_id);
      continue;
    }
    const r = await reserver(q, acteur, e, { decompterActe: (x.reservation?.mouvements[0]?.actes ?? 0) > 0 });
    const attente = !!x.accord_prealable_id && (await q.query(`SELECT 1 FROM accord_prealable WHERE id = $1 AND statut <> 'ACCORDE'`, [x.accord_prealable_id])).rowCount;
    await q.query(`UPDATE acte SET statut = $2, reservation = $3, part_compagnie = $4, ticket_moderateur = $5, part_non_couverte = $6, motif = $7 WHERE id = $1`,
      [x.id, attente ? 'EN_ATTENTE_ACCORD' : 'RESERVE', JSON.stringify(r), l.partCompagnie, l.ticketModerateur, l.partNonCouverte, l.motif]);
  }
}

// ---------------------------------------------------------------- hospitalisation (SAN-RG-091)

async function acteHospitalisation(q: Executant, acteCode?: string) {
  const r = (await q.query<{ code: string }>(
    `SELECT code FROM nomenclature_acte WHERE famille = 'HOSPITALISATION' AND actif ${acteCode ? 'AND code = $1' : ''} ORDER BY code LIMIT 1`, acteCode ? [acteCode] : [])).rows[0];
  if (!r) throw new ErreurMetier('ACTE_INCONNU', 'Aucun acte d\'hospitalisation dans la nomenclature', 422);
  return r.code;
}

/** Ligne de devis : évaluée, réservée, en attente de l'accord indiqué. */
async function ligneDevis(q: Executant, acteur: Acteur, pec: Pec, pro: Professionnel, acteCode: string, montant: number, accordId: string | null, decompter: boolean) {
  const e = await evaluerDroits(q, { policeAssureId: pec.police_assure_id, accident: accidentRetenu(pec), dejaDecompte: !decompter, lignes: [{ acteCode, montant }] });
  const l = e.lignes[0]!;
  if (!e.ouvert || !l.couvert) return null;
  const r = await reserver(q, acteur, e, { decompterActe: decompter });
  const a = await inserer(q, acteur, pec, pro, { acteCode, garantieId: l.garantieId!, montant, parts: [l.partCompagnie, l.ticketModerateur, l.partNonCouverte],
    statut: accordId ? 'EN_ATTENTE_ACCORD' : 'RESERVE', motif: l.motif, reservation: r, urgent: false });
  if (accordId) await q.query('UPDATE acte SET accord_prealable_id = $2 WHERE id = $1', [a.id, accordId]);
  return a;
}

/** Ouverture d'une hospitalisation (code de l'assuré) : devis réservé, accord préalable demandé. */
export async function ouvrirHospitalisation(q: Executant, acteur: Acteur, d: {
  carteId: string; code: string; dateEntree: string; dureePrevueJours: number; devis: number; acteCode?: string; motif: string; pieces?: string[]; accident?: { circonstances: string; sinistreId?: string };
}) {
  const pro = await professionnel(q, acteur);
  const opt = await q.query(`SELECT 1 FROM prestataire_option WHERE prestataire_id = $1 AND option = 'HOSPITALISATION' AND actif`, [pro.prestataireId]);
  exiger(opt.rowCount, 'OPTION_ABSENTE', 'La structure n\'est pas agréée pour l\'hospitalisation');
  exiger(Number.isInteger(d.devis) && d.devis > 0, 'DEVIS_REQUIS', 'Devis obligatoire');
  exiger(Number.isInteger(d.dureePrevueJours) && d.dureePrevueJours > 0, 'DUREE_REQUISE', 'Durée prévue obligatoire');
  const refus = await verifierCode(q, pro, d.carteId, d.code);
  if (refus) return refus;
  const acteCode = await acteHospitalisation(q, d.acteCode);
  const heures = await entier(q, 'SAN_ACCES_CARNET_HEURES');
  // Accès au carnet pendant tout le séjour, plus 24 heures
  const acces = new Date(Date.parse(`${d.dateEntree}T00:00:00Z`) + (d.dureePrevueJours * 24 + heures) * 3600_000).toISOString();
  const p = await creerPec(q, acteur, pro, d.carteId, { type: 'HOSPITALISATION', codeVerifie: true, statut: 'OUVERTE', accident: d.accident, accesJusquAu: acces });
  const pec = await lirePec(q, p.id, true);
  const accord = await demanderAccord(q, acteur, p.id, { type: 'HOSPITALISATION', motif: d.motif.slice(0, 300), montant: d.devis, pieces: d.pieces, donnees: { dateEntree: d.dateEntree, duree: d.dureePrevueJours } });
  const a = await ligneDevis(q, acteur, pec, pro, acteCode, d.devis, accord.id, true);
  if (!a) {
    const e = await evaluerDroits(q, { policeAssureId: pec.police_assure_id, lignes: [{ acteCode, montant: d.devis }] });
    throw new ErreurMetier('ACTE_NON_COUVERT', e.lignes[0]?.motif ?? e.motif ?? 'Hospitalisation non couverte', 422);
  }
  await q.query(`INSERT INTO hospitalisation (prise_en_charge_id, date_entree, duree_prevue_jours, devis, accord_prealable_id) VALUES ($1,$2,$3,$4,$5)`,
    [p.id, d.dateEntree, d.dureePrevueJours, d.devis, accord.id]);
  return { ...p, accordId: accord.id, partCompagnie: a.partCompagnie };
}

export async function demanderProlongation(q: Executant, acteur: Acteur, pecId: string, d: { jours: number; montant: number; motif: string }) {
  const { pec } = await pecDeLaStructure(q, acteur, pecId);
  exiger(pec.type === 'HOSPITALISATION' && pec.statut === 'OUVERTE', 'STATUT_INVALIDE', 'Hospitalisation en cours requise');
  exiger(Number.isInteger(d.jours) && d.jours > 0 && Number.isInteger(d.montant) && d.montant >= 0, 'DONNEES_INVALIDES', 'Durée et montant de la prolongation');
  const h = (await q.query<{ date_sortie: string | null }>('SELECT date_sortie FROM hospitalisation WHERE prise_en_charge_id = $1', [pecId])).rows[0]!;
  exiger(!h.date_sortie, 'DEJA_SORTI', 'Le patient est déjà sorti');
  const acteCode = (await q.query<{ acte_code: string }>(`SELECT acte_code FROM acte WHERE prise_en_charge_id = $1 ORDER BY realise_le LIMIT 1`, [pecId])).rows[0]!.acte_code;
  return demanderAccord(q, acteur, pecId, { type: 'PROLONGATION', motif: d.motif.slice(0, 300), montant: d.montant, donnees: { jours: d.jours, montant: d.montant, acteCode } });
}

async function appliquerProlongation(q: Executant, acteur: Acteur, pec: Pec, d: { jours: number; montant: number; acteCode: string }) {
  await q.query(`UPDATE hospitalisation SET duree_prevue_jours = duree_prevue_jours + $2, prolongations = COALESCE(prolongations, '[]'::jsonb) || $3::jsonb WHERE prise_en_charge_id = $1`,
    [pec.id, d.jours, JSON.stringify([{ jours: d.jours, montant: d.montant, accordee_le: new Date().toISOString() }])]);
  await q.query(`UPDATE prise_en_charge SET acces_carnet_jusqu_au = acces_carnet_jusqu_au + make_interval(days => $2) WHERE id = $1`, [pec.id, d.jours]);
  if (d.montant > 0) {
    const pro = { utilisateurId: acteur.utilisateurId!, prestataireId: pec.prestataire_id, prestataire: '', profession: 'MEDECIN', specialite: null };
    await ligneDevis(q, acteur, pec, pro, d.acteCode, d.montant, null, false);
  }
}

/**
 * Sortie : facture rapprochée du devis (et des prolongations accordées). Inférieure : parts réduites d'autant ; écart
 * dans le seuil : couvert ; au-delà : soumis au médecin-conseil.
 */
export async function sortir(q: Executant, acteur: Acteur, pecId: string, d: { dateSortie: string; montantFacture: number }) {
  const { pro, pec } = await pecDeLaStructure(q, acteur, pecId);
  exiger(pec.type === 'HOSPITALISATION' && pec.statut === 'OUVERTE', 'STATUT_INVALIDE', 'Hospitalisation en cours requise');
  exiger(Number.isInteger(d.montantFacture) && d.montantFacture >= 0, 'MONTANT_INVALIDE', 'Montant de la facture');
  const h = (await q.query<{ date_entree: string; date_sortie: string | null }>('SELECT date_entree::date::text, date_sortie FROM hospitalisation WHERE prise_en_charge_id = $1 FOR UPDATE', [pecId])).rows[0]!;
  exiger(!h.date_sortie, 'DEJA_SORTI', 'Sortie déjà enregistrée');
  exiger(d.dateSortie >= h.date_entree, 'DATE_INVALIDE', 'La sortie suit l\'entrée');
  const enCours = await actes(q, pecId, ['RESERVE', 'EN_ATTENTE_ACCORD']);
  exiger(!enCours.some(x => x.statut === 'EN_ATTENTE_ACCORD'), 'ACCORD_EN_ATTENTE', 'Accord préalable en attente');
  const couvert = enCours.reduce((s, x) => s + Number(x.montant), 0);
  const ecart = d.montantFacture - couvert;
  const heures = await entier(q, 'SAN_ACCES_CARNET_HEURES');
  await q.query(`UPDATE hospitalisation SET date_sortie = $2, ecart_devis = $3 WHERE prise_en_charge_id = $1`, [pecId, d.dateSortie, ecart]);
  await q.query(`UPDATE prise_en_charge SET acces_carnet_jusqu_au = $2::date + make_interval(hours => 24 + $3::int) WHERE id = $1`, [pecId, d.dateSortie, heures]);
  let soumis = false;
  if (ecart < 0 && couvert > 0) {
    const ratio = d.montantFacture / couvert;
    await q.query(`UPDATE acte SET montant = round(montant * $2), part_compagnie = round(part_compagnie * $2), ticket_moderateur = round(ticket_moderateur * $2), part_non_couverte = round(part_non_couverte * $2)
                    WHERE prise_en_charge_id = $1 AND statut = 'RESERVE'`, [pecId, ratio]);
  } else if (ecart > 0) {
    const seuil = await entier(q, 'SAN_ECART_DEVIS_SEUIL_POURCENT');
    const acteCode = (await q.query<{ acte_code: string }>(`SELECT acte_code FROM acte WHERE prise_en_charge_id = $1 ORDER BY realise_le LIMIT 1`, [pecId])).rows[0]!.acte_code;
    soumis = ecart > Math.round(couvert * seuil / 100);
    const accord = soumis ? await demanderAccord(q, acteur, pecId, { type: 'ECART_DEVIS', motif: `Facture ${d.montantFacture} pour ${couvert} couverts`, montant: ecart }) : null;
    await ligneDevis(q, acteur, pec, pro, acteCode, ecart, accord?.id ?? null, false);
  }
  await journaliser(q, { ...acteur.trace(), action: 'MODIFICATION', objetType: 'hospitalisation', objetId: pecId, apres: { sortie: d.dateSortie, facture: d.montantFacture, ecart, soumis } });
  return { ecart, soumisMedecinConseil: soumis };
}

// ---------------------------------------------------------------- clôture et annulation (§ 9.7, étape 6)

/** Clôture : les actes réservés sont validés, les compteurs consommés. La facture de la prestation suit (3.6). */
export async function cloturer(q: Executant, acteur: Acteur, pecId: string) {
  const { pec } = await pecDeLaStructure(q, acteur, pecId);
  exiger(pec.statut === 'OUVERTE', 'STATUT_INVALIDE', pec.statut === 'PROVISOIRE' ? 'Urgence à confirmer avant la clôture' : 'Prise en charge non ouverte');
  const l = await actes(q, pecId, ['RESERVE', 'EN_ATTENTE_ACCORD']);
  exiger(!l.some(x => x.statut === 'EN_ATTENTE_ACCORD'), 'ACCORD_EN_ATTENTE', 'Accord préalable en attente : la prise en charge ne peut pas être close');
  if (pec.type === 'HOSPITALISATION') {
    const h = (await q.query<{ date_sortie: string | null }>('SELECT date_sortie FROM hospitalisation WHERE prise_en_charge_id = $1', [pecId])).rows[0];
    exiger(h?.date_sortie, 'SORTIE_REQUISE', 'Enregistrez la sortie et la facture du séjour');
  }
  for (const x of l) {
    if (x.reservation) await consommer(q, x.reservation, Number(x.part_compagnie));
    await q.query(`UPDATE acte SET statut = 'VALIDE' WHERE id = $1`, [x.id]);
  }
  // SAN-RG-032 : dispensations validées avec la prestation
  for (const x of (await q.query<{ id: string; reservation: Reservation | null; part_compagnie: string }>(`SELECT id, reservation, part_compagnie FROM dispensation WHERE prise_en_charge_id = $1 AND statut = 'RESERVE' FOR UPDATE`, [pecId])).rows) {
    if (x.reservation) await consommer(q, x.reservation, Number(x.part_compagnie));
    await q.query(`UPDATE dispensation SET statut = 'VALIDE' WHERE id = $1`, [x.id]);
  }
  await q.query(`UPDATE prise_en_charge SET statut = 'CLOTUREE', cloturee_le = now(), cloturee_par = $2 WHERE id = $1`, [pecId, acteur.utilisateurId]);
  await journaliser(q, { ...acteur.trace(), action: 'VALIDATION', objetType: 'prise_en_charge', objetId: pecId, apres: { statut: 'CLOTUREE', actes: l.length } });
  const t = await totaux(q, pecId);
  // SAN-RG-032, 037, 040 : la facture de la prestation est générée et contrôlée à la clôture
  const facture = await genererFacturePrestation(q, acteur, pecId);
  return { numero: pec.numero, ...t, facture };
}

export async function annuler(q: Executant, acteur: Acteur, pecId: string, motif: string) {
  const { pec } = await pecDeLaStructure(q, acteur, pecId);
  exiger(['OUVERTE', 'PROVISOIRE'].includes(pec.statut), 'STATUT_INVALIDE', 'Prise en charge close');
  exiger(motif?.trim(), 'MOTIF_REQUIS', 'Motif obligatoire');
  for (const x of await actes(q, pecId, ['RESERVE', 'EN_ATTENTE_ACCORD'])) await rejeterActe(q, x, 'Prise en charge annulée', 'ANNULE');
  for (const x of (await q.query<{ id: string }>(`SELECT id FROM dispensation WHERE prise_en_charge_id = $1 AND statut = 'RESERVE'`, [pecId])).rows) await annulerDispensation(q, x.id, 'Prise en charge annulée');
  await q.query(`UPDATE accord_prealable SET statut = 'REFUSE', decide_le = now(), motivation = 'Prise en charge annulée' WHERE prise_en_charge_id = $1 AND statut IN ('DEMANDE', 'COMPLEMENT_DEMANDE')`, [pecId]);
  await q.query(`UPDATE prise_en_charge SET statut = 'ANNULEE', motif_annulation = $2, acces_carnet_jusqu_au = now() WHERE id = $1`, [pecId, motif.trim().slice(0, 300)]);
  await journaliser(q, { ...acteur.trace(), action: 'MODIFICATION', objetType: 'prise_en_charge', objetId: pecId, apres: { motif } });
}

async function totaux(q: Executant, pecId: string) {
  const r = (await q.query<{ montant: string; part_compagnie: string; ticket_moderateur: string; part_non_couverte: string }>(
    `SELECT COALESCE(sum(montant), 0) AS montant, COALESCE(sum(part_compagnie), 0) AS part_compagnie, COALESCE(sum(ticket_moderateur), 0) AS ticket_moderateur,
            COALESCE(sum(part_non_couverte), 0) AS part_non_couverte FROM (
              SELECT montant, part_compagnie, ticket_moderateur, part_non_couverte FROM acte WHERE prise_en_charge_id = $1 AND statut IN ('RESERVE', 'EN_ATTENTE_ACCORD', 'VALIDE')
              UNION ALL SELECT montant, part_compagnie, ticket_moderateur, part_non_couverte FROM dispensation WHERE prise_en_charge_id = $1 AND statut <> 'ANNULE') x`, [pecId])).rows[0]!;
  return { montant: Number(r.montant), partCompagnie: Number(r.part_compagnie), ticketModerateur: Number(r.ticket_moderateur), partNonCouverte: Number(r.part_non_couverte) };
}

// ---------------------------------------------------------------- consultation

const SELECT_PEC = `
  SELECT p.id, p.numero, p.type, p.statut, p.ouverte_le, p.provisoire_jusqu_au, p.acces_carnet_jusqu_au, p.code_assure_verifie, p.confirmee_le, p.motif_urgence,
         p.qualification_accident, p.accident_statut, p.circonstances_accident, p.cloturee_le, p.motif_annulation,
         c.numero AS carte, trim(COALESCE(t.prenoms, '') || ' ' || t.nom) AS assure, tp.nom AS prestataire, u.identifiant AS ouverte_par
    FROM prise_en_charge p JOIN carte_assure c ON c.id = p.carte_assure_id JOIN police_assure pa ON pa.id = p.police_assure_id JOIN tiers t ON t.id = pa.tiers_id
    JOIN prestataire s ON s.id = p.prestataire_id JOIN tiers tp ON tp.id = s.tiers_id JOIN utilisateur u ON u.id = p.ouverte_par`;

export async function ficheDetaillee(q: Executant, pecId: string) {
  const p = (await q.query(`${SELECT_PEC} WHERE p.id = $1`, [pecId])).rows[0];
  if (!p) throw nonTrouve('Prise en charge');
  const l = (await q.query(
    `SELECT a.id, a.acte_code, n.libelle, n.famille, g.libelle AS garantie, a.montant, a.part_compagnie, a.ticket_moderateur, a.part_non_couverte, a.statut, a.motif,
            a.consultation_controle, a.urgent, a.realise_le, u.identifiant AS realise_par
       FROM acte a JOIN nomenclature_acte n ON n.code = a.acte_code JOIN garantie g ON g.id = a.garantie_id JOIN utilisateur u ON u.id = a.realise_par
      WHERE a.prise_en_charge_id = $1 ORDER BY a.realise_le`, [pecId])).rows;
  const accords = (await q.query(`SELECT id, type, motif, montant_estime, statut, demande_le, decide_le, motivation FROM accord_prealable WHERE prise_en_charge_id = $1 ORDER BY demande_le`, [pecId])).rows;
  const h = (await q.query(`SELECT date_entree, duree_prevue_jours, devis, prolongations, date_sortie, ecart_devis FROM hospitalisation WHERE prise_en_charge_id = $1`, [pecId])).rows[0] ?? null;
  const dispensations = (await q.query(
    `SELECT d.id, d.quantite, d.substitution_generique, d.premier_passage, d.montant, d.part_compagnie, d.ticket_moderateur, d.part_non_couverte, d.statut, d.motif, d.cree_le,
            m.code, m.denomination, o.numero AS ordonnance, u.identifiant AS delivre_par
       FROM dispensation d JOIN medicament m ON m.id = d.medicament_delivre_id JOIN ligne_ordonnance lo ON lo.id = d.ligne_ordonnance_id JOIN ordonnance o ON o.id = lo.ordonnance_id
       JOIN utilisateur u ON u.id = d.delivre_par WHERE d.prise_en_charge_id = $1 ORDER BY d.cree_le`, [pecId])).rows;
  const ordonnances = (await q.query(`SELECT id, numero, statut, valide_jusqu_au, longue_duree, document_id FROM ordonnance WHERE prise_en_charge_id = $1 ORDER BY emise_le`, [pecId])).rows;
  const bons = (await q.query(`SELECT id, numero, type, statut, valide_jusqu_au, actes, document_id FROM bon_examen WHERE prise_en_charge_id = $1 ORDER BY emis_le`, [pecId])).rows;
  return { ...p, actes: l, accords, hospitalisation: h, dispensations, ordonnances, bons, totaux: await totaux(q, pecId) };
}

/** Portail : prise en charge de la structure du professionnel. */
export async function fichePourStructure(q: Executant, acteur: Acteur, pecId: string) {
  await pecDeLaStructure(q, acteur, pecId, false);
  return ficheDetaillee(q, pecId);
}

/** Portail : prises en charge de la structure (en cours par défaut) ; CA-SAN-09, chacune au nom de son professionnel. */
export async function pecsDeLaStructure(q: Executant, acteur: Acteur, f: { enCours?: boolean } = {}) {
  const pro = await professionnel(q, acteur);
  return (await q.query(`${SELECT_PEC} WHERE p.prestataire_id = $1 ${f.enCours === false ? '' : `AND p.statut IN ('OUVERTE', 'PROVISOIRE')`} ORDER BY p.ouverte_le DESC LIMIT 200`, [pro.prestataireId])).rows;
}

/** Corbeille du médecin-conseil : demandes en attente, de la plus ancienne (délai cible 4 heures ouvrées). */
export async function corbeilleAccords(q: Executant) {
  return (await q.query(
    `SELECT a.id, a.type, a.motif, a.montant_estime, a.statut, a.demande_le, a.pieces, a.donnees, round(extract(epoch FROM now() - a.demande_le) / 3600, 1)::float AS heures,
            p.id AS pec_id, p.numero AS pec, p.type AS type_pec, p.statut AS statut_pec, p.motif_urgence, p.circonstances_accident, p.provisoire_jusqu_au,
            trim(COALESCE(t.prenoms, '') || ' ' || t.nom) AS assure, pa.tiers_id, c.numero AS carte, tp.nom AS prestataire, u.identifiant AS demande_par
       FROM accord_prealable a JOIN prise_en_charge p ON p.id = a.prise_en_charge_id JOIN carte_assure c ON c.id = p.carte_assure_id
       JOIN police_assure pa ON pa.id = p.police_assure_id JOIN tiers t ON t.id = pa.tiers_id JOIN prestataire s ON s.id = p.prestataire_id JOIN tiers tp ON tp.id = s.tiers_id
       LEFT JOIN utilisateur u ON u.id = a.demande_par
      WHERE a.statut IN ('DEMANDE', 'COMPLEMENT_DEMANDE') ORDER BY (a.type = 'URGENCE') DESC, a.demande_le`)).rows;
}

/** Prises en charge d'une police (back-office, espace assuré) : montants seulement, sans détail médical. */
export async function pecsDeLaPolice(q: Executant, policeId: string) {
  return (await q.query(
    `SELECT p.id, p.numero, p.type, p.statut, p.ouverte_le, trim(COALESCE(t.prenoms, '') || ' ' || t.nom) AS assure, tp.nom AS prestataire,
            COALESCE(sum(a.montant), 0)::bigint AS montant, COALESCE(sum(a.part_compagnie), 0)::bigint AS part_compagnie,
            COALESCE(sum(a.ticket_moderateur + a.part_non_couverte), 0)::bigint AS reste_a_charge
       FROM prise_en_charge p JOIN police_assure pa ON pa.id = p.police_assure_id JOIN tiers t ON t.id = pa.tiers_id
       JOIN prestataire s ON s.id = p.prestataire_id JOIN tiers tp ON tp.id = s.tiers_id
       LEFT JOIN (SELECT prise_en_charge_id, montant, part_compagnie, ticket_moderateur, part_non_couverte FROM acte WHERE statut IN ('RESERVE', 'EN_ATTENTE_ACCORD', 'VALIDE')
                  UNION ALL SELECT prise_en_charge_id, montant, part_compagnie, ticket_moderateur, part_non_couverte FROM dispensation WHERE statut <> 'ANNULE') a ON a.prise_en_charge_id = p.id
      WHERE pa.police_id = $1 GROUP BY p.id, t.prenoms, t.nom, tp.nom ORDER BY p.ouverte_le DESC`, [policeId])).rows;
}
