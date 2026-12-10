/** Lot 5, sous-lot 5.7 – Comptabilité analytique : § 11.6 ; FIN-RG-080 à 083 ; CA-FIN-16. */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { getPool, transaction } from '../src/db/pool.js';
import type { Acteur } from '../src/noyau/acteur.js';
import { aujourdhui } from '../src/noyau/dates.js';
import { enregistrerGrille, enregistrerSection, listerPlans, parametrerCompte, proposerReimputation, repartir, reventilerBrouillard } from '../src/modules/comptabilite/analytique.js';
import { extourner } from '../src/modules/comptabilite/moteur.js';
import { edition } from '../src/modules/comptabilite/editions.js';
import { normaliserNumero } from '../src/modules/comptabilite/plan.js';
import { creerFicheImputation } from '../src/modules/finances/saisie.js';
import { controlesIntegrite } from '../src/modules/pilotage/controles.js';
import { emettrePolice, preparer, valider, type Contexte } from './contexte-production.js';
import { fermer, ouvrir, pieceFictive, utilisateur } from './outils.js';

let c: Contexte, comptable: Acteur, chef: Acteur, police: { policeId: string; numero: string };
let plans: Awaited<ReturnType<typeof listerPlans>>;
const plan = (code: string) => plans.find(p => p.code === code)!;
const T = aujourdhui(), ANNEE = T.slice(0, 4);
/** Ventilation d'une ligne : { plan: { section: montant } }. */
const ventilation = async (ligneId: string) => {
  const r = (await getPool().query<{ plan: string; section: string; montant: string }>(
    `SELECT p.code AS plan, s.code AS section, la.montant FROM ligne_analytique la JOIN plan_analytique p ON p.id = la.plan_id JOIN section s ON s.id = la.section_id
      WHERE la.ligne_ecriture_id = $1 AND la.supprime_le IS NULL ORDER BY p.code, s.code`, [ligneId])).rows;
  const x: Record<string, Record<string, number>> = {};
  for (const l of r) (x[l.plan] ??= {})[l.section] = Number(l.montant);
  return x;
};
const ligne = async (ecritureId: string, compte: string) => (await getPool().query<{ id: string; debit: string; credit: string }>(
  `SELECT l.id, l.debit, l.credit FROM ligne_ecriture l JOIN compte c ON c.id = l.compte_id WHERE l.ecriture_id = $1 AND c.numero = $2`, [ecritureId, normaliserNumero(compte)])).rows[0]!;
const fiche = (lignes: Parameters<typeof creerFicheImputation>[2]['lignes']) => transaction(comptable.utilisateurId, async q =>
  creerFicheImputation(q, comptable, { journal: 'OD', reference: 'ANA', libelle: 'Frais de bureau', pieceDocumentId: await pieceFictive(), lignes }));

beforeAll(async () => {
  await ouvrir();
  c = await preparer();
  comptable = await utilisateur(c.admin, 'comptable', [{ code: 'COMPTABLE' }], c.dg);
  chef = await utilisateur(c.admin, 'chef.comptable', [{ code: 'COMPTABLE' }], c.dg);
  police = await emettrePolice(c, 'CLIENT-ANA');
  plans = await listerPlans(getPool());
}, 120_000);
afterAll(fermer);

describe('Plans et ventilation automatique (FIN-RG-080, 082)', () => {
  it('cinq plans, chacun avec sa section d\'attente ; charges et produits suivis par défaut', async () => {
    expect(plans.map(p => p.code)).toEqual(['PRODUIT', 'BRANCHE', 'BUREAU', 'SERVICE', 'PRESTATAIRE']);
    for (const p of plans) expect(p.sections.filter(s => s.attente)).toHaveLength(1);
    const c6 = (await getPool().query(`SELECT analytique_obligatoire FROM compte WHERE numero = $1`, [normaliserNumero('6311')])).rows[0];
    const c4 = (await getPool().query(`SELECT analytique_obligatoire FROM compte WHERE numero = $1`, [normaliserNumero('412')])).rows[0];
    expect([c6.analytique_obligatoire, c4.analytique_obligatoire]).toEqual([true, false]);
  });

  it('émission : prime et commission ventilées sur le produit, la branche et le bureau ; le reste en attente ; montants signés', async () => {
    const emi = (await getPool().query<{ id: string }>(`SELECT e.id FROM ecriture e JOIN journal j ON j.id = e.journal_id WHERE j.code = 'EMI' AND e.libelle LIKE $1`, [`%${police.numero}%`])).rows[0]!;
    const prime = await ligne(emi.id, '70211');
    expect(await ventilation(prime.id)).toEqual({
      PRODUIT: { 10: -5_790_000 }, BRANCHE: { MALADIE: -5_790_000 }, BUREAU: { '01': -5_790_000 }, SERVICE: { ATTENTE: -5_790_000 }, PRESTATAIRE: { ATTENTE: -5_790_000 },
    });
    const com = (await getPool().query<{ id: string }>(`SELECT e.id FROM ecriture e JOIN journal j ON j.id = e.journal_id WHERE j.code = 'COM' AND e.libelle LIKE $1`, [`%${police.numero}%`])).rows[0]!;
    expect((await ventilation((await ligne(com.id, '6431')).id)).PRODUIT).toEqual({ 10: 579_000 });
    // Les comptes de bilan (client, taxes) ne sont pas ventilés
    expect(await ventilation((await ligne(emi.id, '412')).id)).toEqual({});
  });

  it('extourne : ventilation inverse sur les mêmes sections', async () => {
    const emi = (await getPool().query<{ id: string }>(`SELECT e.id FROM ecriture e JOIN journal j ON j.id = e.journal_id WHERE j.code = 'EMI' AND e.libelle LIKE $1`, [`%${police.numero}%`])).rows[0]!;
    const x = await transaction(chef.utilisateurId, q => extourner(q, chef, emi.id, 'Test analytique'));
    expect((await ventilation((await ligne(x.id, '70211')).id)).PRODUIT).toEqual({ 10: 5_790_000 });
  });
});

describe('Grilles, sections et saisie (FIN-RG-081, 082)', () => {
  it('CA-FIN-16 : grille de ventilation à 90 % refusée ; à 100 %, réutilisable comme défaut d\'un compte ; reste d\'arrondi à la plus grande part', async () => {
    const s = plan('SERVICE');
    const adm = await transaction(chef.utilisateurId, q => enregistrerSection(q, chef, { planId: s.id, code: 'ADM', libelle: 'Administration et SI' }));
    const com = await transaction(chef.utilisateurId, q => enregistrerSection(q, chef, { planId: s.id, code: 'COM', libelle: 'Commercial' }));
    const siege = await transaction(chef.utilisateurId, q => enregistrerSection(q, chef, { planId: s.id, code: 'SIEGE', libelle: 'Siège', type: 'TOTAL' }));
    await transaction(chef.utilisateurId, q => enregistrerSection(q, chef, { id: adm.id, planId: s.id, code: 'ADM', libelle: 'Administration et SI', parentId: siege.id }));
    await expect(transaction(chef.utilisateurId, q => enregistrerGrille(q, chef, { code: 'FRAIS', libelle: 'Frais généraux', planId: s.id, repartition: [{ sectionId: adm.id, pourcentage: 60 }, { sectionId: com.id, pourcentage: 30 }] })))
      .rejects.toMatchObject({ code: 'GRILLE_INCOMPLETE', message: expect.stringMatching(/90 %/) });
    await expect(transaction(chef.utilisateurId, q => enregistrerGrille(q, chef, { code: 'FRAIS', libelle: 'Frais', planId: s.id, repartition: [{ sectionId: siege.id, pourcentage: 100 }] })))
      .rejects.toMatchObject({ code: 'SECTION_INVALIDE' });
    const g = await transaction(chef.utilisateurId, q => enregistrerGrille(q, chef, { code: 'FRAIS', libelle: 'Frais généraux', planId: s.id, repartition: [{ sectionId: adm.id, pourcentage: 66.67 }, { sectionId: com.id, pourcentage: 33.33 }] }));
    await transaction(chef.utilisateurId, q => parametrerCompte(q, chef, '6311', { analytiqueObligatoire: true, grilleDefautId: g.id }));
    expect(repartir(100_001, [66.67, 33.33])).toEqual([66_671, 33_330]);
    const f = await fiche([{ compte: '6311', libelle: 'Fournitures', debit: 100_001, credit: 0 }, { compte: '571', libelle: 'Caisse', debit: 0, credit: 100_001 }]);
    const l = await ligne(f.ecritureId, '6311');
    expect(await ventilation(l.id)).toMatchObject({ SERVICE: { ADM: 66_671, COM: 33_330 }, PRODUIT: { ATTENTE: 100_001 } });
  });

  it('saisie explicite : total contrôlé par plan ; modifiable au brouillard, puis seulement par réimputation validée (FIN-RG-083)', async () => {
    const sections = (await listerPlans(getPool())).find(p => p.code === 'SERVICE')!.sections;
    const ADM = sections.find(x => x.code === 'ADM')!.id, COM = sections.find(x => x.code === 'COM')!.id;
    await expect(fiche([{ compte: '6311', libelle: 'Fournitures', debit: 50_000, credit: 0, analytique: [{ sectionId: ADM, montant: 40_000 }] }, { compte: '571', libelle: 'Caisse', debit: 0, credit: 50_000 }]))
      .rejects.toMatchObject({ code: 'VENTILATION_INCOMPLETE' });
    const f = await fiche([{ compte: '6311', libelle: 'Fournitures', debit: 50_000, credit: 0, analytique: [{ sectionId: ADM, montant: 50_000 }] }, { compte: '571', libelle: 'Caisse', debit: 0, credit: 50_000 }]);
    const l = await ligne(f.ecritureId, '6311');
    expect((await ventilation(l.id)).SERVICE).toEqual({ ADM: 50_000 });
    await transaction(comptable.utilisateurId, q => reventilerBrouillard(q, comptable, l.id, [{ sectionId: ADM, montant: 20_000 }, { sectionId: COM, montant: 30_000 }]));
    expect((await ventilation(l.id)).SERVICE).toEqual({ ADM: 20_000, COM: 30_000 });
    await valider(chef, f.demandeValidation);
    await valider(c.daf, f.demandeValidation);
    await expect(transaction(comptable.utilisateurId, q => reventilerBrouillard(q, comptable, l.id, [{ sectionId: ADM, montant: 50_000 }]))).rejects.toMatchObject({ code: 'PIECE_VALIDEE' });
    // Réimputation proposée, validée : l'ancienne ventilation est conservée (retirée), la pièce générale inchangée
    await expect(transaction(comptable.utilisateurId, q => proposerReimputation(q, comptable, { ligneId: l.id, ventilation: [{ sectionId: COM, montant: 50_000 }], motif: '' }))).rejects.toMatchObject({ code: 'MOTIF_REQUIS' });
    const r = await transaction(comptable.utilisateurId, q => proposerReimputation(q, comptable, { ligneId: l.id, ventilation: [{ sectionId: COM, montant: 50_000 }], motif: 'Fournitures du service commercial' }));
    expect((await ventilation(l.id)).SERVICE).toEqual({ ADM: 20_000, COM: 30_000 });
    await valider(c.daf, r.demandeValidation);
    expect((await ventilation(l.id)).SERVICE).toEqual({ COM: 50_000 });
    expect((await getPool().query(`SELECT count(*)::int AS n FROM ligne_analytique WHERE ligne_ecriture_id = $1 AND supprime_le IS NOT NULL`, [l.id])).rows[0].n).toBeGreaterThanOrEqual(2);
    expect(Number((await ligne(f.ecritureId, '6311')).debit)).toBe(50_000);
  });
});

describe('Éditions analytiques et contrôle', () => {
  it('balance analytique : par plan, total égal aux charges et produits de la balance générale ; sections totales cumulées ; grand livre', async () => {
    const generale = (await getPool().query<{ charges: string; produits: string }>(
      `SELECT COALESCE(sum(l.debit - l.credit) FILTER (WHERE c.classe = '6'), 0)::bigint AS charges, COALESCE(sum(l.credit - l.debit) FILTER (WHERE c.classe = '7'), 0)::bigint AS produits
         FROM ligne_ecriture l JOIN ecriture e ON e.id = l.ecriture_id JOIN compte c ON c.id = l.compte_id WHERE e.statut = 'VALIDEE' AND c.analytique_obligatoire`)).rows[0]!;
    for (const p of ['PRODUIT', 'SERVICE', 'BUREAU']) {
      const b = await edition(getPool(), 'balance-analytique', { plan: p, du: `${ANNEE}-01-01`, au: T });
      expect(b.totaux, p).toMatchObject({ charges: Number(generale.charges), produits: Number(generale.produits) });
    }
    // Section totale : cumul de ses descendantes (COM rangée sous SIÈGE)
    const sections = (await listerPlans(getPool())).find(p => p.code === 'SERVICE')!.sections;
    const [siegeId, com] = [sections.find(x => x.code === 'SIEGE')!.id, sections.find(x => x.code === 'COM')!];
    await transaction(chef.utilisateurId, q => enregistrerSection(q, chef, { id: com.id, planId: com.plan_id, code: 'COM', libelle: 'Commercial', parentId: siegeId }));
    const s = await edition(getPool(), 'balance-analytique', { plan: 'SERVICE', du: `${ANNEE}-01-01`, au: T });
    expect(s.lignes.find(x => String(x.section).trim() === 'SIEGE')).toMatchObject({ charges: 50_000 });
    expect(s.lignes.find(x => String(x.section) === '  COM')).toMatchObject({ charges: 50_000 });
    const gl = await edition(getPool(), 'grand-livre-analytique', { plan: 'SERVICE', section: 'COM', du: `${ANNEE}-01-01`, au: T });
    expect(gl.totaux!.debit).toBe(50_000); // la fiche ventilée par la grille est restée au brouillard
  });

  it('contrôle d\'intégrité : ventilation complète de chaque ligne sur chaque plan', async () => {
    const r = await controlesIntegrite(getPool());
    expect(r.controles.find(x => x.code === 'ANALYTIQUE')).toMatchObject({ etat: 'OK' });
  });
});
