/** Lot 4, sous-lot 4.2 – Profil entreprise et mouvements d'effectif : CA-PROD-11, 13 ; PROD-RG-030, 032, 034, 035, 037. */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { getPool, transaction } from '../src/db/pool.js';
import { ajouterJours, aujourdhui } from '../src/noyau/dates.js';
import { Acteur } from '../src/noyau/acteur.js';
import { Refus } from '../src/modules/auth/service.js';
import { evaluerDroits } from '../src/modules/sante/droits.js';
import { verifierCarte } from '../src/modules/sante/cartes.js';
import {
  appliquerMouvements, changerCollege, confirmerConsentement, confirmerDesignation, declarerEntree, declarerSortie, demanderConsentement, espaceEntreprise, preparerDesignation,
} from '../src/modules/production/effectif.js';
import { personne, preparer, type Contexte } from './contexte-production.js';
import { contratCollectif, listeDistincte, produitCollectif, type ProduitCollectif } from './contexte-collectif.js';
import { fermer, ouvrir, sms, utilisateur } from './outils.js';

let c: Contexte, gest: Acteur, p: ProduitCollectif;
const T = aujourdhui(), sys = new Acteur(null);
const adhesion = async (policeId: string, nom: string) => (await getPool().query(`SELECT ad.id, ad.tiers_id FROM adhesion ad JOIN tiers t ON t.id = ad.tiers_id WHERE ad.police_id = $1 AND t.nom = $2`, [policeId, nom])).rows[0] as { id: string; tiers_id: string };
const cartesDe = async (adhesionId: string) => (await getPool().query(`SELECT c.numero FROM carte_assure c JOIN police_assure pa ON pa.id = c.police_assure_id WHERE pa.adhesion_id = $1 AND c.statut = 'ACTIVE' ORDER BY c.numero`, [adhesionId])).rows.map(x => x.numero as string);

beforeAll(async () => {
  await ouvrir();
  c = await preparer();
  gest = await utilisateur(c.admin, 'gest.collectif', [{ code: 'GEST_PRODUCTION' }], c.dg);
  p = await produitCollectif(c);
}, 120_000);
afterAll(fermer);

describe('Mouvements d\'effectif (PROD-RG-032, 034)', () => {
  it('entrée par le représentant : 30 jours au plus en arrière, carte immédiate, notice ; tiers non habilité refusé ; espace entreprise anonyme', async () => {
    const L = listeDistincte('+2246224001');
    const k = await contratCollectif(c, gest, p, L.liste);
    const entree = (dateEffet: string, auteur = k.representant) => transaction(null, q => declarerEntree(q, sys, { tiersId: auteur }, k.policeId, {
      identite: { nom: 'CISSE', prenoms: 'Mohamed', dateNaissance: '1990-04-04', telephone: '+224622400099' }, college: 'EMP', natureLien: 'Salariés', dateEffet }));
    await expect(entree(ajouterJours(T, -40))).rejects.toMatchObject({ code: 'DATE_TROP_ANCIENNE' });
    const intrus = await personne(c.admin, 'INTRUS', '1970-01-01');
    await expect(entree(T, intrus)).rejects.toMatchObject({ code: 'INTERDIT' });
    const e = await entree(ajouterJours(T, -10));
    expect(e).toMatchObject({ numeroAdherent: '00003', cartes: 1 });
    const ad = await adhesion(k.policeId, 'CISSE');
    expect(await cartesDe(ad.id)).toEqual([`${k.numero}-00003-00`]);
    expect(sms.dernier('+224622400099')!.texte).toContain('notice d\'information');
    const espace = await espaceEntreprise(getPool(), k.representant, k.policeId);
    expect(espace.adherents).toHaveLength(3);
    expect(espace.rapport.map((x: { code: string; personnes: number }) => [x.code, x.personnes])).toEqual([['CAD', 2], ['EMP', 2]]);
    await expect(espaceEntreprise(getPool(), intrus, k.policeId)).rejects.toMatchObject({ code: 'INTERDIT' });
  });

  it('sortie : adhérent et ayants droit sortis à la date, motif « sortie de l\'effectif » sur leurs cartes ; sortie future bloquée à sa date', async () => {
    const L = listeDistincte('+2246224002');
    const k = await contratCollectif(c, gest, p, L.liste);
    const sylla = await adhesion(k.policeId, L.nom);
    const cartes = (await getPool().query(`SELECT c.numero FROM carte_assure c JOIN police_assure pa ON pa.id = c.police_assure_id WHERE pa.adhesion_id = $1`, [sylla.id])).rows.map(x => x.numero as string);
    await transaction(null, q => declarerSortie(q, sys, { tiersId: k.representant }, sylla.id, { dateEffet: T, motif: 'Démission' }));
    for (const n of cartes) expect(await verifierCarte(getPool(), { numero: n })).toMatchObject({ valide: false });
    const motifs = (await getPool().query(`SELECT count(*)::int AS n FROM motif_blocage m JOIN motif_blocage_ref r ON r.id = m.motif_ref_id JOIN carte_assure c ON c.id = m.carte_assure_id
      JOIN police_assure pa ON pa.id = c.police_assure_id WHERE r.code = 'SORTIE_EFFECTIF' AND pa.adhesion_id = $1`, [sylla.id])).rows[0].n;
    expect(motifs).toBe(2);
    // Sortie à une date future : carte valide jusque-là, bloquée par le traitement du jour
    const balde = await adhesion(k.policeId, L.autre);
    const r = await transaction(gest.utilisateurId, q => declarerSortie(q, gest, { utilisateurId: gest.utilisateurId! }, balde.id, { dateEffet: ajouterJours(T, 5), motif: 'Fin de contrat de travail' }));
    expect(r.bloqueeLe).toBe(ajouterJours(T, 5));
    const carte = (await cartesDe(balde.id))[0]!;
    expect((await verifierCarte(getPool(), { numero: carte })).valide).toBe(true);
    await getPool().query(`UPDATE mouvement_effectif SET date_effet = current_date WHERE adhesion_id = $1`, [balde.id]);
    await getPool().query(`UPDATE police_assure SET date_sortie = current_date WHERE adhesion_id = $1`, [balde.id]);
    expect(await transaction(null, q => appliquerMouvements(q))).toMatchObject({ appliques: 1 });
    expect(await verifierCarte(getPool(), { numero: carte })).toMatchObject({ valide: false });
  });

  it('changement de collège au 1er du mois suivant : formule du nouveau collège appliquée à sa date', async () => {
    const L = listeDistincte('+2246224003');
    const k = await contratCollectif(c, gest, p, L.liste);
    const balde = await adhesion(k.policeId, L.autre);
    const pa = (await getPool().query(`SELECT id FROM police_assure WHERE adhesion_id = $1 AND qualite = 'ADHERENT'`, [balde.id])).rows[0].id;
    const ch = await transaction(null, q => changerCollege(q, sys, { tiersId: k.representant }, balde.id, 'CAD'));
    expect(ch.dateEffet.slice(8)).toBe('01');
    expect(ch.dateEffet > T).toBe(true);
    const plafond = async () => (await evaluerDroits(getPool(), { policeAssureId: pa, lignes: [] })).soldes.find(s => s.niveau === 'PERSONNE')?.plafond;
    expect(await plafond()).toBe(3_000_000);
    await getPool().query(`UPDATE mouvement_effectif SET date_effet = current_date WHERE id = $1`, [ch.mouvementId]);
    await transaction(null, q => appliquerMouvements(q));
    expect(await plafond()).toBe(10_000_000);
  });
});

describe('Notice, consentement et désignation (PROD-RG-035, 037)', () => {
  it('CA-PROD-11 : sans consentement, décès non accordé, santé active ; consentement par code : décès accordé', async () => {
    const L = listeDistincte('+2246224004');
    const k = await contratCollectif(c, gest, p, L.liste);
    const sylla = await adhesion(k.policeId, L.nom);
    const deces = async () => (await getPool().query(`SELECT gs.accordee FROM garantie_souscrite gs JOIN garantie g ON g.id = gs.garantie_id JOIN police_assure pa ON pa.id = gs.police_assure_id
      WHERE pa.adhesion_id = $1 AND pa.qualite = 'ADHERENT' AND g.type = 'DECES'`, [sylla.id])).rows[0].accordee as boolean;
    expect(await deces()).toBe(false);
    expect((await cartesDe(sylla.id)).length).toBe(2);
    await getPool().query('UPDATE tiers SET telephone_verifie = true WHERE id = $1', [sylla.tiers_id]);
    await transaction(null, q => demanderConsentement(q, sylla.tiers_id, sylla.id));
    expect(await transaction(null, q => confirmerConsentement(q, sylla.tiers_id, sylla.id, '000000'))).toBeInstanceOf(Refus);
    const code = sms.dernier(L.telAdherent)!.texte.match(/(\d{6})/)![1]!;
    expect(await transaction(null, q => confirmerConsentement(q, sylla.tiers_id, sylla.id, code))).toEqual({ consenti: true });
    expect(await deces()).toBe(true);
  });

  it('CA-PROD-13 : désignation non déléguée refusée ; déléguée, confirmée par code de l\'adhérent', async () => {
    const L = listeDistincte('+2246224005');
    const k = await contratCollectif(c, gest, p, L.liste);
    const sylla = await adhesion(k.policeId, L.nom);
    const conjoint = (await getPool().query(`SELECT tiers_id FROM police_assure WHERE adhesion_id = $1 AND qualite = 'CONJOINT'`, [sylla.id])).rows[0].tiers_id;
    await expect(transaction(null, q => preparerDesignation(q, sylla.tiers_id, sylla.id, [{ tiersId: conjoint, quotite: 100 }]))).rejects.toMatchObject({ code: 'DESIGNATION_NON_DELEGUEE' });
    const L2 = listeDistincte('+2246224006');
    const k2 = await contratCollectif(c, gest, p, L2.liste, { designationDeleguee: true });
    const s2 = await adhesion(k2.policeId, L2.nom);
    const conj2 = (await getPool().query(`SELECT tiers_id FROM police_assure WHERE adhesion_id = $1 AND qualite = 'CONJOINT'`, [s2.id])).rows[0].tiers_id;
    await getPool().query('UPDATE tiers SET telephone_verifie = true WHERE id = $1', [s2.tiers_id]);
    await transaction(null, q => preparerDesignation(q, s2.tiers_id, s2.id, [{ tiersId: conj2, quotite: 100 }]));
    const code = sms.dernier(L2.telAdherent)!.texte.match(/(\d{6})/)![1]!;
    expect(await transaction(null, q => confirmerDesignation(q, s2.tiers_id, s2.id, code))).toEqual({ version: 1 });
    void k;
  });
});
