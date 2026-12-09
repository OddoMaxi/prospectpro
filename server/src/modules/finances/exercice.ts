/**
 * Clôture annuelle et à-nouveaux ; sinistres survenus non déclarés (CDC § 11.18 ; FIN-RG-062, 064, 066 ; CA-FIN-06, 21, 34).
 *
 * - Clôture définitive : toutes les périodes clôturées, aucun brouillard ; demandée par le comptable, validée par la DAF.
 *   À la validation, l'exercice est verrouillé, l'exercice suivant ouvert s'il ne l'est pas, et les à-nouveaux générés
 *   au premier jour de l'exercice suivant (journal AN) : bilan d'ouverture égal au bilan de clôture.
 * - Report selon l'option de chaque compte : AUCUN (comptes de gestion), SOLDE, DETAIL (comptes de tiers : une ligne par
 *   écriture non lettrée à la clôture, par auxiliaire). Le résultat est porté au compte de résultat en instance
 *   d'affectation (paramètre FIN_COMPTE_RESULTAT_INSTANCE).
 * - Sinistres survenus non déclarés : forfait (taux des primes acquises ou des sinistres de l'exercice) tant que
 *   l'historique compte moins de 3 exercices clôturés ; ensuite, montant de l'actuaire validé par le chef comptable,
 *   à partir des triangles de développement fournis par le système.
 */
import type { Executant } from '../../db/pool.js';
import type { Acteur } from '../../noyau/acteur.js';
import { ErreurMetier, exiger, nonTrouve } from '../../noyau/erreurs.js';
import { ajouterJours } from '../../noyau/dates.js';
import { journaliser } from '../../moteurs/audit.js';
import { publier } from '../../moteurs/evenements.js';
import { enregistrerOperation, soumettre } from '../../moteurs/validation.js';
import { archiverFichier, genererDocument } from '../../moteurs/documents.js';
import { fichierEcritures } from '../comptabilite/editions.js';
import { entier, valeurParametre } from '../../moteurs/parametres.js';
import { normaliserNumero } from '../comptabilite/plan.js';
import { creerExercice } from '../comptabilite/exercices.js';
import { numeroPiece } from '../comptabilite/moteur.js';

export const OPERATION_CLOTURE_EXERCICE = 'CLOTURE_EXERCICE';
export const OPERATION_IBNR = 'IBNR_ACTUAIRE';
const gnf = (n: number) => `${n.toLocaleString('fr-FR').replace(/\s/g, ' ')} GNF`;
const fr = (d: string) => d.slice(0, 10).split('-').reverse().join('/');
const jours = (a: string, b: string) => Math.round((Date.parse(`${b}T00:00:00Z`) - Date.parse(`${a}T00:00:00Z`)) / 86_400_000) + 1;

interface Exercice { id: string; code: string; date_debut: string; date_fin: string; statut: string; demande_cloture_id: string | null }

async function exercice(q: Executant, code: string, verrou = false): Promise<Exercice> {
  const e = (await q.query<Exercice>(
    `SELECT id, code, date_debut::text, date_fin::text, statut, demande_cloture_id FROM exercice WHERE code = $1 AND supprime_le IS NULL${verrou ? ' FOR UPDATE' : ''}`, [code])).rows[0];
  if (!e) throw nonTrouve(`Exercice ${code}`);
  return e;
}

// ---------------------------------------------------------------- contrôles et aperçu

/** Contrôles préalables à la clôture définitive (bloquants) et aperçu du résultat. */
export async function controlesCloture(q: Executant, code: string) {
  const e = await exercice(q, code);
  const bloquants: string[] = [];
  if (e.statut !== 'OUVERT') bloquants.push('Exercice déjà clôturé');
  const ouvertes = (await q.query<{ mois: string }>(`SELECT mois FROM periode WHERE exercice_id = $1 AND statut <> 'CLOTUREE' AND supprime_le IS NULL ORDER BY mois`, [e.id])).rows;
  if (ouvertes.length) bloquants.push(`Périodes non clôturées : ${ouvertes.map(p => p.mois).join(', ')}`);
  const brouillards = (await q.query<{ n: number }>(
    `SELECT count(*)::int AS n FROM ecriture WHERE statut = 'BROUILLARD' AND supprime_le IS NULL AND date_comptable BETWEEN $1 AND $2`, [e.date_debut, e.date_fin])).rows[0]!.n;
  if (brouillards) bloquants.push(`${brouillards} écriture(s) au brouillard sur l'exercice`);
  const anterieur = (await q.query<{ code: string }>(`SELECT code FROM exercice WHERE statut = 'OUVERT' AND supprime_le IS NULL AND date_fin < $1 ORDER BY date_debut LIMIT 1`, [e.date_debut])).rows[0];
  if (anterieur) bloquants.push(`L'exercice ${anterieur.code} doit être clôturé d'abord`);
  const resultat = await resultatExercice(q, e);
  return { exercice: e.code, dateDebut: e.date_debut, dateFin: e.date_fin, statut: e.statut, bloquants, resultat, enValidation: !!e.demande_cloture_id && e.statut === 'OUVERT' };
}

/** Résultat de l'exercice : produits (classe 7) moins charges (classe 6), écritures validées. */
async function resultatExercice(q: Executant, e: Exercice): Promise<number> {
  return Number((await q.query<{ r: string }>(
    `SELECT COALESCE(sum(l.credit - l.debit), 0)::bigint AS r FROM ligne_ecriture l JOIN ecriture e ON e.id = l.ecriture_id JOIN compte c ON c.id = l.compte_id
      WHERE e.statut = 'VALIDEE' AND e.supprime_le IS NULL AND e.date_comptable BETWEEN $1 AND $2 AND c.classe IN ('6', '7')`, [e.date_debut, e.date_fin])).rows[0]!.r);
}

// ---------------------------------------------------------------- demande et validation

/** Clôture définitive demandée par le comptable ; validée par la DAF (FIN-RG-064). */
export async function demanderClotureExercice(q: Executant, acteur: Acteur, code: string) {
  const c = await controlesCloture(q, code);
  exiger(!c.enValidation, 'DEJA_DEMANDEE', 'Clôture déjà soumise à validation', 409);
  if (c.bloquants.length) throw new ErreurMetier('CLOTURE_BLOQUEE', `Clôture impossible : ${c.bloquants.join(' ; ')}`, 422, { bloquants: c.bloquants });
  const e = await exercice(q, code, true);
  const d = await soumettre(q, acteur, { typeOperation: OPERATION_CLOTURE_EXERCICE, objetType: 'exercice', objetId: e.id, donnees: { exercice: code, resultat: c.resultat } });
  await q.query('UPDATE exercice SET demande_cloture_id = $2 WHERE id = $1', [e.id, d.id]);
  await journaliser(q, { ...acteur.trace(), action: 'MODIFICATION', objetType: 'exercice', objetId: e.id, apres: { clotureDemandee: true, resultat: c.resultat } });
  return { demandeId: d.id, resultat: c.resultat };
}

interface LigneAN { compteId: string; auxiliaireId: string | null; libelle: string; solde: number; echeance: string | null }

/** Lignes d'à-nouveaux : soldes des comptes de bilan selon leur option de report (FIN-RG-066). */
async function lignesANouveaux(q: Executant, e: Exercice): Promise<{ lignes: LigneAN[]; comptes: { numero: string; libelle: string; option: string; solde: number }[] }> {
  const soldes = (await q.query<{ compte_id: string; numero: string; libelle: string; option: string; auxiliaire_id: string | null; solde: string }>(
    `SELECT c.id AS compte_id, c.numero, c.libelle, c.report_a_nouveau AS option, l.compte_auxiliaire_id AS auxiliaire_id, sum(l.debit - l.credit)::bigint AS solde
       FROM ligne_ecriture l JOIN ecriture e ON e.id = l.ecriture_id JOIN compte c ON c.id = l.compte_id
      WHERE e.statut = 'VALIDEE' AND e.supprime_le IS NULL AND e.date_comptable BETWEEN $1 AND $2 AND c.classe NOT IN ('6', '7')
      GROUP BY c.id, c.numero, c.libelle, c.report_a_nouveau, l.compte_auxiliaire_id ORDER BY c.numero`, [e.date_debut, e.date_fin])).rows;
  const lignes: LigneAN[] = [];
  const comptes = new Map<string, { numero: string; libelle: string; option: string; solde: number }>();
  for (const s of soldes) {
    const solde = Number(s.solde);
    const k = comptes.get(s.numero) ?? { numero: s.numero, libelle: s.libelle, option: s.option, solde: 0 };
    k.solde += solde; comptes.set(s.numero, k);
    if (s.option === 'AUCUN') continue;
    if (s.option === 'DETAIL' && s.auxiliaire_id) {
      // Écritures non lettrées à la clôture : sans lettrage, lettrage partiel ou défait, ou lettrées avec une écriture postérieure
      const detail = (await q.query<{ libelle: string; solde: string; echeance: string | null; piece: string; date: string }>(
        `SELECT l.libelle, (l.debit - l.credit)::bigint AS solde, l.echeance::text, e.numero_piece AS piece, e.date_comptable::text AS date
           FROM ligne_ecriture l JOIN ecriture e ON e.id = l.ecriture_id LEFT JOIN lettrage lt ON lt.id = l.lettrage_id
          WHERE l.compte_id = $1 AND l.compte_auxiliaire_id = $2 AND e.statut = 'VALIDEE' AND e.supprime_le IS NULL AND e.date_comptable BETWEEN $3 AND $4
            AND (l.lettrage_id IS NULL OR lt.delettre_le IS NOT NULL OR lt.partiel
                 OR EXISTS (SELECT 1 FROM ligne_ecriture l2 JOIN ecriture e2 ON e2.id = l2.ecriture_id WHERE l2.lettrage_id = l.lettrage_id AND e2.date_comptable > $4))
          ORDER BY e.date_comptable, e.numero_piece`, [s.compte_id, s.auxiliaire_id, e.date_debut, e.date_fin])).rows;
      let reste = solde;
      for (const x of detail) {
        if (!Number(x.solde)) continue;
        lignes.push({ compteId: s.compte_id, auxiliaireId: s.auxiliaire_id, libelle: `AN ${x.piece} du ${fr(x.date)} – ${x.libelle}`.slice(0, 200), solde: Number(x.solde), echeance: x.echeance });
        reste -= Number(x.solde);
      }
      // Écart éventuel (lettrage déséquilibré) : repris en une ligne de solde, pour que le bilan d'ouverture égale celui de clôture
      if (reste) lignes.push({ compteId: s.compte_id, auxiliaireId: s.auxiliaire_id, libelle: `AN solde ${s.numero}`, solde: reste, echeance: null });
      continue;
    }
    if (solde) lignes.push({ compteId: s.compte_id, auxiliaireId: s.auxiliaire_id, libelle: `À-nouveau ${s.numero} ${s.libelle}`.slice(0, 200), solde, echeance: null });
  }
  return { lignes, comptes: [...comptes.values()].filter(c => c.solde !== 0) };
}

/** Exercice suivant : ouvert au besoin (deux exercices ouverts au plus, FIN-RG-071). */
async function exerciceSuivant(q: Executant, acteur: Acteur, e: Exercice): Promise<Exercice> {
  const debut = ajouterJours(e.date_fin, 1);
  const s = (await q.query<Exercice>(`SELECT id, code, date_debut::text, date_fin::text, statut, demande_cloture_id FROM exercice WHERE date_debut = $1 AND supprime_le IS NULL`, [debut])).rows[0];
  if (s) { exiger(s.statut === 'OUVERT', 'EXERCICE_SUIVANT_CLOS', 'Exercice suivant déjà clôturé'); return s; }
  const an = debut.slice(0, 4);
  await creerExercice(q, acteur, { code: an, dateDebut: debut, dateFin: `${an}-12-31` });
  return exercice(q, an);
}

async function cloturerDefinitivement(q: Executant, acteur: Acteur, exerciceId: string, valideur: string | null) {
  const e = (await q.query<Exercice>(`SELECT id, code, date_debut::text, date_fin::text, statut, demande_cloture_id FROM exercice WHERE id = $1 FOR UPDATE`, [exerciceId])).rows[0];
  if (!e) throw nonTrouve('Exercice');
  const c = await controlesCloture(q, e.code);
  if (c.bloquants.length) throw new ErreurMetier('CLOTURE_BLOQUEE', `Clôture impossible : ${c.bloquants.join(' ; ')}`, 422, { bloquants: c.bloquants });
  const suivant = await exerciceSuivant(q, acteur, e);
  const { lignes, comptes } = await lignesANouveaux(q, e);
  // Le résultat équilibre les à-nouveaux : bénéfice au crédit, perte au débit du compte de résultat en instance d'affectation
  const numeroResultat = normaliserNumero(await valeurParametre(q, 'FIN_COMPTE_RESULTAT_INSTANCE'));
  const cr = (await q.query<{ id: string; libelle: string }>('SELECT id, libelle FROM compte WHERE numero = $1 AND imputable AND supprime_le IS NULL', [numeroResultat])).rows[0];
  exiger(cr, 'COMPTE_RESULTAT_ABSENT', `Compte de résultat en instance d'affectation ${numeroResultat} absent ou non imputable (paramètre FIN_COMPTE_RESULTAT_INSTANCE)`, 422);
  const equilibre = -lignes.reduce((s, l) => s + l.solde, 0);
  if (equilibre) lignes.push({ compteId: cr.id, auxiliaireId: null, libelle: `Résultat de l'exercice ${e.code} en instance d'affectation`, solde: equilibre, echeance: null });

  const etat = await genererDocument(q, acteur, { modeleCode: 'ETAT_CLOTURE_EXERCICE', typeDocument: 'ETAT_CLOTURE', objet: { type: 'exercice', id: e.id }, variables: {
    exercice: e.code, debut: fr(e.date_debut), fin: fr(e.date_fin), suivant: suivant.code, ouverture: fr(suivant.date_debut), resultat: gnf(c.resultat),
    nature: c.resultat >= 0 ? 'Bénéfice' : 'Perte', compte_resultat: numeroResultat,
    comptes: comptes.map(x => ({ numero: x.numero, libelle: x.libelle, report: x.option === 'AUCUN' ? 'Non reporté' : x.option === 'DETAIL' ? 'Détail non lettré' : 'Solde',
      debit: x.solde > 0 ? gnf(x.solde) : '', credit: x.solde < 0 ? gnf(-x.solde) : '' })),
  } });

  let ecritureId: string | null = null, piece: string | null = null;
  if (lignes.length) {
    const j = (await q.query<{ id: string }>(`SELECT id FROM journal WHERE code = 'AN'`)).rows[0];
    exiger(j, 'JOURNAL_ABSENT', 'Journal des à-nouveaux (AN) absent', 500);
    piece = await numeroPiece(q, 'AN', suivant.code);
    ecritureId = (await q.query<{ id: string }>(
      `INSERT INTO ecriture (numero_piece, journal_id, date_comptable, libelle, reference, origine, statut, piece_justificative_id, valide_par, valide_le)
       VALUES ($1,$2,$3,$4,$5,'A_NOUVEAU','VALIDEE',$6,$7, now()) RETURNING id`,
      [piece, j.id, suivant.date_debut, `À-nouveaux de l'exercice ${e.code}`, `AN ${e.code}`, etat.id, valideur])).rows[0]!.id;
    for (const l of lignes) {
      await q.query(`INSERT INTO ligne_ecriture (ecriture_id, compte_id, compte_auxiliaire_id, libelle, debit, credit, echeance) VALUES ($1,$2,$3,$4,$5,$6,$7)`,
        [ecritureId, l.compteId, l.auxiliaireId, l.libelle, Math.max(0, l.solde), Math.max(0, -l.solde), l.echeance]);
    }
  }
  // FIN-RG-133 : fichier des écritures de l'exercice archivé avec son empreinte
  const fec = await fichierEcritures(q, e.code);
  const archive = await archiverFichier(q, acteur, { typeDocument: 'FICHIER_ECRITURES', objet: { type: 'exercice', id: e.id }, contenu: fec.contenu, extension: 'txt' });
  await q.query(`UPDATE exercice SET statut = 'CLOTURE', cloture_le = now(), cloture_par = $2, resultat = $3, ecriture_a_nouveaux_id = $4, etat_cloture_document_id = $5 WHERE id = $1`,
    [e.id, valideur, c.resultat, ecritureId, etat.id]);
  await journaliser(q, { ...acteur.trace(), action: 'VALIDATION', objetType: 'exercice', objetId: e.id, apres: { statut: 'CLOTURE', resultat: c.resultat, aNouveaux: piece, lignes: lignes.length, fichierEcritures: archive.id } });
  await publier(q, acteur, { type: 'CLOTURE_EXERCICE', objet: { type: 'exercice', id: e.id }, charge: { exercice: e.code, resultat: c.resultat }, cleIdempotence: `cloture-exercice:${e.code}` });
  return { exercice: e.code, resultat: c.resultat, aNouveaux: piece, lignes: lignes.length, suivant: suivant.code };
}

enregistrerOperation(OPERATION_CLOTURE_EXERCICE, {
  administrative: false,
  async appliquer(q, demande, acteur) { await cloturerDefinitivement(q, acteur, demande.objet_id, acteur.utilisateurId); },
  async rejeter(q, demande, acteur) {
    await q.query('UPDATE exercice SET demande_cloture_id = NULL WHERE id = $1', [demande.objet_id]);
    await journaliser(q, { ...acteur.trace(), action: 'REJET', objetType: 'exercice', objetId: demande.objet_id });
  },
});

export async function ficheExercice(q: Executant, code: string) {
  const c = await controlesCloture(q, code);
  const e = (await q.query(
    `SELECT e.cloture_le, e.resultat, e.etat_cloture_document_id, x.numero_piece AS a_nouveaux, u.identifiant AS cloture_par,
            (SELECT d.id FROM document d WHERE d.objet_type = 'exercice' AND d.objet_id = e.id AND d.type_document = 'FICHIER_ECRITURES' AND d.supprime_le IS NULL LIMIT 1) AS fichier_ecritures_document_id
       FROM exercice e LEFT JOIN ecriture x ON x.id = e.ecriture_a_nouveaux_id LEFT JOIN utilisateur u ON u.id = e.cloture_par WHERE e.code = $1`, [code])).rows[0];
  return { ...c, ...e, resultat: e.resultat === null ? c.resultat : Number(e.resultat) };
}

// ---------------------------------------------------------------- sinistres survenus non déclarés (FIN-RG-062)

/** Primes acquises de l'exercice à la date d'arrêté : prime nette de chaque période au prorata des jours courus. */
export async function primesAcquises(q: Executant, debutExercice: string, arrete: string): Promise<number> {
  const p = (await q.query<{ prime_nette: string; date_debut: string; date_fin: string }>(
    `SELECT pp.prime_nette, pp.date_debut::text, pp.date_fin::text FROM police_periode pp JOIN police po ON po.id = pp.police_id
      WHERE po.statut <> 'ANNULEE' AND pp.date_debut <= $2 AND pp.date_fin >= $1`, [debutExercice, arrete])).rows;
  return p.reduce((s, x) => {
    const de = x.date_debut > debutExercice ? x.date_debut : debutExercice, a = x.date_fin < arrete ? x.date_fin : arrete;
    return s + Math.round(Number(x.prime_nette) * jours(de, a) / jours(x.date_debut, x.date_fin));
  }, 0);
}

/** Charge de sinistres de l'exercice : soldes des comptes de sinistres des branches. */
async function sinistresExercice(q: Executant, debutExercice: string, arrete: string): Promise<number> {
  return Number((await q.query<{ m: string }>(
    `SELECT COALESCE(sum(l.debit - l.credit), 0)::bigint AS m FROM ligne_ecriture l JOIN ecriture e ON e.id = l.ecriture_id
      WHERE e.statut = 'VALIDEE' AND e.supprime_le IS NULL AND e.date_comptable BETWEEN $1 AND $2
        AND l.compte_id IN (SELECT compte_sinistres_id FROM branche_comptable WHERE compte_sinistres_id IS NOT NULL)`, [debutExercice, arrete])).rows[0]!.m);
}

export interface Ibnr { montant: number; mode: 'FORFAIT' | 'ACTUAIRE'; base: string | null; assiette: number | null; taux: number | null; libelle: string }

/** Provision pour sinistres survenus non déclarés à une date d'arrêté. */
export async function sinistresNonDeclares(q: Executant, arrete: string): Promise<Ibnr> {
  const ex = (await q.query<{ date_debut: string }>(`SELECT date_debut::text FROM exercice WHERE date_debut <= $1 AND date_fin >= $1 AND supprime_le IS NULL`, [arrete])).rows[0];
  if (!ex) throw new ErreurMetier('EXERCICE_FERME', `Aucun exercice au ${fr(arrete)}`, 422);
  const clos = (await q.query<{ n: number }>(`SELECT count(*)::int AS n FROM exercice WHERE statut = 'CLOTURE' AND supprime_le IS NULL`)).rows[0]!.n;
  const historique = await entier(q, 'FIN_IBNR_HISTORIQUE_EXERCICES');
  if (clos >= historique) {
    const a = (await q.query<{ montant: string; date_arrete: string }>(
      `SELECT montant, date_arrete::text FROM provision_ibnr WHERE statut = 'VALIDE' AND supprime_le IS NULL AND date_arrete <= $1 ORDER BY date_arrete DESC, valide_le DESC LIMIT 1`, [arrete])).rows[0];
    if (!a) throw new ErreurMetier('IBNR_ACTUAIRE_REQUIS', `Historique de ${clos} exercices : le montant des sinistres survenus non déclarés est déterminé par l'actuaire et validé par le chef comptable`, 422);
    return { montant: Number(a.montant), mode: 'ACTUAIRE', base: null, assiette: null, taux: null, libelle: `Montant retenu par l'actuaire au ${fr(a.date_arrete)}` };
  }
  const taux = Number(await valeurParametre(q, 'SIN_IBNR_TAUX', arrete));
  const base = await valeurParametre(q, 'SIN_IBNR_BASE', arrete);
  if (!taux) return { montant: 0, mode: 'FORFAIT', base, assiette: 0, taux: 0, libelle: 'Forfait non paramétré (taux nul)' };
  const assiette = base === 'SINISTRES' ? await sinistresExercice(q, ex.date_debut, arrete) : await primesAcquises(q, ex.date_debut, arrete);
  const montant = Math.max(0, Math.round(assiette * taux));
  return { montant, mode: 'FORFAIT', base, assiette, taux,
    libelle: `Forfait de ${(taux * 100).toLocaleString('fr-FR')} % des ${base === 'SINISTRES' ? 'sinistres de l\'exercice' : 'primes acquises'} (${gnf(assiette)})` };
}

/** Montant de l'actuaire, sur son rapport, soumis à la validation du chef comptable (FIN-RG-062). */
export async function proposerIbnr(q: Executant, acteur: Acteur, d: { dateArrete: string; montant: number; rapportDocumentId: string; motif: string }) {
  exiger(Number.isInteger(d.montant) && d.montant >= 0, 'MONTANT_INVALIDE', 'Montant en francs, positif ou nul');
  exiger(d.motif?.trim(), 'MOTIF_REQUIS', 'Motif (référence du rapport de l\'actuaire) obligatoire');
  const doc = await q.query('SELECT 1 FROM document WHERE id = $1 AND supprime_le IS NULL', [d.rapportDocumentId]);
  exiger(doc.rowCount, 'RAPPORT_REQUIS', 'Rapport de l\'actuaire à joindre');
  const id = (await q.query<{ id: string }>(
    `INSERT INTO provision_ibnr (date_arrete, montant, rapport_document_id, motif, cree_par) VALUES ($1,$2,$3,$4,$5) RETURNING id`,
    [d.dateArrete, d.montant, d.rapportDocumentId, d.motif.trim().slice(0, 300), acteur.utilisateurId])).rows[0]!.id;
  const dem = await soumettre(q, acteur, { typeOperation: OPERATION_IBNR, objetType: 'provision_ibnr', objetId: id, montant: d.montant, donnees: { dateArrete: d.dateArrete, montant: d.montant } });
  await q.query('UPDATE provision_ibnr SET demande_validation_id = $2 WHERE id = $1', [id, dem.id]);
  await journaliser(q, { ...acteur.trace(), action: 'CREATION', objetType: 'provision_ibnr', objetId: id, apres: d });
  return { id, demandeId: dem.id };
}

enregistrerOperation(OPERATION_IBNR, {
  administrative: false,
  async appliquer(q, demande, acteur) {
    await q.query(`UPDATE provision_ibnr SET statut = 'VALIDE', valide_le = now() WHERE id = $1`, [demande.objet_id]);
    await journaliser(q, { ...acteur.trace(), action: 'VALIDATION', objetType: 'provision_ibnr', objetId: demande.objet_id });
  },
  async rejeter(q, demande, acteur) {
    await q.query(`UPDATE provision_ibnr SET statut = 'REJETE' WHERE id = $1`, [demande.objet_id]);
    await journaliser(q, { ...acteur.trace(), action: 'REJET', objetType: 'provision_ibnr', objetId: demande.objet_id });
  },
});

export async function listerIbnr(q: Executant) {
  return (await q.query(
    `SELECT p.id, p.date_arrete, p.montant, p.motif, p.statut, p.rapport_document_id, p.cree_le, u.identifiant AS propose_par FROM provision_ibnr p
       LEFT JOIN utilisateur u ON u.id = p.cree_par WHERE p.supprime_le IS NULL ORDER BY p.date_arrete DESC, p.cree_le DESC`)).rows;
}

/**
 * Triangles de développement pour l'actuaire (FIN-RG-062) : charge constatée par année de survenance (ligne) et
 * année de développement (colonne, 0 = année de survenance), montants cumulés. Santé : part de la Compagnie des
 * prestations, constatée à la validation de la facture mensuelle ; sinistres : parts constatées à l'acceptation.
 */
export async function trianglesDeveloppement(q: Executant) {
  const r = (await q.query<{ survenance: number; constatation: number; montant: string; source: string }>(
    `SELECT extract(year FROM fp.date_acte)::int AS survenance, extract(year FROM fm.valide_le)::int AS constatation, sum(fp.montant_compagnie)::bigint AS montant, 'SANTE' AS source
       FROM facture_prestation fp JOIN facture_mensuelle fm ON fm.id = fp.facture_mensuelle_id WHERE fm.valide_le IS NOT NULL GROUP BY 1, 2
     UNION ALL
     SELECT extract(year FROM s.date_evenement)::int, extract(year FROM b.accepte_le)::int, sum(b.montant)::bigint, 'SINISTRES'
       FROM beneficiaire_reglement b JOIN offre_indemnite o ON o.id = b.offre_id JOIN sinistre s ON s.id = o.sinistre_id WHERE b.accepte_le IS NOT NULL GROUP BY 1, 2`)).rows;
  const triangle = (source?: string) => {
    const lignes = r.filter(x => !source || x.source === source);
    const annees = [...new Set(lignes.map(x => x.survenance))].sort();
    const max = lignes.reduce((m, x) => Math.max(m, x.constatation - x.survenance), 0);
    return annees.map(a => {
      let cumul = 0;
      const cellules = Array.from({ length: max + 1 }, (_, d) => {
        cumul += lignes.filter(x => x.survenance === a && x.constatation - x.survenance === d).reduce((s, x) => s + Number(x.montant), 0);
        return a + d <= new Date().getUTCFullYear() ? cumul : null;
      });
      return { survenance: a, cumuls: cellules };
    });
  };
  return { sante: triangle('SANTE'), sinistres: triangle('SINISTRES'), ensemble: triangle() };
}

export function trianglesCsv(t: Awaited<ReturnType<typeof trianglesDeveloppement>>) {
  const bloc = (titre: string, lignes: { survenance: number; cumuls: (number | null)[] }[]) => {
    const n = lignes.reduce((m, l) => Math.max(m, l.cumuls.length), 0);
    return [titre, ['Survenance', ...Array.from({ length: n }, (_, i) => `Année ${i}`)].join(';'),
      ...lignes.map(l => [l.survenance, ...Array.from({ length: n }, (_, i) => l.cumuls[i] ?? '')].join(';'))].join('\n');
  };
  return [bloc('Santé (part de la Compagnie, cumul)', t.sante), '', bloc('Sinistres accident et décès (indemnités, cumul)', t.sinistres), '', bloc('Ensemble', t.ensemble)].join('\n');
}
