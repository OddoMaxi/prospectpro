/**
 * États réglementaires BCRG (CDC § 14.1 ; FIN-RG-004 ; ETA-RG-001, 002).
 *
 * - Agrégation des comptes par la table de correspondance paramétrable : chaque rubrique regroupe des préfixes de
 *   comptes avec un signe ; le préfixe le plus long l'emporte ; DEBITEUR et CREDITEUR répartissent un même préfixe
 *   selon le sens du solde (par auxiliaire pour un collectif). La ligne d'état saisie sur un compte prime.
 * - Un état n'est produit qu'à la fin d'une période clôturée : provisoire, ou définitif si l'exercice est clôturé ;
 *   il porte sa date d'arrêté et sa version, ses données et son PDF sont archivés (ETA-RG-001).
 * - Chaque rubrique se détaille jusqu'aux comptes (conservés avec l'état), puis aux écritures par le grand livre (ETA-RG-002).
 * - États : bilan et compte de résultat (avec N-1), tableaux des immobilisations et des amortissements, primes,
 *   sinistres et provisions par branche, opérations avec les intermédiaires, état détaillé des provisions techniques.
 *   Opérations avec les réassureurs : chapitre 13, désactivé.
 */
import type { Executant } from '../../db/pool.js';
import type { Acteur } from '../../noyau/acteur.js';
import { ErreurMetier, exiger, nonTrouve } from '../../noyau/erreurs.js';
import { ajouterJours, dateValide } from '../../noyau/dates.js';
import { journaliser } from '../../moteurs/audit.js';
import { archiverFichier, rendrePdf } from '../../moteurs/documents.js';
import { entier } from '../../moteurs/parametres.js';
import { classeur } from '../../moteurs/tableur.js';
import { mentionsLegales } from '../referentiels/societe.js';
import type { Colonne, Valeur } from './editions.js';

export interface Tableau { titre: string; colonnes: Colonne[]; lignes: Record<string, Valeur>[]; totaux: Record<string, Valeur> | null }
export interface CompteRubrique { numero: string; libelle: string; montant: number }
export interface EtatBcrg {
  code: string; titre: string; arrete: string; debut: string; exercice: string; statut: 'PROVISOIRE' | 'DEFINITIF'; version?: number;
  tableaux: Tableau[]; controles: string[]; detail: Record<string, CompteRubrique[]>;
}

export const ETATS_BCRG: Record<string, { titre: string; periodicite: string }> = {
  BILAN: { titre: 'Bilan', periodicite: 'Trimestrielle (provisoire) et annuelle (définitive)' },
  COMPTE_RESULTAT: { titre: 'Compte de résultat', periodicite: 'Trimestrielle (provisoire) et annuelle (définitive)' },
  IMMOBILISATIONS: { titre: 'Tableaux des immobilisations et des amortissements', periodicite: 'Annuelle' },
  BRANCHES: { titre: 'Primes, sinistres et provisions par branche', periodicite: 'Trimestrielle et annuelle' },
  INTERMEDIAIRES: { titre: 'Opérations avec les intermédiaires', periodicite: 'Annuelle' },
  PROVISIONS_TECHNIQUES: { titre: 'État détaillé des provisions techniques', periodicite: 'À chaque clôture' },
  REASSUREURS: { titre: 'Opérations avec les réassureurs (I et II)', periodicite: 'Annuelle (dès activation)' },
};

const fr = (d: string) => d.slice(0, 10).split('-').reverse().join('/');
const n = (v: unknown) => Number(v ?? 0);
const VALIDEE = `e.statut = 'VALIDEE' AND e.supprime_le IS NULL`;
const somme = (lignes: Record<string, Valeur>[], cles: string[]) => Object.fromEntries(cles.map(k => [k, lignes.reduce((s, l) => s + (typeof l[k] === 'number' ? l[k] as number : 0), 0)]));

// ---------------------------------------------------------------- période et exercice (ETA-RG-001)

interface Cadre { arrete: string; debut: string; exercice: string; statut: 'PROVISOIRE' | 'DEFINITIF'; exerciceId: string }

/** L'arrêté est la fin d'une période clôturée ; définitif si l'exercice est clôturé à cette date. */
async function cadre(q: Executant, arrete: string, exigerCloture = true): Promise<Cadre> {
  exiger(dateValide(arrete), 'DATE_INVALIDE', 'Date d\'arrêté invalide');
  const e = (await q.query<{ id: string; code: string; date_debut: string; date_fin: string; statut: string }>(
    `SELECT id, code, date_debut::text, date_fin::text, statut FROM exercice WHERE $1::date BETWEEN date_debut AND date_fin AND supprime_le IS NULL`, [arrete])).rows[0];
  if (!e) throw new ErreurMetier('EXERCICE_INCONNU', `Aucun exercice au ${fr(arrete)}`, 422);
  if (exigerCloture) {
    const finMois = ajouterJours(`${arrete.slice(0, 7)}-01`, 32).slice(0, 7) + '-01';
    exiger(ajouterJours(finMois, -1) === arrete || arrete === e.date_fin, 'ARRETE_INVALIDE', 'Un état est arrêté au dernier jour d\'une période (ETA-RG-001)');
    const p = (await q.query<{ statut: string }>(`SELECT statut FROM periode WHERE exercice_id = $1 AND mois = $2 AND supprime_le IS NULL`, [e.id, arrete.slice(0, 7)])).rows[0];
    exiger(p?.statut === 'CLOTUREE', 'PERIODE_NON_CLOTUREE', `Période ${arrete.slice(5, 7)}/${arrete.slice(0, 4)} non clôturée : un état n'est produit qu'à partir d'une période clôturée (ETA-RG-001)`);
  }
  return { arrete, debut: e.date_debut, exercice: e.code, exerciceId: e.id, statut: e.statut === 'CLOTURE' && arrete === e.date_fin ? 'DEFINITIF' : 'PROVISOIRE' };
}

/** Soldes (débit − crédit) de l'exercice jusqu'à l'arrêté, à-nouveaux compris, par compte et par auxiliaire. */
async function soldes(q: Executant, debut: string, arrete: string) {
  return (await q.query<{ compte_id: string; numero: string; libelle: string; classe: string; ligne_etat_bcrg: string; collectif: boolean; auxiliaire_id: string | null; solde: string }>(
    `SELECT c.id AS compte_id, c.numero, c.libelle, c.classe, c.ligne_etat_bcrg, c.collectif, l.compte_auxiliaire_id AS auxiliaire_id, sum(l.debit - l.credit)::bigint AS solde
       FROM ligne_ecriture l JOIN ecriture e ON e.id = l.ecriture_id JOIN compte c ON c.id = l.compte_id
      WHERE ${VALIDEE} AND e.date_comptable BETWEEN $1 AND $2 GROUP BY 1, 2, 3, 4, 5, 6, 7`, [debut, arrete])).rows;
}

// ---------------------------------------------------------------- correspondance (FIN-RG-004)

interface Ligne { code: string; rubrique: string; section: 'ACTIF' | 'PASSIF' | 'CHARGES' | 'PRODUITS'; prefixes: string[]; signe: 1 | -1; mode: 'NET' | 'DEBITEUR' | 'CREDITEUR'; rang: number }

export async function correspondance(q: Executant, etat: 'BILAN' | 'COMPTE_RESULTAT'): Promise<Ligne[]> {
  return (await q.query<{ code: string; rubrique: string; section: Ligne['section']; comptes: string; signe: string; mode: Ligne['mode']; rang: number }>(
    `SELECT code, rubrique, section, comptes, signe, mode, rang FROM correspondance_etat WHERE etat = $1 AND supprime_le IS NULL ORDER BY rang`, [etat])).rows
    .map(r => ({ ...r, prefixes: r.comptes.split(',').map(x => x.trim()).filter(Boolean), signe: r.signe === '-' ? -1 : 1 }));
}

interface Rubrique { code: string; rubrique: string; section: Ligne['section']; rang: number; montant: number; comptes: Map<string, CompteRubrique> }

/** Rubriques d'un état à partir des soldes ; comptes mouvementés sans rubrique listés à part. */
async function agreger(q: Executant, etat: 'BILAN' | 'COMPTE_RESULTAT', debut: string, arrete: string) {
  const lignes = await correspondance(q, etat);
  const classes = etat === 'BILAN' ? ['1', '2', '3', '4', '5'] : ['6', '7'];
  const rubriques = new Map<string, Rubrique>();
  for (const l of lignes) if (!rubriques.has(l.code)) rubriques.set(l.code, { code: l.code, rubrique: l.rubrique, section: l.section, rang: l.rang, montant: 0, comptes: new Map() });
  const parCompte = new Map<string, { numero: string; libelle: string; ligne: string; items: number[] }>();
  for (const s of await soldes(q, debut, arrete)) {
    if (!classes.includes(s.classe)) continue;
    const c = parCompte.get(s.numero) ?? { numero: s.numero, libelle: s.libelle, ligne: s.ligne_etat_bcrg, items: [] };
    c.items.push(n(s.solde));
    parCompte.set(s.numero, c);
  }
  const nonRattaches: CompteRubrique[] = [];
  for (const c of parCompte.values()) {
    const net = c.items.reduce((a, b) => a + b, 0);
    if (c.items.every(x => x === 0)) continue;
    // Ligne d'état saisie sur le compte : elle prime (montant net, orienté selon la section)
    const force = rubriques.get(c.ligne);
    const candidates = force ? [{ code: force.code, section: force.section, signe: 1 as const, mode: 'NET' as const }]
      : (() => {
        const ok = lignes.filter(l => l.prefixes.some(p => c.numero.startsWith(p)));
        const lg = Math.max(0, ...ok.map(l => Math.max(...l.prefixes.filter(p => c.numero.startsWith(p)).map(p => p.length))));
        return ok.filter(l => l.prefixes.some(p => c.numero.startsWith(p) && p.length === lg));
      })();
    if (!candidates.length) { nonRattaches.push({ numero: c.numero, libelle: c.libelle, montant: net }); continue; }
    for (const l of candidates) {
      const brut = l.mode === 'DEBITEUR' ? c.items.reduce((a, x) => a + Math.max(x, 0), 0)
        : l.mode === 'CREDITEUR' ? c.items.reduce((a, x) => a + Math.max(-x, 0), 0)
        : ['ACTIF', 'CHARGES'].includes(l.section) ? net : -net;
      const montant = brut * l.signe;
      if (!montant) continue;
      const r = rubriques.get(l.code)!;
      r.montant += montant;
      const k = r.comptes.get(c.numero) ?? { numero: c.numero, libelle: c.libelle, montant: 0 };
      k.montant += montant; r.comptes.set(c.numero, k);
    }
  }
  return { rubriques: [...rubriques.values()].sort((a, b) => a.rang - b.rang), nonRattaches };
}

const resultatEntre = async (q: Executant, debut: string, arrete: string) => n((await q.query<{ r: string }>(
  `SELECT COALESCE(sum(l.credit - l.debit), 0)::bigint AS r FROM ligne_ecriture l JOIN ecriture e ON e.id = l.ecriture_id JOIN compte c ON c.id = l.compte_id
    WHERE ${VALIDEE} AND e.date_comptable BETWEEN $1 AND $2 AND c.classe IN ('6', '7')`, [debut, arrete])).rows[0]!.r);

/** Même date un an plus tôt, dans l'exercice précédent (null s'il n'existe pas). */
async function anterieur(q: Executant, arrete: string) {
  const a = `${Number(arrete.slice(0, 4)) - 1}${arrete.slice(4)}`;
  const e = (await q.query<{ date_debut: string }>(`SELECT date_debut::text FROM exercice WHERE $1::date BETWEEN date_debut AND date_fin AND supprime_le IS NULL`, [a])).rows[0];
  return e ? { debut: e.date_debut, arrete: a } : null;
}

const COL_RUBRIQUE: Colonne[] = [{ cle: 'code', libelle: 'Réf.' }, { cle: 'rubrique', libelle: 'Rubrique' }, { cle: 'montant', libelle: 'Exercice N', nombre: true }, { cle: 'n1', libelle: 'Exercice N-1', nombre: true }];

async function bilanOuResultat(q: Executant, etat: 'BILAN' | 'COMPTE_RESULTAT', c: Cadre): Promise<Omit<EtatBcrg, 'code' | 'titre'>> {
  const { rubriques, nonRattaches } = await agreger(q, etat, c.debut, c.arrete);
  const prec = await anterieur(q, c.arrete);
  const n1 = prec ? new Map((await agreger(q, etat, prec.debut, prec.arrete)).rubriques.map(r => [r.code, r.montant])) : null;
  const resultat = await resultatEntre(q, c.debut, c.arrete), resultatN1 = prec ? await resultatEntre(q, prec.debut, prec.arrete) : null;
  const ligne = (r: Rubrique) => ({ code: r.code, rubrique: r.rubrique, montant: r.montant, n1: n1 ? n1.get(r.code) ?? 0 : null });
  const sections = etat === 'BILAN' ? [['ACTIF', 'Actif'], ['PASSIF', 'Passif']] as const : [['CHARGES', 'Charges'], ['PRODUITS', 'Produits']] as const;
  const tableaux: Tableau[] = sections.map(([s, titre]) => {
    const lignes: Record<string, Valeur>[] = rubriques.filter(r => r.section === s).map(ligne);
    if (etat === 'BILAN' && s === 'PASSIF') lignes.push({ code: 'RES', rubrique: 'Résultat de l\'exercice', montant: resultat, n1: resultatN1 });
    if (etat === 'COMPTE_RESULTAT' && s === 'CHARGES') lignes.push({ code: 'RES', rubrique: resultat >= 0 ? 'Résultat : bénéfice' : 'Résultat : perte', montant: resultat, n1: resultatN1 });
    return { titre, colonnes: COL_RUBRIQUE, lignes, totaux: { rubrique: `Total ${titre.toLowerCase()}`, ...somme(lignes, ['montant', 'n1']) } };
  });
  const controles: string[] = [];
  if (nonRattaches.length) controles.push(`Comptes mouvementés sans rubrique (à rattacher par le chef comptable) : ${nonRattaches.map(x => `${x.numero} (${x.montant.toLocaleString('fr-FR').replace(/\s/g, ' ')})`).join(', ')}`);
  const [t1, t2] = tableaux as [Tableau, Tableau];
  const ecart = n(t1.totaux!.montant) - n(t2.totaux!.montant);
  if (etat === 'BILAN' && ecart) controles.push(`Écart entre l'actif et le passif : ${ecart.toLocaleString('fr-FR').replace(/\s/g, ' ')} GNF`);
  const detail = Object.fromEntries([...rubriques.map(r => [r.code, [...r.comptes.values()].sort((a, b) => a.numero.localeCompare(b.numero))] as const), ['NON_RATTACHES', nonRattaches] as const]);
  return { arrete: c.arrete, debut: c.debut, exercice: c.exercice, statut: c.statut, tableaux, controles, detail };
}

// ---------------------------------------------------------------- états annexes

/** Solde d'ouverture d'un compte : ses à-nouveaux s'ils existent, sinon le solde de l'exercice précédent. */
async function ouverture(q: Executant, c: Cadre, filtre: string, params: unknown[]) {
  const an = await q.query(`SELECT 1 FROM ecriture WHERE origine = 'A_NOUVEAU' AND date_comptable = $1 AND statut = 'VALIDEE' AND supprime_le IS NULL LIMIT 1`, [c.debut]);
  const prec = (await q.query<{ d: string }>(`SELECT date_debut::text AS d FROM exercice WHERE date_fin = $1::date - 1 AND supprime_le IS NULL`, [c.debut])).rows[0]?.d;
  const [de, a, cond] = an.rowCount ? [c.debut, c.debut, `AND e.origine = 'A_NOUVEAU'`] : prec ? [prec, ajouterJours(c.debut, -1), ''] : [c.debut, ajouterJours(c.debut, -1), ''];
  return (await q.query<{ cle: string; solde: string }>(
    `SELECT ${filtre} AS cle, sum(l.debit - l.credit)::bigint AS solde FROM ligne_ecriture l JOIN ecriture e ON e.id = l.ecriture_id JOIN compte c ON c.id = l.compte_id
       LEFT JOIN compte_auxiliaire a ON a.id = l.compte_auxiliaire_id WHERE ${VALIDEE} AND e.date_comptable BETWEEN $1 AND $2 ${cond} AND ${params.length ? 'c.id = ANY($3)' : 'true'} GROUP BY 1`,
    [de, a, ...params])).rows;
}

async function immobilisations(q: Executant, c: Cadre): Promise<Omit<EtatBcrg, 'code' | 'titre'>> {
  const cats = (await q.query<{ code: string; libelle: string; compte_immo_id: string; compte_amort_id: string | null }>(
    `SELECT code, libelle, compte_immo_id, compte_amort_id FROM categorie_immobilisation WHERE supprime_le IS NULL ORDER BY code`)).rows;
  const ids = [...new Set(cats.flatMap(k => [k.compte_immo_id, k.compte_amort_id].filter(Boolean) as string[]))];
  const ouv = new Map((await ouverture(q, c, 'c.id::text', [ids])).map(x => [x.cle, n(x.solde)]));
  const mv = new Map((await q.query<{ id: string; debit: string; credit: string }>(
    `SELECT c.id, sum(l.debit)::bigint AS debit, sum(l.credit)::bigint AS credit FROM ligne_ecriture l JOIN ecriture e ON e.id = l.ecriture_id JOIN compte c ON c.id = l.compte_id
      WHERE ${VALIDEE} AND e.origine <> 'A_NOUVEAU' AND e.date_comptable BETWEEN $1 AND $2 AND c.id = ANY($3) GROUP BY 1`, [c.debut, c.arrete, ids])).rows.map(x => [x.id, x]));
  // Un compte partagé par plusieurs catégories n'est compté qu'une fois (sur la première)
  const vus = new Set<string>();
  const immo: Record<string, Valeur>[] = [], amort: Record<string, Valeur>[] = [];
  for (const k of cats) {
    if (!vus.has(k.compte_immo_id)) {
      vus.add(k.compte_immo_id);
      const o = ouv.get(k.compte_immo_id) ?? 0, m = mv.get(k.compte_immo_id);
      immo.push({ categorie: k.libelle, debut: o, acquisitions: n(m?.debit), sorties: n(m?.credit), fin: o + n(m?.debit) - n(m?.credit) });
    }
    if (k.compte_amort_id && !vus.has(k.compte_amort_id)) {
      vus.add(k.compte_amort_id);
      const o = 0 - (ouv.get(k.compte_amort_id) ?? 0) || 0, m = mv.get(k.compte_amort_id);
      amort.push({ categorie: k.libelle, debut: o, dotations: n(m?.credit), reprises: n(m?.debit), fin: o + n(m?.credit) - n(m?.debit) });
    }
  }
  const immoFin = new Map(immo.map(x => [x.categorie, n(x.fin)]));
  const nettes = amort.map(a => ({ categorie: a.categorie ?? null, brute: immoFin.get(a.categorie as string) ?? 0, amortissements: n(a.fin), nette: (immoFin.get(a.categorie as string) ?? 0) - n(a.fin) }));
  return { arrete: c.arrete, debut: c.debut, exercice: c.exercice, statut: c.statut, controles: [], detail: {}, tableaux: [
    { titre: 'Tableau des immobilisations (valeurs d\'origine)', colonnes: [{ cle: 'categorie', libelle: 'Catégorie' }, { cle: 'debut', libelle: 'Début', nombre: true }, { cle: 'acquisitions', libelle: 'Acquisitions', nombre: true }, { cle: 'sorties', libelle: 'Sorties', nombre: true }, { cle: 'fin', libelle: 'Fin', nombre: true }],
      lignes: immo, totaux: { categorie: 'Total', ...somme(immo, ['debut', 'acquisitions', 'sorties', 'fin']) } },
    { titre: 'Tableau des amortissements', colonnes: [{ cle: 'categorie', libelle: 'Catégorie' }, { cle: 'debut', libelle: 'Cumul début', nombre: true }, { cle: 'dotations', libelle: 'Dotations', nombre: true }, { cle: 'reprises', libelle: 'Reprises (sorties)', nombre: true }, { cle: 'fin', libelle: 'Cumul fin', nombre: true }],
      lignes: amort, totaux: { categorie: 'Total', ...somme(amort, ['debut', 'dotations', 'reprises', 'fin']) } },
    { titre: 'Valeurs nettes', colonnes: [{ cle: 'categorie', libelle: 'Catégorie' }, { cle: 'brute', libelle: 'Valeur brute', nombre: true }, { cle: 'amortissements', libelle: 'Amortissements', nombre: true }, { cle: 'nette', libelle: 'Valeur nette', nombre: true }],
      lignes: nettes, totaux: { categorie: 'Total', ...somme(nettes, ['brute', 'amortissements', 'nette']) } },
  ] };
}

/** Provisions de la clôture de la période de l'arrêté (provision_calcul). */
async function provisionsDeLaPeriode(q: Executant, arrete: string) {
  return (await q.query<{ type: string; composante: string; objet_type: string | null; objet_id: string | null; montant: string; objet: string | null; branche: string | null }>(
    `SELECT pc.type, pc.composante, pc.objet_type, pc.objet_id, pc.montant,
            COALESCE(po.numero, s.numero, tp.nom) AS objet,
            COALESCE(pr.branche_bcrg, prs.branche_bcrg) AS branche
       FROM provision_calcul pc JOIN periode p ON p.id = pc.periode_id
       LEFT JOIN police po ON pc.objet_type = 'police' AND po.id = pc.objet_id LEFT JOIN produit pr ON pr.id = po.produit_id
       LEFT JOIN sinistre s ON pc.objet_type = 'sinistre' AND s.id = pc.objet_id LEFT JOIN police ps ON ps.id = s.police_id LEFT JOIN produit prs ON prs.id = ps.produit_id
       LEFT JOIN prestataire pt ON pc.objet_type = 'prestataire' AND pt.id = pc.objet_id LEFT JOIN tiers tp ON tp.id = pt.tiers_id
      WHERE p.mois = $1 AND pc.supprime_le IS NULL ORDER BY pc.type DESC, pc.composante, objet`, [arrete.slice(0, 7)])).rows;
}

async function branches(q: Executant, c: Cadre): Promise<Omit<EtatBcrg, 'code' | 'titre'>> {
  const b = (await q.query<{ code: string; libelle: string; primes: string; annulations: string; sinistres: string }>(
    `SELECT b.code, b.libelle,
            (SELECT COALESCE(sum(l.credit - l.debit), 0) FROM ligne_ecriture l JOIN ecriture e ON e.id = l.ecriture_id WHERE ${VALIDEE} AND l.compte_id = b.compte_primes_id AND e.date_comptable BETWEEN $1 AND $2)::bigint AS primes,
            (SELECT COALESCE(sum(l.debit - l.credit), 0) FROM ligne_ecriture l JOIN ecriture e ON e.id = l.ecriture_id WHERE ${VALIDEE} AND l.compte_id = b.compte_annulations_id AND e.date_comptable BETWEEN $1 AND $2)::bigint AS annulations,
            (SELECT COALESCE(sum(l.debit - l.credit), 0) FROM ligne_ecriture l JOIN ecriture e ON e.id = l.ecriture_id WHERE ${VALIDEE} AND l.compte_id = b.compte_sinistres_id AND e.date_comptable BETWEEN $1 AND $2)::bigint AS sinistres
       FROM branche_comptable b WHERE b.supprime_le IS NULL ORDER BY b.code`, [c.debut, c.arrete])).rows;
  const prov = await provisionsDeLaPeriode(q, c.arrete);
  // Prestations santé en attente : réparties par branche à partir des factures de prestation (même périmètre que la PSAP)
  const sante = new Map((await q.query<{ branche: string; montant: string }>(
    `SELECT pr.branche_bcrg AS branche, sum(f.montant_compagnie)::bigint AS montant FROM facture_prestation f JOIN police_assure pa ON pa.id = f.police_assure_id JOIN police po ON po.id = pa.police_id
       JOIN produit pr ON pr.id = po.produit_id LEFT JOIN facture_mensuelle m ON m.id = f.facture_mensuelle_id
      WHERE f.statut_controle <> 'REJETEE' AND f.date_acte <= $1 AND (m.id IS NULL OR m.statut IN ('GENEREE', 'SOUMISE', 'CONTESTEE')) GROUP BY 1`, [c.arrete])).rows.map(x => [x.branche, n(x.montant)]));
  const lignes = b.map(x => {
    const ppna = prov.filter(p => p.type === 'PPNA' && p.branche === x.code).reduce((s, p) => s + n(p.montant), 0);
    const psap = prov.filter(p => p.type === 'PSAP' && p.composante === 'Dossiers de sinistre' && p.branche === x.code).reduce((s, p) => s + n(p.montant), 0) + (sante.get(x.code) ?? 0);
    const nettes = n(x.primes) - n(x.annulations);
    return { branche: x.libelle, primes: n(x.primes), annulations: n(x.annulations), primes_nettes: nettes, sinistres: n(x.sinistres), ppna, psap,
      sp: nettes ? `${Math.round(n(x.sinistres) * 1000 / nettes) / 10} %` : '—' };
  });
  const ibnr = prov.filter(p => p.composante === 'Sinistres non déclarés').reduce((s, p) => s + n(p.montant), 0);
  if (ibnr) lignes.push({ branche: 'Sinistres survenus non déclarés (non ventilés)', primes: 0, annulations: 0, primes_nettes: 0, sinistres: 0, ppna: 0, psap: ibnr, sp: '—' });
  const controles = prov.length ? [] : [`Aucune provision calculée pour la période ${arrete(c.arrete)} : la clôture de la période les calcule`];
  return { arrete: c.arrete, debut: c.debut, exercice: c.exercice, statut: c.statut, controles, detail: {}, tableaux: [{ titre: 'Par branche', colonnes: [
    { cle: 'branche', libelle: 'Branche' }, { cle: 'primes', libelle: 'Primes émises', nombre: true }, { cle: 'annulations', libelle: 'Annulations', nombre: true }, { cle: 'primes_nettes', libelle: 'Primes nettes', nombre: true },
    { cle: 'sinistres', libelle: 'Sinistres', nombre: true }, { cle: 'ppna', libelle: 'PPNA', nombre: true }, { cle: 'psap', libelle: 'PSAP', nombre: true }, { cle: 'sp', libelle: 'S/P' }],
    lignes, totaux: { branche: 'Total', ...somme(lignes, ['primes', 'annulations', 'primes_nettes', 'sinistres', 'ppna', 'psap']) } }] };
}
const arrete = (d: string) => `${d.slice(5, 7)}/${d.slice(0, 4)}`;

async function intermediaires(q: Executant, c: Cadre): Promise<Omit<EtatBcrg, 'code' | 'titre'>> {
  const comptes = (await q.query<{ id: string }>(`SELECT id FROM compte WHERE numero LIKE '411%' AND collectif AND supprime_le IS NULL`)).rows.map(x => x.id);
  const ouv = new Map((await ouverture(q, c, `c.numero || '|' || COALESCE(a.code, '')`, [comptes])).map(x => [x.cle, n(x.solde)]));
  const jours = await entier(q, 'ETA_SOUFFRANCE_JOURS');
  const r = (await q.query<{ cle: string; compte: string; code: string; tiers: string; debit: string; credit: string; souffrance: string }>(
    `SELECT c.numero || '|' || a.code AS cle, c.numero AS compte, a.code, trim(t.nom || ' ' || COALESCE(t.prenoms, '')) AS tiers,
            sum(l.debit) FILTER (WHERE e.origine <> 'A_NOUVEAU')::bigint AS debit, sum(l.credit) FILTER (WHERE e.origine <> 'A_NOUVEAU')::bigint AS credit,
            sum(l.credit - l.debit) FILTER (WHERE (l.lettrage_id IS NULL OR lt.delettre_le IS NOT NULL OR lt.partiel) AND COALESCE(l.echeance, e.date_comptable) < $2::date - $4::int)::bigint AS souffrance
       FROM ligne_ecriture l JOIN ecriture e ON e.id = l.ecriture_id JOIN compte c ON c.id = l.compte_id JOIN compte_auxiliaire a ON a.id = l.compte_auxiliaire_id JOIN tiers t ON t.id = a.tiers_id
       LEFT JOIN lettrage lt ON lt.id = l.lettrage_id
      WHERE ${VALIDEE} AND e.date_comptable BETWEEN $1 AND $2 AND c.id = ANY($3) GROUP BY 1, 2, 3, 4 ORDER BY 2, 3`, [c.debut, c.arrete, comptes, jours])).rows;
  const lignes = r.map(x => {
    const o = 0 - (ouv.get(x.cle) ?? 0) || 0, fin = o + n(x.credit) - n(x.debit);
    return { compte: x.compte, code: x.code, intermediaire: x.tiers, debut: o, credit: n(x.credit), debit: n(x.debit), fin, souffrance: Math.max(0, n(x.souffrance)) };
  });
  return { arrete: c.arrete, debut: c.debut, exercice: c.exercice, statut: c.statut, controles: [], detail: {}, tableaux: [{ titre: `Intermédiaires (comptes 411) – soldes créditeurs positifs ; en souffrance : non lettré depuis plus de ${jours} jours`, colonnes: [
    { cle: 'compte', libelle: 'Collectif' }, { cle: 'code', libelle: 'Auxiliaire' }, { cle: 'intermediaire', libelle: 'Intermédiaire' }, { cle: 'debut', libelle: 'Solde début', nombre: true },
    { cle: 'credit', libelle: 'Opérations (crédit)', nombre: true }, { cle: 'debit', libelle: 'Règlements (débit)', nombre: true }, { cle: 'fin', libelle: 'Solde fin', nombre: true }, { cle: 'souffrance', libelle: 'En souffrance', nombre: true }],
    lignes, totaux: { compte: 'Total', ...somme(lignes, ['debut', 'credit', 'debit', 'fin', 'souffrance']) } }] };
}

async function provisionsTechniques(q: Executant, c: Cadre): Promise<Omit<EtatBcrg, 'code' | 'titre'>> {
  const prov = await provisionsDeLaPeriode(q, c.arrete);
  const libelleType: Record<string, string> = { PPNA: 'Primes non acquises (FIN-RG-060)', PSAP: 'Sinistres à payer (FIN-RG-061, 062)' };
  const tableaux: Tableau[] = ['PPNA', 'PSAP'].map(t => {
    const lignes = prov.filter(p => p.type === t).map(p => ({ composante: p.composante, objet: p.objet ?? '—', montant: n(p.montant) }));
    return { titre: libelleType[t]!, colonnes: [{ cle: 'composante', libelle: 'Composante' }, { cle: 'objet', libelle: 'Police, dossier ou prestataire' }, { cle: 'montant', libelle: 'Montant', nombre: true }],
      lignes, totaux: { composante: 'Total', ...somme(lignes, ['montant']) } };
  });
  return { arrete: c.arrete, debut: c.debut, exercice: c.exercice, statut: c.statut, tableaux, detail: {},
    controles: prov.length ? [] : [`Aucune provision calculée pour la période ${arrete(c.arrete)}`] };
}

export async function calculerEtat(q: Executant, code: string, arreteLe: string, exigerCloture = true): Promise<EtatBcrg> {
  const def = ETATS_BCRG[code];
  if (!def) throw new ErreurMetier('ETAT_INCONNU', `État inconnu : ${code}`, 404);
  exiger(code !== 'REASSUREURS', 'MODULE_DESACTIVE', 'Réassurance et coassurance : prévues, désactivées en phase 1 (chapitre 13) ; l\'état sera alimenté dès l\'activation', 422);
  const c = await cadre(q, arreteLe, exigerCloture);
  const corps = code === 'BILAN' || code === 'COMPTE_RESULTAT' ? await bilanOuResultat(q, code, c)
    : code === 'IMMOBILISATIONS' ? await immobilisations(q, c) : code === 'BRANCHES' ? await branches(q, c)
    : code === 'INTERMEDIAIRES' ? await intermediaires(q, c) : await provisionsTechniques(q, c);
  return { code, titre: def.titre, ...corps };
}

// ---------------------------------------------------------------- production, archivage, détail

const format = (v: Valeur, nombre?: boolean) => v === null || v === undefined ? '' : nombre && typeof v === 'number' ? v.toLocaleString('fr-FR').replace(/\s/g, ' ') : String(v);

export async function etatPdf(q: Executant, e: EtatBcrg): Promise<Buffer> {
  const m = await mentionsLegales(q, e.arrete);
  const cellule = (s: string) => s.replace(/\|/g, '/');
  const blocs = e.tableaux.flatMap(t => [`## ${t.titre}`, `| ${t.colonnes.map(c => c.libelle).join(' | ')} |`,
    ...t.lignes.map(l => `| ${t.colonnes.map(c => cellule(format(l[c.cle] ?? null, c.nombre))).join(' | ')} |`),
    ...(t.totaux ? [`| ${t.colonnes.map(c => cellule(format(t.totaux![c.cle] ?? null, c.nombre))).join(' | ')} |`] : []), '']);
  const texte = [`# ${e.titre}`, `Exercice ${e.exercice} – arrêté au ${fr(e.arrete)} – ${e.statut === 'DEFINITIF' ? 'définitif' : 'provisoire'}${e.version ? ` – version ${e.version}` : ''}. Montants en GNF.`, '',
    ...blocs, ...(e.controles.length ? ['## Contrôles', ...e.controles.map(x => `- ${x}`)] : []), '---', '- Visa du chef comptable :', '- Visa de la Direction générale :'].join('\n');
  const max = Math.max(...e.tableaux.map(t => t.colonnes.length));
  return rendrePdf(texte, { titre: e.titre, auteur: m.societe_raison_sociale, piedDePage: m.mentions_legales, reference: `${e.code} ${e.arrete}${e.version ? ` v${e.version}` : ''}`, date: new Date(),
    paysage: max > 5, colonnesDroite: e.tableaux[0]!.colonnes.flatMap((c, i) => c.nombre ? [i] : []) });
}

export function etatXlsx(e: EtatBcrg): Buffer {
  return classeur(e.tableaux.map((t, i) => ({ nom: `${i + 1} ${t.titre}`, titre: [`${e.titre} – ${t.titre}`, `Arrêté au ${fr(e.arrete)} – ${e.statut === 'DEFINITIF' ? 'définitif' : 'provisoire'}${e.version ? ` – version ${e.version}` : ''}`],
    entetes: t.colonnes.map(c => c.libelle), lignes: [...t.lignes, ...(t.totaux ? [t.totaux] : [])].map(l => t.colonnes.map(c => l[c.cle] ?? null)) })));
}

/** Production : version suivante pour cet état et cette date, PDF archivé, données conservées (ETA-RG-001). */
export async function produireEtat(q: Executant, acteur: Acteur, code: string, arreteLe: string) {
  const e = await calculerEtat(q, code, arreteLe);
  await q.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`etat:${code}:${arreteLe}`]);
  const version = n((await q.query<{ v: number }>(`SELECT COALESCE(max(version), 0)::int AS v FROM etat_produit WHERE etat = $1 AND date_arrete = $2`, [code, arreteLe])).rows[0]!.v) + 1;
  e.version = version;
  const id = crypto.randomUUID();
  const doc = await archiverFichier(q, acteur, { typeDocument: 'ETAT_BCRG', objet: { type: 'etat_produit', id }, contenu: await etatPdf(q, e), extension: 'pdf' });
  await q.query(`INSERT INTO etat_produit (id, etat, date_arrete, version, statut, donnees, document_id, cree_par) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
    [id, code, arreteLe, version, e.statut, JSON.stringify(e), doc.id, acteur.utilisateurId]);
  await journaliser(q, { ...acteur.trace(), action: 'CREATION', objetType: 'etat_produit', objetId: id, apres: { etat: code, arrete: arreteLe, version, statut: e.statut } });
  return { id, version, statut: e.statut, documentId: doc.id, controles: e.controles };
}

export async function listerEtatsProduits(q: Executant) {
  return (await q.query(
    `SELECT ep.id, ep.etat, ep.date_arrete::text, ep.version, ep.statut, ep.document_id, ep.cree_le, u.identifiant AS produit_par, jsonb_array_length(ep.donnees->'controles') AS controles
       FROM etat_produit ep LEFT JOIN utilisateur u ON u.id = ep.cree_par WHERE ep.supprime_le IS NULL ORDER BY ep.date_arrete DESC, ep.etat, ep.version DESC`)).rows;
}

export async function lireEtatProduit(q: Executant, id: string): Promise<EtatBcrg & { id: string }> {
  const r = (await q.query<{ donnees: EtatBcrg }>(`SELECT donnees FROM etat_produit WHERE id = $1 AND supprime_le IS NULL`, [id])).rows[0];
  if (!r) throw nonTrouve('État produit');
  return { ...r.donnees, id };
}

/** ETA-RG-002 : comptes d'une rubrique, tels qu'ils ont servi à l'état (les écritures se lisent au grand livre jusqu'à l'arrêté). */
export async function detailRubrique(q: Executant, id: string, rubrique: string) {
  const e = await lireEtatProduit(q, id);
  const comptes = e.detail[rubrique];
  if (!comptes) throw nonTrouve(`Rubrique ${rubrique}`);
  return { etat: e.code, rubrique, du: e.debut, au: e.arrete, comptes };
}

// ---------------------------------------------------------------- paramétrage de la correspondance

export async function listerCorrespondance(q: Executant) {
  return (await q.query(`SELECT id, etat, section, code, rubrique, comptes, signe, mode, rang FROM correspondance_etat WHERE supprime_le IS NULL ORDER BY etat, rang`)).rows;
}

export async function modifierCorrespondance(q: Executant, acteur: Acteur, id: string, d: { comptes: string; rubrique?: string }) {
  exiger(/^\s*\d+(\s*,\s*\d+)*\s*$/.test(d.comptes), 'COMPTES_INVALIDES', 'Préfixes de comptes séparés par des virgules');
  const avant = (await q.query(`SELECT comptes, rubrique FROM correspondance_etat WHERE id = $1 AND supprime_le IS NULL FOR UPDATE`, [id])).rows[0];
  if (!avant) throw nonTrouve('Ligne de correspondance');
  await q.query(`UPDATE correspondance_etat SET comptes = $2, rubrique = COALESCE($3, rubrique) WHERE id = $1`, [id, d.comptes.replace(/\s/g, ''), d.rubrique ?? null]);
  await journaliser(q, { ...acteur.trace(), action: 'PARAMETRAGE', objetType: 'correspondance_etat', objetId: id, avant, apres: d });
}
