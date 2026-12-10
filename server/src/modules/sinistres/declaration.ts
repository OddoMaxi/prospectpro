/**
 * Déclaration de sinistre (CDC § 10.2, 10.3 ; SIN-RG-001 à 006, 010 à 013 ; CA-SIN-02, 06, 07, 08, 09, 10).
 *
 * - Le droit de déclarer dépend du souscripteur : contrat individuel ou familial, l'assuré lui-même (incapacité), le
 *   souscripteur, un membre majeur du foyer couvert ou un bénéficiaire désigné ; contrat d'entreprise ou de groupement,
 *   seuls ses représentants habilités (CA-SIN-06). Un agent ou le guichet peut assister : le déclarant confirme par code.
 * - La déclaration (police, victime, date, lieu, circonstances, garanties sollicitées) est présentée au déclarant et
 *   confirmée par son code à usage unique : le dossier est alors créé. Compte déclarant créé à la première déclaration.
 * - Une seule déclaration de décès par personne (CA-SIN-07) ; deux saisies simultanées du même sinistre ne créent qu'un
 *   dossier (CA-SIN-08) ; accident à ± 1 jour d'un autre : doublon probable, rattaché ou confirmé distinct par le gestionnaire.
 * - Délai de déclaration en jours ouvrables (10, prolongeable de 5 en cas de force majeure) : au-delà, dossier signalé tardif.
 * - Pièces exigées par type de sinistre : accusé de réception (pièces reçues, manquantes, gestionnaire) ; relances
 *   automatiques ; le délai de décision court du dossier complet (CA-SIN-02).
 * - Décès déclaré : blocage conservatoire de la seule carte du défunt, souscripteur et foyer notifiés (CA-SIN-09) ;
 *   définitif à l'acte de décès vérifié (sortie de l'effectif à la date du décès) ; déclaration erronée : blocage levé,
 *   Conformité alertée (CA-SIN-10).
 */
import type { Executant } from '../../db/pool.js';
import { Acteur } from '../../noyau/acteur.js';
import { ErreurMetier, exiger, interdit, nonTrouve } from '../../noyau/erreurs.js';
import { age, ajouterJours, aujourdhui, dateValide } from '../../noyau/dates.js';
import { journaliser } from '../../moteurs/audit.js';
import { attribuer } from '../../moteurs/numerotation.js';
import { notifier } from '../../moteurs/notifications.js';
import { entier } from '../../moteurs/parametres.js';
import { genererDocument } from '../../moteurs/documents.js';
import { publier } from '../../moteurs/evenements.js';
import { Refus } from '../auth/service.js';
import { confirmerAcceptation, demanderAcceptation } from '../documents/acceptation.js';
import { deposerMotif, leverMotif } from '../droits/blocages.js';
import { controlerSinistrePrecoce } from '../conformite/surveillance.js';
import { leverAlerte } from '../conformite/alertes.js';
import { ouvrirInstruction } from './instruction.js';

export type TypeSinistre = 'ACCIDENT_SOINS' | 'INCAPACITE_TEMPORAIRE' | 'INCAPACITE_PERMANENTE' | 'DECES_ACCIDENTEL' | 'FRAIS_FUNERAIRES' | 'URGENCE_HORS_RESEAU';
export const LIBELLES_TYPE: Record<TypeSinistre, string> = {
  ACCIDENT_SOINS: 'Frais de soins consécutifs à un accident', INCAPACITE_TEMPORAIRE: 'Incapacité temporaire', INCAPACITE_PERMANENTE: 'Incapacité permanente',
  DECES_ACCIDENTEL: 'Décès accidentel', FRAIS_FUNERAIRES: 'Frais funéraires', URGENCE_HORS_RESEAU: 'Accident soigné en urgence hors réseau',
};
/** Garanties de la formule mises en jeu par chaque type de sinistre. */
export const GARANTIES_DU_TYPE: Record<TypeSinistre, string[]> = {
  ACCIDENT_SOINS: ['FRAIS_SOINS'], URGENCE_HORS_RESEAU: ['FRAIS_SOINS'], INCAPACITE_TEMPORAIRE: ['INCAPACITE_TEMPORAIRE'], INCAPACITE_PERMANENTE: ['INCAPACITE_PERMANENTE'],
  DECES_ACCIDENTEL: ['DECES'], FRAIS_FUNERAIRES: ['FRAIS_FUNERAIRES'],
};
const fr = (d: string) => d.slice(0, 10).split('-').reverse().join('/');
const systeme = () => new Acteur(null);
const estDeces = (t: string) => t === 'DECES_ACCIDENTEL';

// ---------------------------------------------------------------- profils de déclarant (SIN-RG-001)

/** Lien du déclarant avec le contrat, ou refus motivé. */
export async function habilitation(q: Executant, d: { declarantTiersId: string; policeId: string; victimeId: string; type: TypeSinistre }) {
  const p = (await q.query<{ contrat_collectif: boolean; souscripteur_id: string; type_souscripteur: string }>('SELECT contrat_collectif, souscripteur_id, type_souscripteur FROM police WHERE id = $1', [d.policeId])).rows[0];
  if (!p) throw nonTrouve('Police');
  if (p.contrat_collectif) {
    const r = await q.query(`SELECT 1 FROM representant_collectif WHERE police_id = $1 AND tiers_id = $2 AND declarant AND date_fin IS NULL AND supprime_le IS NULL`, [d.policeId, d.declarantTiersId]);
    if (!r.rowCount) throw interdit('Déclaration refusée : seuls les représentants habilités du souscripteur déclarent les sinistres de ce contrat (SIN-RG-001)');
    return 'REPRESENTANT_HABILITE';
  }
  if (d.declarantTiersId === d.victimeId) {
    exiger(!estDeces(d.type) && d.type !== 'FRAIS_FUNERAIRES', 'DECLARANT_INVALIDE', 'Un décès est déclaré par un proche ou un bénéficiaire');
    return 'ASSURE';
  }
  if (d.declarantTiersId === p.souscripteur_id) return 'SOUSCRIPTEUR';
  const membre = (await q.query<{ date_naissance: string | null }>(
    `SELECT t.date_naissance::text FROM police_assure pa JOIN tiers t ON t.id = pa.tiers_id WHERE pa.police_id = $1 AND pa.tiers_id = $2`, [d.policeId, d.declarantTiersId])).rows[0];
  if (membre?.date_naissance && age(membre.date_naissance, aujourdhui()) >= 18) return 'MEMBRE_FOYER';
  const beneficiaire = await q.query(
    `SELECT 1 FROM beneficiaire b JOIN designation_version v ON v.id = b.designation_version_id WHERE v.police_id = $1 AND b.tiers_id = $2
        AND v.version = (SELECT max(x.version) FROM designation_version x WHERE x.police_id = v.police_id AND x.police_assure_id IS NOT DISTINCT FROM v.police_assure_id)`, [d.policeId, d.declarantTiersId]);
  if (beneficiaire.rowCount) return 'BENEFICIAIRE';
  throw interdit('Déclaration refusée : le déclarant n\'est ni l\'assuré, ni le souscripteur, ni un membre majeur du foyer couvert, ni un bénéficiaire désigné (SIN-RG-001)');
}

/** Polices et victimes que le tiers peut déclarer (espace déclarant). */
export async function declarablesPar(q: Executant, tiersId: string) {
  return (await q.query(
    `SELECT DISTINCT p.id AS police_id, p.numero AS police, pa.tiers_id AS victime_id, trim(COALESCE(t.prenoms, '') || ' ' || t.nom) AS victime, ts.nom AS souscripteur
       FROM police p JOIN police_assure pa ON pa.police_id = p.id JOIN tiers t ON t.id = pa.tiers_id JOIN tiers ts ON ts.id = p.souscripteur_id
      WHERE p.statut IN ('ACTIVE', 'SUSPENDUE', 'ECHUE') AND (
        p.souscripteur_id = $1 OR pa.tiers_id = $1
        OR EXISTS (SELECT 1 FROM police_assure m WHERE m.police_id = p.id AND m.tiers_id = $1 AND NOT p.contrat_collectif)
        OR EXISTS (SELECT 1 FROM representant_collectif r WHERE r.police_id = p.id AND r.tiers_id = $1 AND r.declarant AND r.date_fin IS NULL))
      ORDER BY p.numero, victime LIMIT 500`, [tiersId])).rows;
}

// ---------------------------------------------------------------- jours ouvrables (SIN-RG-010)

/** Jours ouvrables (hors samedis, dimanches et jours fériés) écoulés après la date de départ, jusqu'à la date d'arrivée incluse. */
export async function joursOuvrables(q: Executant, depart: string, arrivee: string) {
  const feries = new Set((await q.query<{ d: string }>('SELECT date::text AS d FROM jour_ferie WHERE date > $1 AND date <= $2 AND supprime_le IS NULL', [depart, arrivee])).rows.map(r => r.d));
  let n = 0;
  for (let d = ajouterJours(depart, 1); d <= arrivee; d = ajouterJours(d, 1)) {
    const j = new Date(`${d}T00:00:00Z`).getUTCDay();
    if (j !== 0 && j !== 6 && !feries.has(d)) n++;
  }
  return n;
}

// ---------------------------------------------------------------- déclaration (SIN-RG-002 à 005, 010 à 012)

export interface Declaration {
  declarantTiersId: string; policeId: string; victimeId: string; type: TypeSinistre; dateEvenement: string; lieu: string; circonstances: string; forceMajeure?: boolean;
}

/** Le décès d'une personne n'est déclaré qu'une fois (SIN-RG-003) : la déclaration renvoie au dossier existant. */
async function decesExistant(q: Executant, victimeId: string) {
  return (await q.query<{ id: string; numero: string }>(`SELECT id, numero FROM sinistre WHERE victime_id = $1 AND type = 'DECES_ACCIDENTEL' AND statut <> 'REJETE' AND supprime_le IS NULL`, [victimeId])).rows[0];
}

/** Déclaration présentée au déclarant (document) et code envoyé ; un agent ou le guichet qui assiste est tracé. */
export async function preparerDeclaration(q: Executant, acteur: Acteur, d: Declaration, o: { assiste?: boolean } = {}) {
  exiger(dateValide(d.dateEvenement) && d.dateEvenement <= aujourdhui(), 'DATE_INVALIDE', 'Date de l\'événement passée ou du jour');
  exiger(d.lieu?.trim() && d.circonstances?.trim(), 'INFORMATIONS_REQUISES', 'Lieu et circonstances obligatoires (SIN-RG-011)');
  const victime = (await q.query<{ nom: string; date_entree: string }>(
    `SELECT trim(COALESCE(t.prenoms, '') || ' ' || t.nom) AS nom, pa.date_entree::text FROM police_assure pa JOIN tiers t ON t.id = pa.tiers_id WHERE pa.police_id = $1 AND pa.tiers_id = $2 ORDER BY pa.date_entree LIMIT 1`,
    [d.policeId, d.victimeId])).rows[0];
  exiger(victime, 'VICTIME_NON_COUVERTE', 'La victime n\'est pas une personne couverte par cette police');
  const lien = await habilitation(q, d);
  if (estDeces(d.type)) {
    const e = await decesExistant(q, d.victimeId);
    if (e) throw new ErreurMetier('DECES_DEJA_DECLARE', `Décès déjà déclaré : dossier ${e.numero}. Déposez-y vos pièces si vous êtes habilité.`, 409, { sinistre: e.numero });
  }
  const p = (await q.query<{ numero: string }>('SELECT numero FROM police WHERE id = $1', [d.policeId])).rows[0]!;
  const declarant = (await q.query<{ nom: string }>(`SELECT trim(COALESCE(prenoms, '') || ' ' || nom) AS nom FROM tiers WHERE id = $1`, [d.declarantTiersId])).rows[0]!;
  const id = crypto.randomUUID();
  const doc = await genererDocument(q, acteur, { modeleCode: 'DECLARATION_SINISTRE', typeDocument: 'DECLARATION_SINISTRE', objet: { type: 'declaration_sinistre', id }, variables: {
    police: p.numero, victime: victime.nom, type: LIBELLES_TYPE[d.type], date: fr(d.dateEvenement), lieu: d.lieu.trim(), circonstances: d.circonstances.trim(), declarant: declarant.nom,
    lien: { ASSURE: 'l\'assuré lui-même', SOUSCRIPTEUR: 'le souscripteur', MEMBRE_FOYER: 'un membre majeur du foyer', BENEFICIAIRE: 'un bénéficiaire désigné', REPRESENTANT_HABILITE: 'un représentant habilité' }[lien] ?? lien,
  } });
  await q.query(`INSERT INTO declaration_en_attente (id, declarant_tiers_id, lien_assure, police_id, assiste_par, donnees, document_id) VALUES ($1,$2,$3,$4,$5,$6,$7)`,
    [id, d.declarantTiersId, lien, d.policeId, o.assiste ? acteur.utilisateurId : null, JSON.stringify(d), doc.id]);
  const code = await demanderAcceptation(q, acteur, doc.id, d.declarantTiersId);
  return { declarationId: id, documentId: doc.id, lien, ...code };
}

/** Gestionnaire du dossier : le gestionnaire sinistres actif qui a le moins de dossiers ouverts. */
async function gestionnaire(q: Executant) {
  return (await q.query<{ id: string; nom: string }>(
    `SELECT u.id, trim(COALESCE(t.prenoms, '') || ' ' || t.nom) AS nom FROM utilisateur u JOIN tiers t ON t.id = u.tiers_id JOIN utilisateur_profil ap ON ap.utilisateur_id = u.id JOIN profil pr ON pr.id = ap.profil_id
      WHERE pr.code = 'GEST_SINISTRES' AND u.statut = 'ACTIF' AND ap.date_fin IS NULL
      ORDER BY (SELECT count(*) FROM sinistre s WHERE s.gestionnaire_id = u.id AND s.statut NOT IN ('CLOS', 'REJETE')), u.identifiant LIMIT 1`)).rows[0] ?? null;
}

/**
 * Confirmation par le code du déclarant : dossier créé (ou dossier existant renvoyé, SIN-RG-005), garanties sollicitées,
 * pièces exigées, gestionnaire, accusé de réception ; décès : blocage conservatoire de la carte du défunt (SIN-RG-006).
 */
export async function confirmerDeclaration(q: Executant, acteur: Acteur, declarationId: string, code: string) {
  const de = (await q.query<{ declarant_tiers_id: string; lien_assure: string; police_id: string; assiste_par: string | null; donnees: Declaration; document_id: string; statut: string; sinistre_id: string | null }>(
    'SELECT declarant_tiers_id, lien_assure, police_id, assiste_par, donnees, document_id, statut, sinistre_id FROM declaration_en_attente WHERE id = $1 FOR UPDATE', [declarationId])).rows[0];
  if (!de) throw nonTrouve('Déclaration');
  exiger(de.statut === 'EN_ATTENTE', 'DEJA_CONFIRMEE', 'Déclaration déjà confirmée', 409);
  const r = await confirmerAcceptation(q, acteur, { documentId: de.document_id, signataireId: de.declarant_tiers_id, code, assiste: !!de.assiste_par });
  if (r instanceof Refus) return r;
  const d = de.donnees;
  // SIN-RG-005 : saisies simultanées sérialisées par victime ; le second déclarant reçoit le numéro du dossier existant
  await q.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`sinistre:${d.victimeId}`]);
  const existant = estDeces(d.type) ? await decesExistant(q, d.victimeId)
    : (await q.query<{ id: string; numero: string }>('SELECT id, numero FROM sinistre WHERE victime_id = $1 AND type = $2 AND date_evenement = $3 AND supprime_le IS NULL', [d.victimeId, d.type, d.dateEvenement])).rows[0];
  if (existant) {
    await q.query(`UPDATE declaration_en_attente SET statut = 'CONFIRMEE', sinistre_id = $2 WHERE id = $1`, [declarationId, existant.id]);
    return { sinistreId: existant.id, numero: existant.numero, existant: true };
  }
  let declarantId = (await q.query<{ id: string }>('SELECT id FROM declarant WHERE tiers_id = $1 AND police_id = $2 AND supprime_le IS NULL', [de.declarant_tiers_id, de.police_id])).rows[0]?.id;
  if (!declarantId) declarantId = (await q.query<{ id: string }>(`INSERT INTO declarant (tiers_id, lien_assure, police_id, telephone_verifie) VALUES ($1,$2,$3,true) RETURNING id`, [de.declarant_tiers_id, de.lien_assure, de.police_id])).rows[0]!.id;
  // SIN-RG-010 : délai en jours ouvrables (prolongé en cas de force majeure) ; tardive, la déclaration est enregistrée et signalée
  const delai = await entier(q, 'SIN_DELAI_DECLARATION_JOURS') + (d.forceMajeure ? await entier(q, 'SIN_DELAI_FORCE_MAJEURE_JOURS') : 0);
  const tardif = await joursOuvrables(q, d.dateEvenement, aujourdhui()) > delai;
  // SIN-RG-004 : accident de la même victime à ± 1 jour : doublon probable
  const fenetre = await entier(q, 'SIN_FENETRE_DOUBLON_JOURS');
  const proche = estDeces(d.type) ? undefined : (await q.query<{ id: string }>(
    `SELECT id FROM sinistre WHERE victime_id = $1 AND date_evenement BETWEEN $2::date - $3::int AND $2::date + $3::int AND type <> 'DECES_ACCIDENTEL' AND statut NOT IN ('REJETE') AND supprime_le IS NULL ORDER BY declare_le LIMIT 1`,
    [d.victimeId, d.dateEvenement, fenetre])).rows[0];
  const pieces = (await q.query<{ id: string; libelle: string }>('SELECT id, libelle FROM piece_exigee WHERE type_sinistre = $1 AND supprime_le IS NULL ORDER BY libelle', [d.type])).rows;
  const g = await gestionnaire(q);
  const id = crypto.randomUUID();
  const numero = await attribuer(q, acteur, { type: 'SINISTRE', annee: Number(aujourdhui().slice(0, 4)) }, { type: 'sinistre', id });
  await q.query(
    `INSERT INTO sinistre (id, numero, police_id, victime_id, type, date_evenement, lieu, circonstances, declarant_id, assiste_par, declaration_preuve_id, declare_le, tardif,
       dossier_complet_le, gestionnaire_id, provision_courante, statut, doublon_probable_de)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,now(),$12,$13,$14,0,$15,$16)`,
    [id, numero, de.police_id, d.victimeId, d.type, d.dateEvenement, d.lieu.trim().slice(0, 200), d.circonstances.trim(), declarantId, de.assiste_par, r.preuveId, tardif,
      pieces.length ? null : new Date().toISOString(), g?.id ?? null, pieces.length ? 'INCOMPLET' : 'DECLARE', proche?.id ?? null]);
  // Garanties sollicitées : celles de la formule de la victime qui répondent au type de sinistre
  const garanties = (await q.query<{ id: string }>(
    `SELECT g.id FROM police_assure pa JOIN police p ON p.id = pa.police_id LEFT JOIN adhesion ad ON ad.id = pa.adhesion_id LEFT JOIN college co ON co.id = ad.college_id
       JOIN garantie g ON g.formule_id = COALESCE(co.formule_id, p.formule_id) AND g.supprime_le IS NULL
      WHERE pa.police_id = $1 AND pa.tiers_id = $2 AND g.type = ANY($3)`, [de.police_id, d.victimeId, GARANTIES_DU_TYPE[d.type]])).rows;
  for (const x of garanties) await q.query('INSERT INTO sinistre_garantie (sinistre_id, garantie_id) VALUES ($1,$2)', [id, x.id]);
  await q.query(`UPDATE declaration_en_attente SET statut = 'CONFIRMEE', sinistre_id = $2 WHERE id = $1`, [declarationId, id]);
  await journaliser(q, { ...acteur.trace(), action: 'CREATION', objetType: 'sinistre', objetId: id, apres: { numero, type: d.type, tardif, doublonProbable: proche?.id ?? null, assiste: de.assiste_par } });
  const instruction = await ouvrirInstruction(q, id);
  if (estDeces(d.type)) await bloquerCarteDefunt(q, acteur, id, de.police_id, d.victimeId);
  await accuseReception(q, acteur, id);
  await controlerSinistrePrecoce(q, acteur, id);
  await publier(q, acteur, { type: 'SINISTRE_OUVERT', objet: { type: 'sinistre', id }, charge: { numero, type: d.type, police: de.police_id }, cleIdempotence: `sinistre:${id}:ouvert` });
  return { sinistreId: id, numero, existant: false, tardif, doublonProbable: !!proche, piecesManquantes: pieces.map(x => x.libelle), gestionnaire: g?.nom ?? null, rejetPropose: instruction.rejetPropose, precoce: instruction.precoce, provision: instruction.provision };
}

// ---------------------------------------------------------------- décès (SIN-RG-006, CA-SIN-09, 10)

/** Blocage conservatoire de la seule carte du défunt ; souscripteur et membres majeurs du foyer notifiés. */
async function bloquerCarteDefunt(q: Executant, acteur: Acteur, sinistreId: string, policeId: string, victimeId: string) {
  const cartes = (await q.query<{ id: string }>(`SELECT c.id FROM carte_assure c JOIN police_assure pa ON pa.id = c.police_assure_id WHERE pa.police_id = $1 AND pa.tiers_id = $2 AND c.statut = 'ACTIVE'`, [policeId, victimeId])).rows;
  for (const c of cartes) await deposerMotif(q, acteur, { carteId: c.id, code: 'DECES_DECLARE', justification: `Décès déclaré (dossier ${sinistreId}) : blocage conservatoire`, module: 'SIN' });
  const destinataires = (await q.query<{ id: string; telephone: string; nom: string }>(
    `SELECT DISTINCT t.id, t.telephone, trim(COALESCE(t.prenoms, '') || ' ' || t.nom) AS nom FROM police p JOIN tiers t ON t.id = p.souscripteur_id WHERE p.id = $1 AND t.telephone IS NOT NULL
     UNION SELECT DISTINCT t.id, t.telephone, trim(COALESCE(t.prenoms, '') || ' ' || t.nom) FROM police_assure pa JOIN tiers t ON t.id = pa.tiers_id
      WHERE pa.police_id = $1 AND pa.tiers_id <> $2 AND t.telephone IS NOT NULL AND t.date_naissance <= current_date - interval '18 years'
        AND (pa.adhesion_id IS NULL OR pa.adhesion_id = (SELECT x.adhesion_id FROM police_assure x WHERE x.police_id = $1 AND x.tiers_id = $2 LIMIT 1))`, [policeId, victimeId])).rows;
  const defunt = (await q.query<{ nom: string }>(`SELECT trim(COALESCE(prenoms, '') || ' ' || nom) AS nom FROM tiers WHERE id = $1`, [victimeId])).rows[0]!.nom;
  for (const t of destinataires) await notifier(q, { tiersId: t.id, code: 'DECES_DECLARE', canal: 'SMS', adresse: t.telephone, objet: { type: 'sinistre', id: sinistreId }, variables: { defunt } }).catch(() => undefined);
}

async function motifsDeces(q: Executant, sinistreId: string, code: string) {
  return (await q.query<{ id: string; carte_assure_id: string }>(
    `SELECT m.id, m.carte_assure_id FROM motif_blocage m JOIN motif_blocage_ref r ON r.id = m.motif_ref_id JOIN carte_assure c ON c.id = m.carte_assure_id JOIN police_assure pa ON pa.id = c.police_assure_id
       JOIN sinistre s ON s.police_id = pa.police_id AND s.victime_id = pa.tiers_id WHERE s.id = $1 AND r.code = $2 AND m.date_fin IS NULL`, [sinistreId, code])).rows;
}

/** Acte de décès vérifié : blocage définitif ; un adhérent sort de l'effectif à la date du décès (ristourne en régularisation). */
async function constaterDeces(q: Executant, acteur: Acteur, sinistreId: string) {
  const s = (await q.query<{ police_id: string; victime_id: string; date_evenement: string; numero: string }>('SELECT police_id, victime_id, date_evenement::text, numero FROM sinistre WHERE id = $1', [sinistreId])).rows[0]!;
  for (const m of await motifsDeces(q, sinistreId, 'DECES_DECLARE')) {
    await leverMotif(q, acteur, m.id, 'Décès constaté : acte de décès reçu');
    await deposerMotif(q, acteur, { carteId: m.carte_assure_id, code: 'DECES_CONSTATE', justification: `Acte de décès reçu (dossier ${s.numero})`, module: 'SIN' });
  }
  const ad = (await q.query<{ adhesion_id: string | null }>('SELECT adhesion_id FROM police_assure WHERE police_id = $1 AND tiers_id = $2 AND qualite = \'ADHERENT\' AND date_sortie IS NULL', [s.police_id, s.victime_id])).rows[0];
  // SIN-RG-034 : décès de l'assuré principal (ou de l'adhérent) : garanties santé des ayants droit maintenues jusqu'à l'échéance
  // selon le paramétrage du produit, la police s'éteignant alors à l'échéance (sauf avenant de changement de souscripteur) ;
  // sans maintien, les ayants droit sortent à la date du décès
  const principal = (await q.query<{ qualite: string; adhesion_id: string | null; maintien: boolean }>(
    `SELECT pa.qualite, pa.adhesion_id, pr.maintien_ayants_droit_deces AS maintien FROM police_assure pa JOIN police p ON p.id = pa.police_id JOIN produit pr ON pr.id = p.produit_id
      WHERE pa.police_id = $1 AND pa.tiers_id = $2 AND pa.qualite IN ('ASSURE_PRINCIPAL', 'ADHERENT') AND pa.date_sortie IS NULL LIMIT 1`, [s.police_id, s.victime_id])).rows[0];
  if (principal?.qualite === 'ASSURE_PRINCIPAL') {
    if (principal.maintien) await q.query('UPDATE police SET ne_pas_renouveler = true WHERE id = $1', [s.police_id]);
    else await q.query(`UPDATE police_assure SET date_sortie = $3, motif_sortie = 'Décès de l''assuré principal' WHERE police_id = $1 AND tiers_id <> $2 AND date_sortie IS NULL`, [s.police_id, s.victime_id, s.date_evenement]);
  } else if (principal?.qualite === 'ADHERENT' && !principal.maintien) {
    await q.query(`UPDATE police_assure SET date_sortie = $3, motif_sortie = 'Décès de l''adhérent' WHERE adhesion_id = $1 AND tiers_id <> $2 AND date_sortie IS NULL`, [principal.adhesion_id, s.victime_id, s.date_evenement]);
  }
  await q.query(`UPDATE police_assure SET date_sortie = $3, motif_sortie = 'Décès' WHERE police_id = $1 AND tiers_id = $2 AND date_sortie IS NULL`, [s.police_id, s.victime_id, s.date_evenement]);
  if (ad?.adhesion_id) {
    // SIN-RG-006 : sortie de l'effectif à la date du décès ; ses ayants droit conservent leurs droits (SIN-RG-034)
    await q.query('UPDATE adhesion SET date_sortie = $2 WHERE id = $1 AND date_sortie IS NULL', [ad.adhesion_id, s.date_evenement]);
    await q.query(`INSERT INTO mouvement_effectif (adhesion_id, type, date_effet, declare_le, declare_par, motif, applique_le) VALUES ($1,'SORTIE',$2,now(),$3,$4,now())`,
      [ad.adhesion_id, s.date_evenement, acteur.utilisateurId, `Décès (dossier ${s.numero})`]);
  }
}

/** CA-SIN-10 : déclaration de décès reconnue erronée : blocage levé sans délai, dossier clos, Conformité alertée. */
export async function declarerDecesErrone(q: Executant, acteur: Acteur, sinistreId: string, motif: string) {
  const s = (await q.query<{ type: string; statut: string; numero: string }>('SELECT type, statut, numero FROM sinistre WHERE id = $1 FOR UPDATE', [sinistreId])).rows[0];
  if (!s) throw nonTrouve('Dossier de sinistre');
  exiger(estDeces(s.type) && !['CLOS', 'REJETE', 'OFFRE_ACCEPTEE', 'EN_PAIEMENT'].includes(s.statut), 'STATUT_INVALIDE', 'Dossier de décès en cours requis');
  exiger(motif?.trim(), 'MOTIF_REQUIS', 'Motif obligatoire');
  for (const m of await motifsDeces(q, sinistreId, 'DECES_DECLARE')) await leverMotif(q, acteur, m.id, `Déclaration de décès erronée : ${motif.trim()}`);
  await q.query(`UPDATE sinistre SET statut = 'REJETE', motif_cloture = $2 WHERE id = $1`, [sinistreId, `Déclaration de décès erronée : ${motif.trim()}`.slice(0, 300)]);
  await leverAlerte(q, acteur, { type: 'DECLARATION_DECES_ERRONEE', objet: { type: 'sinistre', id: sinistreId }, gravite: 'FORTE', description: `Déclaration de décès erronée (dossier ${s.numero}) : ${motif.trim()}` });
  await journaliser(q, { ...acteur.trace(), action: 'MODIFICATION', objetType: 'sinistre', objetId: sinistreId, apres: { decesErrone: motif } });
}

// ---------------------------------------------------------------- pièces (SIN-RG-012, 013 ; CA-SIN-02)

async function etatPieces(q: Executant, sinistreId: string) {
  return (await q.query<{ id: string; code: string | null; libelle: string; original_requis: boolean; recue: boolean; conforme: boolean | null; piece_recue_id: string | null; document_id: string | null }>(
    `SELECT pe.id, pe.code, pe.libelle, pe.original_requis, pr.id IS NOT NULL AS recue, pr.conforme, pr.id AS piece_recue_id, pr.document_id
       FROM sinistre s JOIN piece_exigee pe ON pe.type_sinistre = s.type AND pe.supprime_le IS NULL
       LEFT JOIN LATERAL (SELECT x.* FROM piece_recue x WHERE x.sinistre_id = s.id AND x.piece_exigee_id = pe.id AND x.supprime_le IS NULL AND x.conforme IS DISTINCT FROM false ORDER BY x.recue_le DESC LIMIT 1) pr ON true
      WHERE s.id = $1 ORDER BY pe.libelle`, [sinistreId])).rows;
}

/** Accusé de réception : numéro, pièces reçues et manquantes, gestionnaire ; SMS au déclarant. */
async function accuseReception(q: Executant, acteur: Acteur, sinistreId: string) {
  const s = (await q.query<{ numero: string; type: TypeSinistre; police: string; victime: string; declarant_tiers_id: string; telephone: string | null; gestionnaire: string | null }>(
    `SELECT s.numero, s.type, p.numero AS police, trim(COALESCE(v.prenoms, '') || ' ' || v.nom) AS victime, d.tiers_id AS declarant_tiers_id, td.telephone,
            (SELECT trim(COALESCE(tg.prenoms, '') || ' ' || tg.nom) FROM utilisateur ug JOIN tiers tg ON tg.id = ug.tiers_id WHERE ug.id = s.gestionnaire_id) AS gestionnaire
       FROM sinistre s JOIN police p ON p.id = s.police_id JOIN tiers v ON v.id = s.victime_id JOIN declarant d ON d.id = s.declarant_id JOIN tiers td ON td.id = d.tiers_id WHERE s.id = $1`, [sinistreId])).rows[0]!;
  const pieces = await etatPieces(q, sinistreId);
  const manquantes = pieces.filter(x => !x.recue);
  const doc = await genererDocument(q, acteur, { modeleCode: 'ACCUSE_SINISTRE', typeDocument: 'ACCUSE_RECEPTION', objet: { type: 'sinistre', id: sinistreId }, variables: {
    numero: s.numero, police: s.police, victime: s.victime, type: LIBELLES_TYPE[s.type], gestionnaire: s.gestionnaire ?? 'à désigner',
    recues: pieces.filter(x => x.recue).map(x => ({ libelle: x.libelle })), manquantes: manquantes.map(x => ({ libelle: `${x.libelle}${x.original_requis ? ' (original exigé)' : ''}` })),
  } });
  if (s.telephone) await notifier(q, { tiersId: s.declarant_tiers_id, code: 'ACCUSE_SINISTRE', canal: 'SMS', adresse: s.telephone, objet: { type: 'sinistre', id: sinistreId },
    variables: { numero: s.numero, manquantes: manquantes.length ? `Pièces manquantes : ${manquantes.map(x => x.libelle).join(', ')}.` : 'Dossier complet.' } }).catch(() => undefined);
  return doc.id;
}

/** Dépôt d'une pièce (déclarant, agent) ; dossier complet quand toutes les pièces exigées sont reçues. */
export async function deposerPieceSinistre(q: Executant, acteur: Acteur, sinistreId: string, d: { pieceExigeeId: string; documentId: string; declarantTiersId?: string }) {
  const s = (await q.query<{ statut: string; police_id: string; declarant_tiers: string; type: string }>(
    `SELECT s.statut, s.police_id, d.tiers_id AS declarant_tiers, s.type FROM sinistre s JOIN declarant d ON d.id = s.declarant_id WHERE s.id = $1 FOR UPDATE OF s`, [sinistreId])).rows[0];
  if (!s) throw nonTrouve('Dossier de sinistre');
  if (d.declarantTiersId && d.declarantTiersId !== s.declarant_tiers) {
    // Un second déclarant habilité dépose ses pièces au dossier existant (SIN-RG-003)
    const v = (await q.query<{ victime_id: string }>('SELECT victime_id FROM sinistre WHERE id = $1', [sinistreId])).rows[0]!;
    await habilitation(q, { declarantTiersId: d.declarantTiersId, policeId: s.police_id, victimeId: v.victime_id, type: s.type as TypeSinistre });
  }
  exiger(!['CLOS', 'REJETE'].includes(s.statut), 'DOSSIER_CLOS', 'Dossier clos');
  const pe = await q.query('SELECT 1 FROM piece_exigee WHERE id = $1 AND type_sinistre = $2', [d.pieceExigeeId, s.type]);
  exiger(pe.rowCount, 'PIECE_INCONNUE', 'Pièce non exigée pour ce type de sinistre');
  const doc = await q.query('SELECT 1 FROM document WHERE id = $1 AND supprime_le IS NULL', [d.documentId]);
  exiger(doc.rowCount, 'DOCUMENT_INCONNU', 'Pièce déposée introuvable');
  await q.query('INSERT INTO piece_recue (sinistre_id, piece_exigee_id, document_id) VALUES ($1,$2,$3)', [sinistreId, d.pieceExigeeId, d.documentId]);
  return majCompletude(q, sinistreId);
}

async function majCompletude(q: Executant, sinistreId: string) {
  const manquantes = (await etatPieces(q, sinistreId)).filter(x => !x.recue);
  if (!manquantes.length) await q.query(`UPDATE sinistre SET dossier_complet_le = COALESCE(dossier_complet_le, now()), statut = CASE WHEN statut = 'INCOMPLET' THEN 'DECLARE' ELSE statut END WHERE id = $1`, [sinistreId]);
  else await q.query(`UPDATE sinistre SET dossier_complet_le = NULL, statut = CASE WHEN statut = 'DECLARE' THEN 'INCOMPLET' ELSE statut END WHERE id = $1`, [sinistreId]);
  return { complet: !manquantes.length, manquantes: manquantes.map(x => x.libelle) };
}

/** Contrôle d'une pièce par le gestionnaire : non conforme, elle redevient manquante ; acte de décès conforme : décès constaté. */
export async function verifierPiece(q: Executant, acteur: Acteur, pieceRecueId: string, d: { conforme: boolean; motif?: string }) {
  const p = (await q.query<{ sinistre_id: string; code: string | null }>(
    `SELECT pr.sinistre_id, pe.code FROM piece_recue pr JOIN piece_exigee pe ON pe.id = pr.piece_exigee_id WHERE pr.id = $1 FOR UPDATE OF pr`, [pieceRecueId])).rows[0];
  if (!p) throw nonTrouve('Pièce reçue');
  exiger(d.conforme || d.motif?.trim(), 'MOTIF_REQUIS', 'Motif de non-conformité obligatoire');
  await q.query('UPDATE piece_recue SET conforme = $2, motif_non_conforme = $3, original_verifie_par = $4 WHERE id = $1', [pieceRecueId, d.conforme, d.conforme ? null : d.motif!.trim().slice(0, 300), acteur.utilisateurId]);
  if (d.conforme && p.code === 'ACTE_DECES') await constaterDeces(q, acteur, p.sinistre_id);
  await journaliser(q, { ...acteur.trace(), action: 'VALIDATION', objetType: 'piece_recue', objetId: pieceRecueId, apres: d });
  return majCompletude(q, p.sinistre_id);
}

/** SIN-RG-013 : relance des pièces manquantes, tous les 7 jours (paramètre). */
export async function relancerPieces(q: Executant, acteur: Acteur = systeme()) {
  const jours = await entier(q, 'SIN_RELANCE_PIECES_JOURS');
  const l = (await q.query<{ id: string; numero: string; tiers_id: string; telephone: string | null }>(
    `SELECT s.id, s.numero, d.tiers_id, t.telephone FROM sinistre s JOIN declarant d ON d.id = s.declarant_id JOIN tiers t ON t.id = d.tiers_id
      WHERE s.statut = 'INCOMPLET' AND COALESCE(s.derniere_relance_le, s.declare_le) <= now() - make_interval(days => $1) FOR UPDATE OF s`, [jours])).rows;
  for (const s of l) {
    const manquantes = (await etatPieces(q, s.id)).filter(x => !x.recue).map(x => x.libelle);
    if (s.telephone) await notifier(q, { tiersId: s.tiers_id, code: 'RELANCE_PIECES_SINISTRE', canal: 'SMS', adresse: s.telephone, objet: { type: 'sinistre', id: s.id },
      variables: { numero: s.numero, manquantes: manquantes.join(', ') } }).catch(() => undefined);
    await q.query('UPDATE sinistre SET derniere_relance_le = now() WHERE id = $1', [s.id]);
  }
  void acteur;
  return { relances: l.length };
}

/** SIN-RG-004 : doublon probable rattaché au dossier existant (clos) ou confirmé distinct, avec motif. */
export async function deciderDoublon(q: Executant, acteur: Acteur, sinistreId: string, d: { decision: 'RATTACHE' | 'DISTINCT'; motif: string }) {
  const s = (await q.query<{ doublon_probable_de: string | null; doublon_decision: string | null }>('SELECT doublon_probable_de, doublon_decision FROM sinistre WHERE id = $1 FOR UPDATE', [sinistreId])).rows[0];
  if (!s) throw nonTrouve('Dossier de sinistre');
  exiger(s.doublon_probable_de && !s.doublon_decision, 'STATUT_INVALIDE', 'Aucun doublon à trancher');
  exiger(d.motif?.trim(), 'MOTIF_REQUIS', 'Motif obligatoire');
  const autre = (await q.query<{ numero: string }>('SELECT numero FROM sinistre WHERE id = $1', [s.doublon_probable_de])).rows[0]!;
  await q.query(`UPDATE sinistre SET doublon_decision = $2::text, statut = CASE WHEN $2::text = 'RATTACHE' THEN 'CLOS' ELSE statut END, motif_cloture = CASE WHEN $2::text = 'RATTACHE' THEN $3 END WHERE id = $1`,
    [sinistreId, d.decision, `Rattaché au dossier ${autre.numero} : ${d.motif.trim()}`.slice(0, 300)]);
  await journaliser(q, { ...acteur.trace(), action: 'VALIDATION', objetType: 'sinistre', objetId: sinistreId, apres: d });
}

// ---------------------------------------------------------------- consultation

export async function ficheSinistre(q: Executant, sinistreId: string) {
  const s = (await q.query(
    `SELECT s.*, p.numero AS police, trim(COALESCE(v.prenoms, '') || ' ' || v.nom) AS victime, trim(COALESCE(td.prenoms, '') || ' ' || td.nom) AS declarant, d.lien_assure,
            (SELECT u.identifiant FROM utilisateur u WHERE u.id = s.gestionnaire_id) AS gestionnaire, (SELECT u.identifiant FROM utilisateur u WHERE u.id = s.assiste_par) AS assiste,
            (SELECT x.numero FROM sinistre x WHERE x.id = s.doublon_probable_de) AS doublon_de
       FROM sinistre s JOIN police p ON p.id = s.police_id JOIN tiers v ON v.id = s.victime_id JOIN declarant d ON d.id = s.declarant_id JOIN tiers td ON td.id = d.tiers_id WHERE s.id = $1`, [sinistreId])).rows[0];
  if (!s) throw nonTrouve('Dossier de sinistre');
  const garanties = (await q.query(`SELECT sg.id, g.code, g.libelle, g.type, sg.taux_incapacite, sg.jours_incapacite, sg.montant_calcule FROM sinistre_garantie sg JOIN garantie g ON g.id = sg.garantie_id WHERE sg.sinistre_id = $1 ORDER BY g.code`, [sinistreId])).rows;
  return { ...s, libelle_type: LIBELLES_TYPE[s.type as TypeSinistre], garanties, pieces: await etatPieces(q, sinistreId) };
}

/** Corbeille des sinistres : dossiers par statut et par délai (gestionnaire). */
export async function corbeilleSinistres(q: Executant, f: { statut?: string; type?: string; gestionnaireId?: string } = {}) {
  const l = (await q.query<{ dossier_complet_le: string | null; statut: string } & Record<string, unknown>>(
    `SELECT s.id, s.numero, s.type, s.statut, s.date_evenement, s.declare_le, s.tardif, s.dossier_complet_le, s.provision_courante, s.doublon_probable_de IS NOT NULL AND s.doublon_decision IS NULL AS doublon,
            (SELECT x.numero FROM sinistre x WHERE x.id = s.doublon_probable_de) AS doublon_de, s.rejet_propose, s.precoce,
            (SELECT count(*)::int FROM piece_exigee pe WHERE pe.type_sinistre = s.type AND pe.supprime_le IS NULL) AS pieces_total,
            (SELECT count(DISTINCT pr.piece_exigee_id)::int FROM piece_recue pr WHERE pr.sinistre_id = s.id AND pr.supprime_le IS NULL AND pr.conforme IS DISTINCT FROM false) AS pieces_recues,
            p.numero AS police, trim(COALESCE(v.prenoms, '') || ' ' || v.nom) AS victime, (SELECT u.identifiant FROM utilisateur u WHERE u.id = s.gestionnaire_id) AS gestionnaire
       FROM sinistre s JOIN police p ON p.id = s.police_id JOIN tiers v ON v.id = s.victime_id
      WHERE ($1::text IS NULL OR s.statut = $1) AND ($2::uuid IS NULL OR s.gestionnaire_id = $2) AND ($3::text IS NULL OR s.type = $3) AND s.supprime_le IS NULL ORDER BY s.declare_le DESC LIMIT 300`, [f.statut ?? null, f.gestionnaireId ?? null, f.type ?? null])).rows;
  // SIN-RG-024 : délai de décision en jours ouvrables depuis le dossier complet
  const cible = await entier(q, 'SIN_DELAI_DECISION_JOURS');
  return Promise.all(l.map(async x => ({ ...x, jours_decision: x.dossier_complet_le && ['DECLARE', 'INCOMPLET', 'EN_INSTRUCTION', 'EN_DECISION'].includes(x.statut) ? await joursOuvrables(q, new Date(x.dossier_complet_le).toISOString().slice(0, 10), aujourdhui()) : null, delai_cible: cible })));
}

/** Suivi de ses dossiers par le déclarant (espace). */
export async function dossiersDuDeclarant(q: Executant, tiersId: string) {
  const l = (await q.query<{ id: string }>(`SELECT s.id FROM sinistre s JOIN declarant d ON d.id = s.declarant_id WHERE d.tiers_id = $1 ORDER BY s.declare_le DESC LIMIT 50`, [tiersId])).rows;
  return Promise.all(l.map(async x => {
    const f = await ficheSinistre(q, x.id);
    return { id: f.id, numero: f.numero, type: f.libelle_type, statut: f.statut, victime: f.victime, police: f.police, date_evenement: f.date_evenement, pieces: f.pieces };
  }));
}
