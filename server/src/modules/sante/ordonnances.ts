/**
 * Ordonnances, bons d'examens et dispensations (CDC § 9.7 étape 5, 9.8, 9.8.1 ; SAN-RG-023, 026, 027, 030 à 035 ;
 * CA-SAN-05, 14, 16, 18).
 *
 * - Le médecin (chirurgien-dentiste, sage-femme) prescrit pendant une prise en charge ouverte : ordonnance et bons
 *   numériques signés électroniquement (session authentifiée du prescripteur, document scellé), transmis à l'espace
 *   de l'assuré, valables 7 jours (paramètre). Un traitement de plus d'un mois exige l'accord du médecin-conseil.
 * - Toute pharmacie du réseau voit les ordonnances en cours de validité de l'assuré et les sert en une ou plusieurs
 *   fois, dans la limite des quantités prescrites ; la substitution par un générique de même DCI est tracée. Droits
 *   évalués, compteurs réservés ; une ordonnance servie en plusieurs fois compte pour un seul acte.
 * - Tout exécutant (laboratoire, imagerie…) voit les bons en cours de l'assuré, quel que soit le prescripteur ; il
 *   réalise les examens sur le bon (prisesEnCharge.ajouterActe), la facture lui est due.
 */
import type { Executant } from '../../db/pool.js';
import type { Acteur } from '../../noyau/acteur.js';
import { ErreurMetier, exiger, nonTrouve } from '../../noyau/erreurs.js';
import { ajouterJours, aujourdhui } from '../../noyau/dates.js';
import { journaliser } from '../../moteurs/audit.js';
import { genererDocument } from '../../moteurs/documents.js';
import { attribuer } from '../../moteurs/numerotation.js';
import { notifier } from '../../moteurs/notifications.js';
import { entier } from '../../moteurs/parametres.js';
import { Refus } from '../auth/service.js';
import { destinataire, lireCarte } from './cartes.js';
import { evaluerDroits, liberer, reserver, type Reservation } from './droits.js';
import { demanderAccord, informerRefus, pecDecomptee, pecDeLaStructure, type Pec, type Professionnel } from './prisesEnCharge.js';
import { tarifEnVigueur } from './prestataires.js';
import { ajouterEntree } from './carnet.js';

const PRESCRIPTEURS = ['MEDECIN', 'CHIRURGIEN_DENTISTE', 'SAGE_FEMME'];
const fr = (d: string) => d.slice(0, 10).split('-').reverse().join('/');

async function pecPrescription(q: Executant, acteur: Acteur, pecId: string) {
  const { pro, pec } = await pecDeLaStructure(q, acteur, pecId);
  exiger(PRESCRIPTEURS.includes(pro.profession), 'PRESCRIPTEUR_REQUIS', 'Seul un médecin, un chirurgien-dentiste ou une sage-femme prescrit');
  exiger(['OUVERTE', 'PROVISOIRE'].includes(pec.statut) && (pec.code_assure_verifie || pec.statut === 'PROVISOIRE'), 'STATUT_INVALIDE', 'Prise en charge ouverte requise');
  return { pro, pec };
}

/** Signature électronique par le prescripteur authentifié : preuve rattachée au document scellé. */
async function signer(q: Executant, acteur: Acteur, documentId: string, empreinte: string) {
  const t = (await q.query<{ tiers_id: string }>('SELECT tiers_id FROM utilisateur WHERE id = $1', [acteur.utilisateurId])).rows[0]!;
  const p = await q.query<{ id: string }>(
    `INSERT INTO dossier_preuve (document_id, signataire_tiers_id, niveau, empreinte_document, horodatage, appareil) VALUES ($1,$2,'SESSION_AUTHENTIFIEE',$3,now(),$4) RETURNING id`,
    [documentId, t.tiers_id, empreinte, acteur.appareil?.slice(0, 200) ?? null]);
  return p.rows[0]!.id;
}

async function informerAssure(q: Executant, pec: Pec, d: { document: string; numero: string; validite: string; lieu: string }) {
  const c = await lireCarte(q, pec.carte_assure_id);
  const dest = await destinataire(q, c);
  if (dest.telephone) await notifier(q, { tiersId: dest.tiersId, code: 'PRESCRIPTION_EMISE', canal: 'SMS', adresse: dest.telephone, variables: { ...d, assure: c.assure, validite: fr(d.validite) } }).catch(() => undefined);
  return c;
}

// ---------------------------------------------------------------- prescription (§ 9.7, étape 5)

export interface LignePrescrite { medicamentCode: string; posologie: string; quantite: number }

/**
 * Ordonnance numérique : médicaments de la nomenclature, couverture indiquée ligne par ligne (non couvert, quantité
 * au-delà du maximum) ; traitement de plus d'un mois : accord préalable du médecin-conseil (SAN-RG-026, CA-SAN-18).
 */
export async function prescrire(q: Executant, acteur: Acteur, pecId: string, d: { lignes: LignePrescrite[]; dureeTraitementJours?: number }) {
  const { pro, pec } = await pecPrescription(q, acteur, pecId);
  exiger(d.lignes.length > 0, 'ORDONNANCE_VIDE', 'Au moins un médicament');
  const meds = [];
  for (const l of d.lignes) {
    exiger(Number.isInteger(l.quantite) && l.quantite > 0, 'QUANTITE_INVALIDE', 'Quantité prescrite invalide');
    exiger(l.posologie?.trim(), 'POSOLOGIE_REQUISE', 'Posologie obligatoire');
    const m = (await q.query<{ id: string; denomination: string; couvert: boolean; quantite_max_ordonnance: number | null }>(
      'SELECT id, denomination, couvert, quantite_max_ordonnance FROM medicament WHERE code = $1 AND supprime_le IS NULL', [l.medicamentCode])).rows[0];
    if (!m) throw new ErreurMetier('MEDICAMENT_INCONNU', `Médicament ${l.medicamentCode} inconnu`, 422);
    meds.push({ ...l, ...m, couverture: !m.couvert ? 'Non couvert : à la charge de l\'assuré' : m.quantite_max_ordonnance && l.quantite > m.quantite_max_ordonnance ? `Couvert dans la limite de ${m.quantite_max_ordonnance}` : 'Couvert' });
  }
  const jours = await entier(q, 'SAN_VALIDITE_ORDONNANCE_JOURS');
  const long = (d.dureeTraitementJours ?? 0) > await entier(q, 'SAN_TRAITEMENT_LONG_JOURS');
  const validite = ajouterJours(aujourdhui(), jours);
  const numero = await attribuer(q, acteur, { type: 'ORDONNANCE', annee: Number(aujourdhui().slice(0, 4)) });
  const c = await lireCarte(q, pec.carte_assure_id);
  const prescripteur = (await q.query<{ nom: string }>(`SELECT trim(COALESCE(t.prenoms, '') || ' ' || t.nom) AS nom FROM utilisateur u JOIN tiers t ON t.id = u.tiers_id WHERE u.id = $1`, [acteur.utilisateurId])).rows[0]!.nom;
  const id = (await q.query<{ id: string }>('SELECT gen_random_uuid() AS id')).rows[0]!.id;
  const doc = await genererDocument(q, acteur, { modeleCode: 'ORDONNANCE', typeDocument: 'ORDONNANCE', objet: { type: 'ordonnance', id }, variables: {
    numero, prestataire: pro.prestataire, prescripteur, specialite: pro.specialite ?? '', assure: c.assure, carte: c.numero, validite: fr(validite),
    duree: d.dureeTraitementJours ? `Durée du traitement : ${d.dureeTraitementJours} jours.` : '',
    lignes: meds.map(m => ({ medicament: m.denomination, posologie: m.posologie, quantite: String(m.quantite), couverture: m.couverture })) } });
  const preuve = await signer(q, acteur, doc.id, doc.empreinte);
  await q.query(
    `INSERT INTO ordonnance (id, numero, prise_en_charge_id, police_assure_id, prescripteur_id, emise_le, valide_jusqu_au, signature_preuve_id, statut, longue_duree, document_id, duree_traitement_jours)
     VALUES ($1,$2,$3,$4,$5,now(),$6,$7,'EMISE',$8,$9,$10)`, [id, numero, pecId, pec.police_assure_id, acteur.utilisateurId, validite, preuve, long, doc.id, d.dureeTraitementJours ?? null]);
  for (const m of meds) await q.query('INSERT INTO ligne_ordonnance (ordonnance_id, medicament_id, posologie, quantite_prescrite, quantite_servie) VALUES ($1,$2,$3,$4,0)', [id, m.id, m.posologie.trim(), m.quantite]);
  // SAN-RG-050 : l'ordonnance entre au carnet (vue du pharmacien)
  await ajouterEntree(q, { tiersId: c.tiers_id, type: 'ORDONNANCE', pecId, auteurId: acteur.utilisateurId!, prestataireId: pro.prestataireId, ordonnanceId: id,
    contenu: { numero, validite, duree: d.dureeTraitementJours ?? null, lignes: meds.map(m => ({ medicament: m.denomination, posologie: m.posologie, quantite: m.quantite })) } });
  let accordId: string | null = null;
  if (long) {
    accordId = (await demanderAccord(q, acteur, pecId, { type: 'TRAITEMENT_LONG', motif: `Ordonnance ${numero} : traitement de ${d.dureeTraitementJours} jours`, donnees: { ordonnanceId: id } })).id;
    await q.query('UPDATE ordonnance SET accord_prealable_id = $2 WHERE id = $1', [id, accordId]);
  }
  await journaliser(q, { ...acteur.trace(), action: 'CREATION', objetType: 'ordonnance', objetId: id, apres: { numero, pec: pec.numero, lignes: meds.length, longueDuree: long } });
  await informerAssure(q, pec, { document: 'Ordonnance', numero, validite, lieu: 'pharmacie' });
  return { id, numero, validite, documentId: doc.id, accordPrealable: long, lignes: meds.map(m => ({ medicamentCode: m.medicamentCode, denomination: m.denomination, quantite: m.quantite, couverture: m.couverture })) };
}

/** Bon d'examens (analyses, imagerie, autres actes) : actes de la nomenclature de la famille correspondante. */
export async function prescrireExamens(q: Executant, acteur: Acteur, pecId: string, d: { type: 'ANALYSE' | 'IMAGERIE' | 'AUTRE'; actes: string[] }) {
  const { pro, pec } = await pecPrescription(q, acteur, pecId);
  const codes = [...new Set(d.actes)];
  exiger(codes.length > 0, 'BON_VIDE', 'Au moins un examen');
  const actes = (await q.query<{ code: string; libelle: string; famille: string }>('SELECT code, libelle, famille FROM nomenclature_acte WHERE code = ANY($1) AND actif', [codes])).rows;
  exiger(actes.length === codes.length, 'ACTE_INCONNU', 'Examen absent de la nomenclature');
  if (d.type !== 'AUTRE') exiger(actes.every(a => a.famille === d.type), 'FAMILLE_INCOHERENTE', `Un bon ${d.type === 'ANALYSE' ? 'd\'analyses' : 'd\'imagerie'} ne porte que des examens de cette famille`);
  const validite = ajouterJours(aujourdhui(), await entier(q, 'SAN_VALIDITE_ORDONNANCE_JOURS'));
  const numero = await attribuer(q, acteur, { type: d.type === 'ANALYSE' ? 'BON_ANALYSE' : 'BON_AUTRE', annee: Number(aujourdhui().slice(0, 4)) });
  const c = await lireCarte(q, pec.carte_assure_id);
  const id = (await q.query<{ id: string }>('SELECT gen_random_uuid() AS id')).rows[0]!.id;
  const prescripteur = (await q.query<{ nom: string }>(`SELECT trim(COALESCE(t.prenoms, '') || ' ' || t.nom) AS nom FROM utilisateur u JOIN tiers t ON t.id = u.tiers_id WHERE u.id = $1`, [acteur.utilisateurId])).rows[0]!.nom;
  const doc = await genererDocument(q, acteur, { modeleCode: 'BON_EXAMEN', typeDocument: 'BON_EXAMEN', objet: { type: 'bon_examen', id }, variables: {
    numero, prestataire: pro.prestataire, prescripteur, assure: c.assure, carte: c.numero, validite: fr(validite),
    nature: d.type === 'ANALYSE' ? 'Bon d\'analyses' : d.type === 'IMAGERIE' ? 'Bon d\'imagerie' : 'Bon d\'examens', lignes: actes.map(a => ({ code: a.code, libelle: a.libelle })) } });
  const preuve = await signer(q, acteur, doc.id, doc.empreinte);
  await q.query(
    `INSERT INTO bon_examen (id, numero, prise_en_charge_id, police_assure_id, prescripteur_id, actes, valide_jusqu_au, statut, type, document_id, signature_preuve_id)
     VALUES ($1,$2,$3,$4,$5,$6,$7,'EMISE',$8,$9,$10)`, [id, numero, pecId, pec.police_assure_id, acteur.utilisateurId, JSON.stringify(actes.map(a => ({ acteCode: a.code, libelle: a.libelle }))), validite, d.type, doc.id, preuve]);
  await ajouterEntree(q, { tiersId: c.tiers_id, type: 'BON_EXAMEN', pecId, auteurId: acteur.utilisateurId!, prestataireId: pro.prestataireId, bonId: id,
    contenu: { numero, validite, nature: d.type, examens: actes.map(a => `${a.code} ${a.libelle}`), texte: actes.map(a => a.libelle).join(', ') } });
  await journaliser(q, { ...acteur.trace(), action: 'CREATION', objetType: 'bon_examen', objetId: id, apres: { numero, pec: pec.numero, actes: codes } });
  await informerAssure(q, pec, { document: d.type === 'ANALYSE' ? 'Bon d\'analyses' : 'Bon d\'examens', numero, validite, lieu: d.type === 'ANALYSE' ? 'laboratoire' : 'centre' });
  return { id, numero, validite, documentId: doc.id };
}

// ---------------------------------------------------------------- prescriptions en cours (SAN-RG-030, 034)

/** Ordonnances et bons de l'assuré encore valides, quel que soit le prescripteur ou sa structure. */
export async function prescriptionsEnCours(q: Executant, policeAssureId: string) {
  const ordonnances = (await q.query<{ id: string; numero: string; statut: string; emise_le: string; valide_jusqu_au: string; longue_duree: boolean; accord: string | null; prescripteur: string; structure: string }>(
    `SELECT o.id, o.numero, o.statut, o.emise_le, o.valide_jusqu_au::text, o.longue_duree, a.statut AS accord, trim(COALESCE(tu.prenoms, '') || ' ' || tu.nom) AS prescripteur, ts.nom AS structure
       FROM ordonnance o JOIN prise_en_charge p ON p.id = o.prise_en_charge_id JOIN prestataire s ON s.id = p.prestataire_id JOIN tiers ts ON ts.id = s.tiers_id
       JOIN utilisateur u ON u.id = o.prescripteur_id JOIN tiers tu ON tu.id = u.tiers_id LEFT JOIN accord_prealable a ON a.id = o.accord_prealable_id
      WHERE o.police_assure_id = $1 AND o.statut IN ('EMISE', 'PARTIELLEMENT_SERVIE') AND o.valide_jusqu_au >= current_date ORDER BY o.emise_le DESC`, [policeAssureId])).rows;
  const lignes = ordonnances.length ? (await q.query<{ id: string; ordonnance_id: string; code: string; denomination: string; dci: string; posologie: string; quantite_prescrite: number; quantite_servie: number }>(
    `SELECT l.id, l.ordonnance_id, m.code, m.denomination, m.dci, l.posologie, l.quantite_prescrite, l.quantite_servie FROM ligne_ordonnance l JOIN medicament m ON m.id = l.medicament_id
      WHERE l.ordonnance_id = ANY($1) ORDER BY m.denomination`, [ordonnances.map(o => o.id)])).rows : [];
  const bons = (await q.query(
    `SELECT b.id, b.numero, b.type, b.statut, b.emis_le, b.valide_jusqu_au::text, b.actes, trim(COALESCE(tu.prenoms, '') || ' ' || tu.nom) AS prescripteur, ts.nom AS structure,
            COALESCE((SELECT json_agg(a.acte_code) FROM acte a WHERE a.bon_execute_id = b.id AND a.statut NOT IN ('ANNULE', 'REJETE')), '[]') AS realises
       FROM bon_examen b JOIN prise_en_charge p ON p.id = b.prise_en_charge_id JOIN prestataire s ON s.id = p.prestataire_id JOIN tiers ts ON ts.id = s.tiers_id
       JOIN utilisateur u ON u.id = b.prescripteur_id JOIN tiers tu ON tu.id = u.tiers_id
      WHERE b.police_assure_id = $1 AND b.statut IN ('EMISE', 'PARTIELLEMENT_SERVIE') AND b.valide_jusqu_au >= current_date ORDER BY b.emis_le DESC`, [policeAssureId])).rows;
  return { ordonnances: ordonnances.map(o => ({ ...o, lignes: lignes.filter(l => l.ordonnance_id === o.id) })), bons };
}

/** Portail : prescriptions en cours de l'assuré d'une prise en charge de la structure. */
export async function prescriptionsDeLaPec(q: Executant, acteur: Acteur, pecId: string) {
  const { pec } = await pecDeLaStructure(q, acteur, pecId, false);
  return prescriptionsEnCours(q, pec.police_assure_id);
}

// ---------------------------------------------------------------- dispensation (SAN-RG-031, 032)

async function majOrdonnance(q: Executant, ordonnanceId: string) {
  const r = (await q.query<{ prescrit: string; servi: string }>('SELECT sum(quantite_prescrite) AS prescrit, sum(quantite_servie) AS servi FROM ligne_ordonnance WHERE ordonnance_id = $1', [ordonnanceId])).rows[0]!;
  const statut = Number(r.servi) === 0 ? 'EMISE' : Number(r.servi) >= Number(r.prescrit) ? 'SERVIE' : 'PARTIELLEMENT_SERVIE';
  await q.query(`UPDATE ordonnance SET statut = $2 WHERE id = $1 AND statut <> 'EXPIREE'`, [ordonnanceId, statut]);
}

/**
 * Le pharmacien sert tout ou partie d'une ligne d'ordonnance. Refusée si l'ordonnance est expirée (CA-SAN-16), déjà
 * servie (CA-SAN-05), ou soumise à un accord non obtenu ; substitution seulement par un générique de même DCI.
 */
export async function dispenser(q: Executant, acteur: Acteur, pecId: string, d: { ligneOrdonnanceId: string; quantite: number; medicamentDelivreCode?: string; montant?: number }) {
  const { pro, pec } = await pecDeLaStructure(q, acteur, pecId);
  exiger(pro.profession === 'PHARMACIEN', 'PHARMACIEN_REQUIS', 'Réservé au pharmacien');
  exiger(pec.statut === 'OUVERTE' && pec.code_assure_verifie, 'STATUT_INVALIDE', 'Prise en charge ouverte avec le code de l\'assuré requise');
  const l = (await q.query<{ id: string; ordonnance_id: string; medicament_id: string; code: string; dci: string; quantite_prescrite: number; quantite_servie: number;
    numero: string; statut: string; valide_jusqu_au: string; police_assure_id: string; accord: string | null; longue_duree: boolean }>(
    `SELECT l.id, l.ordonnance_id, l.medicament_id, m.code, m.dci, l.quantite_prescrite, l.quantite_servie, o.numero, o.statut, o.valide_jusqu_au::text, o.police_assure_id,
            a.statut AS accord, o.longue_duree
       FROM ligne_ordonnance l JOIN ordonnance o ON o.id = l.ordonnance_id JOIN medicament m ON m.id = l.medicament_id LEFT JOIN accord_prealable a ON a.id = o.accord_prealable_id
      WHERE l.id = $1 FOR UPDATE OF l, o`, [d.ligneOrdonnanceId])).rows[0];
  if (!l || l.police_assure_id !== pec.police_assure_id) throw nonTrouve('Ligne d\'ordonnance de l\'assuré');
  exiger(l.statut !== 'SERVIE', 'ORDONNANCE_SERVIE', `Ordonnance ${l.numero} déjà servie en totalité : dispensation refusée`, 409);
  exiger(l.valide_jusqu_au >= aujourdhui() && l.statut !== 'EXPIREE', 'ORDONNANCE_EXPIREE', `Ordonnance ${l.numero} valable jusqu'au ${fr(l.valide_jusqu_au)} : une nouvelle prescription est nécessaire`);
  exiger(!l.longue_duree || l.accord === 'ACCORDE', 'ACCORD_REQUIS', l.accord === 'REFUSE' ? 'Traitement de longue durée refusé par le médecin-conseil : pas de tiers payant' : 'Traitement de longue durée en attente de l\'accord du médecin-conseil');
  exiger(Number.isInteger(d.quantite) && d.quantite > 0, 'QUANTITE_INVALIDE', 'Quantité invalide');
  const reste = l.quantite_prescrite - l.quantite_servie;
  exiger(d.quantite <= reste, 'QUANTITE_DEPASSEE', `Reste à servir : ${reste}`);
  // Substitution par un générique de même DCI, tracée
  let delivre = { id: l.medicament_id, code: l.code }, substitution = false;
  if (d.medicamentDelivreCode && d.medicamentDelivreCode !== l.code) {
    const g = (await q.query<{ id: string; code: string; dci: string; generique: boolean }>('SELECT id, code, dci, generique FROM medicament WHERE code = $1 AND supprime_le IS NULL', [d.medicamentDelivreCode])).rows[0];
    if (!g) throw new ErreurMetier('MEDICAMENT_INCONNU', `Médicament ${d.medicamentDelivreCode} inconnu`, 422);
    exiger(g.generique && g.dci.toLowerCase() === l.dci.toLowerCase(), 'SUBSTITUTION_INTERDITE', 'Substitution seulement par un générique de même DCI');
    delivre = { id: g.id, code: g.code }; substitution = true;
  }
  const tarif = await tarifEnVigueur(q, pro.prestataireId, { medicamentCode: delivre.code });
  const montant = tarif !== null ? tarif * d.quantite : d.montant;
  exiger(Number.isInteger(montant) && montant! >= 0, 'MONTANT_REQUIS', 'Aucun tarif conventionné pour ce médicament : saisissez le montant');
  const premier = !(await q.query(`SELECT 1 FROM dispensation d JOIN ligne_ordonnance l ON l.id = d.ligne_ordonnance_id WHERE l.ordonnance_id = $1 AND d.statut <> 'ANNULE'`, [l.ordonnance_id])).rowCount;
  // SAN-RG-027 : une ordonnance servie en plusieurs fois compte pour un seul acte
  const decompter = premier && !(await pecDecomptee(q, pecId));
  const e = await evaluerDroits(q, { policeAssureId: pec.police_assure_id, dejaDecompte: !decompter, lignes: [{ medicamentCode: delivre.code, quantite: d.quantite, montant: montant! }] });
  const x = e.lignes[0]!;
  if (!e.ouvert || !x.couvert) {
    await informerRefus(q, pec, pro, x.motif ?? e.motif ?? 'Droits fermés');
    return new Refus(new ErreurMetier('NON_COUVERT', x.motif ?? e.motif ?? 'Médicament non couvert', 422));
  }
  let r: Reservation;
  try { r = await reserver(q, acteur, e, { decompterActe: decompter }); } catch (z) {
    if (z instanceof ErreurMetier && z.code === 'PLAFOND_ATTEINT') return new Refus(z);
    throw z;
  }
  await q.query('UPDATE ligne_ordonnance SET quantite_servie = quantite_servie + $2 WHERE id = $1', [l.id, d.quantite]);
  await majOrdonnance(q, l.ordonnance_id);
  const ins = await q.query<{ id: string }>(
    `INSERT INTO dispensation (prise_en_charge_id, ligne_ordonnance_id, quantite, medicament_delivre_id, substitution_generique, premier_passage, garantie_id, delivre_par,
       montant, part_compagnie, ticket_moderateur, part_non_couverte, reservation, motif, statut) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,'RESERVE') RETURNING id`,
    [pecId, l.id, d.quantite, delivre.id, substitution, premier, x.garantieId, acteur.utilisateurId, montant, x.partCompagnie, x.ticketModerateur, x.partNonCouverte, JSON.stringify(r), x.motif]);
  await journaliser(q, { ...acteur.trace(), action: 'CREATION', objetType: 'dispensation', objetId: ins.rows[0]!.id, apres: { ordonnance: l.numero, medicament: delivre.code, quantite: d.quantite, substitution } });
  return { id: ins.rows[0]!.id, ordonnance: l.numero, quantite: d.quantite, reste: reste - d.quantite, substitution, montant: montant!, partCompagnie: x.partCompagnie, ticketModerateur: x.ticketModerateur, partNonCouverte: x.partNonCouverte, motif: x.motif };
}

/** Dispensation retirée avant validation (ou prise en charge annulée) : compteurs libérés, quantités rendues. */
export async function annulerDispensation(q: Executant, id: string, motif: string) {
  const d = (await q.query<{ ligne_ordonnance_id: string; quantite: number; reservation: Reservation | null; statut: string; ordonnance_id: string }>(
    `SELECT d.ligne_ordonnance_id, d.quantite, d.reservation, d.statut, l.ordonnance_id FROM dispensation d JOIN ligne_ordonnance l ON l.id = d.ligne_ordonnance_id WHERE d.id = $1 FOR UPDATE OF d`, [id])).rows[0];
  if (!d) throw nonTrouve('Dispensation');
  exiger(d.statut === 'RESERVE', 'STATUT_INVALIDE', 'Dispensation déjà validée');
  if (d.reservation) await liberer(q, d.reservation);
  await q.query(`UPDATE dispensation SET statut = 'ANNULE', motif = $2 WHERE id = $1`, [id, motif.slice(0, 300)]);
  await q.query('UPDATE ligne_ordonnance SET quantite_servie = quantite_servie - $2 WHERE id = $1', [d.ligne_ordonnance_id, d.quantite]);
  await majOrdonnance(q, d.ordonnance_id);
}

export async function retirerDispensation(q: Executant, acteur: Acteur, pecId: string, id: string, motif: string) {
  const { pec } = await pecDeLaStructure(q, acteur, pecId);
  exiger(pec.statut === 'OUVERTE', 'STATUT_INVALIDE', 'Prise en charge close');
  const d = await q.query('SELECT 1 FROM dispensation WHERE id = $1 AND prise_en_charge_id = $2', [id, pecId]);
  if (!d.rowCount) throw nonTrouve('Dispensation');
  exiger(motif?.trim(), 'MOTIF_REQUIS', 'Motif obligatoire');
  await annulerDispensation(q, id, motif);
  await journaliser(q, { ...acteur.trace(), action: 'MODIFICATION', objetType: 'dispensation', objetId: id, apres: { annulee: true, motif } });
}

// ---------------------------------------------------------------- expiration (SAN-RG-023), espace assuré

/** Traitement planifié : ordonnances et bons non servis en totalité à l'échéance de leur validité. */
export async function expirerPrescriptions(q: Executant) {
  const o = await q.query(`UPDATE ordonnance SET statut = 'EXPIREE' WHERE statut IN ('EMISE', 'PARTIELLEMENT_SERVIE') AND valide_jusqu_au < current_date`);
  const b = await q.query(`UPDATE bon_examen SET statut = 'EXPIREE' WHERE statut IN ('EMISE', 'PARTIELLEMENT_SERVIE') AND valide_jusqu_au < current_date`);
  return { ordonnances: o.rowCount, bons: b.rowCount };
}

/** Espace assuré : prescriptions en cours des personnes de ses polices. */
export async function prescriptionsDuClient(q: Executant, tiersId: string) {
  const personnes = (await q.query<{ id: string; nom: string }>(
    `SELECT pa.id, trim(COALESCE(t.prenoms, '') || ' ' || t.nom) AS nom FROM police_assure pa JOIN police p ON p.id = pa.police_id JOIN tiers t ON t.id = pa.tiers_id
      WHERE (p.souscripteur_id = $1 OR pa.tiers_id = $1) AND p.statut = 'ACTIVE' AND pa.date_sortie IS NULL ORDER BY pa.rang_carte`, [tiersId])).rows;
  const r = [];
  for (const p of personnes) {
    const x = await prescriptionsEnCours(q, p.id);
    if (x.ordonnances.length || x.bons.length) r.push({ ...p, ...x });
  }
  return r;
}
