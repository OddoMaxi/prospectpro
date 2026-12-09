/**
 * Tableaux de bord par département (CDC § 14.2 ; DIG-RG-006).
 *
 * Chaque tableau de bord est calculé à la demande sur une période (par défaut, depuis le début de l'année) à partir
 * des données de gestion et de la comptabilité validée : indicateurs clés et tableaux de détail. L'accès est donné
 * par un droit par tableau (TABLEAU_BORD_*), paramétrable dans la matrice des habilitations. La dématérialisation
 * (part des acceptations électroniques, des pièces déposées numériquement, impressions et courriers papier) est
 * suivie par bureau et par canal.
 */
import type { Executant } from '../../db/pool.js';
import { ErreurMetier, exiger } from '../../noyau/erreurs.js';
import { ajouterJours, aujourdhui, dateValide } from '../../noyau/dates.js';
import { soldesTresorerie } from '../finances/tresorerie.js';
import { indicateursReclamations } from '../reclamations/service.js';
import type { Colonne, Valeur } from '../comptabilite/editions.js';

export interface Indicateur { libelle: string; valeur: number | string | null; unite?: string; aide?: string; alerte?: boolean }
export interface Tableau { titre: string; colonnes: Colonne[]; lignes: Record<string, Valeur>[] }
export interface TableauDeBord { code: string; titre: string; du: string; au: string; indicateurs: Indicateur[]; tableaux: Tableau[] }

export const TABLEAUX_DE_BORD: Record<string, { titre: string; fonction: string }> = {
  DG: { titre: 'Direction générale', fonction: 'TABLEAU_BORD_DG' },
  COMMERCIAL: { titre: 'Commercial', fonction: 'TABLEAU_BORD_COMMERCIAL' },
  PRODUCTION: { titre: 'Production', fonction: 'TABLEAU_BORD_PRODUCTION' },
  SANTE: { titre: 'Santé', fonction: 'TABLEAU_BORD_SANTE' },
  SINISTRES: { titre: 'Sinistres', fonction: 'TABLEAU_BORD_SINISTRES' },
  FINANCES: { titre: 'Finances', fonction: 'TABLEAU_BORD_FINANCES' },
  CONFORMITE: { titre: 'Conformité', fonction: 'TABLEAU_BORD_CONFORMITE' },
  DEMATERIALISATION: { titre: 'Dématérialisation (tous départements)', fonction: '*' },
};

const n = (v: unknown) => Number(v ?? 0);
const pct = (a: number, b: number) => (b ? Math.round(a * 1000 / b) / 10 : null);
const VALIDEE = `e.statut = 'VALIDEE' AND e.supprime_le IS NULL`;
const col = (cle: string, libelle: string, nombre = false): Colonne => ({ cle, libelle, nombre });
const jours = (a: string, b: string) => Math.round((Date.parse(`${b}T00:00:00Z`) - Date.parse(`${a}T00:00:00Z`)) / 86_400_000) + 1;

/** Primes acquises sur [du, au] par produit : prime nette de chaque période au prorata des jours courus dans l'intervalle. */
async function primesAcquisesParProduit(q: Executant, du: string, au: string) {
  const r = (await q.query<{ produit_id: string; prime_nette: string; date_debut: string; date_fin: string }>(
    `SELECT po.produit_id, pp.prime_nette, pp.date_debut::text, pp.date_fin::text FROM police_periode pp JOIN police po ON po.id = pp.police_id
      WHERE po.statut <> 'ANNULEE' AND pp.date_debut <= $2 AND pp.date_fin >= $1`, [du, au])).rows;
  const m = new Map<string, number>();
  for (const x of r) {
    const de = x.date_debut > du ? x.date_debut : du, a = x.date_fin < au ? x.date_fin : au;
    m.set(x.produit_id, (m.get(x.produit_id) ?? 0) + Math.round(n(x.prime_nette) * jours(de, a) / jours(x.date_debut, x.date_fin)));
  }
  return m;
}

async function dg(q: Executant, du: string, au: string): Promise<Omit<TableauDeBord, 'code' | 'titre' | 'du' | 'au'>> {
  const primes = (await q.query<{ emises: string; encaissees: string }>(
    `SELECT COALESCE(sum(prime_totale) FILTER (WHERE statut <> 'ANNULEE'), 0)::bigint AS emises, COALESCE(sum(prime_totale) FILTER (WHERE statut = 'SOLDEE'), 0)::bigint AS encaissees
       FROM quittance WHERE cree_le::date BETWEEN $1 AND $2`, [du, au])).rows[0]!;
  const acquises = await primesAcquisesParProduit(q, du, au);
  const produits = (await q.query<{ id: string; libelle: string; sante: string; sinistres: string; polices: number }>(
    `SELECT pr.id, pr.libelle,
            (SELECT COALESCE(sum(f.montant_compagnie), 0) FROM facture_prestation f JOIN police_assure pa ON pa.id = f.police_assure_id JOIN police po ON po.id = pa.police_id
              WHERE po.produit_id = pr.id AND f.statut_controle <> 'REJETEE' AND f.date_acte BETWEEN $1 AND $2)::bigint AS sante,
            (SELECT COALESCE(sum(d.montant_total), 0) FROM decision_sinistre d JOIN sinistre s ON s.id = d.sinistre_id JOIN police po ON po.id = s.police_id JOIN demande_validation dv ON dv.id = d.demande_validation_id
              WHERE po.produit_id = pr.id AND d.decision = 'ACCEPTE' AND dv.statut = 'VALIDE' AND d.cree_le::date BETWEEN $1 AND $2)::bigint AS sinistres,
            (SELECT count(*)::int FROM police po WHERE po.produit_id = pr.id AND po.statut = 'ACTIVE') AS polices
       FROM produit pr WHERE pr.supprime_le IS NULL ORDER BY pr.libelle`, [du, au])).rows;
  const lignes = produits.map(p => {
    const charge = n(p.sante) + n(p.sinistres), a = acquises.get(p.id) ?? 0;
    return { produit: p.libelle, polices: p.polices, acquises: a, sinistres: charge, sp: pct(charge, a) === null ? '—' : `${pct(charge, a)} %` };
  }).filter(l => l.polices || l.acquises || l.sinistres);
  const t = await soldesTresorerie(q);
  const prov = (await q.query<{ type: string; montant: string; mois: string }>(
    `SELECT pc.type, sum(pc.montant)::bigint AS montant, p.mois FROM provision_calcul pc JOIN periode p ON p.id = pc.periode_id
      WHERE p.mois = (SELECT max(p2.mois) FROM periode p2 JOIN provision_calcul x ON x.periode_id = p2.id WHERE p2.mois <= to_char($1::date, 'YYYY-MM')) GROUP BY pc.type, p.mois`, [au])).rows;
  // Évolution du portefeuille : polices couvertes à chaque fin de mois des 12 derniers mois
  const evolution = (await q.query<{ mois: string; polices: number; personnes: number }>(
    `SELECT to_char(m, 'YYYY-MM') AS mois,
            (SELECT count(DISTINCT pp.police_id)::int FROM police_periode pp JOIN police po ON po.id = pp.police_id WHERE po.statut <> 'ANNULEE' AND (m + interval '1 month - 1 day')::date BETWEEN pp.date_debut AND pp.date_fin) AS polices,
            (SELECT count(*)::int FROM police_assure pa JOIN police po ON po.id = pa.police_id WHERE po.statut NOT IN ('ANNULEE', 'PROPOSITION') AND pa.date_entree <= (m + interval '1 month - 1 day')::date
                AND (pa.date_sortie IS NULL OR pa.date_sortie > (m + interval '1 month - 1 day')::date)) AS personnes
       FROM generate_series(date_trunc('month', $1::date) - interval '11 months', date_trunc('month', $1::date), interval '1 month') m ORDER BY 1`, [au])).rows;
  const totalAcquises = lignes.reduce((s, l) => s + l.acquises, 0), totalCharge = lignes.reduce((s, l) => s + l.sinistres, 0);
  return {
    indicateurs: [
      { libelle: 'Primes émises', valeur: n(primes.emises), unite: 'GNF' }, { libelle: 'Primes encaissées', valeur: n(primes.encaissees), unite: 'GNF' },
      { libelle: 'Sinistralité (sinistres / primes acquises)', valeur: pct(totalCharge, totalAcquises), unite: '%' },
      { libelle: 'Trésorerie', valeur: t.comptes.reduce((s, c) => s + c.solde, 0), unite: 'GNF' },
      { libelle: `Provisions techniques${prov[0] ? ` (${prov[0].mois.slice(5)}/${prov[0].mois.slice(0, 4)})` : ''}`, valeur: prov.reduce((s, p) => s + n(p.montant), 0), unite: 'GNF', aide: prov.map(p => `${p.type} ${n(p.montant).toLocaleString('fr-FR')}`).join(' ; ') || 'aucune clôture' },
      { libelle: 'Polices couvertes en fin de mois', valeur: evolution.at(-1)?.polices ?? 0, aide: 'période de garantie en cours au dernier jour du mois' },
    ],
    tableaux: [
      { titre: 'Sinistralité par produit', colonnes: [col('produit', 'Produit'), col('polices', 'Polices actives', true), col('acquises', 'Primes acquises', true), col('sinistres', 'Sinistres', true), col('sp', 'S/P')], lignes },
      { titre: 'Évolution du portefeuille (fin de mois)', colonnes: [col('mois', 'Mois'), col('polices', 'Polices', true), col('personnes', 'Personnes couvertes', true)],
        lignes: evolution.map(e => ({ mois: `${e.mois.slice(5)}/${e.mois.slice(0, 4)}`, polices: e.polices, personnes: e.personnes })) },
      { titre: 'Trésorerie par compte', colonnes: [col('nom', 'Compte'), col('numero', 'N°'), col('solde', 'Solde', true)], lignes: t.comptes.map(c => ({ nom: c.nom, numero: c.numero, solde: c.solde })) },
    ],
  };
}

async function commercial(q: Executant, du: string, au: string): Promise<Omit<TableauDeBord, 'code' | 'titre' | 'du' | 'au'>> {
  const parBureau = (await q.query<{ bureau: string; polices: number; primes: string }>(
    `SELECT b.nom AS bureau, count(DISTINCT po.id)::int AS polices, COALESCE(sum(qt.prime_totale), 0)::bigint AS primes
       FROM police po JOIN bureau b ON b.id = po.bureau_emetteur_id LEFT JOIN quittance qt ON qt.police_id = po.id AND qt.type = 'EMISSION' AND qt.statut <> 'ANNULEE'
      WHERE po.statut <> 'PROPOSITION' AND po.date_premiere_effet BETWEEN $1 AND $2 GROUP BY b.nom ORDER BY 3 DESC`, [du, au])).rows;
  const parAgent = (await q.query<{ agent: string; role: string; polices: number; primes: string }>(
    `SELECT trim(t.nom || ' ' || COALESCE(t.prenoms, '')) AS agent, i.role, count(DISTINCT po.id)::int AS polices, COALESCE(sum(qt.prime_totale), 0)::bigint AS primes
       FROM police_intervenant pi JOIN intervenant i ON i.id = pi.intervenant_id JOIN tiers t ON t.id = i.tiers_id JOIN police po ON po.id = pi.police_id
       LEFT JOIN quittance qt ON qt.police_id = po.id AND qt.type = 'EMISSION' AND qt.statut <> 'ANNULEE'
      WHERE pi.qualite = 'TITULAIRE' AND po.statut <> 'PROPOSITION' AND po.date_premiere_effet BETWEEN $1 AND $2 GROUP BY 1, 2 ORDER BY 4 DESC LIMIT 20`, [du, au])).rows;
  // Taux de renouvellement : périodes arrivées à échéance sur l'intervalle, suivies d'une nouvelle période
  const renouv = (await q.query<{ echues: number; renouvelees: number }>(
    `SELECT count(*)::int AS echues, count(*) FILTER (WHERE EXISTS (SELECT 1 FROM police_periode s WHERE s.police_id = pp.police_id AND s.date_debut = pp.date_fin + 1))::int AS renouvelees
       FROM police_periode pp JOIN police po ON po.id = pp.police_id WHERE po.statut <> 'ANNULEE' AND pp.date_fin BETWEEN $1 AND $2`, [du, au])).rows[0]!;
  const comptes = (await q.query<{ agent: string; bureau: string; solde: string; minimum: string; seuil: string | null; statut: string }>(
    `SELECT trim(t.nom || ' ' || COALESCE(t.prenoms, '')) AS agent, b.nom AS bureau, cp.solde, cp.montant_minimum AS minimum, cp.seuil_alerte AS seuil, cp.statut
       FROM compte_production_agent cp JOIN intervenant i ON i.id = cp.intervenant_id JOIN tiers t ON t.id = i.tiers_id JOIN bureau b ON b.id = cp.bureau_id
      WHERE cp.supprime_le IS NULL ORDER BY cp.solde`)).rows;
  const bloques = comptes.filter(c => c.statut !== 'ACTIF' || n(c.solde) < n(c.minimum));
  const commissions = (await q.query<{ brut: string; paye: string; a_payer: string }>(
    `SELECT COALESCE(sum(montant_brut), 0)::bigint AS brut, COALESCE(sum(montant_paye), 0)::bigint AS paye, COALESCE(sum(net - montant_paye) FILTER (WHERE statut <> 'ANNULEE'), 0)::bigint AS a_payer
       FROM facture_commission WHERE mois BETWEEN to_char($1::date, 'YYYY-MM') AND to_char($2::date, 'YYYY-MM')`, [du, au])).rows[0]!;
  return {
    indicateurs: [
      { libelle: 'Polices nouvelles', valeur: parBureau.reduce((s, b) => s + b.polices, 0) },
      { libelle: 'Primes de la production nouvelle', valeur: parBureau.reduce((s, b) => s + n(b.primes), 0), unite: 'GNF' },
      { libelle: 'Taux de renouvellement', valeur: pct(renouv.renouvelees, renouv.echues), unite: '%', aide: `${renouv.renouvelees} sur ${renouv.echues} échéances` },
      { libelle: 'Soldes des comptes de production', valeur: comptes.reduce((s, c) => s + n(c.solde), 0), unite: 'GNF' },
      { libelle: 'Agents bloqués (compte gelé ou solde sous le minimum)', valeur: bloques.length, alerte: bloques.length > 0 },
      { libelle: 'Commissions de la période', valeur: n(commissions.brut), unite: 'GNF', aide: `payées ${n(commissions.paye).toLocaleString('fr-FR')}, restant dû ${n(commissions.a_payer).toLocaleString('fr-FR')}` },
    ],
    tableaux: [
      { titre: 'Production par bureau', colonnes: [col('bureau', 'Bureau'), col('polices', 'Polices', true), col('primes', 'Primes', true)], lignes: parBureau.map(b => ({ ...b, primes: n(b.primes) })) },
      { titre: 'Production par agent (20 premiers)', colonnes: [col('agent', 'Agent'), col('role', 'Rôle'), col('polices', 'Polices', true), col('primes', 'Primes', true)], lignes: parAgent.map(a => ({ ...a, primes: n(a.primes) })) },
      { titre: 'Comptes de production bloquants', colonnes: [col('agent', 'Agent'), col('bureau', 'Bureau'), col('solde', 'Solde', true), col('minimum', 'Minimum', true), col('statut', 'Statut')],
        lignes: bloques.map(c => ({ agent: c.agent, bureau: c.bureau, solde: n(c.solde), minimum: n(c.minimum), statut: c.statut })) },
    ],
  };
}

async function production(q: Executant, du: string, au: string): Promise<Omit<TableauDeBord, 'code' | 'titre' | 'du' | 'au'>> {
  const statuts = Object.fromEntries((await q.query<{ statut: string; n: number }>(`SELECT statut, count(*)::int AS n FROM police WHERE supprime_le IS NULL GROUP BY 1`)).rows.map(x => [x.statut, x.n]));
  const aVenir = (await q.query<{ n: number; primes: string }>(
    `SELECT count(*)::int AS n, COALESCE(sum(pp.prime_nette), 0)::bigint AS primes FROM police_periode pp JOIN police po ON po.id = pp.police_id
      WHERE po.statut = 'ACTIVE' AND NOT po.ne_pas_renouveler AND pp.date_fin BETWEEN current_date AND current_date + 30
        AND NOT EXISTS (SELECT 1 FROM police_periode s WHERE s.police_id = pp.police_id AND s.date_debut > pp.date_fin)`)).rows[0]!;
  const dossiers = (await q.query<{ attente_acceptation: number; a_valider: number; payes: number }>(
    `SELECT count(*) FILTER (WHERE statut = 'BROUILLON' AND acceptation_preuve_id IS NULL AND EXISTS (SELECT 1 FROM document d WHERE d.objet_type = 'dossier_souscription' AND d.objet_id = ds.id))::int AS attente_acceptation,
            count(*) FILTER (WHERE statut = 'A_VALIDER')::int AS a_valider, count(*) FILTER (WHERE statut = 'PAYE_A_EMETTRE')::int AS payes
       FROM dossier_souscription ds WHERE supprime_le IS NULL`)).rows[0]!;
  const collectifs = (await q.query<{ contrats: number; personnes: number; impayes: number; montant_impaye: string; regularisations: number }>(
    `SELECT (SELECT count(*)::int FROM police WHERE contrat_collectif AND statut = 'ACTIVE') AS contrats,
            (SELECT count(*)::int FROM police_assure pa JOIN police po ON po.id = pa.police_id WHERE po.contrat_collectif AND po.statut = 'ACTIVE' AND (pa.date_sortie IS NULL OR pa.date_sortie > current_date)) AS personnes,
            (SELECT count(*)::int FROM appel_prime WHERE statut IN ('EMIS', 'PARTIELLEMENT_PAYE', 'A_TERME_LEGAL', 'EN_MISE_EN_DEMEURE') AND echeance < current_date) AS impayes,
            (SELECT COALESCE(sum(montant - montant_recu), 0)::bigint FROM appel_prime WHERE statut IN ('EMIS', 'PARTIELLEMENT_PAYE', 'A_TERME_LEGAL', 'EN_MISE_EN_DEMEURE') AND echeance < current_date) AS montant_impaye,
            (SELECT count(*)::int FROM appel_prime WHERE type = 'REGULARISATION' AND emis_le BETWEEN $1 AND $2) AS regularisations`, [du, au])).rows[0]!;
  const motifs = (await q.query<{ motif: string; n: number }>(
    `SELECT r.libelle_assure AS motif, count(*)::int AS n FROM motif_blocage m JOIN motif_blocage_ref r ON r.id = m.motif_ref_id
      WHERE m.date_debut <= now() AND (m.date_fin IS NULL OR m.date_fin > now()) AND m.supprime_le IS NULL GROUP BY 1 ORDER BY 2 DESC`)).rows;
  const rec = await indicateursReclamations(q, du, au);
  return {
    indicateurs: [
      { libelle: 'Polices actives', valeur: statuts.ACTIVE ?? 0 }, { libelle: 'Polices suspendues', valeur: statuts.SUSPENDUE ?? 0, alerte: (statuts.SUSPENDUE ?? 0) > 0 },
      { libelle: 'Polices échues ou expirées', valeur: (statuts.ECHUE ?? 0) + (statuts.EXPIREE ?? 0) },
      { libelle: 'Renouvellements dans les 30 jours', valeur: aVenir.n, aide: `${n(aVenir.primes).toLocaleString('fr-FR')} GNF de prime nette` },
      { libelle: 'Contrats en attente d\'acceptation ou d\'émission', valeur: dossiers.attente_acceptation + dossiers.a_valider + dossiers.payes,
        aide: `${dossiers.attente_acceptation} récapitulatif(s) non accepté(s), ${dossiers.a_valider} à valider, ${dossiers.payes} payé(s) non émis` },
      { libelle: 'Réclamations en retard', valeur: n(rec.en_retard), alerte: n(rec.en_retard) > 0, aide: `${n(rec.total)} reçues, délai moyen ${rec.delai_moyen_jours ?? '—'} j` },
    ],
    tableaux: [
      { titre: 'Polices par statut', colonnes: [col('statut', 'Statut'), col('n', 'Polices', true)], lignes: Object.entries(statuts).map(([statut, x]) => ({ statut, n: x })) },
      { titre: 'Contrats collectifs', colonnes: [col('libelle', 'Indicateur'), col('valeur', 'Valeur', true)], lignes: [
        { libelle: 'Contrats actifs', valeur: collectifs.contrats }, { libelle: 'Personnes couvertes', valeur: collectifs.personnes },
        { libelle: 'Appels de prime impayés à échéance', valeur: collectifs.impayes }, { libelle: 'Montant impayé (GNF)', valeur: n(collectifs.montant_impaye) },
        { libelle: 'Régularisations de la période', valeur: collectifs.regularisations }] },
      { titre: 'Motifs de blocage actifs', colonnes: [col('motif', 'Motif'), col('n', 'Cartes', true)], lignes: motifs },
      { titre: 'Réclamations de la période', colonnes: [col('libelle', 'Indicateur'), col('valeur', 'Valeur', true)], lignes: [
        { libelle: 'Reçues', valeur: n(rec.total) }, { libelle: 'Répondues', valeur: n(rec.repondues) }, { libelle: 'Dans les délais', valeur: n(rec.dans_les_delais) },
        { libelle: 'En retard', valeur: n(rec.en_retard) }, { libelle: 'Escaladées', valeur: n(rec.escaladees) }] },
    ],
  };
}

async function sante(q: Executant, du: string, au: string): Promise<Omit<TableauDeBord, 'code' | 'titre' | 'du' | 'au'>> {
  const parGarantie = (await q.query<{ garantie: string; actes: number; montant: string }>(
    `SELECT g.libelle AS garantie, count(*)::int AS actes, sum(a.part_compagnie)::bigint AS montant FROM acte a JOIN garantie g ON g.id = a.garantie_id JOIN prise_en_charge p ON p.id = a.prise_en_charge_id
      WHERE a.statut = 'VALIDE' AND p.ouverte_le::date BETWEEN $1 AND $2 GROUP BY 1 ORDER BY 3 DESC`, [du, au])).rows;
  const parPrestataire = (await q.query<{ prestataire: string; factures: number; montant: string; rejetees: number }>(
    `SELECT t.nom AS prestataire, count(*)::int AS factures, sum(f.montant_compagnie) FILTER (WHERE f.statut_controle <> 'REJETEE')::bigint AS montant, count(*) FILTER (WHERE f.statut_controle = 'REJETEE')::int AS rejetees
       FROM facture_prestation f JOIN prestataire p ON p.id = f.prestataire_id JOIN tiers t ON t.id = p.tiers_id WHERE f.date_acte BETWEEN $1 AND $2 GROUP BY 1 ORDER BY 3 DESC NULLS LAST LIMIT 20`, [du, au])).rows;
  // Par assuré : numéro de carte seulement, montants (aucune donnée médicale)
  const parAssure = (await q.query<{ carte: string; prestations: number; montant: string }>(
    `SELECT COALESCE((SELECT c.numero FROM carte_assure c WHERE c.police_assure_id = f.police_assure_id ORDER BY c.cree_le DESC LIMIT 1), '—') AS carte, count(*)::int AS prestations, sum(f.montant_compagnie)::bigint AS montant
       FROM facture_prestation f WHERE f.statut_controle <> 'REJETEE' AND f.date_acte BETWEEN $1 AND $2 GROUP BY f.police_assure_id ORDER BY 3 DESC LIMIT 10`, [du, au])).rows;
  const rdv = Object.fromEntries((await q.query<{ statut: string; n: number }>(`SELECT r.statut, count(*)::int AS n FROM rendez_vous r WHERE r.cree_le::date BETWEEN $1 AND $2 GROUP BY 1`, [du, au])).rows.map(x => [x.statut, x.n]));
  const factures = (await q.query<{ total: number; rejetees: number }>(`SELECT count(*)::int AS total, count(*) FILTER (WHERE statut_controle = 'REJETEE')::int AS rejetees FROM facture_prestation WHERE date_acte BETWEEN $1 AND $2`, [du, au])).rows[0]!;
  const accords = (await q.query<{ total: number; accordes: number; refuses: number; en_attente: number; delai: number | null }>(
    `SELECT count(*)::int AS total, count(*) FILTER (WHERE statut = 'ACCORDE')::int AS accordes, count(*) FILTER (WHERE statut = 'REFUSE')::int AS refuses,
            count(*) FILTER (WHERE statut IN ('DEMANDE', 'COMPLEMENT_DEMANDE'))::int AS en_attente,
            round(avg(extract(epoch FROM decide_le - demande_le) / 3600) FILTER (WHERE decide_le IS NOT NULL)::numeric, 1)::float AS delai
       FROM accord_prealable WHERE demande_le::date BETWEEN $1 AND $2`, [du, au])).rows[0]!;
  const fraude = (await q.query<{ type: string; ouvertes: number; total: number }>(
    `SELECT type, count(*) FILTER (WHERE statut <> 'CLOSE')::int AS ouvertes, count(*)::int AS total FROM alerte_conformite
      WHERE type IN ('ACCIDENTS_REPETES', 'TELECONSULTATION_NON_FACTURABLE', 'CONSULTATIONS_RAPPROCHEES', 'ACCES_URGENCE_CARNET') AND cree_le::date BETWEEN $1 AND $2 GROUP BY 1`, [du, au])).rows;
  return {
    indicateurs: [
      { libelle: 'Consommation prise en charge', valeur: parGarantie.reduce((s, g) => s + n(g.montant), 0), unite: 'GNF' },
      { libelle: 'Téléconsultations réalisées', valeur: rdv.REALISE ?? 0, aide: `${Object.values(rdv).reduce((s, x) => s + x, 0)} rendez-vous, ${rdv.NON_HONORE ?? 0} non honoré(s), ${rdv.ANNULE ?? 0} annulé(s)` },
      { libelle: 'Taux de rejet des factures', valeur: pct(factures.rejetees, factures.total), unite: '%', aide: `${factures.rejetees} sur ${factures.total}` },
      { libelle: 'Accords préalables en attente', valeur: accords.en_attente, alerte: accords.en_attente > 0, aide: `${accords.total} demandés, délai moyen de décision ${accords.delai ?? '—'} h` },
      { libelle: 'Alertes de fraude ouvertes', valeur: fraude.reduce((s, f) => s + f.ouvertes, 0), alerte: fraude.some(f => f.ouvertes > 0) },
    ],
    tableaux: [
      { titre: 'Consommation par garantie', colonnes: [col('garantie', 'Garantie'), col('actes', 'Actes', true), col('montant', 'Montant', true)], lignes: parGarantie.map(g => ({ ...g, montant: n(g.montant) })) },
      { titre: 'Consommation par prestataire (20 premiers)', colonnes: [col('prestataire', 'Prestataire'), col('factures', 'Prestations', true), col('rejetees', 'Rejetées', true), col('montant', 'Montant', true)],
        lignes: parPrestataire.map(p => ({ ...p, montant: n(p.montant) })) },
      { titre: 'Plus fortes consommations par assuré (numéro de carte)', colonnes: [col('carte', 'Carte'), col('prestations', 'Prestations', true), col('montant', 'Montant', true)], lignes: parAssure.map(p => ({ ...p, montant: n(p.montant) })) },
      { titre: 'Accords préalables', colonnes: [col('libelle', 'Indicateur'), col('valeur', 'Valeur', true)], lignes: [
        { libelle: 'Demandés', valeur: accords.total }, { libelle: 'Accordés', valeur: accords.accordes }, { libelle: 'Refusés', valeur: accords.refuses }, { libelle: 'En attente', valeur: accords.en_attente }] },
      { titre: 'Alertes de fraude', colonnes: [col('type', 'Type'), col('ouvertes', 'Ouvertes', true), col('total', 'Total', true)], lignes: fraude },
    ],
  };
}

async function sinistres(q: Executant, du: string, au: string): Promise<Omit<TableauDeBord, 'code' | 'titre' | 'du' | 'au'>> {
  const ouverts = `statut NOT IN ('CLOS', 'REJETE')`;
  const parStatut = (await q.query<{ statut: string; n: number; provision: string }>(
    `SELECT statut, count(*)::int AS n, sum(provision_courante)::bigint AS provision FROM sinistre WHERE supprime_le IS NULL AND ${ouverts} GROUP BY 1 ORDER BY 1`)).rows;
  const anciennete = (await q.query<{ tranche: string; n: number }>(
    `SELECT CASE WHEN current_date - declare_le::date <= 30 THEN '0 à 30 jours' WHEN current_date - declare_le::date <= 90 THEN '31 à 90 jours'
                 WHEN current_date - declare_le::date <= 180 THEN '91 à 180 jours' ELSE 'Plus de 180 jours' END AS tranche, count(*)::int AS n
       FROM sinistre WHERE supprime_le IS NULL AND ${ouverts} GROUP BY 1 ORDER BY min(current_date - declare_le::date)`)).rows;
  const delais = (await q.query<{ decision: number | null; decisions: number; paiement: number | null; paiements: number }>(
    `SELECT (SELECT round(avg(d.cree_le::date - s.dossier_complet_le::date)::numeric, 1)::float FROM decision_sinistre d JOIN sinistre s ON s.id = d.sinistre_id WHERE s.dossier_complet_le IS NOT NULL AND d.cree_le::date BETWEEN $1 AND $2) AS decision,
            (SELECT count(*)::int FROM decision_sinistre d WHERE d.cree_le::date BETWEEN $1 AND $2) AS decisions,
            (SELECT round(avg(o.execute_le::date - b.accepte_le::date)::numeric, 1)::float FROM beneficiaire_reglement b JOIN ordre_paiement o ON o.id = b.ordre_paiement_id WHERE o.execute_le::date BETWEEN $1 AND $2) AS paiement,
            (SELECT count(*)::int FROM beneficiaire_reglement b JOIN ordre_paiement o ON o.id = b.ordre_paiement_id WHERE o.execute_le::date BETWEEN $1 AND $2) AS paiements`, [du, au])).rows[0]!;
  const flux = (await q.query<{ declares: number; clos: number }>(
    `SELECT count(*) FILTER (WHERE declare_le::date BETWEEN $1 AND $2)::int AS declares, count(*) FILTER (WHERE clos_le::date BETWEEN $1 AND $2)::int AS clos FROM sinistre WHERE supprime_le IS NULL`, [du, au])).rows[0]!;
  return {
    indicateurs: [
      { libelle: 'Dossiers ouverts', valeur: parStatut.reduce((s, x) => s + x.n, 0) },
      { libelle: 'Provisions des dossiers', valeur: parStatut.reduce((s, x) => s + n(x.provision), 0), unite: 'GNF' },
      { libelle: 'Délai moyen de décision', valeur: delais.decision, unite: 'jours', aide: `${delais.decisions} décision(s), depuis le dossier complet` },
      { libelle: 'Délai moyen de paiement', valeur: delais.paiement, unite: 'jours', aide: `${delais.paiements} paiement(s), depuis l'acceptation de l'offre` },
      { libelle: 'Déclarés / clos sur la période', valeur: `${flux.declares} / ${flux.clos}` },
    ],
    tableaux: [
      { titre: 'Dossiers ouverts par statut', colonnes: [col('statut', 'Statut'), col('n', 'Dossiers', true), col('provision', 'Provision', true)], lignes: parStatut.map(x => ({ ...x, provision: n(x.provision) })) },
      { titre: 'Ancienneté des dossiers ouverts', colonnes: [col('tranche', 'Depuis la déclaration'), col('n', 'Dossiers', true)], lignes: anciennete },
    ],
  };
}

async function finances(q: Executant): Promise<Omit<TableauDeBord, 'code' | 'titre' | 'du' | 'au'>> {
  const t = await soldesTresorerie(q);
  const echeances = (await q.query<{ numero: string; prestataire: string; montant: string; echeance: string }>(
    `SELECT f.numero, t.nom AS prestataire, f.montant, f.echeance_paiement::text AS echeance FROM facture_mensuelle f JOIN prestataire p ON p.id = f.prestataire_id JOIN tiers t ON t.id = p.tiers_id
      WHERE f.statut IN ('SOUMISE', 'VALIDEE') AND f.echeance_paiement IS NOT NULL AND f.echeance_paiement <= current_date + 15 ORDER BY f.echeance_paiement`)).rows;
  const enAttente = (await q.query<{ type: string; n: number; montant: string }>(
    `SELECT o.type, count(*)::int AS n, sum(o.montant)::bigint AS montant FROM ordre_paiement o WHERE o.statut IN ('LIQUIDE', 'ORDONNANCE', 'VALIDE') AND o.supprime_le IS NULL GROUP BY 1 ORDER BY 3 DESC`)).rows;
  // Écarts de rapprochement : opérations du relevé non rapprochées et écritures de banque non rapprochées
  const rappro = (await q.query<{ banque: string; releve: number; montant: string }>(
    `SELECT bo.nom AS banque, count(r.id)::int AS releve, COALESCE(sum(r.montant), 0)::bigint AS montant FROM banque_operateur bo
       LEFT JOIN releve_ligne r ON r.banque_operateur_id = bo.id AND r.statut = 'A_RAPPROCHER' AND r.supprime_le IS NULL WHERE bo.supprime_le IS NULL GROUP BY 1 ORDER BY 1`)).rows;
  return {
    indicateurs: [
      { libelle: 'Trésorerie', valeur: t.comptes.reduce((s, c) => s + c.solde, 0), unite: 'GNF' },
      { libelle: 'Encaissements en attente d\'affectation', valeur: t.attente.montant, unite: 'GNF', aide: `${t.attente.pieces} pièce(s)` },
      { libelle: 'Factures prestataires à échéance (15 jours)', valeur: echeances.reduce((s, e) => s + n(e.montant), 0), unite: 'GNF', alerte: echeances.some(e => e.echeance < aujourdhui()), aide: `${echeances.length} facture(s)` },
      { libelle: 'Paiements en attente', valeur: enAttente.reduce((s, x) => s + n(x.montant), 0), unite: 'GNF', aide: `${enAttente.reduce((s, x) => s + x.n, 0)} ordre(s)` },
      { libelle: 'Opérations de relevé non rapprochées', valeur: rappro.reduce((s, r) => s + r.releve, 0), alerte: rappro.some(r => r.releve > 0) },
    ],
    tableaux: [
      { titre: 'Trésorerie par compte', colonnes: [col('nom', 'Compte'), col('numero', 'N°'), col('solde', 'Solde', true)], lignes: t.comptes.map(c => ({ nom: c.nom, numero: c.numero, solde: c.solde })) },
      { titre: 'Factures prestataires à échéance', colonnes: [col('numero', 'Facture'), col('prestataire', 'Prestataire'), col('echeance', 'Échéance'), col('montant', 'Montant', true)],
        lignes: echeances.map(e => ({ ...e, echeance: e.echeance.split('-').reverse().join('/'), montant: n(e.montant) })) },
      { titre: 'Paiements en attente (ordres non exécutés)', colonnes: [col('type', 'Type'), col('n', 'Ordres', true), col('montant', 'Montant', true)], lignes: enAttente.map(x => ({ ...x, montant: n(x.montant) })) },
      { titre: 'Rapprochement bancaire', colonnes: [col('banque', 'Banque ou opérateur'), col('releve', 'Opérations non rapprochées', true), col('montant', 'Montant', true)], lignes: rappro.map(r => ({ ...r, montant: n(r.montant) })) },
    ],
  };
}

async function conformite(q: Executant, du: string, au: string): Promise<Omit<TableauDeBord, 'code' | 'titre' | 'du' | 'au'>> {
  const alertes = (await q.query<{ type: string; ouvertes: number; en_examen: number; closes: number }>(
    `SELECT type, count(*) FILTER (WHERE statut = 'OUVERTE')::int AS ouvertes, count(*) FILTER (WHERE statut = 'EN_EXAMEN')::int AS en_examen, count(*) FILTER (WHERE statut = 'CLOSE')::int AS closes
       FROM alerte_conformite WHERE cree_le::date BETWEEN $1 AND $2 GROUP BY 1 ORDER BY 2 DESC`, [du, au])).rows;
  const vigilance = (await q.query<{ niveau: string; n: number; a_valider: number }>(
    `SELECT niveau, count(*)::int AS n, count(*) FILTER (WHERE valide_par IS NULL)::int AS a_valider FROM dossier_vigilance WHERE supprime_le IS NULL GROUP BY 1`)).rows;
  const renforcee = vigilance.filter(v => v.niveau === 'RENFORCEE');
  return {
    indicateurs: [
      { libelle: 'Alertes ouvertes', valeur: alertes.reduce((s, a) => s + a.ouvertes, 0), alerte: alertes.some(a => a.ouvertes > 0) },
      { libelle: 'Alertes en examen', valeur: alertes.reduce((s, a) => s + a.en_examen, 0) },
      { libelle: 'Alertes traitées', valeur: alertes.reduce((s, a) => s + a.closes, 0) },
      { libelle: 'Dossiers de vigilance renforcée', valeur: renforcee.reduce((s, v) => s + v.n, 0), aide: `${renforcee.reduce((s, v) => s + v.a_valider, 0)} à valider` },
    ],
    tableaux: [
      { titre: 'Alertes par type', colonnes: [col('type', 'Type'), col('ouvertes', 'Ouvertes', true), col('en_examen', 'En examen', true), col('closes', 'Traitées', true)], lignes: alertes },
      { titre: 'Dossiers de vigilance', colonnes: [col('niveau', 'Niveau'), col('n', 'Dossiers', true), col('a_valider', 'À valider', true)], lignes: vigilance },
    ],
  };
}

/** DIG-RG-006 : acceptations électroniques, pièces déposées numériquement, impressions et courriers papier, par bureau. */
async function dematerialisation(q: Executant, du: string, au: string): Promise<Omit<TableauDeBord, 'code' | 'titre' | 'du' | 'au'>> {
  // Bureau d'un document : celui de la police ou du dossier de souscription auquel il se rattache
  const bureauDoc = `COALESCE((SELECT b.nom FROM police po JOIN bureau b ON b.id = po.bureau_gestion_id WHERE d.objet_type = 'police' AND po.id = d.objet_id),
                              (SELECT b.nom FROM dossier_souscription ds JOIN bureau b ON b.id = ds.bureau_id WHERE d.objet_type = 'dossier_souscription' AND ds.id = d.objet_id), 'Siège et autres')`;
  const acceptations = (await q.query<{ bureau: string; electroniques: number; manuscrites: number; assistees: number }>(
    `SELECT ${bureauDoc} AS bureau, count(*) FILTER (WHERE p.niveau <> 'MANUSCRITE_NUMERISEE')::int AS electroniques, count(*) FILTER (WHERE p.niveau = 'MANUSCRITE_NUMERISEE')::int AS manuscrites,
            count(*) FILTER (WHERE p.assistant_id IS NOT NULL)::int AS assistees
       FROM dossier_preuve p JOIN document d ON d.id = p.document_id WHERE p.horodatage::date BETWEEN $1 AND $2 GROUP BY 1 ORDER BY 1`, [du, au])).rows;
  const documents = (await q.query<{ bureau: string; deposees: number; produits: number; impressions: number }>(
    `SELECT ${bureauDoc} AS bureau, count(*) FILTER (WHERE d.origine = 'DEPOSE')::int AS deposees, count(*) FILTER (WHERE d.origine = 'PRODUIT')::int AS produits, COALESCE(sum(d.imprime), 0)::int AS impressions
       FROM document d WHERE d.supprime_le IS NULL AND d.horodatage_scellement::date BETWEEN $1 AND $2 GROUP BY 1 ORDER BY 1`, [du, au])).rows;
  const originaux = n((await q.query<{ n: number }>(`SELECT count(*)::int AS n FROM piece_recue WHERE original_verifie_par IS NOT NULL AND cree_le::date BETWEEN $1 AND $2`, [du, au])).rows[0]!.n);
  const courriers = n((await q.query<{ n: number }>(`SELECT count(*)::int AS n FROM notification WHERE canal = 'COURRIER' AND cree_le::date BETWEEN $1 AND $2`, [du, au])).rows[0]!.n)
    + n((await q.query<{ n: number }>(`SELECT count(*)::int AS n FROM document WHERE type_document = 'MISE_EN_DEMEURE' AND horodatage_scellement::date BETWEEN $1 AND $2`, [du, au])).rows[0]!.n);
  const totalE = acceptations.reduce((s, a) => s + a.electroniques, 0), totalM = acceptations.reduce((s, a) => s + a.manuscrites, 0);
  const deposees = documents.reduce((s, d) => s + d.deposees, 0);
  const bureaux = [...new Set([...acceptations.map(a => a.bureau), ...documents.map(d => d.bureau)])].sort();
  return {
    indicateurs: [
      { libelle: 'Acceptations électroniques', valeur: pct(totalE, totalE + totalM), unite: '%', aide: `${totalE} par code ou signature certifiée, ${totalM} signature(s) manuscrite(s) numérisée(s) (exceptions)` },
      { libelle: 'Pièces déposées numériquement', valeur: pct(deposees, deposees + originaux), unite: '%', aide: `${deposees} déposée(s), ${originaux} original(aux) papier vérifié(s)` },
      { libelle: 'Documents imprimés', valeur: documents.reduce((s, d) => s + d.impressions, 0), aide: 'copies : l\'original reste électronique (DIG-RG-001)' },
      { libelle: 'Courriers papier', valeur: courriers, aide: 'mises en demeure de l\'article 30 et envois sans canal numérique' },
    ],
    tableaux: [{ titre: 'Par bureau', colonnes: [col('bureau', 'Bureau'), col('electroniques', 'Acceptations électroniques', true), col('manuscrites', 'Manuscrites', true), col('part', 'Part électronique'),
      col('deposees', 'Pièces déposées', true), col('impressions', 'Impressions', true)],
      lignes: bureaux.map(b => {
        const a = acceptations.find(x => x.bureau === b), d = documents.find(x => x.bureau === b);
        const e = a?.electroniques ?? 0, m = a?.manuscrites ?? 0;
        return { bureau: b, electroniques: e, manuscrites: m, part: pct(e, e + m) === null ? '—' : `${pct(e, e + m)} %`, deposees: d?.deposees ?? 0, impressions: d?.impressions ?? 0 };
      }) }],
  };
}

export async function tableauDeBord(q: Executant, code: string, f: { du?: string; au?: string } = {}): Promise<TableauDeBord> {
  const def = TABLEAUX_DE_BORD[code];
  if (!def) throw new ErreurMetier('TABLEAU_INCONNU', `Tableau de bord inconnu : ${code}`, 404);
  const au = f.au ?? aujourdhui(), du = f.du ?? `${au.slice(0, 4)}-01-01`;
  exiger(dateValide(du) && dateValide(au) && du <= au, 'DATES_INVALIDES', 'Période invalide');
  exiger(au <= ajouterJours(aujourdhui(), 366), 'DATES_INVALIDES', 'Période trop éloignée');
  const corps = code === 'DG' ? await dg(q, du, au) : code === 'COMMERCIAL' ? await commercial(q, du, au) : code === 'PRODUCTION' ? await production(q, du, au)
    : code === 'SANTE' ? await sante(q, du, au) : code === 'SINISTRES' ? await sinistres(q, du, au) : code === 'FINANCES' ? await finances(q)
    : code === 'CONFORMITE' ? await conformite(q, du, au) : await dematerialisation(q, du, au);
  return { code, titre: def.titre, du, au, ...corps };
}
