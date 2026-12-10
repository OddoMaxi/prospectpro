/**
 * Contrôles d'intégrité de recette et d'exploitation (sous-lot 5.6). Lecture seule : exécutables sur une base de
 * recette ou de production, à la demande (administration) ou en ligne de commande (`npm run recette`).
 *
 * Chaque contrôle renvoie OK, ALERTE (à examiner) ou ANOMALIE (invariant rompu) avec un détail chiffré.
 */
import type { Executant } from '../../db/pool.js';
import { verifierChaine } from '../../moteurs/audit.js';
import { distributionsEnAnomalie } from '../../moteurs/evenements.js';
import { verifierScellement } from '../comptabilite/moteur.js';
import { controlerCollectif } from '../commercial/comptesProduction.js';
import { champsManquants } from '../referentiels/societe.js';

export type Etat = 'OK' | 'ALERTE' | 'ANOMALIE';
export interface Controle { code: string; libelle: string; reference: string; etat: Etat; detail: string }

type Fn = (q: Executant) => Promise<[Etat, string]>;
const n = (v: unknown) => Number(v ?? 0);
const fmt = (v: number) => v.toLocaleString('fr-FR').replace(/ | /g, ' ');

const CONTROLES: [code: string, libelle: string, reference: string, fn: Fn][] = [
  ['BALANCE', 'Balance générale équilibrée (écritures validées)', 'FIN-RG-002', async q => {
    const r = (await q.query(`SELECT COALESCE(sum(l.debit), 0)::bigint AS d, COALESCE(sum(l.credit), 0)::bigint AS c FROM ligne_ecriture l JOIN ecriture e ON e.id = l.ecriture_id WHERE e.statut = 'VALIDEE'`)).rows[0];
    return n(r.d) === n(r.c) ? ['OK', `${fmt(n(r.d))} au débit et au crédit`] : ['ANOMALIE', `Débit ${fmt(n(r.d))} ≠ crédit ${fmt(n(r.c))}`];
  }],
  ['PIECES', 'Chaque pièce est équilibrée', 'FIN-RG-002', async q => {
    const r = (await q.query(`SELECT count(*)::int AS n FROM (SELECT l.ecriture_id FROM ligne_ecriture l GROUP BY 1 HAVING sum(l.debit) <> sum(l.credit)) x`)).rows[0];
    return r.n ? ['ANOMALIE', `${r.n} pièce(s) déséquilibrée(s)`] : ['OK', 'Aucune pièce déséquilibrée'];
  }],
  ['AUXILIAIRES', 'Lignes des comptes collectifs portées par un auxiliaire', 'FIN-RG-013', async q => {
    const r = (await q.query(`SELECT count(*)::int AS n FROM ligne_ecriture l JOIN compte c ON c.id = l.compte_id WHERE c.collectif AND l.compte_auxiliaire_id IS NULL`)).rows[0];
    return r.n ? ['ANOMALIE', `${r.n} ligne(s) de collectif sans auxiliaire`] : ['OK', 'Balance des tiers égale aux collectifs'];
  }],
  ['NUMEROTATION', 'Numérotation des pièces validées continue par journal et par exercice', 'FIN-RG-022', async q => {
    const r = (await q.query<{ prefixe: string; nombre: number; dernier: number }>(
      `SELECT left(e.numero_piece, length(e.numero_piece) - 8) AS prefixe, count(*)::int AS nombre, max(right(e.numero_piece, 8)::int) AS dernier
         FROM ecriture e JOIN journal j ON j.id = e.journal_id WHERE e.statut = 'VALIDEE' AND e.numero_piece ~ ('^' || j.code || '[0-9]{4}[0-9]{8}$') GROUP BY 1`)).rows;
    const trous = r.filter(x => x.nombre !== x.dernier);
    return trous.length ? ['ANOMALIE', trous.map(x => `${x.prefixe} : ${x.nombre} pièces pour ${x.dernier} numéros`).join(' ; ')] : ['OK', `${r.length} séquence(s) sans trou`];
  }],
  ['SCELLEMENT', 'Lots de pièces scellés intacts', 'FIN-RG-023', async q => {
    const s = await verifierScellement(q);
    return s.premiereAlteration ? ['ANOMALIE', `Altération détectée au lot ${s.premiereAlteration}`] : ['OK', `${s.lots} lot(s) vérifié(s)`];
  }],
  ['AUDIT', 'Journal d\'audit chaîné intact', 'ORG-RG-045', async q => {
    const a = await verifierChaine(q);
    return a.premiereAlteration !== null ? ['ANOMALIE', `Chaîne rompue à la ligne ${a.premiereAlteration}`] : ['OK', `${fmt(a.lignes)} ligne(s) vérifiée(s)`];
  }],
  ['COMPTES_PRODUCTION', 'Soldes des comptes de production égaux au collectif comptable', 'COM-RG-013', async q => {
    const c = await controlerCollectif(q);
    return c.ecart ? ['ANOMALIE', `Métier ${fmt(c.metier)}, comptable ${fmt(c.comptable)} : écart ${fmt(c.ecart)}`] : ['OK', `${fmt(c.metier)} GNF`];
  }],
  ['QUITTANCES', 'Polices actives ou suspendues dotées d\'une quittance', 'PROD-RG-009', async q => {
    const r = (await q.query(`SELECT count(*)::int AS n FROM police p WHERE p.statut IN ('ACTIVE', 'SUSPENDUE') AND NOT EXISTS (SELECT 1 FROM quittance x WHERE x.police_id = p.id)`)).rows[0];
    return r.n ? ['ANOMALIE', `${r.n} police(s) sans quittance`] : ['OK', 'Toutes les polices en cours ont leur quittance'];
  }],
  ['CARTES', 'Assurés des polices en cours dotés d\'une carte', 'SAN-RG-030', async q => {
    const r = (await q.query(`SELECT count(*)::int AS n FROM police_assure pa JOIN police p ON p.id = pa.police_id
      WHERE p.statut = 'ACTIVE' AND pa.date_sortie IS NULL AND NOT EXISTS (SELECT 1 FROM carte_assure c WHERE c.police_assure_id = pa.id)`)).rows[0];
    return r.n ? ['ALERTE', `${r.n} assuré(s) sans carte`] : ['OK', 'Chaque assuré en cours a sa carte'];
  }],
  ['ANALYTIQUE', 'Lignes de charges et de produits ventilées en totalité sur chaque plan analytique', 'FIN-RG-082', async q => {
    const r = (await q.query(`SELECT count(*)::int AS n FROM ligne_ecriture l JOIN ecriture e ON e.id = l.ecriture_id JOIN compte c ON c.id = l.compte_id CROSS JOIN plan_analytique p
      WHERE c.analytique_obligatoire AND e.statut = 'VALIDEE' AND p.supprime_le IS NULL
        AND COALESCE((SELECT sum(la.montant) FROM ligne_analytique la WHERE la.ligne_ecriture_id = l.id AND la.plan_id = p.id AND la.supprime_le IS NULL), 0) <> l.debit - l.credit`)).rows[0];
    const attente = (await q.query(`SELECT COALESCE(sum(abs(la.montant)), 0)::bigint AS m FROM ligne_analytique la JOIN section s ON s.id = la.section_id WHERE s.attente AND la.supprime_le IS NULL`)).rows[0];
    return r.n ? ['ALERTE', `${r.n} ventilation(s) incomplète(s) (ligne × plan)`] : ['OK', `Complète ; ${fmt(n(attente.m))} GNF en sections d'attente`];
  }],
  ['EVENEMENTS', 'Distributions d\'événements en échec', 'A1', async () => {
    const l = await distributionsEnAnomalie();
    return l.length ? ['ALERTE', `${l.length} distribution(s) en échec`] : ['OK', 'Aucune distribution en échec'];
  }],
  ['SCHEMAS', 'Opérations bloquées faute de schéma comptable', 'CA-FIN-04', async q => {
    const r = (await q.query(`SELECT count(*)::int AS n FROM evenement_bloque b WHERE resolu_le IS NULL
      AND NOT EXISTS (SELECT 1 FROM schema_comptable s WHERE s.code_evt = b.code_evt AND s.actif AND s.supprime_le IS NULL)`)).rows[0];
    return r.n ? ['ALERTE', `${r.n} opération(s) bloquée(s)`] : ['OK', 'Aucune'];
  }],
  ['SOCIETE', 'Fiche de la Compagnie complète', 'REF-RG-010', async q => {
    const m = await champsManquants(q);
    return m.length ? ['ANOMALIE', `Champs manquants : ${m.join(', ')}`] : ['OK', 'Complète'];
  }],
  ['CONFORMITE', 'Suspensions d\'opérations justifiées par une correspondance de criblage', 'CONF-RG-003', async q => {
    const r = (await q.query(`SELECT count(*)::int AS n FROM tiers t WHERE t.operations_suspendues AND NOT EXISTS (SELECT 1 FROM criblage c WHERE c.tiers_id = t.id AND c.statut <> 'FAUX_POSITIF' AND c.supprime_le IS NULL)`)).rows[0];
    return r.n ? ['ANOMALIE', `${r.n} tiers suspendu(s) sans correspondance`] : ['OK', 'Cohérent'];
  }],
  ['ALERTES', 'Alertes de conformité fortes non traitées', 'CONF-RG-004', async q => {
    const r = (await q.query(`SELECT count(*)::int AS n FROM alerte_conformite WHERE gravite = 'FORTE' AND statut = 'OUVERTE' AND supprime_le IS NULL`)).rows[0];
    return r.n ? ['ALERTE', `${r.n} alerte(s) forte(s) ouverte(s)`] : ['OK', 'Aucune'];
  }],
];

export async function controlesIntegrite(q: Executant): Promise<{ controles: Controle[]; anomalies: number; alertes: number }> {
  const controles: Controle[] = [];
  for (const [code, libelle, reference, fn] of CONTROLES) {
    const [etat, detail] = await fn(q).catch((e: Error): [Etat, string] => ['ANOMALIE', `Contrôle impossible : ${e.message}`]);
    controles.push({ code, libelle, reference, etat, detail });
  }
  return { controles, anomalies: controles.filter(c => c.etat === 'ANOMALIE').length, alertes: controles.filter(c => c.etat === 'ALERTE').length };
}
