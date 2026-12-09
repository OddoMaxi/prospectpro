/** Lot 5, sous-lot 5.4 – Tableaux de bord par département : § 14.2 ; DIG-RG-006. */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { getPool } from '../src/db/pool.js';
import type { Acteur } from '../src/noyau/acteur.js';
import { droitsEffectifs } from '../src/modules/habilitations/droits.js';
import { TABLEAUX_DE_BORD, tableauDeBord } from '../src/modules/pilotage/tableauxDeBord.js';
import { emettrePolice, preparer, type Contexte } from './contexte-production.js';
import { fermer, ouvrir, utilisateur } from './outils.js';

let c: Contexte, gest: Acteur;
const valeur = (t: Awaited<ReturnType<typeof tableauDeBord>>, debut: string) => t.indicateurs.find(i => i.libelle.startsWith(debut))!.valeur;

beforeAll(async () => {
  await ouvrir();
  c = await preparer();
  gest = await utilisateur(c.admin, 'gest.prod2', [{ code: 'GEST_PRODUCTION' }], c.dg);
  await emettrePolice(c, 'CLIENT-TB');
  await emettrePolice(c, 'CLIENT-TB-BIS');
}, 120_000);
afterAll(fermer);

describe('Tableaux de bord (§ 14.2)', () => {
  it('tous les tableaux se calculent sur la période', async () => {
    for (const code of Object.keys(TABLEAUX_DE_BORD)) {
      const t = await tableauDeBord(getPool(), code);
      expect(t.indicateurs.length, code).toBeGreaterThan(2);
      for (const x of t.tableaux) expect(x.colonnes.length, `${code} ${x.titre}`).toBeGreaterThan(1);
    }
    await expect(tableauDeBord(getPool(), 'INCONNU')).rejects.toMatchObject({ code: 'TABLEAU_INCONNU' });
  });

  it('Direction générale et commercial : primes émises, production par bureau et par agent', async () => {
    const quittances = Number((await getPool().query(`SELECT sum(prime_totale) AS s FROM quittance WHERE statut <> 'ANNULEE'`)).rows[0].s);
    const d = await tableauDeBord(getPool(), 'DG');
    expect(valeur(d, 'Primes émises')).toBe(quittances);
    expect(valeur(d, 'Polices couvertes en fin de mois')).toBe(2);
    expect(d.tableaux[1]!.lignes).toHaveLength(12);
    const k = await tableauDeBord(getPool(), 'COMMERCIAL');
    expect(valeur(k, 'Polices nouvelles')).toBe(2);
    expect(k.tableaux[0]!.lignes[0]).toMatchObject({ bureau: 'Bureau Kaloum', polices: 2 });
    expect(k.tableaux[1]!.lignes[0]).toMatchObject({ polices: 2 });
  });

  it('production : polices par statut ; dématérialisation : acceptations par code', async () => {
    const p = await tableauDeBord(getPool(), 'PRODUCTION');
    expect(valeur(p, 'Polices actives')).toBe(2);
    const m = await tableauDeBord(getPool(), 'DEMATERIALISATION');
    expect(valeur(m, 'Acceptations électroniques')).toBe(100);
    expect(m.tableaux[0]!.lignes.length).toBeGreaterThan(0);
  });

  it('accès par profil : le gestionnaire production n\'a que son tableau (et la dématérialisation)', async () => {
    const f = new Set((await droitsEffectifs(getPool(), gest.utilisateurId!)).filter(d => d.action === 'CONSULTER').map(d => d.fonction));
    const accessibles = Object.entries(TABLEAUX_DE_BORD).filter(([, t]) => f.has(t.fonction)).map(([k]) => k);
    expect(accessibles).toEqual(['PRODUCTION']);
    const dg = new Set((await droitsEffectifs(getPool(), c.dg.utilisateurId!)).filter(d => d.action === 'CONSULTER').map(d => d.fonction));
    expect(Object.values(TABLEAUX_DE_BORD).filter(t => t.fonction !== '*').every(t => dg.has(t.fonction))).toBe(true);
  });
});
