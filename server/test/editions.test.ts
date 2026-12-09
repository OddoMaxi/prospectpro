/** Lot 5, sous-lot 5.2 – États et éditions : § 11.20 ; FIN-RG-120, 132, 133. */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { getPool, transaction } from '../src/db/pool.js';
import type { Acteur } from '../src/noyau/acteur.js';
import { aujourdhui } from '../src/noyau/dates.js';
import { creerFicheImputation } from '../src/modules/finances/saisie.js';
import { edition, editionPdf, editionXlsx, fichierEcritures, importerEcritures } from '../src/modules/comptabilite/editions.js';
import { normaliserNumero } from '../src/modules/comptabilite/plan.js';
import { lireClasseur } from '../src/moteurs/tableur.js';
import { emettrePolice, preparer, type Contexte } from './contexte-production.js';
import { fermer, ouvrir, pieceFictive, utilisateur } from './outils.js';

let c: Contexte, comptable: Acteur;
const T = aujourdhui(), DU = `${T.slice(0, 4)}-01-01`, AN = T.slice(0, 4);
const ed = (code: string, f: Parameters<typeof edition>[2] = {}) => edition(getPool(), code, { du: DU, au: T, ...f });
const brouillards = async () => Number((await getPool().query(`SELECT count(*) AS n FROM ecriture WHERE statut = 'BROUILLARD' AND supprime_le IS NULL`)).rows[0].n);

beforeAll(async () => {
  await ouvrir();
  c = await preparer();
  comptable = await utilisateur(c.admin, 'comptable', [{ code: 'COMPTABLE' }], c.dg);
  await emettrePolice(c, 'CLIENT-ED');
  await emettrePolice(c, 'CLIENT-ED-BIS');
  await transaction(comptable.utilisateurId, async q => creerFicheImputation(q, comptable, { journal: 'OD', reference: 'BR-1', libelle: 'Frais en attente', pieceDocumentId: await pieceFictive(),
    lignes: [{ compte: '6026', libelle: 'Expertise', debit: 75_000, credit: 0 }, { compte: '571', libelle: 'Caisse', debit: 0, credit: 75_000 }] }));
}, 120_000);
afterAll(fermer);

describe('Éditions (§ 11.20, FIN-RG-120)', () => {
  it('brouillard : écritures non validées seulement ; journaux : pièces numérotées, centralisateur cohérent ; provisoire tant que la période est ouverte', async () => {
    const b = await ed('brouillard');
    expect(b.lignes.map(l => l.debit || l.credit)).toEqual([75_000, 75_000]);
    const j = await ed('journal');
    expect(j.provisoire).toBe(true);
    expect(j.titre).toBe('Journal général');
    expect(j.totaux!.debit).toBe(j.totaux!.credit);
    expect(j.lignes.some(l => l.libelle === 'Expertise')).toBe(false);
    const centr = await ed('centralisateur');
    expect(centr.totaux!.debit).toBe(j.totaux!.debit);
    const em = await ed('journal', { journal: 'EMI' });
    expect(em.lignes.length).toBeGreaterThan(0);
    expect(em.lignes.every(l => l.journal === 'EMI')).toBe(true);
  });

  it('balance générale équilibrée, comparatif N-1 ; balances tiers et âgée égales aux collectifs ; extrait de compte', async () => {
    const bal = await ed('balance', { comparatif: true });
    expect(bal.totaux!.debit).toBe(bal.totaux!.credit);
    expect(bal.totaux!.solde_debiteur).toBe(bal.totaux!.solde_crediteur);
    expect(bal.colonnes.map(x => x.cle)).toContain('n1');
    const tiers = await ed('balance-tiers');
    const collectifs = [...new Set(tiers.lignes.map(l => l.collectif as string))];
    expect(collectifs.length).toBeGreaterThan(0);
    for (const k of collectifs) {
      const g = bal.lignes.find(l => l.compte === k)!;
      const s = tiers.lignes.filter(l => l.collectif === k).reduce((x, l) => x + (l.solde as number), 0);
      expect(s, k).toBe((g.solde_debiteur as number) - (g.solde_crediteur as number));
    }
    const agee = await ed('balance-agee');
    expect(agee.totaux!.total).toBe(tiers.totaux!.solde);
    const aux = tiers.lignes.find(l => l.solde !== 0)!;
    const ext = await ed('extrait', { auxiliaire: aux.code as string });
    expect(ext.totaux!.solde).toBe(aux.solde);
  });

  it('grand livre : report, cumuls et solde progressif ; sans les écritures lettrées, le solde est inchangé', async () => {
    const gl = await ed('grand-livre', { compte: '412' });
    const total = gl.lignes.filter(l => String(l.libelle).startsWith('Total')).at(-1)!;
    const bal = (await ed('balance')).lignes.find(l => l.compte === normaliserNumero('412'))!;
    expect(total.solde).toBe((bal.solde_debiteur as number) - (bal.solde_crediteur as number));
    const sans = await ed('grand-livre', { compte: '412', lettrees: false });
    expect(sans.lignes.length).toBeLessThan(gl.lignes.length);
    expect(sans.totaux!.solde).toBe(gl.totaux!.solde);
    const glt = await ed('grand-livre-tiers', { collectif: '4111' });
    expect(glt.lignes.length).toBeGreaterThan(0);
  });

  it('exports : PDF marqué provisoire, Excel avec nombres en cellules numériques ; échéancier ; plan et tiers', async () => {
    const bal = await ed('balance');
    const pdf = await editionPdf(getPool(), bal);
    expect(pdf.subarray(0, 4).toString()).toBe('%PDF');
    const [feuille] = lireClasseur(editionXlsx(bal));
    expect(feuille![0]![0]).toBe('Balance générale – PROVISOIRE');
    expect(feuille![2]).toEqual(['Compte', 'Libellé', 'Report', 'Débit', 'Crédit', 'Solde débiteur', 'Solde créditeur']);
    expect(feuille!.at(-1)![0]).toBe('Total');
    expect(Number(feuille!.at(-1)![3])).toBe(bal.totaux!.debit);
    expect((await ed('echeancier', { au: `${Number(AN) + 1}-12-31` })).colonnes.map(x => x.cle)).toContain('a_payer');
    expect((await ed('comptes')).lignes.length).toBeGreaterThan(20);
    expect((await ed('tiers')).lignes.length).toBeGreaterThan(0);
  });
});

describe('Échanges (FIN-RG-132, 133)', () => {
  it('fichier des écritures de l\'exercice : une ligne par ligne d\'écriture validée, séparateur paramétré', async () => {
    const f = await fichierEcritures(getPool(), AN);
    const lignes = f.contenu.toString('utf8').trim().split('\r\n');
    expect(lignes[0]!.split('|').slice(0, 4)).toEqual(['JournalCode', 'JournalLib', 'EcritureNum', 'EcritureDate']);
    const n = Number((await getPool().query(`SELECT count(*) AS n FROM ligne_ecriture l JOIN ecriture e ON e.id = l.ecriture_id WHERE e.statut = 'VALIDEE' AND e.supprime_le IS NULL AND e.date_comptable BETWEEN $1 AND $2`, [DU, `${AN}-12-31`])).rows[0].n);
    expect(lignes.length - 1).toBe(n);
    expect(lignes.slice(1).every(l => l.split('|').length === 18)).toBe(true);
  });

  it('import : anomalies rapportées et rien d\'importé ; sans anomalie, pièces au brouillard en attente de validation', async () => {
    const avant = await brouillards();
    const entete = 'journal;date;reference;libelle;compte;auxiliaire;libelle_ligne;debit;credit;echeance';
    const ko = [entete, `OD;${T};IMP-1;Loyer;6321;;Loyer;500000;;`, `OD;${T};IMP-1;Loyer;571;;Caisse;;500000;`,
      `OD;${T};IMP-2;Erreur;9999;;Inconnu;1000;;`, `OD;${T};IMP-2;Erreur;571;;Caisse;;1000;`, `OD;${T};IMP-3;Déséquilibre;6311;;Fournitures;2000;;`, `OD;${T};IMP-3;Déséquilibre;571;;Caisse;;1500;`].join('\n');
    const r = await transaction(comptable.utilisateurId, q => importerEcritures(q, comptable, ko));
    expect(r.importees).toBe(0);
    expect(r.anomalies.map(a => a.piece)).toEqual([`OD|${T}|IMP-2`, `OD|${T}|IMP-3`]);
    expect(await brouillards()).toBe(avant);
    const ok = [entete, `OD;${T};IMP-1;Loyer;6321;;Loyer;500 000;;`, `OD;${T};IMP-1;Loyer;571;;Caisse;;500 000;`, `OD;${T};IMP-4;Fournitures;6311;;Papier;20000;;`, `OD;${T};IMP-4;Fournitures;571;;Caisse;;20000;`].join('\n');
    const s = await transaction(comptable.utilisateurId, q => importerEcritures(q, comptable, ok));
    expect(s).toMatchObject({ importees: 2, anomalies: [] });
    expect(await brouillards()).toBe(avant + 2);
    const v = (await getPool().query(`SELECT count(*)::int AS n FROM demande_validation WHERE type_operation = 'ECRITURE_MANUELLE' AND statut = 'EN_ATTENTE'`)).rows[0].n;
    expect(v).toBeGreaterThanOrEqual(3);
  });
});
