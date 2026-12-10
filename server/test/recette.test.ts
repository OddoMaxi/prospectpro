/**
 * Lot 5, sous-lot 5.6 – Recette : critères d'acceptation que les tests des lots ne vérifiaient pas encore explicitement
 * (CA-FIN-08, 10, 12, 15, 30, 31) et fusion de doublons (REF-RG-002).
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { getPool, transaction } from '../src/db/pool.js';
import type { Acteur } from '../src/noyau/acteur.js';
import { aujourdhui } from '../src/noyau/dates.js';
import { appliquerChangement, controlerChangement } from '../src/moteurs/parametres.js';
import { ouvrirCompteAuxiliaire, normaliserNumero } from '../src/modules/comptabilite/plan.js';
import { creerExercice } from '../src/modules/comptabilite/exercices.js';
import { balanceGenerale } from '../src/modules/comptabilite/etats.js';
import { creerFicheImputation, creerJournal } from '../src/modules/finances/saisie.js';
import { attribuerRole } from '../src/modules/referentiels/roles.js';
import { proposerFusion } from '../src/modules/referentiels/fusion.js';
import { creerIntervenant } from '../src/modules/commercial/intervenants.js';
import { calculerCommissions } from '../src/modules/production/emission.js';
import { emettrePolice, personne, preparer, valider, type Contexte } from './contexte-production.js';
import { controlesIntegrite } from '../src/modules/pilotage/controles.js';
import { fermer, ouvrir, pieceFictive, utilisateur } from './outils.js';

let c: Contexte, comptable: Acteur, chef: Acteur;
const T = aujourdhui(), ANNEE = Number(T.slice(0, 4));
const solde = async (numero: string, aux?: string) => Number((await getPool().query(
  `SELECT COALESCE(sum(l.debit - l.credit), 0)::bigint AS s FROM ligne_ecriture l JOIN ecriture e ON e.id = l.ecriture_id JOIN compte k ON k.id = l.compte_id
    LEFT JOIN compte_auxiliaire a ON a.id = l.compte_auxiliaire_id WHERE e.statut = 'VALIDEE' AND k.numero = $1 AND ($2::text IS NULL OR a.code = $2)`,
  [normaliserNumero(numero), aux ?? null])).rows[0].s);
const fiche = (journal: string, lignes: Parameters<typeof creerFicheImputation>[2]['lignes'], date?: string) => transaction(comptable.utilisateurId, async q =>
  creerFicheImputation(q, comptable, { journal, date, reference: 'REC', libelle: 'Recette', pieceDocumentId: await pieceFictive(), lignes }));

beforeAll(async () => {
  await ouvrir();
  c = await preparer();
  comptable = await utilisateur(c.admin, 'comptable', [{ code: 'COMPTABLE' }], c.dg);
  chef = await utilisateur(c.admin, 'chef.comptable', [{ code: 'COMPTABLE' }], c.dg);
  await emettrePolice(c, 'CLIENT-RECETTE');
}, 120_000);
afterAll(fermer);

describe('Plan comptable, journaux et exercices', () => {
  it('CA-FIN-08 : journal « Achats » en mode manuel : disponible pour la saisie ; écritures visibles après validation seulement', async () => {
    await transaction(comptable.utilisateurId, q => creerJournal(q, comptable, { code: 'ACM', libelle: 'Achats manuels', type: 'ACHATS', mode: 'MANUEL' }));
    const avant = await solde('6311');
    const f = await fiche('ACM', [{ compte: '6311', libelle: 'Fournitures', debit: 120_000, credit: 0 }, { compte: '571', libelle: 'Caisse', debit: 0, credit: 120_000 }]);
    expect(await solde('6311')).toBe(avant);
    const b = await balanceGenerale(getPool(), `${ANNEE}-01-01`, `${ANNEE}-12-31`);
    expect(Number(b.find(x => x.numero === normaliserNumero('6311'))?.solde ?? 0)).toBe(avant);
    await valider(chef, f.demandeValidation);
    await valider(c.daf, f.demandeValidation);
    expect(await solde('6311')).toBe(avant + 120_000);
  });

  it('CA-FIN-10 : compte auxiliaire rattaché à un compte non collectif : refusé', async () => {
    const t = await personne(c.admin, 'AUXI', '1980-01-01');
    await expect(transaction(comptable.utilisateurId, q => ouvrirCompteAuxiliaire(q, comptable, t, '7511'))).rejects.toMatchObject({ code: 'COLLECTIF_INVALIDE' });
  });

  it('CA-FIN-15 : saisie sur l\'exercice N+1 alors que N n\'est pas clôturé : autorisée (deux exercices ouverts)', async () => {
    await transaction(c.admin.utilisateurId, q => creerExercice(q, c.admin, { code: String(ANNEE + 1), dateDebut: `${ANNEE + 1}-01-01`, dateFin: `${ANNEE + 1}-12-31` }));
    const f = await fiche('OD', [{ compte: '6311', libelle: 'Fournitures', debit: 10_000, credit: 0 }, { compte: '571', libelle: 'Caisse', debit: 0, credit: 10_000 }], `${ANNEE + 1}-01-15`);
    expect(f.demandeValidation).toBeTruthy();
    expect((await getPool().query(`SELECT count(*)::int AS n FROM exercice WHERE statut = 'OUVERT'`)).rows[0].n).toBe(2);
  });

  it('CA-FIN-30 : décimales et code de la monnaie figés dès la première écriture ; séparateurs modifiables', async () => {
    await expect(controlerChangement(getPool(), 'FIN_MONNAIE_DECIMALES', '2')).rejects.toMatchObject({ code: 'MONNAIE_FIGEE' });
    await expect(controlerChangement(getPool(), 'FIN_MONNAIE_CODE', 'XOF')).rejects.toMatchObject({ code: 'MONNAIE_FIGEE' });
    await transaction(c.admin.utilisateurId, q => appliquerChangement(q, c.admin, 'FIN_MONNAIE_SEPARATEUR_MILLIERS', '.', T, null));
  });
});

describe('Commissions (FIN-RG-077)', () => {
  it('CA-FIN-31 : commission de 100 001 répartie 70 / 30 : 70 001 et 30 000, somme égale au total', async () => {
    const jt = await personne(c.admin, 'JUNIOR-REC', '1998-01-01');
    const junior = await transaction(c.resp1.utilisateurId, q => creerIntervenant(q, c.resp1, { tiersId: jt, role: 'JUNIOR', rattachementId: c.agent }));
    const l = await calculerCommissions(getPool(), { produitId: c.produitId, dateEffet: T, assiette: 1_000_010, titulaireId: c.agent, apporteurId: junior, assuresEtSouscripteur: [] });
    expect(l.map(x => [x.qualite, x.montant])).toEqual([['TITULAIRE', 70_001], ['APPORTEUR', 30_000]]);
    // CA-COM-11 : 1 000 000 de prime nette à 10 % : 70 000 et 30 000
    const m = await calculerCommissions(getPool(), { produitId: c.produitId, dateEffet: T, assiette: 1_000_000, titulaireId: c.agent, apporteurId: junior, assuresEtSouscripteur: [] });
    expect(m.map(x => x.montant)).toEqual([70_000, 30_000]);
  });
});

describe('Fusion de doublons (REF-RG-002)', () => {
  it('CA-FIN-12 : fusion de deux fiches d\'un même fournisseur : soldes transférés par une écriture tracée, fiche en sommeil, écritures d\'origine intactes', async () => {
    const a = await personne(c.admin, 'FOURNIX', '1970-01-01');
    const b = await personne(c.admin, 'FOURNIX SARL', '1970-01-02');
    for (const t of [a, b]) await transaction(c.admin.utilisateurId, q => attribuerRole(q, c.admin, { tiersId: t, role: 'FOURNISSEUR' }));
    const aux = async (t: string) => (await getPool().query(`SELECT a.code FROM compte_auxiliaire a WHERE a.tiers_id = $1`, [t])).rows[0].code as string;
    const [xa, xb] = [await aux(a), await aux(b)];
    // Une facture sur chaque fiche
    for (const [x, m] of [[xa, 300_000], [xb, 200_000]] as const) {
      const f = await fiche('OD', [{ compte: '6311', libelle: 'Achat', debit: m, credit: 0 }, { compte: '461', auxiliaire: x, libelle: 'Facture', debit: 0, credit: m }]);
      await valider(chef, f.demandeValidation);
      await valider(c.daf, f.demandeValidation);
    }
    const origine = (await getPool().query(`SELECT l.id, l.credit FROM ligne_ecriture l JOIN compte_auxiliaire a ON a.id = l.compte_auxiliaire_id WHERE a.code = $1`, [xa])).rows;
    // Refus : fiche porteuse d'un contrat en cours ; motif obligatoire
    const client = (await getPool().query(`SELECT souscripteur_id FROM police LIMIT 1`)).rows[0].souscripteur_id;
    await expect(transaction(comptable.utilisateurId, q => proposerFusion(q, comptable, { absorbeId: client, conserveId: b, motif: 'Doublon supposé' }))).rejects.toMatchObject({ code: 'DOSSIERS_EN_COURS' });
    const p = await transaction(comptable.utilisateurId, q => proposerFusion(q, comptable, { absorbeId: a, conserveId: b, motif: 'Même RCCM, même adresse' }));
    expect(p.soldes.find(s => s.code === xa)!.solde).toBe(-300_000);
    expect(await solde('461', xb)).toBe(-200_000);
    await valider(c.daf, p.demandeValidation);
    // Soldes transférés ; fiche fusionnée en sommeil ; écritures d'origine inchangées
    expect(await solde('461', xa)).toBe(0);
    expect(await solde('461', xb)).toBe(-500_000);
    expect((await getPool().query('SELECT statut, fusionne_dans_id FROM tiers WHERE id = $1', [a])).rows[0]).toEqual({ statut: 'EN_SOMMEIL', fusionne_dans_id: b });
    expect((await getPool().query(`SELECT statut FROM compte_auxiliaire WHERE code = $1`, [xa])).rows[0].statut).toBe('EN_SOMMEIL');
    expect((await getPool().query(`SELECT l.id, l.credit FROM ligne_ecriture l JOIN compte_auxiliaire a ON a.id = l.compte_auxiliaire_id JOIN ecriture e ON e.id = l.ecriture_id
      WHERE a.code = $1 AND e.reference NOT LIKE 'FUS %'`, [xa])).rows).toEqual(origine);
    const transfert = (await getPool().query(`SELECT j.code, e.piece_justificative_id FROM ecriture e JOIN journal j ON j.id = e.journal_id WHERE e.reference = $1`, [`FUS ${(await getPool().query('SELECT code_tiers FROM tiers WHERE id = $1', [a])).rows[0].code_tiers}`])).rows[0];
    expect(transfert).toMatchObject({ code: 'AUT', piece_justificative_id: expect.any(String) });
    await expect(transaction(comptable.utilisateurId, q => proposerFusion(q, comptable, { absorbeId: a, conserveId: b, motif: 'Encore une fois' }))).rejects.toMatchObject({ code: 'FICHE_INACTIVE' });
  });
});

describe('Contrôles d\'intégrité de recette', () => {
  it('après les parcours : balance et pièces équilibrées, numérotation continue, scellement et audit intacts, comptes de production égaux au collectif', async () => {
    const r = await controlesIntegrite(getPool());
    expect(r.controles.filter(x => x.etat === 'ANOMALIE')).toEqual([]);
    expect(r.controles.map(x => x.code)).toEqual(expect.arrayContaining(['BALANCE', 'NUMEROTATION', 'SCELLEMENT', 'AUDIT', 'COMPTES_PRODUCTION']));
  });
});
