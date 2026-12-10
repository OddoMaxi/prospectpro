/**
 * Offre, acceptation, règlement, clôture et recours (CDC § 10.5 ; SIN-RG-030 à 038 ; CA-SIN-04, 05, 11, 12).
 *
 * - Offre après acceptation du dossier : indemnité de chaque garantie, répartie entre les bénéficiaires (capital décès
 *   selon les quotités de la désignation, ou la liste établie par le gestionnaire pour une clause type ; autres garanties
 *   à la victime ; frais funéraires à la personne qui les a supportés). Une part par bénéficiaire, avec son document.
 * - Chaque part est acceptée par code à usage unique (du bénéficiaire, ou de son représentant légal pour un mineur) :
 *   la dette envers le bénéficiaire est constatée (EVT-10, compte ouvert à l'acceptation) et la provision diminue d'autant.
 * - Mineur sans représentant légal vivant : sa part reste en compte d'indemnité à payer jusqu'à la décision désignant
 *   le tuteur, déposée numériquement (CA-SIN-12).
 * - Paiement par la chaîne de paiement (ordre INDEMNITE, validation, exécution EVT-11, avis) sur des coordonnées
 *   vérifiées au nom du bénéficiaire ou de son représentant, au plus tard 30 jours après l'acceptation.
 * - Clôture automatique quand tous les paiements sont exécutés et la provision nulle (CA-SIN-05) ; réouverture motivée et
 *   validée ; une nouvelle offre ne porte que sur le complément.
 * - Recours contre le tiers responsable à concurrence des sommes versées : reconnu (EVT-25, produit de recours), encaissé
 *   (EVT-25, trésorerie), relancé par le moteur de notifications (CA-SIN-11).
 */
import type { Executant } from '../../db/pool.js';
import { Acteur } from '../../noyau/acteur.js';
import { ErreurMetier, exiger, interdit, nonTrouve } from '../../noyau/erreurs.js';
import { age, aujourdhui } from '../../noyau/dates.js';
import { journaliser } from '../../moteurs/audit.js';
import { notifier } from '../../moteurs/notifications.js';
import { entier } from '../../moteurs/parametres.js';
import { genererDocument } from '../../moteurs/documents.js';
import { enregistrerOperation, soumettre } from '../../moteurs/validation.js';
import { comptabiliser, lettrer } from '../comptabilite/moteur.js';
import { enregistrerExecution, ordonnerPaiement } from '../finances/paiements.js';
import { tresorerieDe } from '../finances/tresorerie.js';
import { attribuerRole, ouvrirCompteBeneficiaire } from '../referentiels/roles.js';
import { confirmerAcceptation, demanderAcceptation } from '../documents/acceptation.js';
import { Refus } from '../auth/service.js';
import { LIBELLES_TYPE, type TypeSinistre } from './declaration.js';

const gnf = (n: number) => `${n.toLocaleString('fr-FR').replace(/\s/g, ' ')} GNF`;
const fr = (d: string) => d.slice(0, 10).split('-').reverse().join('/');
const nom = (alias: string) => `trim(COALESCE(${alias}.prenoms, '') || ' ' || ${alias}.nom)`;

interface Part { tiersId: string; quotite: number | null; representantId: string | null; bloque: boolean; detail: { sgId: string; garantie: string; montant: number }[] }

/** Répartit un montant selon des quotités (en %) ; les francs d'arrondi vont aux plus fortes quotités. */
export function repartir(montant: number, quotites: number[]) {
  const total = quotites.reduce((s, x) => s + x, 0);
  const parts = quotites.map(x => Math.floor(montant * x / total));
  let reste = montant - parts.reduce((s, x) => s + x, 0);
  const ordre = quotites.map((x, i) => [x, i] as const).sort((a, b) => b[0] - a[0]);
  for (let k = 0; reste > 0; k = (k + 1) % ordre.length, reste--) parts[ordre[k]![1]]! += 1;
  return parts;
}

// ---------------------------------------------------------------- offre (SIN-RG-030)

/** Bénéficiaires nominatifs du capital décès de la victime : dernière désignation de la personne, sinon de la police. */
async function designation(q: Executant, policeId: string, victimeId: string) {
  const v = (await q.query<{ id: string; mode: string }>(
    `SELECT v.id, v.mode FROM designation_version v WHERE v.police_id = $1 AND v.supprime_le IS NULL
        AND (v.police_assure_id IN (SELECT id FROM police_assure WHERE police_id = $1 AND tiers_id = $2) OR v.police_assure_id IS NULL)
      ORDER BY (v.police_assure_id IS NULL), v.version DESC LIMIT 1`, [policeId, victimeId])).rows[0];
  if (!v || v.mode !== 'NOMINATIVE') return null;
  return (await q.query<{ tiers_id: string; quotite: string }>('SELECT tiers_id, quotite FROM beneficiaire WHERE designation_version_id = $1 AND supprime_le IS NULL ORDER BY rang, quotite DESC', [v.id])).rows
    .map(b => ({ tiersId: b.tiers_id, quotite: Number(b.quotite) }));
}

/**
 * Offre d'indemnité (ou de son complément après réouverture). `beneficiaires` : liste établie par le gestionnaire quand
 * la désignation n'est pas nominative ; `representants` : représentant légal de chaque mineur (null : aucun représentant
 * légal vivant, part conservée jusqu'à la désignation du tuteur) ; `fraisFunerairesA` : qui a supporté les obsèques.
 */
export async function etablirOffre(q: Executant, acteur: Acteur, sinistreId: string, o: {
  beneficiaires?: { tiersId: string; quotite: number }[]; representants?: Record<string, string | null>; fraisFunerairesA?: string;
} = {}) {
  const s = (await q.query<{ statut: string; numero: string; police_id: string; victime_id: string; type: TypeSinistre; date_evenement: string; police: string; victime: string }>(
    `SELECT s.statut, s.numero, s.police_id, s.victime_id, s.type, s.date_evenement::text, p.numero AS police, ${nom('v')} AS victime
       FROM sinistre s JOIN police p ON p.id = s.police_id JOIN tiers v ON v.id = s.victime_id WHERE s.id = $1 FOR UPDATE OF s`, [sinistreId])).rows[0];
  if (!s) throw nonTrouve('Dossier de sinistre');
  exiger(s.statut === 'ACCEPTE', 'STATUT_INVALIDE', 'Une offre suit l\'acceptation du dossier');
  const enCours = await q.query(`SELECT 1 FROM offre_indemnite WHERE sinistre_id = $1 AND statut = 'ENVOYEE' AND supprime_le IS NULL`, [sinistreId]);
  exiger(!enCours.rowCount, 'OFFRE_EN_COURS', 'Une offre attend encore ses acceptations', 409);
  // Montant restant de chaque garantie : calcul moins ce que les offres précédentes ont déjà attribué
  const garanties = (await q.query<{ id: string; type: string; libelle: string; detail_calcul: string | null; montant_calcule: string; deja: string }>(
    `SELECT sg.id, g.type, g.libelle, sg.detail_calcul, sg.montant_calcule,
            COALESCE((SELECT sum((x->>'montant')::bigint) FROM beneficiaire_reglement br JOIN offre_indemnite oi ON oi.id = br.offre_id, jsonb_array_elements(br.detail) x
                       WHERE oi.sinistre_id = sg.sinistre_id AND x->>'sgId' = sg.id::text), 0) AS deja
       FROM sinistre_garantie sg JOIN garantie g ON g.id = sg.garantie_id WHERE sg.sinistre_id = $1 AND sg.supprime_le IS NULL ORDER BY g.code`, [sinistreId])).rows
    .map(g => ({ ...g, reste: Number(g.montant_calcule) - Number(g.deja) })).filter(g => g.reste > 0);
  exiger(garanties.length, 'RIEN_A_OFFRIR', 'Aucune indemnité restant à offrir');

  const parts = new Map<string, Part>();
  const part = (tiersId: string, quotite: number | null = null) => {
    if (!parts.has(tiersId)) parts.set(tiersId, { tiersId, quotite, representantId: null, bloque: false, detail: [] });
    return parts.get(tiersId)!;
  };
  for (const g of garanties) {
    if (g.type === 'DECES') {
      const liste = o.beneficiaires?.length ? o.beneficiaires : await designation(q, s.police_id, s.victime_id);
      if (!liste?.length) throw new ErreurMetier('BENEFICIAIRES_REQUIS', 'Désignation non nominative : établissez la liste des bénéficiaires et leurs quotités selon la clause', 422);
      exiger(Math.abs(liste.reduce((t, b) => t + b.quotite, 0) - 100) < 0.0001, 'QUOTITES_INVALIDES', 'Les quotités doivent totaliser 100 %');
      repartir(g.reste, liste.map(b => b.quotite)).forEach((m, i) => part(liste[i]!.tiersId, liste[i]!.quotite).detail.push({ sgId: g.id, garantie: g.libelle, montant: m }));
    } else if (g.type === 'FRAIS_FUNERAIRES') {
      const a = o.fraisFunerairesA ?? o.beneficiaires?.slice().sort((x, y) => y.quotite - x.quotite)[0]?.tiersId ?? (await designation(q, s.police_id, s.victime_id))?.sort((x, y) => y.quotite - x.quotite)[0]?.tiersId;
      exiger(a, 'PAYEUR_REQUIS', 'Indiquez la personne qui a supporté les frais funéraires');
      part(a!).detail.push({ sgId: g.id, garantie: g.libelle, montant: g.reste });
    } else {
      part(s.victime_id).detail.push({ sgId: g.id, garantie: g.libelle, montant: g.reste });
    }
  }
  // Bénéficiaires mineurs : représentant légal, ou part conservée jusqu'à la désignation du tuteur (SIN-RG-031, 038)
  const fiches = (await q.query<{ id: string; nom: string; date_naissance: string | null; telephone: string | null }>(
    `SELECT t.id, ${nom('t')} AS nom, t.date_naissance::text, t.telephone FROM tiers t WHERE t.id = ANY($1)`, [[...parts.keys()]])).rows;
  for (const f of fiches) {
    const p = parts.get(f.id)!;
    if (f.date_naissance && age(f.date_naissance, aujourdhui()) < 18) {
      exiger(o.representants && f.id in o.representants, 'REPRESENTANT_REQUIS', `Bénéficiaire mineur (${f.nom}) : indiquez son représentant légal, ou l'absence de représentant légal vivant`);
      p.representantId = o.representants![f.id] ?? null;
      p.bloque = !p.representantId;
    }
  }
  const total = [...parts.values()].reduce((t, p) => t + p.detail.reduce((u, x) => u + x.montant, 0), 0);
  const delai = await entier(q, 'SIN_DELAI_PAIEMENT_JOURS');
  const offreId = (await q.query<{ id: string }>(
    `INSERT INTO offre_indemnite (sinistre_id, detail_calcul, delai_paiement_jours, envoyee_le, montant_total) VALUES ($1,$2,$3,now(),$4) RETURNING id`,
    [sinistreId, JSON.stringify(garanties.map(g => ({ sgId: g.id, garantie: g.libelle, detail: g.detail_calcul, montant: g.reste }))), delai, total])).rows[0]!.id;
  const noms = new Map(fiches.map(f => [f.id, f.nom]));
  const reps = o.representants ? (await q.query<{ id: string; nom: string }>(`SELECT id, ${nom('t')} AS nom FROM tiers t WHERE id = ANY($1)`, [Object.values(o.representants).filter(Boolean)])).rows : [];
  const nomRep = new Map(reps.map(r => [r.id, r.nom]));
  const lignes = [...parts.values()].map(p => ({ p, montant: p.detail.reduce((u, x) => u + x.montant, 0) }));
  const tableau = lignes.map(({ p, montant }) => ({ nom: noms.get(p.tiersId) ?? '', quotite: p.quotite ? `${p.quotite} %` : '—', montant: gnf(montant),
    verse_a: p.bloque ? 'Tuteur à désigner (part conservée)' : p.representantId ? `${nomRep.get(p.representantId) ?? ''}, représentant légal` : 'Le bénéficiaire' }));
  const parts_ = [];
  for (const { p, montant } of lignes) {
    const id = crypto.randomUUID();
    const doc = await genererDocument(q, acteur, { modeleCode: 'OFFRE_INDEMNITE', typeDocument: 'OFFRE_INDEMNITE', objet: { type: 'beneficiaire_reglement', id }, variables: {
      numero: s.numero, police: s.police, victime: s.victime, type: LIBELLES_TYPE[s.type], date: fr(s.date_evenement), total: gnf(total), delai: String(delai),
      part: `${noms.get(p.tiersId)} – ${gnf(montant)}`,
      garanties: garanties.map(g => ({ libelle: g.libelle, detail: g.detail_calcul ?? '—', montant: gnf(g.reste) })), beneficiaires: tableau,
    } });
    await q.query(`INSERT INTO beneficiaire_reglement (id, offre_id, tiers_id, representant_legal_id, montant, quotite, detail, bloque_attente_tutelle, document_id) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
      [id, offreId, p.tiersId, p.representantId, montant, p.quotite, JSON.stringify(p.detail), p.bloque, doc.id]);
    parts_.push({ id, beneficiaire: noms.get(p.tiersId), montant, bloque: p.bloque });
    // Information du signataire (bénéficiaire majeur ou représentant légal)
    const signataire = p.representantId ?? (p.bloque ? null : p.tiersId);
    const t = signataire ? (await q.query<{ telephone: string | null }>('SELECT telephone FROM tiers WHERE id = $1', [signataire])).rows[0] : null;
    if (signataire && t?.telephone) await notifier(q, { tiersId: signataire, code: 'OFFRE_INDEMNITE', canal: 'SMS', adresse: t.telephone, objet: { type: 'sinistre', id: sinistreId },
      variables: { numero: s.numero, montant: gnf(montant), pour: p.representantId ? ` pour ${noms.get(p.tiersId)}` : '' } }).catch(() => undefined);
  }
  await journaliser(q, { ...acteur.trace(), action: 'CREATION', objetType: 'offre_indemnite', objetId: offreId, apres: { sinistre: s.numero, total, parts: parts_ } });
  return { offreId, total, parts: parts_ };
}

// ---------------------------------------------------------------- acceptation (SIN-RG-030, 031)

interface PartLue { id: string; offre_id: string; sinistre_id: string; tiers_id: string; representant_legal_id: string | null; montant: string; bloque_attente_tutelle: boolean;
  acceptation_preuve_id: string | null; ecriture_dette_id: string | null; ordre_paiement_id: string | null; document_id: string; numero: string; beneficiaire: string; offre_statut: string }
async function lirePart(q: Executant, id: string, verrou = false) {
  const p = (await q.query<PartLue>(
    `SELECT br.*, oi.sinistre_id, s.numero, ${nom('t')} AS beneficiaire, oi.statut AS offre_statut FROM beneficiaire_reglement br JOIN offre_indemnite oi ON oi.id = br.offre_id
       JOIN sinistre s ON s.id = oi.sinistre_id JOIN tiers t ON t.id = br.tiers_id WHERE br.id = $1${verrou ? ' FOR UPDATE OF br' : ''}`, [id])).rows[0];
  if (!p) throw nonTrouve('Part d\'indemnité');
  return p;
}
const signataireDe = (p: PartLue) => p.representant_legal_id ?? p.tiers_id;

export async function demanderAcceptationPart(q: Executant, acteur: Acteur, partId: string, o: { tiersId?: string } = {}) {
  const p = await lirePart(q, partId);
  exiger(!p.bloque_attente_tutelle, 'TUTELLE_ATTENDUE', 'Part d\'un mineur sans représentant légal : elle attend la décision désignant le tuteur');
  exiger(!p.acceptation_preuve_id, 'DEJA_ACCEPTEE', 'Part déjà acceptée', 409);
  if (o.tiersId) exiger(o.tiersId === signataireDe(p), 'INTERDIT', 'Seul le bénéficiaire ou son représentant légal accepte cette part', 403);
  return demanderAcceptation(q, acteur, p.document_id, signataireDe(p));
}

/** Acceptation d'une part : preuve, compte du bénéficiaire, dette (EVT-10), provision diminuée. */
export async function accepterPart(q: Executant, acteur: Acteur, partId: string, code: string, o: { tiersId?: string; assiste?: boolean } = {}) {
  const p = await lirePart(q, partId, true);
  exiger(!p.bloque_attente_tutelle, 'TUTELLE_ATTENDUE', 'Part en attente de la désignation du tuteur');
  exiger(!p.acceptation_preuve_id, 'DEJA_ACCEPTEE', 'Part déjà acceptée', 409);
  if (o.tiersId) exiger(o.tiersId === signataireDe(p), 'INTERDIT', 'Seul le bénéficiaire ou son représentant légal accepte cette part', 403);
  const r = await confirmerAcceptation(q, acteur, { documentId: p.document_id, signataireId: signataireDe(p), code, assiste: !!o.assiste });
  if (r instanceof Refus) return r;
  await q.query('UPDATE beneficiaire_reglement SET acceptation_preuve_id = $2, accepte_le = now() WHERE id = $1', [partId, r.preuveId]);
  if (!p.ecriture_dette_id) await constaterDette(q, acteur, partId);
  await apresAcceptation(q, acteur, p.offre_id);
  await journaliser(q, { ...acteur.trace(), action: 'VALIDATION', objetType: 'beneficiaire_reglement', objetId: partId, apres: { preuve: r.preuveId } });
  return { accepte: true, montant: Number(p.montant) };
}

/** Compte du bénéficiaire (ouvert à l'acceptation, SIN-RG-031) et dette envers lui (EVT-10). */
async function constaterDette(q: Executant, acteur: Acteur, partId: string) {
  const p = await lirePart(q, partId, true);
  const role = await q.query(`SELECT 1 FROM tiers_role WHERE tiers_id = $1 AND role = 'BENEFICIAIRE' AND date_fin IS NULL AND supprime_le IS NULL`, [p.tiers_id]);
  if (!role.rowCount) await attribuerRole(q, acteur, { tiersId: p.tiers_id, role: 'BENEFICIAIRE' });
  const aux = await ouvrirCompteBeneficiaire(q, acteur, p.tiers_id);
  const collectif = (await q.query<{ collectif_id: string }>('SELECT collectif_id FROM compte_auxiliaire WHERE id = $1', [aux.id])).rows[0]!.collectif_id;
  const [e] = await comptabiliser(q, acteur, { codeEvt: 'EVT-10', reference: p.numero, libelle: { beneficiaire: p.beneficiaire }, pieceDocumentId: p.document_id, analytique: { sinistreId: p.sinistre_id },
    montants: { MONTANT: Number(p.montant) }, comptes: { BENEFICIAIRE: { compteId: collectif, auxiliaireId: aux.id } } });
  await q.query('UPDATE beneficiaire_reglement SET compte_auxiliaire_id = $2, ecriture_dette_id = $3 WHERE id = $1', [partId, aux.id, e!.id]);
  // La dette est constatée en compte : la provision du dossier diminue d'autant
  const s = (await q.query<{ provision_courante: string }>('SELECT provision_courante FROM sinistre WHERE id = $1 FOR UPDATE', [p.sinistre_id])).rows[0]!;
  const nouvelle = Math.max(0, Number(s.provision_courante) - Number(p.montant));
  await q.query('INSERT INTO mouvement_provision (sinistre_id, ancienne_valeur, nouvelle_valeur, motif, auteur_id) VALUES ($1,$2,$3,$4,$5)',
    [p.sinistre_id, s.provision_courante, nouvelle, `Indemnité acceptée par ${p.beneficiaire} : dette constatée`.slice(0, 300), acteur.utilisateurId]);
  await q.query('UPDATE sinistre SET provision_courante = $2 WHERE id = $1', [p.sinistre_id, nouvelle]);
}

/** Toutes les parts acceptables acceptées : la part d'un mineur sans représentant est constatée en compte (CA-SIN-12). */
async function apresAcceptation(q: Executant, acteur: Acteur, offreId: string) {
  const l = (await q.query<{ id: string; bloque_attente_tutelle: boolean; acceptation_preuve_id: string | null; ecriture_dette_id: string | null }>(
    'SELECT id, bloque_attente_tutelle, acceptation_preuve_id, ecriture_dette_id FROM beneficiaire_reglement WHERE offre_id = $1 AND supprime_le IS NULL', [offreId])).rows;
  if (l.some(x => !x.bloque_attente_tutelle && !x.acceptation_preuve_id && !x.ecriture_dette_id)) return;
  for (const x of l.filter(y => y.bloque_attente_tutelle && !y.ecriture_dette_id)) await constaterDette(q, acteur, x.id);
  await q.query(`UPDATE offre_indemnite SET statut = 'ACCEPTEE' WHERE id = $1 AND statut = 'ENVOYEE'`, [offreId]);
  await q.query(`UPDATE sinistre SET statut = 'OFFRE_ACCEPTEE' WHERE id = (SELECT sinistre_id FROM offre_indemnite WHERE id = $1) AND statut = 'ACCEPTE'`, [offreId]);
}

/** SIN-RG-038 : décision de justice désignant le tuteur déposée ; le tuteur accepte puis reçoit la part. */
export async function designerTuteur(q: Executant, acteur: Acteur, partId: string, d: { tuteurTiersId: string; decisionDocumentId: string }) {
  const p = await lirePart(q, partId, true);
  exiger(p.bloque_attente_tutelle, 'STATUT_INVALIDE', 'Cette part n\'attend pas de tuteur');
  const doc = await q.query('SELECT 1 FROM document WHERE id = $1 AND supprime_le IS NULL', [d.decisionDocumentId]);
  exiger(doc.rowCount, 'DOCUMENT_INCONNU', 'Décision de justice introuvable');
  const t = await q.query(`SELECT 1 FROM tiers WHERE id = $1 AND nature = 'PHYSIQUE'`, [d.tuteurTiersId]);
  exiger(t.rowCount && d.tuteurTiersId !== p.tiers_id, 'TUTEUR_INVALIDE', 'Tuteur invalide');
  await q.query('UPDATE beneficiaire_reglement SET representant_legal_id = $2, decision_tutelle_document_id = $3, bloque_attente_tutelle = false WHERE id = $1', [partId, d.tuteurTiersId, d.decisionDocumentId]);
  await journaliser(q, { ...acteur.trace(), action: 'MODIFICATION', objetType: 'beneficiaire_reglement', objetId: partId, apres: d });
}

// ---------------------------------------------------------------- paiement (SIN-RG-032, 033)

/** Ordres de paiement des parts acceptées, vers le bénéficiaire ou son représentant légal. */
export async function ordonnerReglements(q: Executant, acteur: Acteur, sinistreId: string) {
  const l = (await q.query<{ id: string }>(
    `SELECT br.id FROM beneficiaire_reglement br JOIN offre_indemnite oi ON oi.id = br.offre_id
      WHERE oi.sinistre_id = $1 AND br.acceptation_preuve_id IS NOT NULL AND br.ecriture_dette_id IS NOT NULL AND br.ordre_paiement_id IS NULL AND NOT br.bloque_attente_tutelle AND br.supprime_le IS NULL`, [sinistreId])).rows;
  const ordonnes: string[] = [], sansCoordonnees: string[] = [];
  for (const x of l) {
    const p = await lirePart(q, x.id, true);
    const payeur = signataireDe(p);
    const c = (await q.query<{ id: string }>(`SELECT id FROM coordonnee_paiement WHERE tiers_id = $1 AND statut = 'VERIFIEE' AND supprime_le IS NULL ORDER BY principale DESC, cree_le DESC LIMIT 1`, [payeur])).rows[0];
    if (!c) { sansCoordonnees.push(p.beneficiaire); continue; }
    const o = await ordonnerPaiement(q, acteur, { type: 'INDEMNITE', beneficiaireTiersId: payeur, coordonneeId: c.id, montant: Number(p.montant), objet: { type: 'beneficiaire_reglement', id: p.id },
      donnees: { libelle: `Indemnité du sinistre ${p.numero}${p.representant_legal_id ? ` pour ${p.beneficiaire}` : ''}`,
        detail: (await q.query<{ detail: { garantie: string; montant: number }[] }>('SELECT detail FROM beneficiaire_reglement WHERE id = $1', [p.id])).rows[0]!.detail.map(d => ({ libelle: d.garantie, montant: gnf(d.montant) })) } });
    await q.query('UPDATE beneficiaire_reglement SET ordre_paiement_id = $2 WHERE id = $1', [p.id, o.ordreId]);
    ordonnes.push(o.numero);
  }
  if (ordonnes.length) await q.query(`UPDATE sinistre SET statut = 'EN_PAIEMENT' WHERE id = $1 AND statut IN ('ACCEPTE', 'OFFRE_ACCEPTEE')`, [sinistreId]);
  return { ordonnes, sansCoordonnees };
}

enregistrerExecution('INDEMNITE', async (q, acteur, ordre, tresorerie, avisDocumentId) => {
  const p = await lirePart(q, ordre.objet_id, true);
  const collectif = (await q.query<{ collectif_id: string }>('SELECT collectif_id FROM compte_auxiliaire WHERE id = (SELECT compte_auxiliaire_id FROM beneficiaire_reglement WHERE id = $1)', [p.id])).rows[0]!.collectif_id;
  const aux = (await q.query<{ compte_auxiliaire_id: string }>('SELECT compte_auxiliaire_id FROM beneficiaire_reglement WHERE id = $1', [p.id])).rows[0]!.compte_auxiliaire_id;
  const [e] = await comptabiliser(q, acteur, { codeEvt: 'EVT-11', reference: p.numero, pieceDocumentId: avisDocumentId, journalTresorerie: tresorerie.journal, libelle: { beneficiaire: p.beneficiaire },
    montants: { MONTANT: ordre.montant }, comptes: { BENEFICIAIRE: { compteId: collectif, auxiliaireId: aux }, TRESORERIE: { compteId: tresorerie.compteId } } });
  const lignes = (await q.query<{ id: string }>('SELECT id FROM ligne_ecriture WHERE ecriture_id = ANY($1) AND compte_auxiliaire_id = $2', [[p.ecriture_dette_id, e!.id], aux])).rows.map(x => x.id);
  if (lignes.length === 2) await lettrer(q, aux, lignes, 'AUTOMATIQUE', null);
  await cloturerSiRegle(q, p.sinistre_id, ordre.id);
  return { ecritureId: e!.id, libelle: `Indemnité ${p.numero}` };
});

/** SIN-RG-033 : clôture automatique quand tous les paiements sont exécutés et la provision ramenée à zéro. */
async function cloturerSiRegle(q: Executant, sinistreId: string, ordreEnCours: string) {
  const r = (await q.query<{ restants: number; provision: string; recours: number }>(
    `SELECT (SELECT count(*)::int FROM beneficiaire_reglement br JOIN offre_indemnite oi ON oi.id = br.offre_id LEFT JOIN ordre_paiement o ON o.id = br.ordre_paiement_id
              WHERE oi.sinistre_id = $1 AND br.supprime_le IS NULL AND br.montant > 0 AND (o.id IS NULL OR (o.statut <> 'EXECUTE' AND o.id <> $2))) AS restants,
            (SELECT provision_courante FROM sinistre WHERE id = $1) AS provision`, [sinistreId, ordreEnCours])).rows[0]!;
  if (r.restants > 0 || Number(r.provision) !== 0) return;
  await q.query(`UPDATE sinistre SET statut = 'CLOS', clos_le = now(), motif_cloture = 'Tous les paiements exécutés, provision à zéro' WHERE id = $1`, [sinistreId]);
  await q.query(`UPDATE offre_indemnite SET statut = 'PAYEE' WHERE sinistre_id = $1`, [sinistreId]);
}

const OP_REOUVERTURE = 'REOUVERTURE_SINISTRE';
export async function demanderReouverture(q: Executant, acteur: Acteur, sinistreId: string, motif: string) {
  const s = (await q.query<{ statut: string; numero: string }>('SELECT statut, numero FROM sinistre WHERE id = $1 FOR UPDATE', [sinistreId])).rows[0];
  if (!s) throw nonTrouve('Dossier de sinistre');
  exiger(['CLOS', 'REJETE'].includes(s.statut), 'STATUT_INVALIDE', 'Seul un dossier clos ou rejeté se rouvre');
  exiger(motif?.trim(), 'MOTIF_REQUIS', 'Motif obligatoire');
  const attente = await q.query(`SELECT 1 FROM demande_validation WHERE type_operation = $1 AND objet_id = $2 AND statut = 'EN_ATTENTE'`, [OP_REOUVERTURE, sinistreId]);
  exiger(!attente.rowCount, 'DEJA_DEMANDEE', 'Réouverture déjà demandée', 409);
  const d = await soumettre(q, acteur, { typeOperation: OP_REOUVERTURE, objetType: 'sinistre', objetId: sinistreId, donnees: { numero: s.numero, motif: motif.trim(), ancienStatut: s.statut } });
  return { demandeId: d.id };
}
enregistrerOperation(OP_REOUVERTURE, {
  administrative: false,
  async appliquer(q, demande) {
    const { motif } = demande.donnees as { motif: string };
    await q.query(`UPDATE sinistre SET statut = 'ROUVERT', motif_reouverture = $2, clos_le = NULL WHERE id = $1`, [demande.objet_id, motif.slice(0, 300)]);
  },
});

// ---------------------------------------------------------------- recours (SIN-RG-035 ; CA-SIN-11)

/** Sommes versées au titre du dossier (paiements exécutés). */
async function sommesVersees(q: Executant, sinistreId: string) {
  return Number((await q.query<{ n: string }>(
    `SELECT COALESCE(sum(o.montant), 0) AS n FROM beneficiaire_reglement br JOIN offre_indemnite oi ON oi.id = br.offre_id JOIN ordre_paiement o ON o.id = br.ordre_paiement_id
      WHERE oi.sinistre_id = $1 AND o.statut = 'EXECUTE'`, [sinistreId])).rows[0]!.n);
}

export async function ouvrirRecours(q: Executant, acteur: Acteur, sinistreId: string, d: { tiersResponsableId: string; motif: string; montant?: number }) {
  const s = (await q.query<{ statut: string }>('SELECT statut FROM sinistre WHERE id = $1', [sinistreId])).rows[0];
  if (!s) throw nonTrouve('Dossier de sinistre');
  exiger(d.motif?.trim(), 'MOTIF_REQUIS', 'Motif obligatoire (tiers responsable identifié)');
  const verse = await sommesVersees(q, sinistreId);
  const deja = Number((await q.query<{ n: string }>(`SELECT COALESCE(sum(montant_reclame), 0) AS n FROM recours WHERE sinistre_id = $1 AND statut <> 'ABANDONNE'`, [sinistreId])).rows[0]!.n);
  const montant = d.montant ?? verse - deja;
  exiger(montant > 0 && deja + montant <= verse, 'MONTANT_INVALIDE', `Le recours s'exerce à concurrence des sommes versées (${gnf(verse)}, déjà réclamé ${gnf(deja)})`);
  exiger(d.tiersResponsableId, 'TIERS_REQUIS', 'Tiers responsable obligatoire');
  const role = await q.query(`SELECT 1 FROM tiers_role WHERE tiers_id = $1 AND role = 'TIERS_RESPONSABLE' AND date_fin IS NULL AND supprime_le IS NULL`, [d.tiersResponsableId]);
  if (!role.rowCount) await attribuerRole(q, acteur, { tiersId: d.tiersResponsableId, role: 'TIERS_RESPONSABLE' });
  const id = (await q.query<{ id: string }>(`INSERT INTO recours (sinistre_id, tiers_responsable_id, montant_reclame, montant_encaisse, statut, motif) VALUES ($1,$2,$3,0,'OUVERT',$4) RETURNING id`,
    [sinistreId, d.tiersResponsableId, montant, d.motif.trim().slice(0, 300)])).rows[0]!.id;
  await journaliser(q, { ...acteur.trace(), action: 'CREATION', objetType: 'recours', objetId: id, apres: { ...d, montant } });
  return { id, montant };
}

async function lireRecours(q: Executant, id: string) {
  const r = (await q.query<{ id: string; sinistre_id: string; numero: string; tiers_responsable_id: string; tiers: string; montant_reclame: string; montant_reconnu: string | null; montant_encaisse: string; statut: string; ecriture_reconnaissance_id: string | null }>(
    `SELECT r.*, s.numero, ${nom('t')} AS tiers FROM recours r JOIN sinistre s ON s.id = r.sinistre_id JOIN tiers t ON t.id = r.tiers_responsable_id WHERE r.id = $1 FOR UPDATE OF r`, [id])).rows[0];
  if (!r) throw nonTrouve('Recours');
  return r;
}
const compteTiers = async (q: Executant, tiersId: string) => (await q.query<{ id: string; collectif_id: string }>(
  `SELECT a.id, a.collectif_id FROM tiers_role tr JOIN compte_auxiliaire a ON a.id = tr.compte_auxiliaire_id WHERE tr.tiers_id = $1 AND tr.role = 'TIERS_RESPONSABLE' AND tr.date_fin IS NULL`, [tiersId])).rows[0]!;

/** Recours reconnu par le tiers ou son assureur : créance et produit de recours (EVT-25). */
export async function reconnaitreRecours(q: Executant, acteur: Acteur, recoursId: string, d: { montant: number; pieceDocumentId: string }) {
  const montant = d.montant;
  const r = await lireRecours(q, recoursId);
  exiger(r.statut === 'OUVERT', 'STATUT_INVALIDE', 'Recours déjà reconnu ou clos');
  exiger(Number.isInteger(montant) && montant > 0 && montant <= Number(r.montant_reclame), 'MONTANT_INVALIDE', 'Montant reconnu entre 1 et le montant réclamé');
  const a = await compteTiers(q, r.tiers_responsable_id);
  const [e] = await comptabiliser(q, acteur, { codeEvt: 'EVT-25', reference: r.numero, libelle: { tiers: r.tiers }, pieceDocumentId: d.pieceDocumentId, analytique: { sinistreId: r.sinistre_id }, montants: { RECONNU: montant, ENCAISSE: 0 },
    comptes: { TIERS_RESPONSABLE: { compteId: a.collectif_id, auxiliaireId: a.id } } });
  await q.query(`UPDATE recours SET statut = 'RECONNU', montant_reconnu = $2, ecriture_reconnaissance_id = $3 WHERE id = $1`, [recoursId, montant, e!.id]);
  await journaliser(q, { ...acteur.trace(), action: 'VALIDATION', objetType: 'recours', objetId: recoursId, apres: { reconnu: montant } });
  return { ecritureId: e!.id };
}

/** Encaissement (total ou partiel) du recours reconnu (EVT-25) ; soldé, la créance est lettrée. */
export async function encaisserRecours(q: Executant, acteur: Acteur, recoursId: string, d: { montant: number; banque: string; reference: string; pieceDocumentId: string }) {
  const r = await lireRecours(q, recoursId);
  exiger(r.statut === 'RECONNU', 'STATUT_INVALIDE', 'Seul un recours reconnu s\'encaisse');
  const reste = Number(r.montant_reconnu) - Number(r.montant_encaisse);
  exiger(Number.isInteger(d.montant) && d.montant > 0 && d.montant <= reste, 'MONTANT_INVALIDE', `Montant entre 1 et ${gnf(reste)}`);
  exiger(d.reference?.trim(), 'REFERENCE_REQUISE', 'Référence du virement obligatoire');
  const a = await compteTiers(q, r.tiers_responsable_id);
  const t = await tresorerieDe(q, 'BANQUE', d.banque);
  const [e] = await comptabiliser(q, acteur, { codeEvt: 'EVT-25', reference: `${r.numero} ${d.reference.trim()}`.slice(0, 60), journalTresorerie: t.journal, libelle: { tiers: r.tiers }, pieceDocumentId: d.pieceDocumentId,
    montants: { RECONNU: 0, ENCAISSE: d.montant }, comptes: { TIERS_RESPONSABLE: { compteId: a.collectif_id, auxiliaireId: a.id }, TRESORERIE: { compteId: t.compteId } } });
  const solde = d.montant === reste;
  await q.query(`UPDATE recours SET montant_encaisse = montant_encaisse + $2, statut = CASE WHEN $3 THEN 'ENCAISSE' ELSE statut END, ecriture_id = $4 WHERE id = $1`, [recoursId, d.montant, solde, e!.id]);
  if (solde) {
    const lignes = (await q.query<{ id: string }>(
      `SELECT l.id FROM ligne_ecriture l JOIN ecriture x ON x.id = l.ecriture_id WHERE l.compte_auxiliaire_id = $1 AND l.lettrage_id IS NULL
          AND (x.id = $2 OR x.libelle LIKE $3)`, [a.id, r.ecriture_reconnaissance_id, `%${r.numero}%`])).rows.map(x => x.id);
    if (lignes.length >= 2) await lettrer(q, a.id, lignes, 'AUTOMATIQUE', null).catch(() => undefined);
  }
  await journaliser(q, { ...acteur.trace(), action: 'MODIFICATION', objetType: 'recours', objetId: recoursId, apres: { encaisse: d.montant, reference: d.reference } });
  return { solde, ecritureId: e!.id };
}

export async function abandonnerRecours(q: Executant, acteur: Acteur, recoursId: string, motif: string) {
  const r = await lireRecours(q, recoursId);
  exiger(r.statut === 'OUVERT', 'STATUT_INVALIDE', 'Seul un recours non reconnu s\'abandonne');
  exiger(motif?.trim(), 'MOTIF_REQUIS', 'Motif obligatoire');
  await q.query(`UPDATE recours SET statut = 'ABANDONNE', motif = $2 WHERE id = $1`, [recoursId, `Abandonné : ${motif.trim()}`.slice(0, 300)]);
  await journaliser(q, { ...acteur.trace(), action: 'MODIFICATION', objetType: 'recours', objetId: recoursId, apres: { abandon: motif } });
}

/** Relance des recours reconnus non encaissés (moteur de notifications). */
export async function relancerRecours(q: Executant) {
  const jours = await entier(q, 'SIN_RELANCE_RECOURS_JOURS');
  const l = (await q.query<{ id: string; numero: string; tiers_responsable_id: string; telephone: string | null; reste: string }>(
    `SELECT r.id, s.numero, r.tiers_responsable_id, t.telephone, r.montant_reconnu - r.montant_encaisse AS reste FROM recours r JOIN sinistre s ON s.id = r.sinistre_id JOIN tiers t ON t.id = r.tiers_responsable_id
      WHERE r.statut = 'RECONNU' AND COALESCE(r.derniere_relance_le, r.modifie_le, r.cree_le) <= now() - make_interval(days => $1) FOR UPDATE OF r`, [jours])).rows;
  for (const r of l) {
    if (r.telephone) await notifier(q, { tiersId: r.tiers_responsable_id, code: 'RELANCE_RECOURS', canal: 'SMS', adresse: r.telephone, objet: { type: 'recours', id: r.id },
      variables: { numero: r.numero, montant: gnf(Number(r.reste)) } }).catch(() => undefined);
    await q.query('UPDATE recours SET derniere_relance_le = now() WHERE id = $1', [r.id]);
  }
  return { relances: l.length };
}

// ---------------------------------------------------------------- provision pour sinistres à payer (clôture)

/** Provision de chaque dossier à la date d'arrêté (dernière valeur du journal des provisions). */
export async function dossiersAProvisionner(q: Executant, fin: string) {
  return (await q.query<{ sinistre_id: string; numero: string; montant: string }>(
    `SELECT DISTINCT ON (m.sinistre_id) m.sinistre_id, s.numero, m.nouvelle_valeur AS montant FROM mouvement_provision m JOIN sinistre s ON s.id = m.sinistre_id
      WHERE m.cree_le < ($1::date + 1) ORDER BY m.sinistre_id, m.cree_le DESC`, [fin])).rows.filter(x => Number(x.montant) > 0);
}

// ---------------------------------------------------------------- consultation

export async function reglementDuDossier(q: Executant, sinistreId: string) {
  const offres = (await q.query(`SELECT id, montant_total, statut, envoyee_le, delai_paiement_jours FROM offre_indemnite WHERE sinistre_id = $1 ORDER BY envoyee_le`, [sinistreId])).rows;
  const parts = (await q.query(
    `SELECT br.id, br.offre_id, br.tiers_id, ${nom('t')} AS beneficiaire, br.quotite, br.montant, br.detail, br.bloque_attente_tutelle, br.accepte_le, br.document_id,
            br.representant_legal_id, (SELECT ${nom('r')} FROM tiers r WHERE r.id = br.representant_legal_id) AS representant, br.ecriture_dette_id IS NOT NULL AS dette,
            o.numero AS ordre, o.statut AS ordre_statut, o.execute_le, br.accepte_le + make_interval(days => oi.delai_paiement_jours) AS echeance
       FROM beneficiaire_reglement br JOIN offre_indemnite oi ON oi.id = br.offre_id JOIN tiers t ON t.id = br.tiers_id LEFT JOIN ordre_paiement o ON o.id = br.ordre_paiement_id
      WHERE oi.sinistre_id = $1 AND br.supprime_le IS NULL ORDER BY oi.envoyee_le, br.montant DESC`, [sinistreId])).rows;
  const recours = (await q.query(
    `SELECT r.id, ${nom('t')} AS tiers, r.montant_reclame, r.montant_reconnu, r.montant_encaisse, r.statut, r.motif, r.derniere_relance_le FROM recours r JOIN tiers t ON t.id = r.tiers_responsable_id
      WHERE r.sinistre_id = $1 ORDER BY r.cree_le`, [sinistreId])).rows;
  // SIN-RG-037 : décès du souscripteur : avenant de changement de souscripteur à proposer
  const suites: string[] = [];
  const s = (await q.query<{ type: string; statut: string; souscripteur: boolean; police_statut: string }>(
    `SELECT s.type, s.statut, p.souscripteur_id = s.victime_id AS souscripteur, p.statut AS police_statut FROM sinistre s JOIN police p ON p.id = s.police_id WHERE s.id = $1`, [sinistreId])).rows[0];
  if (s?.type === 'DECES_ACCIDENTEL' && s.souscripteur && !['RESILIEE', 'ANNULEE', 'EXPIREE'].includes(s.police_statut) && s.statut !== 'REJETE') {
    suites.push('Décès du souscripteur : proposer l\'avenant de changement de souscripteur au conjoint ou à un ayant droit majeur (PROD-RG-046) ; à défaut, la police s\'éteint à l\'échéance, les droits des ayants droit étant maintenus.');
  }
  return { offres, parts, recours, versees: await sommesVersees(q, sinistreId), suites };
}

/** Parts d'indemnité dont le tiers est bénéficiaire ou représentant légal (espace en ligne). */
export async function indemnitesDe(q: Executant, tiersId: string) {
  return (await q.query(
    `SELECT br.id, s.numero, ${nom('t')} AS beneficiaire, br.montant, br.quotite, br.accepte_le, br.bloque_attente_tutelle, br.representant_legal_id = $1 AS en_representation,
            o.statut AS ordre_statut, o.execute_le
       FROM beneficiaire_reglement br JOIN offre_indemnite oi ON oi.id = br.offre_id JOIN sinistre s ON s.id = oi.sinistre_id JOIN tiers t ON t.id = br.tiers_id
       LEFT JOIN ordre_paiement o ON o.id = br.ordre_paiement_id
      WHERE (br.tiers_id = $1 OR br.representant_legal_id = $1) AND br.supprime_le IS NULL ORDER BY oi.envoyee_le DESC LIMIT 50`, [tiersId])).rows;
}

export async function documentDePart(q: Executant, partId: string, tiersId: string) {
  const p = await lirePart(q, partId);
  if (signataireDe(p) !== tiersId && p.tiers_id !== tiersId) throw interdit('Part d\'un autre bénéficiaire');
  return p.document_id;
}
