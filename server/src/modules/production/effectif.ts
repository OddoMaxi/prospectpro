/**
 * Contrats collectifs : profil entreprise, mouvements d'effectif, notice et consentement, désignation déléguée
 * (CDC § 8.6 ; PROD-RG-030, 032, 034, 035, 037 ; ARC-RG-011 ; CA-PROD-11, 13).
 *
 * - Le représentant habilité (gestion de l'effectif) voit, dans son espace, l'effectif, les cartes, les appels de prime,
 *   les paiements et des rapports anonymes (aucune donnée médicale nominative). Il déclare les entrées et les sorties
 *   datées (30 jours au plus en arrière, paramètre) et les changements de collège (effet au 1er du mois suivant).
 * - Entrée : droits ouverts à la date d'effet, carte numérique immédiate, carence applicable ; notice envoyée.
 * - Sortie : à sa date, la personne et ses ayants droit sortent, le motif « sortie de l'effectif » est déposé sur leurs cartes.
 * - Notice d'information (art. 222) remise à chaque adhérent ; consentement écrit à la garantie décès par code (art. 193) :
 *   sans consentement, la garantie décès n'est pas accordée, les autres garanties ne sont pas affectées (CA-PROD-11).
 * - Désignation nominative des bénéficiaires par l'adhérent seulement si le contrat la délègue (CA-PROD-13).
 */
import type { Executant } from '../../db/pool.js';
import { Acteur } from '../../noyau/acteur.js';
import { ErreurMetier, exiger, interdit, nonTrouve } from '../../noyau/erreurs.js';
import { ajouterJours, aujourdhui, dateValide } from '../../noyau/dates.js';
import { journaliser } from '../../moteurs/audit.js';
import { genererDocument } from '../../moteurs/documents.js';
import { notifier } from '../../moteurs/notifications.js';
import { entier } from '../../moteurs/parametres.js';
import { publier } from '../../moteurs/evenements.js';
import { Refus } from '../auth/service.js';
import { confirmerAcceptation, demanderAcceptation } from '../documents/acceptation.js';
import { deposerMotif } from '../droits/blocages.js';
import { creerTiers } from '../referentiels/tiers.js';
import { controlerQuotites } from '../catalogue/service.js';
import { creerCartes } from '../sante/cartes.js';
import { ajouterAdherent, souscrireGaranties } from './collectif.js';

const fr = (d: string) => d.slice(0, 10).split('-').reverse().join('/');
const gnf = (n: number) => `${n.toLocaleString('fr-FR').replace(/ /g, ' ')} GNF`;
/** Auteur d'un mouvement : gestionnaire (utilisateur) ou représentant habilité dans son espace (tiers). */
export type Auteur = { utilisateurId: string } | { tiersId: string };
const systeme = () => new Acteur(null);

// ---------------------------------------------------------------- profil entreprise (PROD-RG-030)

/** Le représentant habilité à gérer l'effectif de ce contrat (sinon refus). */
export async function exigerRepresentant(q: Executant, tiersId: string, policeId: string) {
  const r = await q.query(`SELECT 1 FROM representant_collectif WHERE police_id = $1 AND tiers_id = $2 AND gere_effectif AND date_fin IS NULL AND supprime_le IS NULL`, [policeId, tiersId]);
  if (!r.rowCount) throw interdit('Réservé aux représentants habilités du souscripteur');
}

export async function contratsRepresentes(q: Executant, tiersId: string) {
  return (await q.query(
    `SELECT p.id, p.numero, p.statut, t.nom AS souscripteur, r.fonction, r.gere_effectif, r.declarant,
            (SELECT count(*)::int FROM adhesion ad WHERE ad.police_id = p.id AND ad.date_sortie IS NULL) AS adherents
       FROM representant_collectif r JOIN police p ON p.id = r.police_id JOIN tiers t ON t.id = p.souscripteur_id
      WHERE r.tiers_id = $1 AND r.date_fin IS NULL AND r.supprime_le IS NULL ORDER BY t.nom`, [tiersId])).rows;
}

/** Espace du souscripteur : effectif, cartes, appels, paiements, rapports anonymes par collège. */
export async function espaceEntreprise(q: Executant, tiersId: string, policeId: string) {
  await exigerRepresentant(q, tiersId, policeId);
  const p = (await q.query(`SELECT p.id, p.numero, p.statut, p.designation_deleguee, t.nom AS souscripteur, p.nature_lien_collectif FROM police p JOIN tiers t ON t.id = p.souscripteur_id WHERE p.id = $1`, [policeId])).rows[0];
  const colleges = (await q.query(`SELECT code, libelle FROM college WHERE police_id = $1 AND supprime_le IS NULL ORDER BY code`, [policeId])).rows;
  const adherents = (await q.query(
    `SELECT ad.id, ad.numero_adherent, trim(COALESCE(t.prenoms, '') || ' ' || t.nom) AS nom, co.code AS college, ad.date_entree, ad.date_sortie,
            (SELECT count(*)::int FROM police_assure x WHERE x.adhesion_id = ad.id AND x.qualite <> 'ADHERENT' AND (x.date_sortie IS NULL OR x.date_sortie > current_date)) AS ayants_droit,
            (SELECT c.numero FROM carte_assure c JOIN police_assure x ON x.id = c.police_assure_id WHERE x.adhesion_id = ad.id AND x.qualite = 'ADHERENT' AND c.statut = 'ACTIVE' LIMIT 1) AS carte,
            (SELECT m.type || ' au ' || to_char(m.date_effet, 'DD/MM/YYYY') FROM mouvement_effectif m WHERE m.adhesion_id = ad.id AND m.applique_le IS NULL ORDER BY m.date_effet LIMIT 1) AS mouvement_en_attente
       FROM adhesion ad JOIN tiers t ON t.id = ad.tiers_id JOIN college co ON co.id = ad.college_id WHERE ad.police_id = $1 AND ad.supprime_le IS NULL ORDER BY ad.numero_adherent`, [policeId])).rows;
  const appels = (await q.query(`SELECT id, numero, type, montant, montant_recu, statut, echeance FROM appel_prime WHERE police_id = $1 AND statut <> 'ANNULE' ORDER BY emis_le DESC`, [policeId])).rows;
  const paiements = (await q.query(
    `SELECT e.cree_le, e.montant, e.reference_externe, a.numero AS appel FROM encaissement_attente e JOIN appel_prime a ON a.id = e.appel_prime_id WHERE a.police_id = $1 ORDER BY e.cree_le DESC`, [policeId])).rows;
  // Rapports anonymes : effectif et consommation agrégés par collège, jamais nominatifs ni médicaux
  const rapport = (await q.query(
    `SELECT co.code, co.libelle, count(DISTINCT pa.id)::int AS personnes,
            COALESCE(sum(cg.montant_consomme) FILTER (WHERE cg.niveau = 'PERSONNE'), 0)::bigint AS consomme,
            COALESCE(sum(cg.actes_consommes) FILTER (WHERE cg.niveau = 'PERSONNE'), 0)::int AS prestations
       FROM college co LEFT JOIN adhesion ad ON ad.college_id = co.id AND ad.date_sortie IS NULL LEFT JOIN police_assure pa ON pa.adhesion_id = ad.id AND pa.date_sortie IS NULL
       LEFT JOIN compteur_garantie cg ON cg.police_assure_id = pa.id WHERE co.police_id = $1 GROUP BY co.id ORDER BY co.code`, [policeId])).rows;
  return { ...p, colleges, adherents, appels, paiements, rapport };
}

// ---------------------------------------------------------------- mouvements d'effectif (PROD-RG-032, 034)

async function adhesionDe(q: Executant, adhesionId: string) {
  const a = (await q.query<{ id: string; police_id: string; tiers_id: string; college_id: string; date_entree: string; date_sortie: string | null; statut: string; date_fin: string }>(
    `SELECT ad.id, ad.police_id, ad.tiers_id, ad.college_id, ad.date_entree::text, ad.date_sortie::text, p.statut,
            (SELECT max(pp.date_fin)::text FROM police_periode pp WHERE pp.police_id = p.id) AS date_fin
       FROM adhesion ad JOIN police p ON p.id = ad.police_id WHERE ad.id = $1 FOR UPDATE OF ad`, [adhesionId])).rows[0];
  if (!a) throw nonTrouve('Adhésion');
  return a;
}

async function controlerAuteur(q: Executant, auteur: Auteur, policeId: string) {
  if ('tiersId' in auteur) await exigerRepresentant(q, auteur.tiersId, policeId);
}

async function controlerDate(q: Executant, dateEffet: string, dateFin: string) {
  exiger(dateValide(dateEffet), 'DATE_INVALIDE', 'Date d\'effet invalide');
  const jours = await entier(q, 'PROD_MOUVEMENT_RETROACTIF_JOURS');
  exiger(dateEffet >= ajouterJours(aujourdhui(), -jours), 'DATE_TROP_ANCIENNE', `Date d'effet antérieure de plus de ${jours} jours à la déclaration (PROD-RG-032)`);
  exiger(dateEffet <= dateFin, 'DATE_HORS_PERIODE', 'Date d\'effet après l\'échéance du contrat');
}

async function mouvement(q: Executant, auteur: Auteur, d: { adhesionId: string; type: 'ENTREE' | 'SORTIE' | 'CHANGEMENT_COLLEGE'; dateEffet: string; collegeCibleId?: string; motif?: string; applique: boolean }) {
  const r = await q.query<{ id: string }>(
    `INSERT INTO mouvement_effectif (adhesion_id, type, date_effet, declare_le, declare_par, declare_par_tiers_id, college_cible_id, motif, applique_le)
     VALUES ($1,$2,$3,now(),$4,$5,$6,$7,CASE WHEN $8 THEN now() END) RETURNING id`,
    [d.adhesionId, d.type, d.dateEffet, 'utilisateurId' in auteur ? auteur.utilisateurId : null, 'tiersId' in auteur ? auteur.tiersId : null, d.collegeCibleId ?? null, d.motif ?? null, d.applique]);
  return r.rows[0]!.id;
}

export interface Identite { nom: string; prenoms?: string; dateNaissance: string; telephone?: string }

/**
 * Entrée d'un adhérent (et de ses ayants droit) dans un contrat émis : droits à la date d'effet, carte numérique
 * immédiate, notice et demande de consentement envoyées. Nature du lien exigée (art. 219).
 */
export async function declarerEntree(q: Executant, acteur: Acteur, auteur: Auteur, policeId: string, d: {
  tiersId?: string; identite?: Identite; college: string; natureLien: string; dateEffet: string; ayantsDroit?: { tiersId?: string; identite?: Identite; qualite: 'CONJOINT' | 'ENFANT' }[];
}) {
  await controlerAuteur(q, auteur, policeId);
  const p = (await q.query<{ statut: string; date_fin: string }>(`SELECT p.statut, (SELECT max(date_fin)::text FROM police_periode WHERE police_id = p.id) AS date_fin FROM police p WHERE p.id = $1 AND p.contrat_collectif FOR UPDATE`, [policeId])).rows[0];
  if (!p) throw nonTrouve('Contrat collectif');
  exiger(p.statut === 'ACTIVE', 'CONTRAT_NON_ACTIF', 'Les mouvements d\'effectif portent sur un contrat émis et en vigueur');
  await controlerDate(q, d.dateEffet, p.date_fin);
  const personne = async (x: { tiersId?: string; identite?: Identite }) => x.tiersId ?? creerTiers(q, acteur, {
    nature: 'PHYSIQUE', nom: x.identite!.nom.trim().toUpperCase(), prenoms: x.identite!.prenoms?.trim(), date_naissance: x.identite!.dateNaissance, telephone: x.identite!.telephone });
  exiger(d.tiersId || d.identite, 'PERSONNE_REQUISE', 'Adhérent à désigner');
  const tiersId = await personne(d);
  const ayants = [];
  for (const a of d.ayantsDroit ?? []) ayants.push({ tiersId: await personne(a), qualite: a.qualite });
  const r = await ajouterAdherent(q, acteur, policeId, { tiersId, college: d.college, natureLien: d.natureLien, ayantsDroit: ayants }, d.dateEffet);
  await souscrireGaranties(q, acteur, policeId, d.dateEffet, r.adhesionId);
  await mouvement(q, auteur, { adhesionId: r.adhesionId, type: 'ENTREE', dateEffet: d.dateEffet, applique: true });
  const cartes = await creerCartes(q, acteur, policeId);
  await envoyerNotice(q, acteur, r.adhesionId);
  await publier(q, acteur, { type: 'ADHERENT_ENTRE', objet: { type: 'adhesion', id: r.adhesionId }, charge: { police: policeId, dateEffet: d.dateEffet }, cleIdempotence: `adhesion:${r.adhesionId}:entree` });
  return { ...r, cartes: cartes.length };
}

/** Sortie de l'adhérent et de ses ayants droit à la date d'effet ; motif « sortie de l'effectif » déposé à cette date. */
export async function declarerSortie(q: Executant, acteur: Acteur, auteur: Auteur, adhesionId: string, d: { dateEffet: string; motif: string }) {
  const a = await adhesionDe(q, adhesionId);
  await controlerAuteur(q, auteur, a.police_id);
  exiger(a.statut === 'ACTIVE', 'CONTRAT_NON_ACTIF', 'Contrat non en vigueur');
  exiger(!a.date_sortie, 'DEJA_SORTI', 'Adhérent déjà sorti de l\'effectif', 409);
  exiger(d.motif?.trim(), 'MOTIF_REQUIS', 'Motif de la sortie obligatoire');
  await controlerDate(q, d.dateEffet, a.date_fin);
  exiger(d.dateEffet >= a.date_entree, 'DATE_INVALIDE', 'La sortie suit l\'entrée');
  await q.query('UPDATE adhesion SET date_sortie = $2 WHERE id = $1', [adhesionId, d.dateEffet]);
  await q.query(`UPDATE police_assure SET date_sortie = $2, motif_sortie = 'SORTIE_EFFECTIF' WHERE adhesion_id = $1 AND date_sortie IS NULL`, [adhesionId, d.dateEffet]);
  const applique = d.dateEffet <= aujourdhui();
  const id = await mouvement(q, auteur, { adhesionId, type: 'SORTIE', dateEffet: d.dateEffet, motif: d.motif.trim(), applique });
  if (applique) await bloquerSortie(q, acteur, adhesionId, d.motif.trim());
  await publier(q, acteur, { type: 'ADHERENT_SORTI', objet: { type: 'adhesion', id: adhesionId }, charge: { police: a.police_id, dateEffet: d.dateEffet }, cleIdempotence: `adhesion:${adhesionId}:sortie` });
  return { mouvementId: id, bloqueeLe: applique ? aujourdhui() : d.dateEffet };
}

/** ARC-RG-011 : motif « sortie de l'effectif » sur les cartes en cours de l'adhérent et de ses ayants droit. */
async function bloquerSortie(q: Executant, acteur: Acteur, adhesionId: string, motif: string) {
  const cartes = (await q.query<{ id: string }>(
    `SELECT c.id FROM carte_assure c JOIN police_assure pa ON pa.id = c.police_assure_id WHERE pa.adhesion_id = $1 AND c.statut = 'ACTIVE' AND c.supprime_le IS NULL`, [adhesionId])).rows;
  for (const c of cartes) {
    const deja = await q.query(`SELECT 1 FROM motif_blocage m JOIN motif_blocage_ref r ON r.id = m.motif_ref_id WHERE r.code = 'SORTIE_EFFECTIF' AND m.carte_assure_id = $1 AND m.date_fin IS NULL`, [c.id]);
    if (!deja.rowCount) await deposerMotif(q, acteur, { carteId: c.id, code: 'SORTIE_EFFECTIF', justification: `Sortie de l'effectif : ${motif}`, module: 'ENTREPRISE' });
  }
}

/** PROD-RG-034 : changement de collège au 1er du mois suivant ; la différence de prime est reprise en régularisation. */
export async function changerCollege(q: Executant, acteur: Acteur, auteur: Auteur, adhesionId: string, college: string) {
  const a = await adhesionDe(q, adhesionId);
  await controlerAuteur(q, auteur, a.police_id);
  exiger(a.statut === 'ACTIVE' && !a.date_sortie, 'STATUT_INVALIDE', 'Adhérent d\'un contrat en vigueur');
  const c = (await q.query<{ id: string }>('SELECT id FROM college WHERE police_id = $1 AND code = $2 AND supprime_le IS NULL', [a.police_id, college.toUpperCase()])).rows[0];
  exiger(c, 'COLLEGE_INCONNU', `Collège ${college} inconnu`);
  exiger(c.id !== a.college_id, 'MEME_COLLEGE', 'L\'adhérent est déjà dans ce collège');
  const d = new Date(`${aujourdhui()}T00:00:00Z`); d.setUTCMonth(d.getUTCMonth() + 1, 1);
  const dateEffet = d.toISOString().slice(0, 10);
  exiger(dateEffet <= a.date_fin, 'DATE_HORS_PERIODE', 'Le changement prendrait effet après l\'échéance : il se fera au renouvellement');
  await q.query(`UPDATE mouvement_effectif SET applique_le = now(), motif = 'Remplacé par un nouveau changement' WHERE adhesion_id = $1 AND type = 'CHANGEMENT_COLLEGE' AND applique_le IS NULL`, [adhesionId]);
  const id = await mouvement(q, auteur, { adhesionId, type: 'CHANGEMENT_COLLEGE', dateEffet, collegeCibleId: c.id, applique: false });
  await journaliser(q, { ...acteur.trace(), action: 'MODIFICATION', objetType: 'adhesion', objetId: adhesionId, apres: { college, dateEffet } });
  return { mouvementId: id, dateEffet };
}

/** Traitement planifié : changements de collège et blocages de sortie arrivés à leur date. */
export async function appliquerMouvements(q: Executant, acteur: Acteur = systeme()) {
  const l = (await q.query<{ id: string; adhesion_id: string; type: string; college_cible_id: string | null; motif: string | null }>(
    `SELECT id, adhesion_id, type, college_cible_id, motif FROM mouvement_effectif WHERE applique_le IS NULL AND date_effet <= current_date ORDER BY date_effet FOR UPDATE`)).rows;
  for (const m of l) {
    if (m.type === 'CHANGEMENT_COLLEGE') await q.query('UPDATE adhesion SET college_id = $2 WHERE id = $1', [m.adhesion_id, m.college_cible_id]);
    if (m.type === 'SORTIE') await bloquerSortie(q, acteur, m.adhesion_id, m.motif ?? 'sortie');
    await q.query('UPDATE mouvement_effectif SET applique_le = now() WHERE id = $1', [m.id]);
  }
  return { appliques: l.length };
}

// ---------------------------------------------------------------- notice et consentement (PROD-RG-035, CA-PROD-11)

/** Notice d'information de l'adhérent (art. 222), envoyée par SMS vers son espace (lien sécurisé). */
export async function envoyerNotice(q: Executant, acteur: Acteur, adhesionId: string) {
  const a = (await q.query<{ police: string; police_id: string; souscripteur: string; adherent: string; tiers_id: string; telephone: string | null; formule_id: string; formule: string; clause: string; date_entree: string }>(
    `SELECT p.numero AS police, p.id AS police_id, ts.nom AS souscripteur, trim(COALESCE(t.prenoms, '') || ' ' || t.nom) AS adherent, t.id AS tiers_id, t.telephone, co.formule_id, f.libelle AS formule,
            p.clause_collective AS clause, ad.date_entree::text
       FROM adhesion ad JOIN police p ON p.id = ad.police_id JOIN tiers ts ON ts.id = p.souscripteur_id JOIN tiers t ON t.id = ad.tiers_id JOIN college co ON co.id = ad.college_id
       JOIN formule f ON f.id = co.formule_id WHERE ad.id = $1`, [adhesionId])).rows[0]!;
  const garanties = (await q.query<{ libelle: string; plafond: string | null; capital: string | null; taux_prise_en_charge: string; carence_jours: number }>(
    'SELECT libelle, plafond, capital, taux_prise_en_charge, carence_jours FROM garantie WHERE formule_id = $1 AND supprime_le IS NULL ORDER BY code', [a.formule_id])).rows;
  const exclusions = (await q.query<{ libelle: string }>(`SELECT e.libelle FROM exclusion e JOIN police p ON p.produit_id = e.produit_id WHERE p.id = $1 AND e.supprime_le IS NULL ORDER BY e.libelle`, [a.police_id])).rows;
  const doc = await genererDocument(q, acteur, { modeleCode: 'NOTICE_ADHERENT', typeDocument: 'NOTICE_INFORMATION', objet: { type: 'adhesion', id: adhesionId }, variables: {
    police: a.police, souscripteur: a.souscripteur, adherent: a.adherent, formule: a.formule, date_entree: fr(a.date_entree), clause: a.clause,
    garanties: garanties.map(g => ({ libelle: g.libelle, montant: g.capital ? `capital ${gnf(Number(g.capital))}` : g.plafond ? `plafond ${gnf(Number(g.plafond))}` : 'sans plafond',
      taux: `${Math.round(Number(g.taux_prise_en_charge) * 100)} %`, carence: `${g.carence_jours} jours` })),
    exclusions: exclusions.length ? exclusions.map(e => ({ libelle: e.libelle })) : [{ libelle: 'Aucune exclusion particulière au-delà des conditions générales' }],
  } });
  await q.query('UPDATE adhesion SET notice_document_id = $2 WHERE id = $1', [adhesionId, doc.id]);
  if (a.telephone) await notifier(q, { tiersId: a.tiers_id, code: 'NOTICE_ADHERENT', canal: 'SMS', adresse: a.telephone, objet: { type: 'adhesion', id: adhesionId },
    variables: { adherent: a.adherent, souscripteur: a.souscripteur } }).catch(() => undefined);
  return doc.id;
}

/** Adhésions de l'assuré (espace) : notice, consentement décès, désignation. */
export async function adhesionsDe(q: Executant, tiersId: string) {
  return (await q.query(
    `SELECT ad.id, ad.numero_adherent, p.numero AS police, ts.nom AS souscripteur, p.designation_deleguee, p.clause_collective, ad.notice_document_id,
            EXISTS (SELECT 1 FROM consentement_assure c JOIN police_assure pa ON pa.id = c.police_assure_id WHERE pa.adhesion_id = ad.id AND pa.qualite = 'ADHERENT' AND c.type = 'GARANTIE_DECES') AS consenti,
            (SELECT json_agg(json_build_object('nom', trim(COALESCE(tb.prenoms, '') || ' ' || tb.nom), 'quotite', b.quotite) ORDER BY b.rang) FROM designation_version dv
               JOIN beneficiaire b ON b.designation_version_id = dv.id JOIN tiers tb ON tb.id = b.tiers_id JOIN police_assure pa ON pa.id = dv.police_assure_id
              WHERE pa.adhesion_id = ad.id AND dv.version = (SELECT max(version) FROM designation_version x WHERE x.police_assure_id = dv.police_assure_id)) AS beneficiaires
       FROM adhesion ad JOIN police p ON p.id = ad.police_id JOIN tiers ts ON ts.id = p.souscripteur_id
      WHERE ad.tiers_id = $1 AND ad.date_sortie IS NULL AND p.statut = 'ACTIVE' ORDER BY p.numero`, [tiersId])).rows;
}

async function adhesionDeLAssure(q: Executant, tiersId: string, adhesionId: string) {
  const a = (await q.query<{ notice_document_id: string | null; police_id: string; pa_id: string; designation_deleguee: boolean; designation_en_attente: { documentId: string; liste: { tiersId: string; quotite: number }[] } | null; numero_adherent: string; police: string }>(
    `SELECT ad.notice_document_id, ad.police_id, pa.id AS pa_id, p.designation_deleguee, ad.designation_en_attente, ad.numero_adherent, p.numero AS police
       FROM adhesion ad JOIN police p ON p.id = ad.police_id JOIN police_assure pa ON pa.adhesion_id = ad.id AND pa.qualite = 'ADHERENT'
      WHERE ad.id = $1 AND ad.tiers_id = $2 AND ad.date_sortie IS NULL FOR UPDATE OF ad`, [adhesionId, tiersId])).rows[0];
  if (!a) throw nonTrouve('Votre adhésion');
  return a;
}

/** Code de consentement envoyé au téléphone vérifié de l'adhérent, lié à la notice présentée. */
export async function demanderConsentement(q: Executant, tiersId: string, adhesionId: string) {
  const a = await adhesionDeLAssure(q, tiersId, adhesionId);
  exiger(a.notice_document_id, 'NOTICE_ABSENTE', 'Notice d\'information non encore établie');
  return demanderAcceptation(q, systeme(), a.notice_document_id!, tiersId);
}

/** Consentement écrit à la garantie décès (art. 193) : la garantie décès est accordée à l'adhérent. */
export async function confirmerConsentement(q: Executant, tiersId: string, adhesionId: string, code: string) {
  const a = await adhesionDeLAssure(q, tiersId, adhesionId);
  exiger(a.notice_document_id, 'NOTICE_ABSENTE', 'Notice d\'information non encore établie');
  const r = await confirmerAcceptation(q, systeme(), { documentId: a.notice_document_id!, signataireId: tiersId, code, assiste: false });
  if (r instanceof Refus) return r;
  const capital = (await q.query<{ capital: string | null }>(`SELECT gs.capital FROM garantie_souscrite gs JOIN garantie g ON g.id = gs.garantie_id WHERE gs.police_assure_id = $1 AND g.type = 'DECES' LIMIT 1`, [a.pa_id])).rows[0]?.capital ?? null;
  await q.query(`INSERT INTO consentement_assure (police_assure_id, type, capital_mentionne, preuve_id, donne_le) VALUES ($1,'GARANTIE_DECES',$2,$3,now())`, [a.pa_id, capital, r.preuveId]);
  await q.query(`UPDATE garantie_souscrite gs SET accordee = true, motif_refus = NULL FROM garantie g WHERE g.id = gs.garantie_id AND gs.police_assure_id = $1 AND g.type = 'DECES'`, [a.pa_id]);
  await q.query('UPDATE adhesion SET notice_preuve_id = $2 WHERE id = $1', [adhesionId, r.preuveId]);
  await journaliser(q, { action: 'VALIDATION', objetType: 'adhesion', objetId: adhesionId, apres: { consentementDeces: true, preuve: r.preuveId } });
  return { consenti: true };
}

// ---------------------------------------------------------------- désignation déléguée (PROD-RG-037, CA-PROD-13)

/** L'adhérent désigne nominativement ses bénéficiaires, si le contrat le lui délègue ; avenant présenté, code envoyé. */
export async function preparerDesignation(q: Executant, tiersId: string, adhesionId: string, liste: { tiersId: string; quotite: number }[]) {
  const a = await adhesionDeLAssure(q, tiersId, adhesionId);
  exiger(a.designation_deleguee, 'DESIGNATION_NON_DELEGUEE', 'Le souscripteur n\'a pas délégué la désignation des bénéficiaires : la clause collective s\'applique');
  controlerQuotites(liste.map(b => b.quotite));
  const noms = new Map((await q.query<{ id: string; nom: string }>(`SELECT id, trim(COALESCE(prenoms, '') || ' ' || nom) AS nom FROM tiers WHERE id = ANY($1)`, [liste.map(b => b.tiersId)])).rows.map(t => [t.id, t.nom]));
  exiger(noms.size === new Set(liste.map(b => b.tiersId)).size, 'BENEFICIAIRE_INCONNU', 'Bénéficiaire inconnu');
  const doc = await genererDocument(q, systeme(), { modeleCode: 'AVENANT_BENEFICIAIRES', typeDocument: 'DESIGNATION_BENEFICIAIRES', objet: { type: 'adhesion', id: adhesionId }, variables: {
    numero: `${a.police}-${a.numero_adherent}`, police: a.police, beneficiaires: liste.map((b, i) => ({ nom: noms.get(b.tiersId)!, quotite: `${b.quotite} %`, rang: String(i + 1) })) } });
  await q.query('UPDATE adhesion SET designation_en_attente = $2 WHERE id = $1', [adhesionId, JSON.stringify({ documentId: doc.id, liste })]);
  return { documentId: doc.id, ...(await demanderAcceptation(q, systeme(), doc.id, tiersId)) };
}

export async function confirmerDesignation(q: Executant, tiersId: string, adhesionId: string, code: string) {
  const a = await adhesionDeLAssure(q, tiersId, adhesionId);
  exiger(a.designation_deleguee, 'DESIGNATION_NON_DELEGUEE', 'Désignation non déléguée');
  exiger(a.designation_en_attente, 'AUCUNE_DESIGNATION', 'Aucune désignation à confirmer');
  const { documentId, liste } = a.designation_en_attente!;
  const r = await confirmerAcceptation(q, systeme(), { documentId, signataireId: tiersId, code, assiste: false });
  if (r instanceof Refus) return r;
  const version = Number((await q.query<{ v: number }>('SELECT COALESCE(max(version), 0)::int AS v FROM designation_version WHERE police_id = $1 AND police_assure_id = $2', [a.police_id, a.pa_id])).rows[0]!.v) + 1;
  const v = await q.query<{ id: string }>(`INSERT INTO designation_version (police_id, police_assure_id, version, mode, date_effet, preuve_id) VALUES ($1,$2,$3,'NOMINATIVE',now(),$4) RETURNING id`,
    [a.police_id, a.pa_id, version, r.preuveId]);
  for (const [i, b] of liste.entries()) await q.query('INSERT INTO beneficiaire (designation_version_id, tiers_id, quotite, rang, acceptant) VALUES ($1,$2,$3,$4,false)', [v.rows[0]!.id, b.tiersId, b.quotite, i + 1]);
  await q.query('UPDATE adhesion SET designation_en_attente = NULL WHERE id = $1', [adhesionId]);
  await journaliser(q, { action: 'VALIDATION', objetType: 'adhesion', objetId: adhesionId, apres: { designation: version, beneficiaires: liste.length } });
  return { version };
}

