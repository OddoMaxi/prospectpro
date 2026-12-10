/**
 * États et éditions comptables (CDC § 11.20, 11.21 ; FIN-RG-120, 132, 133).
 *
 * - Chaque édition est un tableau (colonnes, lignes, totaux) calculé sur les écritures validées : reproductible à une
 *   date donnée (les écritures sont définitives et scellées), mention « PROVISOIRE » tant qu'une période couverte
 *   n'est pas clôturée ; export PDF (archivable) et Excel (.xlsx).
 * - Brouillard, journaux (par journal, centralisateur, général), grands livres (général et tiers, avec ou sans
 *   écritures lettrées, reports et cumuls), balances (générale avec comparatif N-1, tiers, âgée), échéancier (tiers et
 *   ordres de paiement par mode et banque), extrait de compte d'un tiers ; exports du plan et des tiers comptables.
 * - Fichier des écritures de l'exercice (FIN-RG-133), au séparateur paramétré, archivé à la clôture définitive.
 * - Import d'écritures (FIN-RG-132) : contrôle préalable de chaque pièce avec les règles de la saisie, rapport
 *   d'anomalies ; sans anomalie, les pièces passent au brouillard et suivent la validation ordinaire.
 */
import type { Executant } from '../../db/pool.js';
import type { Acteur } from '../../noyau/acteur.js';
import { ErreurMetier, exiger, nonTrouve } from '../../noyau/erreurs.js';
import { ajouterJours, aujourdhui, dateValide } from '../../noyau/dates.js';
import { journaliser } from '../../moteurs/audit.js';
import { genererDocument, rendrePdf } from '../../moteurs/documents.js';
import { valeurParametre } from '../../moteurs/parametres.js';
import { classeur } from '../../moteurs/tableur.js';
import { mentionsLegales } from '../referentiels/societe.js';
import { creerFicheImputation, type LigneSaisie } from '../finances/saisie.js';
import { normaliserNumero } from './plan.js';

export type Valeur = string | number | null;
export interface Colonne { cle: string; libelle: string; nombre?: boolean }
export interface Edition {
  code: string; titre: string; sousTitre: string; provisoire: boolean; etablieLe: string;
  colonnes: Colonne[]; lignes: Record<string, Valeur>[]; totaux: Record<string, Valeur> | null;
}
export interface Filtres { du?: string; au?: string; journal?: string; compte?: string; collectif?: string; auxiliaire?: string; lettrees?: boolean; comparatif?: boolean; plan?: string; section?: string }

const fr = (d: string) => d.slice(0, 10).split('-').reverse().join('/');
const n = (v: unknown) => Number(v ?? 0);
const VALIDEE = `e.statut = 'VALIDEE' AND e.supprime_le IS NULL`;
/** Ligne non lettrée à une date : sans lettrage, lettrage partiel ou défait, ou lettrage postérieur à la date. */
const NON_LETTREE = (date: string) => `(l.lettrage_id IS NULL OR lt.delettre_le IS NOT NULL OR lt.partiel OR lt.cree_le::date > ${date})`;

export const EDITIONS: Record<string, string> = {
  brouillard: 'Brouillard', journal: 'Journal', centralisateur: 'Journal centralisateur', 'grand-livre': 'Grand livre général', 'grand-livre-tiers': 'Grand livre des tiers',
  balance: 'Balance générale', 'balance-tiers': 'Balance des tiers', 'balance-agee': 'Balance âgée des tiers', echeancier: 'Échéancier', extrait: 'Extrait de compte',
  comptes: 'Plan de comptes', tiers: 'Tiers comptables',
  'balance-analytique': 'Balance analytique', 'grand-livre-analytique': 'Grand livre analytique',
};

function intervalle(f: Filtres) {
  const au = f.au ?? aujourdhui();
  const du = f.du ?? `${au.slice(0, 4)}-01-01`;
  exiger(dateValide(du) && dateValide(au) && du <= au, 'DATES_INVALIDES', 'Intervalle de dates invalide');
  return { du, au };
}

/** Provisoire tant qu'une période couverte n'est pas clôturée (FIN-RG-120). */
async function provisoire(q: Executant, du: string, au: string) {
  return !!(await q.query(`SELECT 1 FROM periode WHERE supprime_le IS NULL AND mois BETWEEN to_char($1::date, 'YYYY-MM') AND to_char($2::date, 'YYYY-MM') AND statut <> 'CLOTUREE' LIMIT 1`, [du, au])).rowCount
    || !(await q.query(`SELECT 1 FROM periode WHERE supprime_le IS NULL AND mois = to_char($1::date, 'YYYY-MM')`, [au])).rowCount;
}

/** Début de l'exercice contenant la date (les reports d'un grand livre partent de ses à-nouveaux). */
async function debutExercice(q: Executant, date: string) {
  return (await q.query<{ d: string }>(`SELECT date_debut::text AS d FROM exercice WHERE $1::date BETWEEN date_debut AND date_fin AND supprime_le IS NULL`, [date])).rows[0]?.d ?? `${date.slice(0, 4)}-01-01`;
}

async function planDe(q: Executant, code = 'PRODUIT') {
  const p = (await q.query<{ id: string; libelle: string }>('SELECT id, libelle FROM plan_analytique WHERE code = $1 AND supprime_le IS NULL', [code])).rows[0];
  if (!p) throw nonTrouve(`Plan analytique ${code}`);
  return p;
}

const somme = (lignes: Record<string, Valeur>[], cles: string[]) => Object.fromEntries(cles.map(k => [k, lignes.reduce((s, l) => s + (typeof l[k] === 'number' ? l[k] as number : 0), 0)]));

export async function edition(q: Executant, code: string, f: Filtres): Promise<Edition> {
  exiger(code in EDITIONS, 'EDITION_INCONNUE', `Édition inconnue : ${code}`, 404);
  const { du, au } = intervalle(f);
  const base = { code, titre: EDITIONS[code]!, provisoire: await provisoire(q, du, au), etablieLe: new Date().toISOString() };
  const periode = `du ${fr(du)} au ${fr(au)}`;
  switch (code) {
    case 'brouillard': {
      const r = (await q.query(
        `SELECT e.date_comptable::text AS date, j.code AS journal, e.numero_piece AS piece, e.reference, c.numero AS compte, a.code AS auxiliaire, l.libelle, l.debit, l.credit
           FROM ligne_ecriture l JOIN ecriture e ON e.id = l.ecriture_id JOIN journal j ON j.id = e.journal_id JOIN compte c ON c.id = l.compte_id LEFT JOIN compte_auxiliaire a ON a.id = l.compte_auxiliaire_id
          WHERE e.statut = 'BROUILLARD' AND e.supprime_le IS NULL AND e.date_comptable BETWEEN $1 AND $2 AND ($3::text IS NULL OR j.code = $3)
          ORDER BY e.date_comptable, e.numero_piece, l.id`, [du, au, f.journal ?? null])).rows;
      const lignes = r.map(x => ({ date: fr(x.date), journal: x.journal, piece: x.piece, compte: x.compte, auxiliaire: x.auxiliaire, libelle: x.libelle, debit: n(x.debit), credit: n(x.credit) }));
      return { ...base, sousTitre: `Écritures non validées ${periode}${f.journal ? `, journal ${f.journal}` : ''} : sans effet sur les soldes`, colonnes: [
        { cle: 'date', libelle: 'Date' }, { cle: 'journal', libelle: 'Journal' }, { cle: 'piece', libelle: 'N° provisoire' }, { cle: 'compte', libelle: 'Compte' }, { cle: 'auxiliaire', libelle: 'Auxiliaire' },
        { cle: 'libelle', libelle: 'Libellé' }, { cle: 'debit', libelle: 'Débit', nombre: true }, { cle: 'credit', libelle: 'Crédit', nombre: true }], lignes, totaux: { libelle: 'Total', ...somme(lignes, ['debit', 'credit']) } };
    }
    case 'journal': {
      const r = (await q.query(
        `SELECT e.date_comptable::text AS date, j.code AS journal, e.numero_piece AS piece, e.date_origine::text AS origine, c.numero AS compte, a.code AS auxiliaire, l.libelle, l.debit, l.credit
           FROM ligne_ecriture l JOIN ecriture e ON e.id = l.ecriture_id JOIN journal j ON j.id = e.journal_id JOIN compte c ON c.id = l.compte_id LEFT JOIN compte_auxiliaire a ON a.id = l.compte_auxiliaire_id
          WHERE ${VALIDEE} AND e.date_comptable BETWEEN $1 AND $2 AND ($3::text IS NULL OR j.code = $3) ORDER BY j.code, e.date_comptable, e.rang, l.id`, [du, au, f.journal ?? null])).rows;
      const lignes = r.map(x => ({ date: fr(x.date), journal: x.journal, piece: x.piece, compte: x.compte, auxiliaire: x.auxiliaire, libelle: x.origine ? `${x.libelle} (opération du ${fr(x.origine)})` : x.libelle, debit: n(x.debit), credit: n(x.credit) }));
      return { ...base, titre: f.journal ? `Journal ${f.journal}` : 'Journal général', sousTitre: `Pièces numérotées ${periode}`, colonnes: [
        { cle: 'date', libelle: 'Date' }, { cle: 'journal', libelle: 'Journal' }, { cle: 'piece', libelle: 'Pièce' }, { cle: 'compte', libelle: 'Compte' }, { cle: 'auxiliaire', libelle: 'Auxiliaire' },
        { cle: 'libelle', libelle: 'Libellé' }, { cle: 'debit', libelle: 'Débit', nombre: true }, { cle: 'credit', libelle: 'Crédit', nombre: true }], lignes, totaux: { libelle: 'Total', ...somme(lignes, ['debit', 'credit']) } };
    }
    case 'centralisateur': {
      const r = (await q.query(
        `SELECT j.code AS journal, j.libelle AS journal_libelle, to_char(e.date_comptable, 'YYYY-MM') AS mois, count(DISTINCT e.id)::int AS pieces, sum(l.debit)::bigint AS debit, sum(l.credit)::bigint AS credit
           FROM ligne_ecriture l JOIN ecriture e ON e.id = l.ecriture_id JOIN journal j ON j.id = e.journal_id
          WHERE ${VALIDEE} AND e.date_comptable BETWEEN $1 AND $2 GROUP BY 1, 2, 3 ORDER BY 1, 3`, [du, au])).rows;
      const lignes = r.map(x => ({ journal: x.journal, libelle: x.journal_libelle, mois: `${x.mois.slice(5)}/${x.mois.slice(0, 4)}`, pieces: x.pieces, debit: n(x.debit), credit: n(x.credit) }));
      return { ...base, sousTitre: `Totaux par journal et par mois ${periode}`, colonnes: [{ cle: 'journal', libelle: 'Journal' }, { cle: 'libelle', libelle: 'Libellé' }, { cle: 'mois', libelle: 'Mois' },
        { cle: 'pieces', libelle: 'Pièces', nombre: true }, { cle: 'debit', libelle: 'Débit', nombre: true }, { cle: 'credit', libelle: 'Crédit', nombre: true }], lignes, totaux: { libelle: 'Total', ...somme(lignes, ['pieces', 'debit', 'credit']) } };
    }
    case 'grand-livre':
    case 'grand-livre-tiers': {
      const tiers = code === 'grand-livre-tiers';
      const debut = await debutExercice(q, du);
      const filtre = tiers
        ? `l.compte_auxiliaire_id IS NOT NULL AND ($3::text IS NULL OR c.numero = $3) AND ($4::text IS NULL OR a.code = $4)`
        : `($3::text IS NULL OR c.numero = $3) AND $4::text IS NULL`;
      const params = [du, au, tiers ? (f.collectif ? normaliserNumero(f.collectif) : null) : (f.compte ? normaliserNumero(f.compte) : null), tiers ? (f.auxiliaire ?? null) : null, debut];
      const cle = tiers ? `a.code` : `c.numero`;
      const libelleCle = tiers ? `trim(t.nom || ' ' || COALESCE(t.prenoms, ''))` : `c.libelle`;
      const sansLettrees = f.lettrees === false ? `AND ${NON_LETTREE('$2::date')}` : '';
      const reports = new Map((await q.query<{ cle: string; libelle: string; debit: string; credit: string }>(
        `SELECT ${cle} AS cle, ${libelleCle} AS libelle, sum(l.debit)::bigint AS debit, sum(l.credit)::bigint AS credit
           FROM ligne_ecriture l JOIN ecriture e ON e.id = l.ecriture_id JOIN compte c ON c.id = l.compte_id LEFT JOIN compte_auxiliaire a ON a.id = l.compte_auxiliaire_id
           LEFT JOIN tiers t ON t.id = a.tiers_id LEFT JOIN lettrage lt ON lt.id = l.lettrage_id
          WHERE ${VALIDEE} AND e.date_comptable >= $5 AND e.date_comptable < $1 AND $2::date IS NOT NULL AND ${filtre} ${sansLettrees} GROUP BY 1, 2`, params)).rows.map(x => [x.cle, x]));
      const mouvements = (await q.query<{ cle: string; libelle_cle: string; date: string; piece: string; journal: string; libelle: string; debit: string; credit: string; lettrage: string | null }>(
        `SELECT ${cle} AS cle, ${libelleCle} AS libelle_cle, e.date_comptable::text AS date, e.numero_piece AS piece, j.code AS journal, l.libelle, l.debit, l.credit,
                CASE WHEN lt.delettre_le IS NULL AND lt.cree_le::date <= $2 THEN lt.code END AS lettrage
           FROM ligne_ecriture l JOIN ecriture e ON e.id = l.ecriture_id JOIN journal j ON j.id = e.journal_id JOIN compte c ON c.id = l.compte_id
           LEFT JOIN compte_auxiliaire a ON a.id = l.compte_auxiliaire_id LEFT JOIN tiers t ON t.id = a.tiers_id LEFT JOIN lettrage lt ON lt.id = l.lettrage_id
          WHERE ${VALIDEE} AND e.date_comptable BETWEEN $1 AND $2 AND ${filtre} ${sansLettrees} AND $5::date IS NOT NULL ORDER BY 1, e.date_comptable, e.rang, l.id`, params)).rows;
      const cles = [...new Set([...reports.keys(), ...mouvements.map(m => m.cle)])].sort();
      const lignes: Record<string, Valeur>[] = [];
      let totalD = 0, totalC = 0;
      for (const k of cles) {
        const rep = reports.get(k), mv = mouvements.filter(m => m.cle === k);
        const libelleCompte = rep?.libelle ?? mv[0]?.libelle_cle ?? '';
        let d = n(rep?.debit), c = n(rep?.credit);
        if (rep) lignes.push({ compte: k, date: fr(du), piece: null, journal: null, libelle: `Report au ${fr(du)} – ${libelleCompte}`, debit: d, credit: c, solde: d - c, lettrage: null });
        for (const m of mv) { d += n(m.debit); c += n(m.credit); lignes.push({ compte: k, date: fr(m.date), piece: m.piece, journal: m.journal, libelle: m.libelle, debit: n(m.debit), credit: n(m.credit), solde: d - c, lettrage: m.lettrage }); }
        lignes.push({ compte: k, date: null, piece: null, journal: null, libelle: `Total ${k} ${libelleCompte}`.trim(), debit: d, credit: c, solde: d - c, lettrage: null });
        totalD += d; totalC += c;
      }
      return { ...base, sousTitre: `${periode}${f.lettrees === false ? ', écritures lettrées exclues' : ''}${tiers && f.collectif ? `, collectif ${f.collectif}` : ''}`, colonnes: [
        { cle: 'compte', libelle: tiers ? 'Auxiliaire' : 'Compte' }, { cle: 'date', libelle: 'Date' }, { cle: 'piece', libelle: 'Pièce' }, { cle: 'journal', libelle: 'Journal' }, { cle: 'libelle', libelle: 'Libellé' },
        { cle: 'debit', libelle: 'Débit', nombre: true }, { cle: 'credit', libelle: 'Crédit', nombre: true }, { cle: 'solde', libelle: 'Solde', nombre: true }, { cle: 'lettrage', libelle: 'Lettrage' }],
        lignes, totaux: { libelle: 'Total général', debit: totalD, credit: totalC, solde: totalD - totalC } };
    }
    case 'balance': {
      const debut = await debutExercice(q, du);
      const soldes = async (de: string, a: string) => new Map((await q.query<{ numero: string; libelle: string; debit: string; credit: string }>(
        `SELECT c.numero, c.libelle, sum(l.debit)::bigint AS debit, sum(l.credit)::bigint AS credit FROM ligne_ecriture l JOIN ecriture e ON e.id = l.ecriture_id JOIN compte c ON c.id = l.compte_id
          WHERE ${VALIDEE} AND e.date_comptable BETWEEN $1 AND $2 GROUP BY 1, 2`, [de, a])).rows.map(x => [x.numero, x]));
      const anterieur = du > debut ? await soldes(debut, ajouterJours(du, -1)) : new Map();
      const periodeS = await soldes(du, au);
      const unAn = (d: string) => `${Number(d.slice(0, 4)) - 1}${d.slice(4)}`;
      const n1 = f.comparatif ? await soldes(await debutExercice(q, unAn(du)), unAn(au)) : null;
      const comptes = [...new Set([...anterieur.keys(), ...periodeS.keys(), ...(n1?.keys() ?? [])])].sort();
      const lignes = comptes.map(k => {
        const a = anterieur.get(k), p = periodeS.get(k), x = n1?.get(k);
        const solde = n(a?.debit) - n(a?.credit) + n(p?.debit) - n(p?.credit);
        return { compte: k, libelle: (a ?? p ?? x)!.libelle, report: n(a?.debit) - n(a?.credit), debit: n(p?.debit), credit: n(p?.credit),
          solde_debiteur: solde > 0 ? solde : 0, solde_crediteur: solde < 0 ? -solde : 0, ...(n1 ? { n1: n(x?.debit) - n(x?.credit) } : {}) };
      });
      return { ...base, sousTitre: `${periode} (report depuis le ${fr(debut)})${f.comparatif ? ', comparatif N-1' : ''}`, colonnes: [
        { cle: 'compte', libelle: 'Compte' }, { cle: 'libelle', libelle: 'Libellé' }, { cle: 'report', libelle: 'Report', nombre: true }, { cle: 'debit', libelle: 'Débit', nombre: true },
        { cle: 'credit', libelle: 'Crédit', nombre: true }, { cle: 'solde_debiteur', libelle: 'Solde débiteur', nombre: true }, { cle: 'solde_crediteur', libelle: 'Solde créditeur', nombre: true },
        ...(f.comparatif ? [{ cle: 'n1', libelle: 'Solde N-1', nombre: true }] : [])], lignes,
        totaux: { libelle: 'Total', ...somme(lignes, ['report', 'debit', 'credit', 'solde_debiteur', 'solde_crediteur', ...(f.comparatif ? ['n1'] : [])]) } };
    }
    case 'balance-analytique': {
      // FIN-RG-080 à 082 : charges et produits par section d'un plan ; les sections totales cumulent leurs descendantes
      const plan = await planDe(q, f.plan);
      const sections = (await q.query<{ id: string; code: string; libelle: string; type: string; parent_id: string | null; attente: boolean }>(
        'SELECT id, code, libelle, type, parent_id, attente FROM section WHERE plan_id = $1 AND supprime_le IS NULL', [plan.id])).rows;
      const m = new Map((await q.query<{ section_id: string; charges: string; produits: string; autres: string }>(
        `SELECT la.section_id, COALESCE(sum(la.montant) FILTER (WHERE c.classe = '6'), 0)::bigint AS charges, COALESCE(-sum(la.montant) FILTER (WHERE c.classe = '7'), 0)::bigint AS produits,
                COALESCE(sum(la.montant) FILTER (WHERE c.classe NOT IN ('6', '7')), 0)::bigint AS autres
           FROM ligne_analytique la JOIN ligne_ecriture l ON l.id = la.ligne_ecriture_id JOIN ecriture e ON e.id = l.ecriture_id JOIN compte c ON c.id = l.compte_id
          WHERE la.supprime_le IS NULL AND la.plan_id = $1 AND ${VALIDEE} AND e.date_comptable BETWEEN $2 AND $3 GROUP BY 1`, [plan.id, du, au])).rows.map(x => [x.section_id, x]));
      const enfants = (id: string | null) => sections.filter(x => x.parent_id === id).sort((a, b) => Number(b.attente) - Number(a.attente) || a.code.localeCompare(b.code));
      const cumul = (id: string): [number, number] => {
        const x = m.get(id); let ch = n(x?.charges) + n(x?.autres), pr = n(x?.produits);
        for (const e of enfants(id)) { const [c, p2] = cumul(e.id); ch += c; pr += p2; }
        return [ch, pr];
      };
      const lignes: Record<string, Valeur>[] = [];
      const parcourir = (id: string | null, niveau: number) => {
        for (const x of enfants(id)) {
          const [ch, pr] = cumul(x.id);
          if (ch || pr || x.type === 'TOTAL') lignes.push({ section: `${'  '.repeat(niveau)}${x.code}`, libelle: x.libelle + (x.type === 'TOTAL' ? ' (total)' : ''), charges: ch, produits: pr, resultat: pr - ch });
          parcourir(x.id, niveau + 1);
        }
      };
      parcourir(null, 0);
      const racines = enfants(null).map(x => cumul(x.id));
      const charges = racines.reduce((a, x) => a + x[0], 0), produits = racines.reduce((a, x) => a + x[1], 0);
      return { ...base, sousTitre: `Plan ${plan.libelle}, ${periode} : charges (classe 6) et produits (classe 7) ventilés`, colonnes: [
        { cle: 'section', libelle: 'Section' }, { cle: 'libelle', libelle: 'Libellé' }, { cle: 'charges', libelle: 'Charges', nombre: true }, { cle: 'produits', libelle: 'Produits', nombre: true },
        { cle: 'resultat', libelle: 'Résultat', nombre: true }], lignes, totaux: { libelle: 'Total du plan', charges, produits, resultat: produits - charges } };
    }
    case 'grand-livre-analytique': {
      const plan = await planDe(q, f.plan);
      const r = (await q.query<{ section: string; section_libelle: string; date: string; piece: string; journal: string; compte: string; libelle: string; montant: string; origine: string }>(
        `SELECT s.code AS section, s.libelle AS section_libelle, e.date_comptable::text AS date, e.numero_piece AS piece, j.code AS journal, c.numero AS compte, l.libelle, la.montant, la.origine
           FROM ligne_analytique la JOIN section s ON s.id = la.section_id JOIN ligne_ecriture l ON l.id = la.ligne_ecriture_id JOIN ecriture e ON e.id = l.ecriture_id
           JOIN journal j ON j.id = e.journal_id JOIN compte c ON c.id = l.compte_id
          WHERE la.supprime_le IS NULL AND la.plan_id = $1 AND ${VALIDEE} AND e.date_comptable BETWEEN $2 AND $3 AND ($4::text IS NULL OR s.code = $4)
          ORDER BY s.code, e.date_comptable, e.rang, l.id`, [plan.id, du, au, f.section ?? null])).rows;
      const lignes: Record<string, Valeur>[] = [];
      let totalD = 0, totalC = 0;
      for (const code of [...new Set(r.map(x => x.section))]) {
        const mv = r.filter(x => x.section === code);
        let d = 0, c = 0;
        for (const x of mv) {
          const debit = Math.max(n(x.montant), 0), credit = Math.max(-n(x.montant), 0);
          d += debit; c += credit;
          lignes.push({ section: code, date: fr(x.date), piece: x.piece, compte: x.compte, libelle: x.origine === 'ATTENTE' ? `${x.libelle} (attente)` : x.libelle, debit, credit, solde: d - c });
        }
        lignes.push({ section: code, date: null, piece: null, compte: null, libelle: `Total ${code} ${mv[0]!.section_libelle}`, debit: d, credit: c, solde: d - c });
        totalD += d; totalC += c;
      }
      return { ...base, sousTitre: `Plan ${plan.libelle}${f.section ? `, section ${f.section}` : ''}, ${periode}`, colonnes: [
        { cle: 'section', libelle: 'Section' }, { cle: 'date', libelle: 'Date' }, { cle: 'piece', libelle: 'Pièce' }, { cle: 'compte', libelle: 'Compte' }, { cle: 'libelle', libelle: 'Libellé' },
        { cle: 'debit', libelle: 'Débit', nombre: true }, { cle: 'credit', libelle: 'Crédit', nombre: true }, { cle: 'solde', libelle: 'Solde', nombre: true }],
        lignes, totaux: { libelle: 'Total général', debit: totalD, credit: totalC, solde: totalD - totalC } };
    }
    case 'balance-tiers': {
      const debut = await debutExercice(q, au);
      const r = (await q.query(
        `SELECT c.numero AS collectif, a.code, trim(t.nom || ' ' || COALESCE(t.prenoms, '')) AS tiers, sum(l.debit)::bigint AS debit, sum(l.credit)::bigint AS credit
           FROM ligne_ecriture l JOIN ecriture e ON e.id = l.ecriture_id JOIN compte_auxiliaire a ON a.id = l.compte_auxiliaire_id JOIN tiers t ON t.id = a.tiers_id JOIN compte c ON c.id = l.compte_id
          WHERE ${VALIDEE} AND e.date_comptable BETWEEN $1 AND $2 AND ($3::text IS NULL OR c.numero = $3) GROUP BY 1, 2, 3 ORDER BY 1, 2`, [debut, au, f.collectif ? normaliserNumero(f.collectif) : null])).rows;
      const lignes = r.map(x => ({ collectif: x.collectif, code: x.code, tiers: x.tiers, debit: n(x.debit), credit: n(x.credit), solde: n(x.debit) - n(x.credit) }));
      return { ...base, sousTitre: `Au ${fr(au)} (depuis le ${fr(debut)})${f.collectif ? `, collectif ${f.collectif}` : ''} : la somme des auxiliaires égale le solde du collectif`, colonnes: [
        { cle: 'collectif', libelle: 'Collectif' }, { cle: 'code', libelle: 'Auxiliaire' }, { cle: 'tiers', libelle: 'Tiers' }, { cle: 'debit', libelle: 'Débit', nombre: true },
        { cle: 'credit', libelle: 'Crédit', nombre: true }, { cle: 'solde', libelle: 'Solde', nombre: true }], lignes, totaux: { libelle: 'Total', ...somme(lignes, ['debit', 'credit', 'solde']) } };
    }
    case 'balance-agee': {
      const debut = await debutExercice(q, au);
      const r = (await q.query<{ collectif: string; code: string; tiers: string; jours: number; montant: string }>(
        `SELECT c.numero AS collectif, a.code, trim(t.nom || ' ' || COALESCE(t.prenoms, '')) AS tiers, ($2::date - COALESCE(l.echeance, e.date_comptable))::int AS jours, (l.debit - l.credit)::bigint AS montant
           FROM ligne_ecriture l JOIN ecriture e ON e.id = l.ecriture_id JOIN compte_auxiliaire a ON a.id = l.compte_auxiliaire_id JOIN tiers t ON t.id = a.tiers_id JOIN compte c ON c.id = l.compte_id
           LEFT JOIN lettrage lt ON lt.id = l.lettrage_id
          WHERE ${VALIDEE} AND e.date_comptable BETWEEN $1 AND $2 AND ${NON_LETTREE('$2::date')} AND ($3::text IS NULL OR c.numero = $3)`, [debut, au, f.collectif ? normaliserNumero(f.collectif) : null])).rows;
      const tranches: [string, (j: number) => boolean][] = [['non_echu', j => j <= 0], ['j30', j => j > 0 && j <= 30], ['j60', j => j > 30 && j <= 60], ['j90', j => j > 60 && j <= 90], ['plus90', j => j > 90]];
      const parTiers = new Map<string, Record<string, Valeur>>();
      for (const x of r) {
        const k = `${x.collectif}|${x.code}`;
        const l = parTiers.get(k) ?? { collectif: x.collectif, code: x.code, tiers: x.tiers, non_echu: 0, j30: 0, j60: 0, j90: 0, plus90: 0, total: 0 };
        const [t] = tranches.find(([, test]) => test(x.jours))!;
        l[t] = (l[t] as number) + n(x.montant); l.total = (l.total as number) + n(x.montant);
        parTiers.set(k, l);
      }
      const lignes = [...parTiers.values()].filter(l => l.total !== 0).sort((a, b) => `${a.collectif}${a.code}`.localeCompare(`${b.collectif}${b.code}`));
      return { ...base, sousTitre: `Écritures non lettrées au ${fr(au)}, par ancienneté de l'échéance (à défaut, de la date de l'écriture)`, colonnes: [
        { cle: 'collectif', libelle: 'Collectif' }, { cle: 'code', libelle: 'Auxiliaire' }, { cle: 'tiers', libelle: 'Tiers' }, { cle: 'non_echu', libelle: 'Non échu', nombre: true },
        { cle: 'j30', libelle: '1 à 30 j', nombre: true }, { cle: 'j60', libelle: '31 à 60 j', nombre: true }, { cle: 'j90', libelle: '61 à 90 j', nombre: true }, { cle: 'plus90', libelle: 'Plus de 90 j', nombre: true },
        { cle: 'total', libelle: 'Total', nombre: true }], lignes, totaux: { libelle: 'Total', ...somme(lignes, ['non_echu', 'j30', 'j60', 'j90', 'plus90', 'total']) } };
    }
    case 'echeancier': {
      const tiers = (await q.query(
        `SELECT COALESCE(l.echeance, e.date_comptable)::text AS echeance, c.numero AS collectif, a.code, trim(t.nom || ' ' || COALESCE(t.prenoms, '')) AS tiers, e.numero_piece AS piece, l.libelle, (l.debit - l.credit)::bigint AS montant
           FROM ligne_ecriture l JOIN ecriture e ON e.id = l.ecriture_id JOIN compte_auxiliaire a ON a.id = l.compte_auxiliaire_id JOIN tiers t ON t.id = a.tiers_id JOIN compte c ON c.id = l.compte_id
           LEFT JOIN lettrage lt ON lt.id = l.lettrage_id
          WHERE ${VALIDEE} AND ${NON_LETTREE('$2::date')} AND l.echeance IS NOT NULL AND l.echeance BETWEEN $1 AND $2 ORDER BY 1, 2, 3`, [du, au])).rows;
      const ordres = (await q.query(
        `SELECT o.numero, o.type, o.statut, o.montant, o.cree_le::date::text AS date, cp.type AS mode, cp.etablissement AS banque, trim(t.nom || ' ' || COALESCE(t.prenoms, '')) AS tiers
           FROM ordre_paiement o JOIN coordonnee_paiement cp ON cp.id = o.coordonnee_paiement_id JOIN tiers t ON t.id = o.beneficiaire_tiers_id
          WHERE o.statut IN ('LIQUIDE', 'ORDONNANCE', 'VALIDE') AND o.supprime_le IS NULL ORDER BY cp.type, cp.etablissement, o.cree_le`)).rows;
      const lignes: Record<string, Valeur>[] = [
        ...tiers.map(x => ({ echeance: fr(x.echeance), nature: n(x.montant) > 0 ? 'À recevoir' : 'À payer', mode: null, tiers: `${x.code} ${x.tiers}`, piece: x.piece, libelle: x.libelle,
          a_recevoir: n(x.montant) > 0 ? n(x.montant) : 0, a_payer: n(x.montant) < 0 ? -n(x.montant) : 0 })),
        ...ordres.map(x => ({ echeance: 'Ordre en cours', nature: `Ordre ${x.numero} (${x.statut.toLowerCase()})`, mode: `${x.mode} ${x.banque}`, tiers: x.tiers, piece: null, libelle: x.type, a_recevoir: 0, a_payer: n(x.montant) })),
      ];
      return { ...base, sousTitre: `Échéances ${periode} (écritures de tiers non lettrées) et ordres de paiement en cours, par mode et par banque`, colonnes: [
        { cle: 'echeance', libelle: 'Échéance' }, { cle: 'nature', libelle: 'Nature' }, { cle: 'mode', libelle: 'Mode et banque' }, { cle: 'tiers', libelle: 'Tiers' }, { cle: 'piece', libelle: 'Pièce' },
        { cle: 'libelle', libelle: 'Libellé' }, { cle: 'a_recevoir', libelle: 'À recevoir', nombre: true }, { cle: 'a_payer', libelle: 'À payer', nombre: true }], lignes,
        totaux: { libelle: 'Total', ...somme(lignes, ['a_recevoir', 'a_payer']) } };
    }
    case 'extrait': {
      exiger(f.auxiliaire, 'AUXILIAIRE_REQUIS', 'Compte auxiliaire du tiers à préciser');
      const a = (await q.query<{ id: string; code: string; tiers: string; collectif: string }>(
        `SELECT a.id, a.code, trim(t.nom || ' ' || COALESCE(t.prenoms, '')) AS tiers, c.numero AS collectif FROM compte_auxiliaire a JOIN tiers t ON t.id = a.tiers_id JOIN compte c ON c.id = a.collectif_id WHERE a.code = $1`, [f.auxiliaire])).rows[0];
      if (!a) throw nonTrouve(`Compte auxiliaire ${f.auxiliaire}`);
      const debut = await debutExercice(q, du);
      const rep = (await q.query<{ s: string }>(`SELECT COALESCE(sum(l.debit - l.credit), 0)::bigint AS s FROM ligne_ecriture l JOIN ecriture e ON e.id = l.ecriture_id
         WHERE ${VALIDEE} AND l.compte_auxiliaire_id = $1 AND e.date_comptable >= $2 AND e.date_comptable < $3`, [a.id, debut, du])).rows[0]!.s;
      const mv = (await q.query(`SELECT e.date_comptable::text AS date, e.numero_piece AS piece, l.libelle, l.debit, l.credit, l.echeance::text AS echeance FROM ligne_ecriture l JOIN ecriture e ON e.id = l.ecriture_id
         WHERE ${VALIDEE} AND l.compte_auxiliaire_id = $1 AND e.date_comptable BETWEEN $2 AND $3 ORDER BY e.date_comptable, e.rang, l.id`, [a.id, du, au])).rows;
      let solde = n(rep);
      const lignes: Record<string, Valeur>[] = [{ date: fr(du), piece: null, libelle: 'Solde au début de la période', echeance: null, debit: solde > 0 ? solde : 0, credit: solde < 0 ? -solde : 0, solde },
        ...mv.map(m => { solde += n(m.debit) - n(m.credit); return { date: fr(m.date), piece: m.piece, libelle: m.libelle, echeance: m.echeance ? fr(m.echeance) : null, debit: n(m.debit), credit: n(m.credit), solde }; })];
      return { ...base, titre: `Extrait de compte – ${a.tiers}`, sousTitre: `Compte ${a.code} (collectif ${a.collectif}) ${periode}`, colonnes: [
        { cle: 'date', libelle: 'Date' }, { cle: 'piece', libelle: 'Pièce' }, { cle: 'libelle', libelle: 'Libellé' }, { cle: 'echeance', libelle: 'Échéance' },
        { cle: 'debit', libelle: 'Débit', nombre: true }, { cle: 'credit', libelle: 'Crédit', nombre: true }, { cle: 'solde', libelle: 'Solde', nombre: true }], lignes,
        totaux: { libelle: `Solde au ${fr(au)}`, solde } };
    }
    case 'comptes': {
      const r = (await q.query(`SELECT numero, libelle, classe, type, imputable, collectif, sens_habituel, report_a_nouveau, lettrable, ligne_etat_bcrg, en_sommeil FROM compte WHERE supprime_le IS NULL ORDER BY numero`)).rows;
      const lignes = r.map(x => ({ numero: x.numero, libelle: x.libelle, classe: x.classe, type: x.type, imputable: x.imputable ? 'oui' : 'non', collectif: x.collectif ? 'oui' : 'non',
        sens: x.sens_habituel, report: x.report_a_nouveau, lettrable: x.lettrable ? 'oui' : 'non', bcrg: x.ligne_etat_bcrg, sommeil: x.en_sommeil ? 'oui' : 'non' }));
      return { ...base, provisoire: false, sousTitre: `Au ${fr(aujourdhui())}`, colonnes: ['numero', 'libelle', 'classe', 'type', 'imputable', 'collectif', 'sens', 'report', 'lettrable', 'bcrg', 'sommeil'].map(c => ({ cle: c, libelle: c === 'bcrg' ? 'Ligne BCRG' : c.charAt(0).toUpperCase() + c.slice(1) })), lignes, totaux: null };
    }
    case 'tiers': {
      const r = (await q.query(`SELECT a.code, c.numero AS collectif, trim(t.nom || ' ' || COALESCE(t.prenoms, '')) AS tiers, t.nature, t.telephone FROM compte_auxiliaire a JOIN tiers t ON t.id = a.tiers_id
          JOIN compte c ON c.id = a.collectif_id WHERE a.supprime_le IS NULL ORDER BY c.numero, a.code`)).rows;
      return { ...base, provisoire: false, sousTitre: `Au ${fr(aujourdhui())}`, colonnes: [{ cle: 'code', libelle: 'Auxiliaire' }, { cle: 'collectif', libelle: 'Collectif' }, { cle: 'tiers', libelle: 'Tiers' }, { cle: 'nature', libelle: 'Nature' }, { cle: 'telephone', libelle: 'Téléphone' }],
        lignes: r, totaux: null };
    }
  }
  throw new ErreurMetier('EDITION_INCONNUE', `Édition inconnue : ${code}`, 404);
}

const format = (v: Valeur, nombre?: boolean) => v === null || v === undefined ? '' : nombre && typeof v === 'number' ? v.toLocaleString('fr-FR').replace(/\s/g, '\u00a0') : String(v);

/** Export PDF (FIN-RG-120) : mention « PROVISOIRE », date d'établissement, mentions légales. */
export async function editionPdf(q: Executant, e: Edition): Promise<Buffer> {
  const m = await mentionsLegales(q, aujourdhui());
  const cellule = (s: string) => s.replace(/\|/g, '/');
  const texte = [`# ${e.titre}${e.provisoire ? ' – PROVISOIRE' : ''}`, e.sousTitre, `Établie le ${fr(e.etablieLe)} à ${e.etablieLe.slice(11, 16)} UTC${e.provisoire ? ' : période non clôturée, édition provisoire' : ''}.`, '',
    `| ${e.colonnes.map(c => c.libelle).join(' | ')} |`,
    ...e.lignes.map(l => `| ${e.colonnes.map(c => cellule(format(l[c.cle] ?? null, c.nombre))).join(' | ')} |`),
    ...(e.totaux ? [`| ${e.colonnes.map((c, i) => cellule(format(e.totaux![c.cle] ?? (i === 0 ? String(e.totaux!.libelle ?? '') : null), c.nombre))).join(' | ')} |`] : [])].join('\n');
  return rendrePdf(texte, { titre: e.titre, auteur: m.societe_raison_sociale, piedDePage: m.mentions_legales, reference: `${e.code} ${e.etablieLe.slice(0, 10)}`, date: new Date(e.etablieLe),
    paysage: e.colonnes.length > 6, colonnesDroite: e.colonnes.flatMap((c, i) => c.nombre ? [i] : []) });
}

/** Export Excel (.xlsx) : nombres en cellules numériques. */
export function editionXlsx(e: Edition): Buffer {
  const ligne = (l: Record<string, Valeur>) => e.colonnes.map(c => l[c.cle] ?? null);
  return classeur([{ nom: e.titre, titre: [`${e.titre}${e.provisoire ? ' – PROVISOIRE' : ''}`, e.sousTitre], entetes: e.colonnes.map(c => c.libelle),
    lignes: [...e.lignes.map(ligne), ...(e.totaux ? [e.colonnes.map((c, i) => e.totaux![c.cle] ?? (i === 0 ? e.totaux!.libelle ?? null : null))] : [])] }]);
}

// ---------------------------------------------------------------- fichier des écritures (FIN-RG-133)

const COLONNES_FEC = ['JournalCode', 'JournalLib', 'EcritureNum', 'EcritureDate', 'CompteNum', 'CompteLib', 'CompAuxNum', 'CompAuxLib', 'PieceRef', 'PieceDate', 'EcritureLib',
  'Debit', 'Credit', 'EcritureLet', 'DateLet', 'ValidDate', 'Origine', 'DateOrigine'];

/** Fichier des écritures validées d'un exercice, au séparateur paramétré (FIN_FICHIER_ECRITURES_SEPARATEUR). */
export async function fichierEcritures(q: Executant, code: string): Promise<{ nom: string; contenu: Buffer; lignes: number }> {
  const ex = (await q.query<{ date_debut: string; date_fin: string }>(`SELECT date_debut::text, date_fin::text FROM exercice WHERE code = $1 AND supprime_le IS NULL`, [code])).rows[0];
  if (!ex) throw nonTrouve(`Exercice ${code}`);
  const sep = (await valeurParametre(q, 'FIN_FICHIER_ECRITURES_SEPARATEUR')).replace('TAB', '\t') || '|';
  const r = (await q.query(
    `SELECT j.code AS jc, j.libelle AS jl, e.numero_piece, to_char(e.date_comptable, 'YYYYMMDD') AS ed, c.numero AS cn, c.libelle AS cl, a.code AS an, trim(t.nom || ' ' || COALESCE(t.prenoms, '')) AS al,
            e.reference, to_char(COALESCE(e.date_origine, e.date_comptable), 'YYYYMMDD') AS pd, l.libelle, l.debit, l.credit, lt.code AS let, to_char(lt.cree_le, 'YYYYMMDD') AS dl,
            to_char(e.valide_le, 'YYYYMMDD') AS vd, e.origine, to_char(e.date_origine, 'YYYYMMDD') AS dor
       FROM ligne_ecriture l JOIN ecriture e ON e.id = l.ecriture_id JOIN journal j ON j.id = e.journal_id JOIN compte c ON c.id = l.compte_id
       LEFT JOIN compte_auxiliaire a ON a.id = l.compte_auxiliaire_id LEFT JOIN tiers t ON t.id = a.tiers_id LEFT JOIN lettrage lt ON lt.id = l.lettrage_id AND lt.delettre_le IS NULL
      WHERE ${VALIDEE} AND e.date_comptable BETWEEN $1 AND $2 ORDER BY e.date_comptable, e.rang, l.id`, [ex.date_debut, ex.date_fin])).rows;
  const propre = (v: unknown) => String(v ?? '').replace(new RegExp(sep === '\t' ? '\\t' : `\\${sep}`, 'g'), ' ').replace(/[\r\n]+/g, ' ');
  const lignes = r.map(x => [x.jc, x.jl, x.numero_piece, x.ed, x.cn, x.cl, x.an, x.an ? x.al : '', x.reference, x.pd, x.libelle, x.debit, x.credit, x.let, x.dl, x.vd, x.origine, x.dor].map(propre).join(sep));
  return { nom: `ecritures-${code}.txt`, contenu: Buffer.from([COLONNES_FEC.join(sep), ...lignes].join('\r\n') + '\r\n', 'utf8'), lignes: lignes.length };
}

// ---------------------------------------------------------------- import d'écritures (FIN-RG-132)

export interface Anomalie { ligne: number; piece: string; message: string }

/**
 * Import d'écritures (texte séparé par « ; », ligne d'en-tête) : journal ; date ; référence ; libellé ; compte ;
 * auxiliaire ; libellé de ligne ; débit ; crédit ; échéance. Une pièce = journal + date + référence. Chaque pièce est
 * contrôlée par les règles de la saisie ; à la moindre anomalie rien n'est importé et le rapport est rendu. Sinon les
 * pièces passent au brouillard avec un rapport d'import pour pièce justificative.
 */
export async function importerEcritures(q: Executant, acteur: Acteur, texte: string) {
  const brutes = texte.replace(/^﻿/, '').split(/\r?\n/).map(l => l.trim());
  exiger(brutes.length > 1, 'FICHIER_VIDE', 'Fichier vide');
  const anomalies: Anomalie[] = [];
  const pieces = new Map<string, { journal: string; date: string; reference: string; libelle: string; lignes: (LigneSaisie & { numero: number })[] }>();
  brutes.slice(1).forEach((l, i) => {
    if (!l) return;
    const ligne = i + 2;
    const c = l.split(';').map(x => x.trim().replace(/^"|"$/g, ''));
    const [journal, date, reference, libelle, compte, auxiliaire, libelleLigne, debit, credit, echeance] = c;
    const cle = `${journal}|${date}|${reference}`;
    if (c.length < 9) { anomalies.push({ ligne, piece: cle, message: 'Ligne incomplète (10 colonnes attendues)' }); return; }
    if (!dateValide(date ?? '')) { anomalies.push({ ligne, piece: cle, message: `Date invalide : ${date}` }); return; }
    const montant = (v?: string) => v ? Number(v.replace(/[\s ]/g, '')) : 0;
    const d = montant(debit), k = montant(credit);
    if (!Number.isInteger(d) || !Number.isInteger(k)) { anomalies.push({ ligne, piece: cle, message: 'Montants en francs entiers' }); return; }
    const p = pieces.get(cle) ?? { journal: journal!, date: date!, reference: reference!, libelle: libelle!, lignes: [] };
    p.lignes.push({ numero: ligne, compte: compte!, auxiliaire: auxiliaire || undefined, libelle: libelleLigne || libelle!, debit: d, credit: k, echeance: echeance || undefined });
    pieces.set(cle, p);
  });
  exiger(pieces.size || anomalies.length, 'FICHIER_VIDE', 'Aucune écriture dans le fichier');
  if (anomalies.length) return { importees: 0, anomalies, fiches: [] as string[] };

  // Rapport d'import : pièce justificative commune ; contrôle de chaque pièce par la saisie elle-même (point de reprise)
  await q.query('SAVEPOINT import_ecritures');
  const rapport = await genererDocument(q, acteur, { modeleCode: 'RAPPORT_IMPORT_ECRITURES', typeDocument: 'RAPPORT_IMPORT', objet: { type: 'piece_comptable', id: crypto.randomUUID() }, variables: {
    pieces: String(pieces.size), lignes: String([...pieces.values()].reduce((s, p) => s + p.lignes.length, 0)),
    detail: [...pieces.values()].map(p => ({ journal: p.journal, date: fr(p.date), reference: p.reference, libelle: p.libelle, montant: p.lignes.reduce((s, l) => s + l.debit, 0).toLocaleString('fr-FR').replace(/\s/g, ' ') })),
  } });
  const fiches: string[] = [];
  for (const [cle, p] of pieces) {
    await q.query('SAVEPOINT piece_importee');
    try {
      const f = await creerFicheImputation(q, acteur, { journal: p.journal, date: p.date, reference: p.reference, libelle: p.libelle, pieceDocumentId: rapport.id,
        lignes: p.lignes.map(({ numero: _, ...l }) => ({ ...l, compte: normaliserNumero(l.compte) })) });
      fiches.push((f as { numero?: string }).numero ?? cle);
      await q.query('RELEASE SAVEPOINT piece_importee');
    } catch (x) {
      await q.query('ROLLBACK TO SAVEPOINT piece_importee');
      // Règle métier ou contrainte en base (compte non imputable, auxiliaire hors collectif…) : anomalie de la pièce
      if (!(x instanceof ErreurMetier) && typeof (x as { code?: unknown }).code !== 'string') throw x;
      anomalies.push({ ligne: p.lignes[0]!.numero, piece: cle, message: (x as Error).message });
    }
  }
  if (anomalies.length) {
    await q.query('ROLLBACK TO SAVEPOINT import_ecritures');
    return { importees: 0, anomalies, fiches: [] as string[] };
  }
  await journaliser(q, { ...acteur.trace(), action: 'CREATION', objetType: 'import_ecritures', objetId: rapport.id, apres: { pieces: fiches.length } });
  return { importees: fiches.length, anomalies, fiches, rapportDocumentId: rapport.id };
}
