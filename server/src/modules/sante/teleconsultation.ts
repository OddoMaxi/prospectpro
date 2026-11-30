/**
 * Téléconsultation (CDC § 9.12 ; SAN-RG-070 à 077 ; CA-SAN-21, 22, 25, 30).
 *
 * - Agenda tenu par le médecin : créneaux, durée, indisponibilités. Seul un médecin agréé, habilité par la Compagnie,
 *   dans une structure agréée ayant l'option téléconsultation, apparaît à la réservation (CA-SAN-22).
 * - Réservation par l'assuré (ou pour lui, tracée) : droits vérifiés (garantie téléconsultation), numéro de rendez-vous,
 *   avertissement « pas un service d'urgence », référence de paiement du ticket modérateur vers la structure (sauf
 *   paramètre), rappels ; annulation libre jusqu'à 2 heures avant (remboursement du ticket suivi au portail).
 * - Début : droits revérifiés, prise en charge ouverte avec le code de l'assuré, photo comparée, consentement.
 * - Appel vidéo WhatsApp lancé par la plateforme ; indisponible : bascule sur un appel téléphonique, tracée (CA-SAN-25).
 * - Clôture : l'assuré confirme par code ; sans journal d'appel ou sans confirmation, pas de facture, alerte au service
 *   médical (CA-SAN-30). Orientation vers les urgences tracée.
 */
import type { Executant } from '../../db/pool.js';
import type { Acteur } from '../../noyau/acteur.js';
import { ErreurMetier, exiger, interdit, nonTrouve } from '../../noyau/erreurs.js';
import { aujourdhui } from '../../noyau/dates.js';
import { journaliser } from '../../moteurs/audit.js';
import { attribuer } from '../../moteurs/numerotation.js';
import { notifier } from '../../moteurs/notifications.js';
import { booleen, entier } from '../../moteurs/parametres.js';
import { fournisseurAppel, type CanalAppel } from '../../moteurs/appels.js';
import { Refus } from '../auth/service.js';
import { leverAlerte } from '../conformite/alertes.js';
import { destinataire, etat, lireCarte } from './cartes.js';
import { evaluerDroits } from './droits.js';
import { ajouterActe, annuler, cloturer, creerPec, professionnel, verifierCode, type Professionnel } from './prisesEnCharge.js';
import { tarifEnVigueur } from './prestataires.js';

const gnf = (n: number) => `${n.toLocaleString('fr-FR').replace(/ /g, ' ')} GNF`;
const quand = (d: string | Date) => new Date(d).toLocaleString('fr-FR', { timeZone: 'Africa/Conakry', dateStyle: 'short', timeStyle: 'short' });
export const AVERTISSEMENT = 'La téléconsultation n\'est pas un service d\'urgence : en cas d\'urgence, rendez-vous aux urgences les plus proches.';

/** Médecin habilité à la téléconsultation, dans une structure agréée qui a l'option (SAN-RG-070). */
async function medecinHabilite(q: Executant, acteur: Acteur): Promise<Professionnel & { professionnelId: string }> {
  const pro = await professionnel(q, acteur);
  const r = (await q.query<{ id: string; teleconsultation: boolean; option: boolean }>(
    `SELECT ps.id, ps.teleconsultation, EXISTS (SELECT 1 FROM prestataire_option o WHERE o.prestataire_id = e.prestataire_id AND o.option = 'TELECONSULTATION' AND o.actif) AS option
       FROM exercice_professionnel e JOIN professionnel_sante ps ON ps.id = e.professionnel_id WHERE e.utilisateur_id = $1`, [acteur.utilisateurId])).rows[0]!;
  exiger(pro.profession === 'MEDECIN' && r.teleconsultation, 'NON_HABILITE', 'Médecin non habilité à la téléconsultation par la Compagnie');
  exiger(r.option, 'OPTION_ABSENTE', 'La structure n\'a pas l\'option téléconsultation');
  return { ...pro, professionnelId: r.id };
}

// ---------------------------------------------------------------- agenda (SAN-RG-071)

/** Créneaux successifs de la durée choisie entre deux heures ; les créneaux déjà existants sont ignorés. */
export async function publierCreneaux(q: Executant, acteur: Acteur, d: { debut: string; fin: string; dureeMinutes: number }) {
  const m = await medecinHabilite(q, acteur);
  const debut = new Date(d.debut), fin = new Date(d.fin);
  exiger(!Number.isNaN(debut.getTime()) && !Number.isNaN(fin.getTime()) && fin > debut, 'PLAGE_INVALIDE', 'Plage horaire invalide');
  exiger(debut.getTime() > Date.now(), 'PLAGE_PASSEE', 'Les créneaux sont à venir');
  exiger(Number.isInteger(d.dureeMinutes) && d.dureeMinutes >= 5 && d.dureeMinutes <= 120, 'DUREE_INVALIDE', 'Durée de 5 à 120 minutes');
  exiger((fin.getTime() - debut.getTime()) / 60_000 <= 12 * 60, 'PLAGE_TROP_LONGUE', 'Une plage de 12 heures au plus');
  let n = 0;
  for (let t = debut.getTime(); t + d.dureeMinutes * 60_000 <= fin.getTime(); t += d.dureeMinutes * 60_000) {
    const r = await q.query(`INSERT INTO creneau (professionnel_id, prestataire_id, debut, duree_minutes, disponible) VALUES ($1,$2,$3,$4,true) ON CONFLICT DO NOTHING`,
      [m.professionnelId, m.prestataireId, new Date(t).toISOString(), d.dureeMinutes]);
    n += r.rowCount ?? 0;
  }
  await journaliser(q, { ...acteur.trace(), action: 'CREATION', objetType: 'creneau', objetId: m.professionnelId, apres: { ...d, crees: n } });
  return { crees: n };
}

/** Indisponibilité : le créneau sort de l'agenda ; un rendez-vous pris est annulé et l'assuré prévenu. */
export async function rendreIndisponible(q: Executant, acteur: Acteur, creneauId: string, motif: string) {
  const m = await medecinHabilite(q, acteur);
  const c = (await q.query<{ professionnel_id: string }>('SELECT professionnel_id FROM creneau WHERE id = $1 FOR UPDATE', [creneauId])).rows[0];
  if (!c || c.professionnel_id !== m.professionnelId) throw nonTrouve('Créneau de votre agenda');
  exiger(motif?.trim(), 'MOTIF_REQUIS', 'Motif obligatoire');
  await q.query('UPDATE creneau SET disponible = false, motif_indisponibilite = $2 WHERE id = $1', [creneauId, motif.trim().slice(0, 200)]);
  const rdv = (await q.query<{ id: string }>(`SELECT id FROM rendez_vous WHERE creneau_id = $1 AND statut IN ('RESERVE', 'CONFIRME')`, [creneauId])).rows[0];
  if (rdv) await annulerRdv(q, acteur, rdv.id, { motif: `Médecin indisponible : ${motif.trim()}`, parLeMedecin: true });
}

export async function monAgenda(q: Executant, acteur: Acteur, depuis = aujourdhui()) {
  const m = await medecinHabilite(q, acteur);
  return (await q.query(
    `SELECT c.id, c.debut, c.duree_minutes, c.disponible, c.motif_indisponibilite, r.id AS rdv_id, r.numero, r.statut, r.motif, r.remboursement_tm, r.montant_tm, r.prise_en_charge_id, r.carte_assure_id, r.appel_en_cours,
            trim(COALESCE(t.prenoms, '') || ' ' || t.nom) AS assure
       FROM creneau c LEFT JOIN rendez_vous r ON r.creneau_id = c.id AND r.statut <> 'ANNULE' LEFT JOIN carte_assure k ON k.id = r.carte_assure_id
       LEFT JOIN police_assure pa ON pa.id = k.police_assure_id LEFT JOIN tiers t ON t.id = pa.tiers_id
      WHERE c.professionnel_id = $1 AND c.debut >= $2::date AND c.supprime_le IS NULL ORDER BY c.debut LIMIT 300`, [m.professionnelId, depuis])).rows;
}

// ---------------------------------------------------------------- réservation (SAN-RG-072, 075, 077)

/** CA-SAN-22 : seuls les médecins agréés, habilités, actifs, dans une structure agréée avec l'option, sont proposés. */
export async function creneauxDisponibles(q: Executant, f: { specialite?: string; jour?: string } = {}) {
  return (await q.query(
    `SELECT c.id, c.debut, c.duree_minutes, trim(COALESCE(t.prenoms, '') || ' ' || t.nom) AS medecin, ps.specialite, ts.nom AS structure
       FROM creneau c JOIN professionnel_sante ps ON ps.id = c.professionnel_id JOIN tiers t ON t.id = ps.tiers_id
       JOIN prestataire p ON p.id = c.prestataire_id JOIN tiers ts ON ts.id = p.tiers_id
       JOIN exercice_professionnel e ON e.professionnel_id = ps.id AND e.prestataire_id = p.id AND e.actif
      WHERE c.disponible AND c.supprime_le IS NULL AND c.debut > now() AND ps.teleconsultation AND ps.statut = 'ACTIF' AND ps.agree_le IS NOT NULL AND p.statut = 'AGREE'
        AND EXISTS (SELECT 1 FROM prestataire_option o WHERE o.prestataire_id = p.id AND o.option = 'TELECONSULTATION' AND o.actif)
        AND NOT EXISTS (SELECT 1 FROM rendez_vous r WHERE r.creneau_id = c.id AND r.statut <> 'ANNULE')
        AND ($1::text IS NULL OR ps.specialite ILIKE '%' || $1 || '%') AND ($2::date IS NULL OR c.debut::date = $2::date)
      ORDER BY c.debut LIMIT 200`, [f.specialite ?? null, f.jour ?? null])).rows;
}

async function acteTeleconsultation(q: Executant) {
  const a = (await q.query<{ code: string }>(`SELECT code FROM nomenclature_acte WHERE famille = 'TELECONSULTATION' AND actif ORDER BY code LIMIT 1`)).rows[0];
  if (!a) throw new ErreurMetier('ACTE_INCONNU', 'Aucun acte de téléconsultation dans la nomenclature', 422);
  return a.code;
}

/** Droits de la carte et garantie téléconsultation de la formule, au tarif conventionné de la structure (CA-SAN-21). */
async function evaluer(q: Executant, carteId: string, prestataireId: string) {
  const c = await lireCarte(q, carteId);
  const e0 = await etat(q, c);
  if (!e0.valide) return { refus: e0.motif ?? 'Carte non valide', c };
  const acte = await acteTeleconsultation(q);
  const tarif = await tarifEnVigueur(q, prestataireId, { acteCode: acte });
  if (tarif === null) return { refus: 'Aucun tarif de téléconsultation convenu avec la structure', c };
  const e = await evaluerDroits(q, { policeAssureId: c.police_assure_id, lignes: [{ acteCode: acte, montant: tarif }] });
  const l = e.lignes[0];
  if (!e.ouvert || !l?.couvert) return { refus: l?.motif ?? e.motif ?? 'Téléconsultation non couverte', c };
  return { refus: null, c, acte, tarif, ticket: l.ticketModerateur + l.partNonCouverte };
}

/**
 * L'assuré (ou un agent pour lui) réserve un créneau : droits vérifiés, numéro, SMS de confirmation avec
 * l'avertissement et, sauf paramètre, la référence de paiement du ticket modérateur sur le compte de la structure.
 */
export async function reserverRdv(q: Executant, acteur: Acteur, d: { creneauId: string; carteId: string; motif?: string; parAgent?: boolean; clientTiersId?: string }) {
  exiger(d.parAgent ? acteur.utilisateurId : d.clientTiersId, 'RESERVANT_REQUIS', 'Réservation par l\'assuré dans son espace, ou par un agent pour lui');
  const cr = (await q.query<{ id: string; prestataire_id: string; debut: string; medecin: string; structure: string }>(
    `SELECT c.id, c.prestataire_id, c.debut, trim(COALESCE(t.prenoms, '') || ' ' || t.nom) AS medecin, ts.nom AS structure FROM creneau c
       JOIN professionnel_sante ps ON ps.id = c.professionnel_id JOIN tiers t ON t.id = ps.tiers_id JOIN prestataire p ON p.id = c.prestataire_id JOIN tiers ts ON ts.id = p.tiers_id
      WHERE c.id = $1 FOR UPDATE OF c`, [d.creneauId])).rows[0];
  if (!cr || !(await creneauxDisponibles(q)).some(x => x.id === d.creneauId)) throw new ErreurMetier('CRENEAU_INDISPONIBLE', 'Créneau indisponible : choisissez-en un autre', 409);
  const ev = await evaluer(q, d.carteId, cr.prestataire_id);
  if (ev.refus) return new Refus(new ErreurMetier('DROITS_FERMES', `Réservation refusée : ${ev.refus}`, 422));
  const ticket = await booleen(q, 'SAN_TICKET_MODERATEUR_TELECONSULTATION') ? ev.ticket! : 0;
  const id = (await q.query<{ id: string }>('SELECT gen_random_uuid() AS id')).rows[0]!.id;
  const numero = await attribuer(q, acteur, { type: 'RDV', annee: Number(aujourdhui().slice(0, 4)) }, { type: 'rendez_vous', id });
  const reference = ticket > 0 ? `TM-${numero}` : null;
  await q.query(
    `INSERT INTO rendez_vous (id, numero, creneau_id, carte_assure_id, reserve_par, reserve_par_tiers_id, reserve_par_type, statut, reference_paiement_tm, montant_tm, motif)
     VALUES ($1,$2,$3,$4,$5,$6,$7,'CONFIRME',$8,$9,$10)`,
    [id, numero, d.creneauId, d.carteId, d.parAgent ? acteur.utilisateurId : null, d.parAgent ? null : d.clientTiersId, d.parAgent ? 'AGENT' : 'ASSURE', reference, ticket, d.motif?.trim().slice(0, 300) ?? null]);
  const dest = await destinataire(q, ev.c);
  if (dest.telephone) await notifier(q, { tiersId: dest.tiersId, code: 'RDV_TELECONSULTATION', canal: 'SMS', adresse: dest.telephone, objet: { type: 'rendez_vous', id },
    variables: { numero, quand: quand(cr.debut), medecin: cr.medecin, structure: cr.structure,
      ticket: reference ? ` Ticket modérateur : ${gnf(ticket)} à payer à ${cr.structure}, référence ${reference}.` : '', avertissement: AVERTISSEMENT } }).catch(() => undefined);
  await journaliser(q, { ...acteur.trace(), action: 'CREATION', objetType: 'rendez_vous', objetId: id, apres: { numero, creneau: d.creneauId, parAgent: !!d.parAgent, ticket } });
  return { id, numero, debut: cr.debut, medecin: cr.medecin, structure: cr.structure, ticketModerateur: ticket, referencePaiement: reference, avertissement: AVERTISSEMENT };
}

interface Rdv { id: string; numero: string; statut: string; carte_assure_id: string; debut: string; professionnel_id: string; prestataire_id: string; montant_tm: string; remboursement_tm: string | null; prise_en_charge_id: string | null; tiers_id: string; souscripteur_id: string }
async function lireRdv(q: Executant, id: string): Promise<Rdv> {
  const r = (await q.query<Rdv>(
    `SELECT r.id, r.numero, r.statut, r.carte_assure_id, c.debut, c.professionnel_id, c.prestataire_id, r.montant_tm, r.remboursement_tm, r.prise_en_charge_id, pa.tiers_id, p.souscripteur_id
       FROM rendez_vous r JOIN creneau c ON c.id = r.creneau_id JOIN carte_assure k ON k.id = r.carte_assure_id JOIN police_assure pa ON pa.id = k.police_assure_id JOIN police p ON p.id = pa.police_id
      WHERE r.id = $1 FOR UPDATE OF r`, [id])).rows[0];
  if (!r) throw nonTrouve('Rendez-vous');
  return r;
}

/** SAN-RG-072 : annulation libre jusqu'à 2 heures avant ; le médecin peut toujours annuler ; ticket payé à rembourser. */
export async function annulerRdv(q: Executant, acteur: Acteur, rdvId: string, d: { motif: string; parLeMedecin?: boolean; clientTiersId?: string }) {
  const r = await lireRdv(q, rdvId);
  if (d.clientTiersId) exiger([r.tiers_id, r.souscripteur_id].includes(d.clientTiersId), 'INTERDIT', 'Rendez-vous d\'une autre personne', 403);
  exiger(['RESERVE', 'CONFIRME'].includes(r.statut) && !r.prise_en_charge_id, 'STATUT_INVALIDE', 'Rendez-vous déjà commencé, réalisé ou annulé');
  if (!d.parLeMedecin) {
    const heures = await entier(q, 'SAN_ANNULATION_RDV_HEURES');
    exiger(new Date(r.debut).getTime() - Date.now() >= heures * 3600_000, 'ANNULATION_TARDIVE', `Annulation possible jusqu'à ${heures} heures avant le rendez-vous`);
  }
  await q.query(`UPDATE rendez_vous SET statut = 'ANNULE', annule_le = now(), motif_annulation = $2, remboursement_tm = CASE WHEN montant_tm > 0 THEN 'A_REMBOURSER' END WHERE id = $1`,
    [rdvId, d.motif.trim().slice(0, 300)]);
  await journaliser(q, { ...acteur.trace(), action: 'MODIFICATION', objetType: 'rendez_vous', objetId: rdvId, apres: { statut: 'ANNULE', motif: d.motif } });
}

/** SAN-RG-077 : la structure rembourse le ticket modérateur ; le portail en suit l'état. */
export async function marquerRembourse(q: Executant, acteur: Acteur, rdvId: string) {
  const m = await professionnel(q, acteur);
  const r = await lireRdv(q, rdvId);
  exiger(r.prestataire_id === m.prestataireId, 'INTERDIT', 'Rendez-vous d\'une autre structure', 403);
  exiger(r.remboursement_tm === 'A_REMBOURSER', 'STATUT_INVALIDE', 'Aucun ticket modérateur à rembourser');
  await q.query(`UPDATE rendez_vous SET remboursement_tm = 'REMBOURSE' WHERE id = $1`, [rdvId]);
  await journaliser(q, { ...acteur.trace(), action: 'MODIFICATION', objetType: 'rendez_vous', objetId: rdvId, apres: { remboursementTm: 'REMBOURSE' } });
}

/** Traitement planifié : rappel la veille (24 heures avant) des rendez-vous confirmés. */
export async function envoyerRappelsRdv(q: Executant) {
  const l = (await q.query<{ id: string; numero: string; debut: string; carte_assure_id: string }>(
    `SELECT r.id, r.numero, c.debut, r.carte_assure_id FROM rendez_vous r JOIN creneau c ON c.id = r.creneau_id
      WHERE r.statut = 'CONFIRME' AND r.rappel_le IS NULL AND c.debut BETWEEN now() AND now() + interval '24 hours' FOR UPDATE OF r`)).rows;
  for (const r of l) {
    const dest = await destinataire(q, await lireCarte(q, r.carte_assure_id));
    if (dest.telephone) await notifier(q, { tiersId: dest.tiersId, code: 'RAPPEL_TELECONSULTATION', canal: 'SMS', adresse: dest.telephone, objet: { type: 'rendez_vous', id: r.id },
      variables: { numero: r.numero, quand: quand(r.debut) } }).catch(() => undefined);
    await q.query('UPDATE rendez_vous SET rappel_le = now() WHERE id = $1', [r.id]);
  }
  return { rappels: l.length };
}

// ---------------------------------------------------------------- consultation (SAN-RG-073, 074)

async function rdvDuMedecin(q: Executant, acteur: Acteur, rdvId: string) {
  const m = await medecinHabilite(q, acteur);
  const r = await lireRdv(q, rdvId);
  if (r.professionnel_id !== m.professionnelId) throw interdit('Rendez-vous d\'un autre médecin');
  return { m, r };
}

/**
 * Début : droits revérifiés, prise en charge de téléconsultation ouverte avec le code de l'assuré, identité vérifiée
 * sur la photo du serveur, consentement enregistré.
 */
export async function demarrer(q: Executant, acteur: Acteur, rdvId: string, d: { code: string; photoComparee: boolean; consentement: boolean }) {
  const { m, r } = await rdvDuMedecin(q, acteur, rdvId);
  exiger(r.statut === 'CONFIRME' && !r.prise_en_charge_id, 'STATUT_INVALIDE', 'Rendez-vous non confirmé ou déjà commencé');
  exiger(d.photoComparee, 'PHOTO_REQUISE', 'Vérifiez l\'identité sur la photo affichée');
  exiger(d.consentement, 'CONSENTEMENT_REQUIS', 'Consentement de l\'assuré à la téléconsultation obligatoire');
  const ev = await evaluer(q, r.carte_assure_id, r.prestataire_id);
  if (ev.refus) throw new ErreurMetier('DROITS_FERMES', ev.refus, 422);
  const refus = await verifierCode(q, m, r.carte_assure_id, d.code);
  if (refus) return refus;
  const p = await creerPec(q, acteur, m, r.carte_assure_id, { type: 'TELECONSULTATION', codeVerifie: true, statut: 'OUVERTE' });
  await q.query('UPDATE rendez_vous SET prise_en_charge_id = $2, consentement_le = now() WHERE id = $1', [rdvId, p.id]);
  // SAN-RG-076 : l'acte de téléconsultation au tarif conventionné de la structure, compteurs réservés
  const acte = await ajouterActe(q, acteur, p.id, { acteCode: ev.acte! });
  if (acte instanceof Refus) throw acte.erreur;
  return { ...p, acte, avertissement: AVERTISSEMENT };
}

/** Appel lancé par la plateforme : WhatsApp vidéo, sinon bascule sur un appel téléphonique au même numéro, tracée. */
export async function lancerAppel(q: Executant, acteur: Acteur, rdvId: string) {
  const { r } = await rdvDuMedecin(q, acteur, rdvId);
  exiger(r.prise_en_charge_id && r.statut === 'CONFIRME', 'NON_DEMARRE', 'Ouvrez d\'abord la prise en charge avec le code de l\'assuré');
  const enCours = (await q.query<{ appel_en_cours: unknown }>('SELECT appel_en_cours FROM rendez_vous WHERE id = $1', [rdvId])).rows[0]!.appel_en_cours;
  exiger(!enCours, 'APPEL_EN_COURS', 'Un appel est déjà en cours', 409);
  const t = (await q.query<{ telephone: string | null; telephone_verifie: boolean | null }>('SELECT telephone, telephone_verifie FROM tiers WHERE id = $1', [r.tiers_id])).rows[0]!;
  const dest = t.telephone && t.telephone_verifie ? { telephone: t.telephone } : await destinataire(q, await lireCarte(q, r.carte_assure_id));
  exiger(dest.telephone, 'TELEPHONE_ABSENT', 'Aucun numéro vérifié pour l\'assuré');
  let canal: CanalAppel = 'WHATSAPP_VIDEO', motif: string | null = null, identifiant: string;
  try { identifiant = (await fournisseurAppel().appeler('WHATSAPP_VIDEO', dest.telephone!)).identifiant; } catch (e) {
    canal = 'TELEPHONE'; motif = `Bascule sur appel téléphonique : ${(e as Error).message}`.slice(0, 300);
    try { identifiant = (await fournisseurAppel().appeler('TELEPHONE', dest.telephone!)).identifiant; } catch (e2) {
      throw new ErreurMetier('APPEL_IMPOSSIBLE', `Appel impossible : ${(e2 as Error).message}`, 503);
    }
  }
  const appel = { canal, identifiant, debut: new Date().toISOString(), motif };
  await q.query('UPDATE rendez_vous SET appel_en_cours = $2 WHERE id = $1', [rdvId, JSON.stringify(appel)]);
  await journaliser(q, { ...acteur.trace(), action: 'MODIFICATION', objetType: 'rendez_vous', objetId: rdvId, apres: { appel: canal, bascule: !!motif } });
  return { canal, bascule: motif };
}

/** Fin d'appel (rapportée par le fournisseur ou le médecin) : le journal d'appel, inaltérable, est écrit complet. */
async function consignerAppel(q: Executant, rdvId: string) {
  const a = (await q.query<{ appel_en_cours: { canal: CanalAppel; identifiant: string; debut: string; motif: string | null } | null }>(
    'SELECT appel_en_cours FROM rendez_vous WHERE id = $1 FOR UPDATE', [rdvId])).rows[0]!.appel_en_cours;
  if (!a) return null;
  const r = await q.query<{ id: string }>(
    `INSERT INTO appel_teleconsultation (rendez_vous_id, canal, identifiant_fournisseur, debut, fin, duree_secondes, motif_bascule)
     VALUES ($1,$2,$3,$4,now(), GREATEST(1, extract(epoch FROM now() - $4::timestamptz)::int), $5) RETURNING id`, [rdvId, a.canal, a.identifiant, a.debut, a.motif]);
  await q.query('UPDATE rendez_vous SET appel_en_cours = NULL WHERE id = $1', [rdvId]);
  return r.rows[0]!.id;
}

export async function terminerAppel(q: Executant, acteur: Acteur, rdvId: string) {
  await rdvDuMedecin(q, acteur, rdvId);
  const id = await consignerAppel(q, rdvId);
  exiger(id, 'AUCUN_APPEL', 'Aucun appel en cours');
  return { appelId: id };
}

/**
 * Clôture : l'assuré confirme la consultation par son code ; avec un journal d'appel, la prestation est validée et
 * facturée à la structure. Sans journal d'appel ou sans confirmation : prise en charge annulée (aucune facture),
 * alerte au service médical (CA-SAN-30). Orientation vers les urgences tracée (SAN-RG-075).
 */
export async function cloturerTeleconsultation(q: Executant, acteur: Acteur, rdvId: string, d: { code?: string; orientation?: string }) {
  const { m, r } = await rdvDuMedecin(q, acteur, rdvId);
  exiger(r.prise_en_charge_id && r.statut === 'CONFIRME', 'STATUT_INVALIDE', 'Téléconsultation non commencée ou déjà close');
  await consignerAppel(q, rdvId);
  const appel = (await q.query<{ n: number }>('SELECT count(*)::int AS n FROM appel_teleconsultation WHERE rendez_vous_id = $1', [rdvId])).rows[0]!.n > 0;
  let confirme = false;
  if (d.code) {
    const refus = await verifierCode(q, m, r.carte_assure_id, d.code);
    if (refus) return refus;
    confirme = true;
    await q.query('UPDATE rendez_vous SET confirme_par_assure_le = now() WHERE id = $1', [rdvId]);
  }
  if (d.orientation?.trim()) await q.query('UPDATE rendez_vous SET orientation = $2 WHERE id = $1', [rdvId, `Orientation : ${d.orientation.trim()}`.slice(0, 300)]);
  if (!appel || !confirme) {
    const motif = !appel ? 'Téléconsultation sans journal d\'appel : non facturable' : 'Téléconsultation non confirmée par l\'assuré : non facturable';
    await annuler(q, acteur, r.prise_en_charge_id!, motif);
    await q.query(`UPDATE rendez_vous SET statut = 'NON_HONORE' WHERE id = $1`, [rdvId]);
    await leverAlerte(q, acteur, { type: 'TELECONSULTATION_NON_FACTURABLE', objet: { type: 'rendez_vous', id: rdvId }, gravite: 'MOYENNE', description: `${motif} (rendez-vous ${r.numero})` });
    return { facturee: false, motif };
  }
  const c = await cloturer(q, acteur, r.prise_en_charge_id!);
  await q.query(`UPDATE rendez_vous SET statut = 'REALISE' WHERE id = $1`, [rdvId]);
  return { facturee: !!c.facture, ...c };
}

// ---------------------------------------------------------------- espace de l'assuré

export async function rdvDuClient(q: Executant, clientTiersId: string) {
  return (await q.query(
    `SELECT r.id, r.numero, r.statut, c.debut, c.duree_minutes, trim(COALESCE(tm.prenoms, '') || ' ' || tm.nom) AS medecin, ts.nom AS structure, r.reference_paiement_tm, r.montant_tm,
            r.remboursement_tm, trim(COALESCE(t.prenoms, '') || ' ' || t.nom) AS assure, r.motif
       FROM rendez_vous r JOIN creneau c ON c.id = r.creneau_id JOIN professionnel_sante ps ON ps.id = c.professionnel_id JOIN tiers tm ON tm.id = ps.tiers_id
       JOIN prestataire p ON p.id = c.prestataire_id JOIN tiers ts ON ts.id = p.tiers_id JOIN carte_assure k ON k.id = r.carte_assure_id
       JOIN police_assure pa ON pa.id = k.police_assure_id JOIN police po ON po.id = pa.police_id JOIN tiers t ON t.id = pa.tiers_id
      WHERE (pa.tiers_id = $1 OR po.souscripteur_id = $1) ORDER BY c.debut DESC LIMIT 100`, [clientTiersId])).rows;
}
