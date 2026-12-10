/**
 * Protection des données personnelles (CDC § 12 ; CONF-RG-006 à 008 ; CA-CONF-04 ; loi L/2016/037/AN ; DD 11.6 à 11.9).
 *
 * - Consentements (CONF-RG-006) : données personnelles et données de santé, recueillis à l'acceptation du récapitulatif
 *   (preuve d'acceptation), historisés ; un retrait est daté.
 * - Demandes d'exercice de droits : accès, rectification, opposition, limitation, effacement ; chacune ouvre une
 *   réclamation (objet DONNEES_PERSONNELLES) avec le délai CONF_DEMANDE_DROIT_JOURS, et reçoit une réponse motivée
 *   (document archivé, réponse à la réclamation).
 * - Effacement (CA-CONF-04) : refusé tant qu'un contrat ou un sinistre est en cours ; sinon les données non nécessaires
 *   sont effacées (coordonnées, photo, groupe sanguin, coordonnées de paiement, consentements) ; si des pièces
 *   comptables ou des dossiers ont moins de dix ans (CONSERVATION_PIECES_ANS), l'identité nécessaire est archivée
 *   chiffrée et isolée jusqu'à l'échéance (archive_isolee), la fiche est retirée des recherches et son traitement
 *   limité ; sans obligation de conservation, la fiche est anonymisée.
 * - Registre des traitements et violations de données (CONF-RG-008) ; tout transfert hors de Guinée est validé par écrit
 *   par la Conformité.
 * - Conservation et purge (CONF-RG-007) : traitement mensuel (dossiers non aboutis, prospects non convertis, archives
 *   isolées arrivées à échéance).
 */
import type { Executant } from '../../db/pool.js';
import type { Acteur } from '../../noyau/acteur.js';
import { exiger, nonTrouve } from '../../noyau/erreurs.js';
import { ajouterAnnees, aujourdhui, dateValide } from '../../noyau/dates.js';
import { journaliser } from '../../moteurs/audit.js';
import { entier } from '../../moteurs/parametres.js';
import { genererDocument } from '../../moteurs/documents.js';
import { ajouterJoursOuvrables } from '../referentiels/calendrier.js';
import { affecterReclamation, enregistrerReclamation, repondreReclamation } from '../reclamations/service.js';
import { chiffreur } from '../sante/carnet.js';

export const DROITS = ['ACCES', 'RECTIFICATION', 'OPPOSITION', 'LIMITATION', 'EFFACEMENT'] as const;
export type Droit = typeof DROITS[number];
const LIBELLES: Record<Droit, string> = { ACCES: 'd\'accès', RECTIFICATION: 'de rectification', OPPOSITION: 'd\'opposition', LIMITATION: 'de limitation', EFFACEMENT: 'd\'effacement' };
const fr = (d: string) => d.split('-').reverse().join('/');

// ---------------------------------------------------------------- consentements (CONF-RG-006)

export async function recueillirConsentements(q: Executant, acteur: Acteur, tiersId: string, preuveId: string) {
  for (const type of ['DONNEES_PERSONNELLES', 'DONNEES_SANTE']) {
    const r = await q.query(
      `INSERT INTO consentement_donnees (tiers_id, type, preuve_id, donne_le) VALUES ($1,$2,$3,now())
       ON CONFLICT (tiers_id, type) WHERE retire_le IS NULL AND supprime_le IS NULL DO NOTHING RETURNING id`, [tiersId, type, preuveId]);
    if (r.rowCount) await journaliser(q, { ...acteur.trace(), action: 'CREATION', objetType: 'consentement_donnees', objetId: (r.rows[0] as { id: string }).id, apres: { tiersId, type } });
  }
}

export async function retirerConsentement(q: Executant, acteur: Acteur, tiersId: string, type: 'DONNEES_PERSONNELLES' | 'DONNEES_SANTE') {
  const r = await q.query<{ id: string }>(`UPDATE consentement_donnees SET retire_le = now() WHERE tiers_id = $1 AND type = $2 AND retire_le IS NULL AND supprime_le IS NULL RETURNING id`, [tiersId, type]);
  exiger(r.rowCount, 'AUCUN_CONSENTEMENT', 'Aucun consentement actif de ce type');
  await journaliser(q, { ...acteur.trace(), action: 'MODIFICATION', objetType: 'consentement_donnees', objetId: r.rows[0]!.id, apres: { retire: true } });
}

export async function consentementsDe(q: Executant, tiersId: string) {
  return (await q.query(`SELECT id, type, donne_le, retire_le FROM consentement_donnees WHERE tiers_id = $1 AND supprime_le IS NULL ORDER BY donne_le DESC`, [tiersId])).rows;
}

// ---------------------------------------------------------------- demandes d'exercice de droits

export async function enregistrerDemandeDroit(q: Executant, acteur: Acteur, d: { tiersId: string; droit: Droit; precisions?: string; canal?: 'APPLICATION' | 'COURRIER' | 'SMS' | 'COURRIEL' }) {
  exiger(DROITS.includes(d.droit), 'DROIT_INVALIDE', 'Droit inconnu');
  const t = (await q.query<{ efface_le: string | null }>('SELECT efface_le FROM tiers WHERE id = $1 AND supprime_le IS NULL', [d.tiersId])).rows[0];
  if (!t) throw nonTrouve('Personne');
  exiger(!t.efface_le, 'DEJA_EFFACE', 'Les données de cette personne ont déjà été effacées');
  const id = crypto.randomUUID();
  const rec = await enregistrerReclamation(q, acteur, {
    tiersId: d.tiersId, canal: d.canal ?? 'APPLICATION', objet: 'DONNEES_PERSONNELLES', objetType: 'demande_droit', objetId: id,
    description: `Exercice du droit ${LIBELLES[d.droit]} sur les données personnelles${d.precisions?.trim() ? ` : ${d.precisions.trim()}` : ''}`,
  });
  // Délai propre aux demandes de droits (paramètre de la Conformité)
  const echeance = await ajouterJoursOuvrables(q, aujourdhui(), await entier(q, 'CONF_DEMANDE_DROIT_JOURS'));
  await q.query('UPDATE reclamation SET echeance = $2 WHERE id = $1', [rec.id, echeance]);
  await q.query(`INSERT INTO demande_droit (id, tiers_id, droit, reclamation_id, precisions, statut) VALUES ($1,$2,$3,$4,$5,'RECUE')`, [id, d.tiersId, d.droit, rec.id, d.precisions?.trim() || null]);
  await journaliser(q, { ...acteur.trace(), action: 'CREATION', objetType: 'demande_droit', objetId: id, apres: { droit: d.droit, reclamation: rec.numero } });
  return { id, reclamation: rec.numero, echeance };
}

interface Demande { id: string; tiers_id: string; droit: Droit; reclamation_id: string; statut: string; cree_le: Date; numero: string; personne: string; precisions: string | null }

async function chargerDemande(q: Executant, id: string): Promise<Demande> {
  const d = (await q.query<Demande>(
    `SELECT dd.id, dd.tiers_id, dd.droit, dd.reclamation_id, dd.statut, dd.cree_le, dd.precisions, r.numero, trim(t.nom || ' ' || COALESCE(t.prenoms, '')) AS personne
       FROM demande_droit dd JOIN reclamation r ON r.id = dd.reclamation_id JOIN tiers t ON t.id = dd.tiers_id WHERE dd.id = $1 AND dd.supprime_le IS NULL FOR UPDATE OF dd`, [id])).rows[0];
  if (!d) throw nonTrouve('Demande');
  exiger(d.statut === 'RECUE', 'DEJA_TRAITEE', 'Demande déjà traitée', 409);
  return d;
}

/** Obligations qui s'opposent à l'effacement : contrats et sinistres en cours ; date de fin de conservation des pièces. */
export async function obligationsConservation(q: Executant, tiersId: string) {
  const r = (await q.query<{ contrats: number; sinistres: number; derniere: string | null }>(
    `SELECT (SELECT count(*)::int FROM police p WHERE p.statut IN ('ACTIVE', 'SUSPENDUE', 'PROPOSITION')
              AND (p.souscripteur_id = $1 OR EXISTS (SELECT 1 FROM police_assure pa WHERE pa.police_id = p.id AND pa.tiers_id = $1))) AS contrats,
            (SELECT count(*)::int FROM sinistre s WHERE s.victime_id = $1 AND s.statut NOT IN ('CLOS', 'REJETE')) AS sinistres,
            GREATEST(
              (SELECT max(e.date_comptable) FROM ligne_ecriture l JOIN ecriture e ON e.id = l.ecriture_id JOIN compte_auxiliaire a ON a.id = l.compte_auxiliaire_id WHERE a.tiers_id = $1),
              (SELECT max(qt.periode_fin) FROM quittance qt JOIN police p ON p.id = qt.police_id
                WHERE p.souscripteur_id = $1 OR EXISTS (SELECT 1 FROM police_assure pa WHERE pa.police_id = p.id AND pa.tiers_id = $1)),
              (SELECT max(s.date_evenement) FROM sinistre s WHERE s.victime_id = $1))::text AS derniere`, [tiersId])).rows[0]!;
  const ans = await entier(q, 'CONSERVATION_PIECES_ANS');
  const jusquAu = r.derniere ? ajouterAnnees(r.derniere, ans) : null;
  return { contrats: r.contrats, sinistres: r.sinistres, derniere: r.derniere, conserverJusquAu: jusquAu && jusquAu > aujourdhui() ? jusquAu : null, ans };
}

/** Anonymisation complète de la fiche (aucune obligation de conservation, ou archive arrivée à échéance). */
async function anonymiser(q: Executant, tiersId: string) {
  await q.query(
    `UPDATE tiers SET nom = 'DONNÉES EFFACÉES', prenoms = code_tiers, date_naissance = NULL, sexe = NULL, type_piece = NULL, numero_piece = NULL, telephone = NULL,
                      telephone_verifie = false, courriel = NULL, adresse = NULL, rccm = NULL, nif = NULL, groupe_sanguin = NULL, accord_impression_groupe = NULL,
                      photo_document_id = NULL, pep = NULL, statut = 'ARCHIVE', traitement_limite = true, efface_le = COALESCE(efface_le, now()) WHERE id = $1`, [tiersId]);
}

/** Effacement : données non nécessaires effacées ; données soumises à conservation légale archivées et isolées (CA-CONF-04). */
async function effacer(q: Executant, acteur: Acteur, d: Demande) {
  const o = await obligationsConservation(q, d.tiers_id);
  if (o.contrats || o.sinistres) {
    return {
      statut: 'REFUSEE' as const,
      reponse: `Votre demande d'effacement ne peut être satisfaite à ce jour : ${[o.contrats ? `${o.contrats} contrat(s) en cours` : '', o.sinistres ? `${o.sinistres} sinistre(s) en cours de règlement` : ''].filter(Boolean).join(' et ')} nécessite(nt) le traitement de vos données. Vous pourrez renouveler votre demande à leur terme.`,
      effacees: [], conservees: 'Toutes les données nécessaires à l\'exécution des contrats et au règlement des sinistres en cours.', purge: '—',
    };
  }
  const t = (await q.query<Record<string, unknown>>('SELECT code_tiers, nom, prenoms, date_naissance::text, sexe, type_piece, numero_piece, rccm, nif FROM tiers WHERE id = $1', [d.tiers_id])).rows[0]!;
  const effacees = ['Téléphone, courriel et adresse', 'Photographie, groupe sanguin', 'Coordonnées de paiement', 'Consentements (retirés)'];
  // Données non nécessaires : coordonnées de contact, photo, santé déclarative, coordonnées de paiement, consentements
  await q.query(`UPDATE tiers SET telephone = NULL, telephone_verifie = false, courriel = NULL, adresse = NULL, groupe_sanguin = NULL, accord_impression_groupe = NULL, photo_document_id = NULL WHERE id = $1`, [d.tiers_id]);
  await q.query(`UPDATE coordonnee_paiement SET supprime_le = now() WHERE tiers_id = $1 AND supprime_le IS NULL`, [d.tiers_id]);
  await q.query(`UPDATE consentement_donnees SET retire_le = now() WHERE tiers_id = $1 AND retire_le IS NULL`, [d.tiers_id]);
  if (!o.conserverJusquAu) {
    await anonymiser(q, d.tiers_id);
    return { statut: 'TRAITEE' as const, reponse: 'Vos données personnelles ont été effacées : aucune obligation légale n\'impose leur conservation.', effacees: [...effacees, 'Identité (nom, date de naissance, pièce d\'identité)'], conservees: 'Aucune.', purge: '—', motif: null };
  }
  // Identité nécessaire aux pièces comptables et aux dossiers : archivée chiffrée et isolée jusqu'à l'échéance légale
  const archiveId = crypto.randomUUID();
  const motif = `Pièces comptables et dossiers de moins de ${o.ans} ans (dernière pièce du ${fr(o.derniere!)}) : conservation jusqu'au ${fr(o.conserverJusquAu)}`;
  const contenu = await chiffreur().chiffrer(q, 'conformite', JSON.stringify(t), { table: 'archive_isolee', colonne: 'contenu', id: archiveId });
  await q.query(`INSERT INTO archive_isolee (id, tiers_id, demande_droit_id, categorie, motif, contenu, conserver_jusqu_au) VALUES ($1,$2,$3,'IDENTITE',$4,$5,$6)`,
    [archiveId, d.tiers_id, d.id, motif.slice(0, 300), contenu.toString('base64'), o.conserverJusquAu]);
  // La fiche ne garde que le nom porté par les pièces ; elle sort des recherches et des traitements
  await q.query(`UPDATE tiers SET date_naissance = NULL, sexe = NULL, type_piece = NULL, numero_piece = NULL, pep = NULL, statut = 'ARCHIVE', traitement_limite = true, efface_le = now() WHERE id = $1`, [d.tiers_id]);
  return {
    statut: 'TRAITEE' as const, motif,
    reponse: `Les données qui ne sont plus nécessaires ont été effacées. Les données que la loi nous impose de conserver (pièces comptables et dossiers de moins de ${o.ans} ans) ont été archivées séparément et ne sont plus utilisées.`,
    effacees: [...effacees, 'Date de naissance, sexe et pièce d\'identité retirés de la fiche (archivés)'],
    conservees: `Nom et identité figurant sur les pièces comptables et les dossiers (${motif}).`, purge: fr(o.conserverJusquAu),
  };
}

/** Traitement par la Conformité ; réponse motivée au client (document et réponse à la réclamation). */
export async function traiterDemandeDroit(q: Executant, acteur: Acteur, id: string, d: { reponse?: string; refus?: boolean } = {}) {
  const dem = await chargerDemande(q, id);
  let r: { statut: 'TRAITEE' | 'REFUSEE'; reponse: string; effacees: string[]; conservees: string; purge: string; motif?: string | null };
  if (dem.droit === 'EFFACEMENT') r = await effacer(q, acteur, dem);
  else {
    exiger(d.reponse?.trim(), 'REPONSE_REQUISE', 'Réponse motivée obligatoire');
    if (!d.refus && (dem.droit === 'OPPOSITION' || dem.droit === 'LIMITATION')) await q.query('UPDATE tiers SET traitement_limite = true WHERE id = $1', [dem.tiers_id]);
    const consents = dem.droit === 'ACCES' ? (await consentementsDe(q, dem.tiers_id)).map(c => `Consentement ${c.type === 'DONNEES_SANTE' ? 'données de santé' : 'données personnelles'} du ${new Date(c.donne_le).toLocaleDateString('fr-FR')}${c.retire_le ? ' (retiré)' : ''}`) : [];
    r = { statut: d.refus ? 'REFUSEE' : 'TRAITEE', reponse: d.reponse!.trim(), effacees: dem.droit === 'ACCES' ? consents : [], conservees: 'Sans objet.', purge: '—' };
  }
  const doc = await genererDocument(q, acteur, {
    modeleCode: 'REPONSE_DEMANDE_DROIT', typeDocument: 'REPONSE_DEMANDE_DROIT', objet: { type: 'demande_droit', id },
    variables: { numero: dem.numero, personne: dem.personne, recue_le: dem.cree_le.toLocaleDateString('fr-FR'), droit: LIBELLES[dem.droit], reponse: r.reponse,
      effacees: r.effacees.length ? r.effacees.map(libelle => ({ libelle })) : [{ libelle: 'Aucune' }], conservees: r.conservees, purge: r.purge },
  });
  await q.query(`UPDATE demande_droit SET statut = $2, reponse = $3, donnees_conservees_motif = $4, traite_le = now(), traite_par = $5, reponse_document_id = $6 WHERE id = $1`,
    [id, r.statut, r.reponse, r.motif ?? null, acteur.utilisateurId, doc.id]);
  const rec = (await q.query<{ gestionnaire_id: string | null; statut: string }>('SELECT gestionnaire_id, statut FROM reclamation WHERE id = $1', [dem.reclamation_id])).rows[0]!;
  if (rec.gestionnaire_id !== acteur.utilisateurId) await affecterReclamation(q, acteur, dem.reclamation_id, acteur.utilisateurId!);
  await repondreReclamation(q, acteur, dem.reclamation_id, r.reponse);
  await journaliser(q, { ...acteur.trace(), action: 'VALIDATION', objetType: 'demande_droit', objetId: id, apres: { statut: r.statut, droit: dem.droit, documentId: doc.id } });
  return { statut: r.statut, reponse: r.reponse, documentId: doc.id, conserverJusquAu: r.purge };
}

export async function listerDemandesDroits(q: Executant, f: { statut?: string; tiersId?: string } = {}) {
  return (await q.query(
    `SELECT dd.id, dd.droit, dd.statut, dd.precisions, dd.reponse, dd.donnees_conservees_motif, dd.cree_le, dd.traite_le, dd.reponse_document_id,
            r.numero AS reclamation, r.echeance, t.id AS tiers_id, t.code_tiers, trim(t.nom || ' ' || COALESCE(t.prenoms, '')) AS personne
       FROM demande_droit dd JOIN reclamation r ON r.id = dd.reclamation_id JOIN tiers t ON t.id = dd.tiers_id
      WHERE dd.supprime_le IS NULL AND ($1::text IS NULL OR dd.statut = $1) AND ($2::uuid IS NULL OR dd.tiers_id = $2)
      ORDER BY (dd.statut <> 'RECUE'), r.echeance, dd.cree_le DESC LIMIT 300`, [f.statut ?? null, f.tiersId ?? null])).rows;
}

// ---------------------------------------------------------------- registre des traitements et violations (CONF-RG-008)

export interface Traitement { traitement: string; finalite: string; categoriesDonnees: string; destinataires: string; transfertHorsGuinee: boolean; dureeConservation: string }

export async function enregistrerTraitement(q: Executant, acteur: Acteur, d: Traitement & { id?: string }) {
  for (const k of ['traitement', 'finalite', 'categoriesDonnees', 'destinataires', 'dureeConservation'] as const) exiger(String(d[k] ?? '').trim(), 'CHAMPS_REQUIS', 'Tous les champs du registre sont obligatoires');
  const v = [d.traitement.trim(), d.finalite.trim(), d.categoriesDonnees.trim(), d.destinataires.trim(), !!d.transfertHorsGuinee, d.dureeConservation.trim()];
  let id = d.id;
  if (id) {
    // Toute modification d'un transfert hors de Guinée en annule la validation
    const r = await q.query(`UPDATE registre_traitement SET traitement = $2, finalite = $3, categories_donnees = $4, destinataires = $5, transfert_hors_guinee = $6, duree_conservation = $7,
                              transfert_valide_par = NULL WHERE id = $1 AND supprime_le IS NULL`, [id, ...v]);
    if (!r.rowCount) throw nonTrouve('Traitement');
  } else {
    id = (await q.query<{ id: string }>(`INSERT INTO registre_traitement (traitement, finalite, categories_donnees, destinataires, transfert_hors_guinee, duree_conservation) VALUES ($1,$2,$3,$4,$5,$6) RETURNING id`, v)).rows[0]!.id;
  }
  await journaliser(q, { ...acteur.trace(), action: d.id ? 'MODIFICATION' : 'CREATION', objetType: 'registre_traitement', objetId: id, apres: d });
  return { id };
}

/** Validation écrite d'un transfert hors de Guinée par la Conformité (avant la mise en production du lot concerné). */
export async function validerTransfert(q: Executant, acteur: Acteur, id: string) {
  const r = await q.query(`UPDATE registre_traitement SET transfert_valide_par = $2 WHERE id = $1 AND transfert_hors_guinee AND transfert_valide_par IS NULL AND supprime_le IS NULL`, [id, acteur.utilisateurId]);
  exiger(r.rowCount, 'SANS_OBJET', 'Aucun transfert hors de Guinée à valider pour ce traitement', 409);
  await journaliser(q, { ...acteur.trace(), action: 'VALIDATION', objetType: 'registre_traitement', objetId: id, apres: { transfertValide: true } });
}

export async function registreTraitements(q: Executant) {
  return (await q.query(
    `SELECT r.id, r.traitement, r.finalite, r.categories_donnees, r.destinataires, r.transfert_hors_guinee, r.duree_conservation, r.modifie_le, u.identifiant AS transfert_valide_par
       FROM registre_traitement r LEFT JOIN utilisateur u ON u.id = r.transfert_valide_par WHERE r.supprime_le IS NULL ORDER BY r.traitement`)).rows;
}

export async function declarerViolation(q: Executant, acteur: Acteur, d: { detecteeLe: string; description: string; personnesConcernees?: number; mesures?: string }) {
  exiger(d.description?.trim(), 'DESCRIPTION_REQUISE', 'Description obligatoire');
  exiger(!Number.isNaN(Date.parse(d.detecteeLe)), 'DATE_INVALIDE', 'Date de détection invalide');
  const id = (await q.query<{ id: string }>(`INSERT INTO violation_donnees (detectee_le, description, personnes_concernees, mesures) VALUES ($1,$2,$3,$4) RETURNING id`,
    [d.detecteeLe, d.description.trim(), d.personnesConcernees ?? null, d.mesures?.trim() || null])).rows[0]!.id;
  await journaliser(q, { ...acteur.trace(), action: 'CREATION', objetType: 'violation_donnees', objetId: id, apres: d });
  return { id };
}

export async function notifierViolation(q: Executant, acteur: Acteur, id: string, d: { notifieeLe: string; mesures?: string }) {
  exiger(dateValide(d.notifieeLe.slice(0, 10)), 'DATE_INVALIDE', 'Date de notification invalide');
  const r = await q.query(`UPDATE violation_donnees SET notifiee_le = $2, mesures = COALESCE($3, mesures) WHERE id = $1 AND notifiee_le IS NULL AND supprime_le IS NULL`, [id, d.notifieeLe, d.mesures?.trim() || null]);
  exiger(r.rowCount, 'DEJA_NOTIFIEE', 'Violation introuvable ou déjà notifiée', 409);
  await journaliser(q, { ...acteur.trace(), action: 'MODIFICATION', objetType: 'violation_donnees', objetId: id, apres: d });
}

export async function listerViolations(q: Executant) {
  return (await q.query(`SELECT id, detectee_le, description, personnes_concernees, notifiee_le, mesures, cree_le FROM violation_donnees WHERE supprime_le IS NULL ORDER BY detectee_le DESC`)).rows;
}

// ---------------------------------------------------------------- conservation et purge (CONF-RG-007)

export async function purgerDonnees(q: Executant, acteur: Acteur, date = aujourdhui()) {
  const dossiers = await entier(q, 'CONF_CONSERVATION_DOSSIERS_ANS');
  const prospects = await entier(q, 'CONF_CONSERVATION_PROSPECTS_ANS');
  // Dossiers de souscription non aboutis : contenu (personnes, pièces, déclarations) purgé
  const d = (await q.query(
    `UPDATE dossier_souscription SET donnees = jsonb_build_object('dateEffet', donnees->'dateEffet', 'assures', '[]'::jsonb, 'pieces', '[]'::jsonb, 'consentementsDeces', '[]'::jsonb), purge_le = now()
      WHERE statut IN ('REJETE', 'EXPIRE') AND purge_le IS NULL AND COALESCE(modifie_le, cree_le) < ($1::date - make_interval(years => $2))`, [date, dossiers])).rowCount ?? 0;
  // Prospects non convertis, sans aucun contrat, sinistre ni écriture : fiche anonymisée
  const p = (await q.query<{ tiers_id: string }>(
    `SELECT DISTINCT pr.tiers_id FROM prospect pr JOIN tiers t ON t.id = pr.tiers_id
      WHERE pr.statut <> 'CONVERTI' AND t.efface_le IS NULL AND COALESCE(pr.modifie_le, pr.cree_le) < ($1::date - make_interval(years => $2))
        AND NOT EXISTS (SELECT 1 FROM prospect x WHERE x.tiers_id = pr.tiers_id AND (x.statut = 'CONVERTI' OR COALESCE(x.modifie_le, x.cree_le) >= ($1::date - make_interval(years => $2))))
        AND NOT EXISTS (SELECT 1 FROM police WHERE souscripteur_id = pr.tiers_id) AND NOT EXISTS (SELECT 1 FROM police_assure WHERE tiers_id = pr.tiers_id)
        AND NOT EXISTS (SELECT 1 FROM tiers_role WHERE tiers_id = pr.tiers_id AND role::text <> 'PROSPECT')
        AND NOT EXISTS (SELECT 1 FROM compte_auxiliaire WHERE tiers_id = pr.tiers_id)`, [date, prospects])).rows;
  for (const x of p) await anonymiser(q, x.tiers_id);
  // Archives isolées arrivées à échéance : contenu purgé, fiche anonymisée
  const a = (await q.query<{ id: string; tiers_id: string }>(`UPDATE archive_isolee SET contenu = NULL, purge_le = now() WHERE purge_le IS NULL AND conserver_jusqu_au <= $1 RETURNING id, tiers_id`, [date])).rows;
  for (const x of a) await anonymiser(q, x.tiers_id);
  const bilan = { dossiers: d, prospects: p.length, archives: a.length };
  await journaliser(q, { ...acteur.trace(), action: 'SUPPRESSION', objetType: 'purge_donnees', apres: { date, ...bilan } });
  return bilan;
}

export async function archivesIsolees(q: Executant) {
  return (await q.query(
    `SELECT a.id, a.categorie, a.motif, a.conserver_jusqu_au, a.purge_le, a.cree_le, t.code_tiers FROM archive_isolee a JOIN tiers t ON t.id = a.tiers_id
      WHERE a.supprime_le IS NULL ORDER BY a.conserver_jusqu_au`)).rows;
}

