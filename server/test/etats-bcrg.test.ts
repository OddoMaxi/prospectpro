/** Lot 5, sous-lot 5.3 – États BCRG : § 14.1 ; FIN-RG-004 ; ETA-RG-001 à 003. */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { getPool, transaction } from '../src/db/pool.js';
import type { Acteur } from '../src/noyau/acteur.js';
import { ajouterJours, aujourdhui } from '../src/noyau/dates.js';
import { cloturerPeriode } from '../src/modules/finances/cloture.js';
import { creerExercice } from '../src/modules/comptabilite/exercices.js';
import { calculerEtat, detailRubrique, lireEtatProduit, listerCorrespondance, modifierCorrespondance, produireEtat } from '../src/modules/comptabilite/etatsBcrg.js';
import { bornesTrimestre, calculerRapport, produireRapport, rapportsDuContrat, trimestrePrecedent } from '../src/modules/production/rapportCollectif.js';
import { lireClasseur } from '../src/moteurs/tableur.js';
import { etatXlsx } from '../src/modules/comptabilite/etatsBcrg.js';
import { emettrePolice, preparer, valider, type Contexte } from './contexte-production.js';
import { creerFicheImputation } from '../src/modules/finances/saisie.js';
import { contratCollectif, listeDistincte, produitCollectif } from './contexte-collectif.js';
import { fermer, ouvrir, pieceFictive, utilisateur } from './outils.js';

let c: Contexte, comptable: Acteur, chef: Acteur;
const T = aujourdhui(), MOIS = T.slice(0, 7);
const [A, M] = MOIS.split('-').map(Number) as [number, number];
const FIN = ajouterJours(M === 12 ? `${A + 1}-01-01` : `${A}-${String(M + 1).padStart(2, '0')}-01`, -1);
const n = (v: unknown) => Number(v ?? 0);
const total = (e: Awaited<ReturnType<typeof calculerEtat>>, i: number) => n(e.tableaux[i]!.totaux!.montant);

beforeAll(async () => {
  await ouvrir();
  c = await preparer();
  comptable = await utilisateur(c.admin, 'comptable', [{ code: 'COMPTABLE' }], c.dg);
  chef = await utilisateur(c.admin, 'chef.comptable', [{ code: 'COMPTABLE' }], c.dg);
  await emettrePolice(c, 'CLIENT-BCRG');
  await emettrePolice(c, 'CLIENT-BCRG-BIS');
  // Dotation aux amortissements validée : le compte correcteur (2824, créditeur) vient en déduction de l'actif
  const daf = c.daf;
  const f = await transaction(comptable.utilisateurId, async q => creerFicheImputation(q, comptable, { journal: 'OD', reference: 'DOT-1', libelle: 'Dotation', pieceDocumentId: await pieceFictive(),
    lignes: [{ compte: '6812', libelle: 'Dotation', debit: 300_000, credit: 0 }, { compte: '2824', libelle: 'Amortissement', debit: 0, credit: 300_000 }] }));
  await valider(chef, f.demandeValidation);
  await valider(daf, f.demandeValidation);
  if (M === 12) await transaction(c.admin.utilisateurId, q => creerExercice(q, c.admin, { code: String(A + 1), dateDebut: `${A + 1}-01-01`, dateFin: `${A + 1}-12-31` }));
}, 120_000);
afterAll(fermer);

describe('États BCRG (ETA-RG-001, 002 ; FIN-RG-004)', () => {
  it('ETA-RG-001 : refusé avant la clôture de la période, hors fin de période ; réassurance désactivée', async () => {
    await expect(produireEtatAvec('BILAN', FIN)).rejects.toMatchObject({ code: 'PERIODE_NON_CLOTUREE' });
    await expect(produireEtatAvec('BILAN', ajouterJours(FIN, -3))).rejects.toMatchObject({ code: 'ARRETE_INVALIDE' });
    await expect(produireEtatAvec('REASSUREURS', FIN)).rejects.toMatchObject({ code: 'MODULE_DESACTIVE' });
    await transaction(chef.utilisateurId, q => cloturerPeriode(q, chef, MOIS));
  });

  it('bilan : actif = passif + résultat, toutes les écritures rattachées ; versions successives ; détail jusqu\'aux comptes', async () => {
    const p1 = await produireEtatAvec('BILAN', FIN);
    expect(p1).toMatchObject({ version: 1, statut: 'PROVISOIRE', controles: [] });
    const e = await lireEtatProduit(getPool(), p1.id);
    expect(total(e, 0)).toBe(total(e, 1));
    expect(e.tableaux[0]!.lignes.find(l => l.code === 'A2')!.montant).toBe(-300_000);
    expect(total(e, 0)).toBeGreaterThan(0);
    expect((await produireEtatAvec('BILAN', FIN)).version).toBe(2);
    // ETA-RG-002 : chaque rubrique se détaille jusqu'aux comptes qui la composent
    for (const l of e.tableaux.flatMap(t => t.lignes).filter(l => l.code !== 'RES')) {
      const d = await detailRubrique(getPool(), p1.id, String(l.code));
      expect(d.comptes.reduce((s, x) => s + x.montant, 0), String(l.code)).toBe(l.montant);
    }
    const [feuille] = lireClasseur(etatXlsx(e));
    expect(feuille![0]![0]).toBe('Bilan – Actif');
  });

  it('compte de résultat : charges + résultat = produits ; même résultat qu\'au bilan', async () => {
    const cr = await calculerEtat(getPool(), 'COMPTE_RESULTAT', FIN);
    const bilan = await calculerEtat(getPool(), 'BILAN', FIN);
    expect(total(cr, 0)).toBe(total(cr, 1));
    const res = (e: typeof cr) => e.tableaux.flatMap(t => t.lignes).find(l => l.code === 'RES')!.montant;
    expect(res(cr)).toBe(res(bilan));
    expect(cr.controles).toEqual([]);
  });

  it('FIN-RG-004 : la correspondance est paramétrable ; un compte qui n\'y figure plus fait apparaître un écart', async () => {
    const a7 = (await listerCorrespondance(getPool())).find(x => x.etat === 'BILAN' && x.code === 'A7')!;
    await transaction(chef.utilisateurId, q => modifierCorrespondance(q, chef, a7.id, { comptes: '59' }));
    expect((await calculerEtat(getPool(), 'BILAN', FIN)).controles.join()).toMatch(/Écart entre l'actif et le passif/);
    await transaction(chef.utilisateurId, q => modifierCorrespondance(q, chef, a7.id, { comptes: a7.comptes }));
    expect((await calculerEtat(getPool(), 'BILAN', FIN)).controles).toEqual([]);
  });

  it('branches, provisions techniques, intermédiaires et immobilisations', async () => {
    const br = await calculerEtat(getPool(), 'BRANCHES', FIN);
    const maladie = br.tableaux[0]!.lignes.find(l => l.branche === 'Assurance maladie')!;
    expect(n(maladie.primes_nettes)).toBeGreaterThan(0);
    const pt = await calculerEtat(getPool(), 'PROVISIONS_TECHNIQUES', FIN);
    const ppna = n((await getPool().query(`SELECT sum(pc.montant) AS s FROM provision_calcul pc JOIN periode p ON p.id = pc.periode_id WHERE p.mois = $1 AND pc.type = 'PPNA'`, [MOIS])).rows[0].s);
    expect(n(pt.tableaux[0]!.totaux!.montant)).toBe(ppna);
    expect(n(br.tableaux[0]!.totaux!.ppna)).toBe(ppna);
    const im = await calculerEtat(getPool(), 'INTERMEDIAIRES', FIN);
    expect(im.tableaux[0]!.lignes.length).toBeGreaterThan(0);
    const soldes = (await getPool().query(`SELECT a.code, sum(l.credit - l.debit)::bigint AS s FROM ligne_ecriture l JOIN ecriture e ON e.id = l.ecriture_id JOIN compte_auxiliaire a ON a.id = l.compte_auxiliaire_id
      JOIN compte c ON c.id = l.compte_id WHERE e.statut = 'VALIDEE' AND c.numero LIKE '411%' AND e.date_comptable <= $1 GROUP BY 1`, [FIN])).rows;
    for (const s of soldes) expect(im.tableaux[0]!.lignes.find(l => l.code === s.code)!.fin, s.code).toBe(n(s.s));
    const imm = await calculerEtat(getPool(), 'IMMOBILISATIONS', FIN);
    expect(imm.tableaux.map(t => t.titre)).toHaveLength(3);
  });
});

describe('Rapport trimestriel au souscripteur (ETA-RG-003)', () => {
  it('effectif, primes, consommation ; anonyme sous le seuil ; produit sur le contrat et lisible par le représentant', async () => {
    const gest = await utilisateur(c.admin, 'gest.collectif', [{ code: 'GEST_PRODUCTION' }], c.dg);
    const p = await produitCollectif(c);
    const k = await contratCollectif(c, gest, p, listeDistincte('+2246227001').liste);
    const trimestre = `${A}-T${Math.floor((M - 1) / 3) + 1}`;
    expect(bornesTrimestre(`${A}-T4`)).toEqual({ du: `${A}-10-01`, au: `${A}-12-31` });
    expect(trimestrePrecedent(`${A}-01-01`)).toBe(`${A - 1}-T4`);
    const r = await calculerRapport(getPool(), k.policeId, trimestre);
    expect(r.effectif.fin).toEqual({ adherents: 2, ayants_droit: 1 });
    expect(r.primes.appelees).toBeGreaterThan(0);
    expect(r.primes.payees).toBe(r.primes.appelees);
    expect(r.consommation).toMatchObject({ total: 0, detaillee: false, familles: [] });
    const d = await transaction(gest.utilisateurId, q => produireRapport(q, gest, k.policeId, trimestre));
    expect(d.documentId).toBeTruthy();
    expect(await rapportsDuContrat(getPool(), k.policeId)).toHaveLength(1);
    await expect(calculerRapport(getPool(), (await emettrePolice(c, 'CLIENT-IND')).policeId, trimestre)).rejects.toMatchObject({ code: 'CONTRAT_INDIVIDUEL' });
  });
});

function produireEtatAvec(code: string, arrete: string) {
  return transaction(comptable.utilisateurId, q => produireEtat(q, comptable, code, arrete));
}
