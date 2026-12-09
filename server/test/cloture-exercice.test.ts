/** Lot 5, sous-lot 5.1 – Clôture annuelle et à-nouveaux, sinistres non déclarés : CA-FIN-06, 21, 34 ; FIN-RG-062, 064, 066. */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { getPool, transaction } from '../src/db/pool.js';
import type { Acteur } from '../src/noyau/acteur.js';
import { ajouterJours, aujourdhui } from '../src/noyau/dates.js';
import { cloturerPeriode } from '../src/modules/finances/cloture.js';
import {
  controlesCloture, demanderClotureExercice, ficheExercice, primesAcquises, proposerIbnr, sinistresNonDeclares, trianglesCsv, trianglesDeveloppement,
} from '../src/modules/finances/exercice.js';
import { creerExercice, dateComptable } from '../src/modules/comptabilite/exercices.js';
import { emettrePolice, preparer, valider, type Contexte } from './contexte-production.js';
import { fermer, ouvrir, pieceFictive, utilisateur } from './outils.js';

let c: Contexte, comptable: Acteur, chef: Acteur;
const T = aujourdhui();
const AN = Number(T.slice(0, 4)), SUIVANT = String(AN + 1);
const mois = Array.from({ length: 12 }, (_, i) => `${AN}-${String(i + 1).padStart(2, '0')}`);

/** Soldes par compte (et auxiliaire) des écritures validées d'un intervalle. */
async function soldes(du: string, au: string, journal?: string) {
  const r = (await getPool().query(
    `SELECT c.numero, c.classe, l.compte_auxiliaire_id AS aux, sum(l.debit - l.credit)::bigint AS s FROM ligne_ecriture l JOIN ecriture e ON e.id = l.ecriture_id JOIN compte c ON c.id = l.compte_id
      JOIN journal j ON j.id = e.journal_id WHERE e.statut = 'VALIDEE' AND e.supprime_le IS NULL AND e.date_comptable BETWEEN $1 AND $2 ${journal ? 'AND j.code = $3' : ''}
      GROUP BY 1, 2, 3 HAVING sum(l.debit - l.credit) <> 0 ORDER BY 1, 3`, journal ? [du, au, journal] : [du, au])).rows;
  return r.map(x => ({ compte: x.numero as string, classe: x.classe as string, aux: x.aux as string | null, solde: Number(x.s) }));
}

beforeAll(async () => {
  await ouvrir();
  c = await preparer();
  comptable = await utilisateur(c.admin, 'comptable', [{ code: 'COMPTABLE' }], c.dg);
  chef = await utilisateur(c.admin, 'chef.comptable', [{ code: 'COMPTABLE' }], c.dg);
  await emettrePolice(c, 'CLIENT-AN');
  await emettrePolice(c, 'CLIENT-AN-BIS');
  // Forfait fictif du cas 5 : 3 % des primes acquises
  await getPool().query(`UPDATE parametre SET valeur_defaut = '0.03' WHERE code = 'SIN_IBNR_TAUX'`);
}, 120_000);
afterAll(fermer);

describe('Clôtures et sinistres non déclarés (FIN-RG-062, 064)', () => {
  it('clôture définitive refusée tant qu\'une période est ouverte', async () => {
    const k = await controlesCloture(getPool(), String(AN));
    expect(k.bloquants.join()).toContain('Périodes non clôturées');
    await expect(transaction(comptable.utilisateurId, q => demanderClotureExercice(q, comptable, String(AN)))).rejects.toMatchObject({ code: 'CLOTURE_BLOQUEE' });
  });

  it('CA-FIN-34 : troisième exercice refusé ; CA-FIN-06 : forfait de sinistres non déclarés dans la provision pour sinistres à payer', async () => {
    await transaction(c.admin.utilisateurId, q => creerExercice(q, c.admin, { code: SUIVANT, dateDebut: `${SUIVANT}-01-01`, dateFin: `${SUIVANT}-12-31` }));
    await expect(transaction(c.admin.utilisateurId, q => creerExercice(q, c.admin, { code: String(AN + 2), dateDebut: `${AN + 2}-01-01`, dateFin: `${AN + 2}-12-31` })))
      .rejects.toMatchObject({ code: 'EXERCICES_OUVERTS_MAX' });
    let dernier: Awaited<ReturnType<typeof cloturerPeriode>> | null = null;
    for (const m of mois) dernier = await transaction(chef.utilisateurId, q => cloturerPeriode(q, chef, m));
    const acquises = await primesAcquises(getPool(), `${AN}-01-01`, `${AN}-12-31`);
    expect(acquises).toBeGreaterThan(0);
    expect(dernier!.ibnr).toBe(Math.round(acquises * 0.03));
    const p = (await getPool().query(`SELECT montant FROM provision_calcul pc JOIN periode p ON p.id = pc.periode_id WHERE p.mois = $1 AND pc.composante = 'Sinistres non déclarés'`, [mois[11]])).rows[0];
    expect(Number(p.montant)).toBe(dernier!.ibnr);
    expect(dernier!.psap).toBeGreaterThanOrEqual(dernier!.ibnr);
  });

  it('CA-FIN-21 : clôture validée par la DAF, exercice verrouillé, à-nouveaux au 1er jour ; bilan d\'ouverture = bilan de clôture', async () => {
    const k = await controlesCloture(getPool(), String(AN));
    expect(k.bloquants).toEqual([]);
    const d = await transaction(comptable.utilisateurId, q => demanderClotureExercice(q, comptable, String(AN)));
    await expect(transaction(comptable.utilisateurId, q => demanderClotureExercice(q, comptable, String(AN)))).rejects.toMatchObject({ code: 'DEJA_DEMANDEE' });
    await valider(c.daf, d.demandeId);

    const f = await ficheExercice(getPool(), String(AN));
    expect(f.statut).toBe('CLOTURE');
    expect(f.a_nouveaux).toMatch(new RegExp(`^AN${SUIVANT}`));
    // FIN-RG-133 : fichier des écritures de l'exercice archivé à la clôture
    const fec = (await getPool().query(`SELECT fichier_ref FROM document WHERE id = $1`, [f.fichier_ecritures_document_id])).rows[0];
    expect(fec.fichier_ref).toMatch(/\.txt$/);
    const avant = await soldes(`${AN}-01-01`, `${AN}-12-31`);
    const an = await soldes(`${SUIVANT}-01-01`, `${SUIVANT}-01-01`, 'AN');
    // Comptes de bilan repris à l'identique (par auxiliaire pour les tiers) ; gestion non reportée ; résultat en instance d'affectation
    const bilan = avant.filter(x => !['6', '7'].includes(x.classe));
    for (const x of bilan) expect(an.find(y => y.compte === x.compte && y.aux === x.aux)?.solde, `${x.compte}`).toBe(x.solde);
    expect(an.filter(y => ['6', '7'].includes(y.classe))).toEqual([]);
    const resultat = avant.filter(x => ['6', '7'].includes(x.classe)).reduce((s, x) => s - x.solde, 0);
    expect(Number(f.resultat)).toBe(resultat);
    expect(an.find(y => y.compte.startsWith('130'))?.solde ?? 0).toBe(-resultat);
    expect(an.reduce((s, y) => s + y.solde, 0)).toBe(0);
    // Comptes de tiers : une ligne par écriture non lettrée, avec sa pièce d'origine
    const detail = (await getPool().query(`SELECT l.libelle FROM ligne_ecriture l JOIN ecriture e ON e.id = l.ecriture_id WHERE e.reference = $1 AND l.compte_auxiliaire_id IS NOT NULL`, [`AN ${AN}`])).rows;
    expect(detail.length).toBeGreaterThan(0);
    expect(detail.every(x => /^AN \S+ du \d{2}\/\d{2}\/\d{4}/.test(x.libelle) || x.libelle.startsWith('AN solde'))).toBe(true);
    // Exercice verrouillé : une opération datée de l'exercice clos passe au premier jour ouvert suivant
    expect(await dateComptable(getPool(), `${AN}-06-15`)).toMatchObject({ exercice: SUIVANT, date: `${SUIVANT}-01-01`, origine: `${AN}-06-15` });
    // Deux exercices ouverts au plus : l'exercice N+2 s'ouvre maintenant
    await transaction(c.admin.utilisateurId, q => creerExercice(q, c.admin, { code: String(AN + 2), dateDebut: `${AN + 2}-01-01`, dateFin: `${AN + 2}-12-31` }));
  });

  it('au-delà de 3 exercices clôturés : montant de l\'actuaire, validé par le chef comptable ; triangles fournis', async () => {
    for (const a of [AN - 3, AN - 2, AN - 1]) await getPool().query(`INSERT INTO exercice (code, date_debut, date_fin, statut) VALUES ($1, $2, $3, 'CLOTURE')`, [String(a), `${a}-01-01`, `${a}-12-31`]);
    const arrete = `${SUIVANT}-01-31`;
    await expect(sinistresNonDeclares(getPool(), arrete)).rejects.toMatchObject({ code: 'IBNR_ACTUAIRE_REQUIS' });
    const p = await transaction(comptable.utilisateurId, async q => proposerIbnr(q, comptable, { dateArrete: ajouterJours(arrete, -1), montant: 2_500_000, rapportDocumentId: await pieceFictive(), motif: 'Rapport actuariel du cabinet' }));
    await expect(sinistresNonDeclares(getPool(), arrete)).rejects.toMatchObject({ code: 'IBNR_ACTUAIRE_REQUIS' }); // non encore validé
    await valider(chef, p.demandeId);
    expect(await sinistresNonDeclares(getPool(), arrete)).toMatchObject({ mode: 'ACTUAIRE', montant: 2_500_000 });
    const csv = trianglesCsv(await trianglesDeveloppement(getPool()));
    expect(csv).toContain('Survenance');
  });
});
