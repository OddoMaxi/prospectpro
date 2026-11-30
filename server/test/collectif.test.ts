/** Lot 4, sous-lot 4.1 – Contrat collectif et émission : CA-PROD-08, 20 ; PROD-RG-030, 031, 035, 080. */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { getPool, transaction } from '../src/db/pool.js';
import { aujourdhui } from '../src/noyau/dates.js';
import { Acteur } from '../src/noyau/acteur.js';
import { formuleEnVigueur, proposerCatalogue } from '../src/modules/catalogue/service.js';
import { creerTiers } from '../src/modules/referentiels/tiers.js';
import { normaliserNumero } from '../src/modules/comptabilite/plan.js';
import { evaluerDroits } from '../src/modules/sante/droits.js';
import { enregistrerActe } from '../src/modules/sante/nomenclatures.js';
import { ajouterAdherent, emettreAppelPrime, ficheCollectif, importerListe, proposerContratCollectif, recevoirPaiementAppel } from '../src/modules/production/collectif.js';
import { personne, preparer, valider, type Contexte } from './contexte-production.js';
import { fermer, ouvrir, utilisateur } from './outils.js';

let c: Contexte, gestCollectif: Acteur, tresorier: Acteur, formules: { cadre: string; employe: string }, souscripteur: string, representant: string;
const T = aujourdhui();
const solde = async (compte: string, reference: string) => Number((await getPool().query(
  `SELECT COALESCE(sum(l.debit - l.credit), 0)::bigint AS s FROM ligne_ecriture l JOIN ecriture e ON e.id = l.ecriture_id JOIN compte k ON k.id = l.compte_id
    WHERE k.numero = $1 AND (e.reference = $2 OR e.libelle LIKE '%' || $2 || '%')`, [normaliserNumero(compte), reference])).rows[0].s);

async function proposer() {
  const produitId = (await getPool().query(`SELECT produit_id FROM formule WHERE id = $1`, [formules.cadre])).rows[0].produit_id as string;
  return transaction(gestCollectif.utilisateurId, q => proposerContratCollectif(q, gestCollectif, {
    souscripteurId: souscripteur, produitId, bureauId: c.bureau, titulaireId: c.agent,
    dateEffet: T, natureLien: 'Salariés', adhesionObligatoire: true,
    colleges: [{ code: 'CAD', libelle: 'Cadres', formuleId: formules.cadre, tarifAdulte: 1_200_000, tarifEnfant: 400_000 }, { code: 'EMP', libelle: 'Employés', formuleId: formules.employe, tarifAdulte: 600_000, tarifEnfant: 200_000 }],
    representants: [{ tiersId: representant, fonction: 'Directeur des ressources humaines', gereEffectif: true, declarant: true }],
  }));
}

beforeAll(async () => {
  await ouvrir();
  c = await preparer();
  gestCollectif = await utilisateur(c.admin, 'gest.collectif', [{ code: 'GEST_PRODUCTION' }], c.dg);
  tresorier = c.tresorier;
  await transaction(c.admin.utilisateurId, q => enregistrerActe(q, c.admin, { code: 'C01', libelle: 'Consultation', famille: 'CONSULTATION' })).catch(() => undefined);
  const comite = new Acteur((await getPool().query(`SELECT id FROM utilisateur WHERE identifiant = 'comite'`)).rows[0].id);
  const modele = async (code: string) => (await getPool().query(`SELECT id FROM modele_document WHERE code = $1`, [code])).rows[0].id;
  const taxe = (await getPool().query(`SELECT id FROM code_taxe WHERE code = 'TPA'`)).rows[0].id;
  const soins = (plafond: number) => ({ code: 'SOINS', libelle: 'Frais de soins', type: 'FRAIS_SOINS', tauxPriseEnCharge: 0.8, carenceJours: 0, beneficiaires: 'VICTIME', modeCalcul: 'COUT_REEL', plafond });
  const deces = { code: 'DECES', libelle: 'Décès accidentel', type: 'DECES', tauxPriseEnCharge: 1, carenceJours: 0, beneficiaires: 'AYANTS_DROIT', modeCalcul: 'FORFAIT', capital: 10_000_000, ageMinDeces: 12 };
  const tarifs = [{ qualite: 'ADULTE', ageMin: 18, ageMax: 65, primeNette: 1 }];
  const d = await transaction(c.gest.utilisateurId, async q => proposerCatalogue(q, c.gest, { type: 'CREER_PRODUIT', dateEffet: T, produit: {
    code: '40', libelle: 'Santé entreprise', brancheBcrg: 'MALADIE', typeCouverture: 'FAMILLE', typeContrat: 'COLLECTIF', ageMin: 18, ageMax: 65,
    modeleCgId: await modele('CONDITIONS_GENERALES'), modeleCpId: await modele('BULLETIN_ADHESION'), taxes: [taxe],
    formules: [{ code: 'CADRE', libelle: 'Cadres', composition: { conjointsMax: 1, enfantsMax: 6, personnesMax: 8 }, accessoires: 50_000, ticketModerateur: 0.2, plafondAnnuelPersonne: 10_000_000, garanties: [soins(8_000_000), deces], tarifs },
      { code: 'EMPLOYE', libelle: 'Employés', composition: { conjointsMax: 1, enfantsMax: 6, personnesMax: 8 }, accessoires: 50_000, ticketModerateur: 0.2, plafondAnnuelPersonne: 3_000_000, garanties: [soins(2_000_000), deces], tarifs }],
  } }, 'Produit collectif'));
  await valider(comite, d.id);
  formules = { cadre: (await formuleEnVigueur(getPool(), d.objet_id, 'CADRE', T)).id, employe: (await formuleEnVigueur(getPool(), d.objet_id, 'EMPLOYE', T)).id };
  souscripteur = await transaction(c.admin.utilisateurId, q => creerTiers(q, c.admin, { nature: 'MORALE', nom: 'SOCIETE MINIERE DE BOKE', telephone: '+224621500100', adresse: 'Boké' }));
  representant = await personne(c.admin, 'CONDE', '1980-05-05', true);
}, 120_000);
afterAll(fermer);

describe('Contrat collectif (PROD-RG-030, 031, 080)', () => {
  it('conditions particulières, liste importée, CA-PROD-20 : lien de nature différente refusé ; appel de prime par collège', async () => {
    const p = await proposer();
    expect(p.numero).toMatch(new RegExp(`^PROP${T.slice(0, 4)}\\d{7}$`));
    const etranger = await personne(c.admin, 'KOUYATE', '1990-01-01');
    await expect(transaction(gestCollectif.utilisateurId, q => ajouterAdherent(q, gestCollectif, p.policeId, { tiersId: etranger, college: 'CAD', natureLien: 'Membres d\'une association' })))
      .rejects.toMatchObject({ code: 'LIEN_DIFFERENT' });
    const csv = ['nom;prénoms;naissance;téléphone;collège;lien;qualité;adhérent',
      'BARRY;Alpha;1982-03-03;+224622100001;CAD;Salariés;ADHERENT', 'BARRY;Kadiatou;1985-04-04;;CAD;Salariés;CONJOINT;1', 'BARRY;Ibrahima;2015-06-06;;CAD;Salariés;ENFANT;1',
      'DIALLO;Mamadou;1990-07-07;+224622100002;EMP;Salariés;ADHERENT', 'SOW;Fatou;1995-02-30;;EMP;Salariés;ADHERENT', 'TOURE;Aissata;1992-09-09;+224622100003;EMP;Salariés;ADHERENT'].join('\n');
    const r = await transaction(gestCollectif.utilisateurId, q => importerListe(q, gestCollectif, p.policeId, csv));
    expect(r.importes).toBe(5);
    expect(r.erreurs.map(e => e.ligne)).toEqual([5]);
    const ap = await transaction(gestCollectif.utilisateurId, q => emettreAppelPrime(q, gestCollectif, p.policeId));
    expect(ap.colleges).toEqual([{ code: 'CAD', libelle: 'Cadres', adultes: 2, enfants: 1, montant: 2_800_000 }, { code: 'EMP', libelle: 'Employés', adultes: 2, enfants: 0, montant: 1_200_000 }]);
    // Prime nette 4 000 000 + accessoires 50 000 + taxe de 5 % sur prime nette et accessoires (202 500)
    expect(ap.montant).toBe(4_252_500);
    expect(ap.numero).toMatch(new RegExp(`^AP${T.slice(0, 4)}\\d{6}$`));
  });

  it('CA-PROD-08 : virement partiel en attente, aucune police ni carte ; paiement intégral : police de type 2, cartes, EVT-19, décès sans consentement refusé', async () => {
    const p = await proposer();
    const a = await transaction(gestCollectif.utilisateurId, q => importerListe(q, gestCollectif, p.policeId, ['CAMARA;Sekou;1980-01-01;+224622200001;CAD;Salariés;ADHERENT', 'CAMARA;Awa;2016-01-01;;CAD;Salariés;ENFANT;1',
      'BAH;Oumar;1993-01-01;+224622200002;EMP;Salariés;ADHERENT'].join('\n')));
    expect(a.erreurs).toEqual([]);
    const ap = await transaction(gestCollectif.utilisateurId, q => emettreAppelPrime(q, gestCollectif, p.policeId));
    const partiel = await transaction(tresorier.utilisateurId, q => recevoirPaiementAppel(q, tresorier, ap.appelId, { montant: 2_000_000, moyen: 'BANQUE', banque: 'OM', reference: 'VIR-001' }));
    expect(partiel).toEqual({ complet: false, reste: ap.montant - 2_000_000 });
    expect((await ficheCollectif(getPool(), p.policeId)).statut).toBe('PROPOSITION');
    expect((await getPool().query(`SELECT count(*)::int AS n FROM carte_assure c JOIN police_assure pa ON pa.id = c.police_assure_id WHERE pa.police_id = $1`, [p.policeId])).rows[0].n).toBe(0);
    expect(await solde('471', 'VIR-001')).toBe(-2_000_000);
    await expect(transaction(tresorier.utilisateurId, q => recevoirPaiementAppel(q, tresorier, ap.appelId, { montant: ap.montant, moyen: 'BANQUE', banque: 'OM', reference: 'VIR-002' })))
      .rejects.toMatchObject({ code: 'MONTANT_EXCEDENTAIRE' });
    const e = await transaction(tresorier.utilisateurId, q => recevoirPaiementAppel(q, tresorier, ap.appelId, { montant: ap.montant - 2_000_000, moyen: 'BANQUE', banque: 'OM', reference: 'VIR-002' }));
    expect(e).toMatchObject({ complet: true, cartes: 3 });
    const f = await ficheCollectif(getPool(), p.policeId);
    expect(f.statut).toBe('ACTIVE');
    expect(f.numero).toMatch(/^2/);
    expect(f.appels[0]).toMatchObject({ statut: 'PAYE', montant_recu: ap.montant });
    const cartes = (await getPool().query(`SELECT c.numero FROM carte_assure c JOIN police_assure pa ON pa.id = c.police_assure_id WHERE pa.police_id = $1 ORDER BY c.numero`, [p.policeId])).rows.map(x => x.numero);
    expect(cartes).toEqual([`${f.numero}-00001-00`, `${f.numero}-00001-01`, `${f.numero}-00002-00`]);
    // Encaissements en attente affectés : le compte 471 revient à zéro pour ces virements
    const total471 = Number((await getPool().query(`SELECT COALESCE(sum(l.debit - l.credit), 0)::bigint AS s FROM ligne_ecriture l JOIN compte k ON k.id = l.compte_id WHERE k.numero = $1`, [normaliserNumero('471')])).rows[0].s);
    expect(total471).toBe(0);
    expect((await getPool().query(`SELECT count(*)::int AS n FROM encaissement_attente WHERE appel_prime_id = $1 AND statut = 'AFFECTE'`, [ap.appelId])).rows[0].n).toBe(2);
    // PROD-RG-035 : garantie décès refusée faute de consentement ; garanties santé actives, à la formule du collège
    const deces = (await getPool().query(`SELECT gs.accordee FROM garantie_souscrite gs JOIN garantie g ON g.id = gs.garantie_id JOIN police_assure pa ON pa.id = gs.police_assure_id
      WHERE pa.police_id = $1 AND g.type = 'DECES'`, [p.policeId])).rows;
    expect(deces.every(x => x.accordee === false)).toBe(true);
    const employe = (await getPool().query(`SELECT pa.id FROM police_assure pa JOIN tiers t ON t.id = pa.tiers_id WHERE pa.police_id = $1 AND t.nom = 'BAH'`, [p.policeId])).rows[0].id;
    const droits = await evaluerDroits(getPool(), { policeAssureId: employe, lignes: [{ acteCode: 'C01', montant: 100_000 }] });
    expect(droits).toMatchObject({ ouvert: true });
    expect(droits.soldes.find(s => s.niveau === 'PERSONNE')).toMatchObject({ plafond: 3_000_000 });
  });
});
