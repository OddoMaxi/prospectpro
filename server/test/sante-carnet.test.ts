/** Lot 3, sous-lot 3.7 – Carnet de santé chiffré : CA-SAN-04, 12, 13, 14, 29 ; SAN-RG-036, 050 à 056. */
import { randomBytes } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { getPool, transaction } from '../src/db/pool.js';
import { aujourdhui } from '../src/noyau/dates.js';
import { Acteur } from '../src/noyau/acteur.js';
import { Refus } from '../src/modules/auth/service.js';
import { formuleEnVigueur, proposerCatalogue } from '../src/modules/catalogue/service.js';
import { enregistrerActe, enregistrerMedicament } from '../src/modules/sante/nomenclatures.js';
import { ajouterProfessionnel } from '../src/modules/sante/prestataires.js';
import { demanderCode, ouvrir } from '../src/modules/sante/prisesEnCharge.js';
import { prescrire, prescrireExamens } from '../src/modules/sante/ordonnances.js';
import { carnetDuClient, carnetPourCompagnie, deposerResultat, ecrire, exporterCarnet, lireCarnet, masquer } from '../src/modules/sante/carnet.js';
import { emettrePolice, preparer, telephone, valider, type Contexte } from './contexte-production.js';
import { professionnelAgree, reseau, structureAgreee, type Reseau } from './contexte-sante.js';
import { fermer, MDP, ouvrir as ouvrirBase, pieceFictive, sms } from './outils.js';

let c: Contexte, r: Reseau, formuleId: string;
let clinique: { id: string; admin: Acteur }, drA: Acteur, drB: Acteur, pharmacien: Acteur, biologiste: Acteur;
const T = aujourdhui();

async function assure(nom: string) {
  const p = await emettrePolice({ ...c, formuleId }, nom);
  const k = (await getPool().query(`SELECT c.id, pa.tiers_id FROM carte_assure c JOIN police_assure pa ON pa.id = c.police_assure_id WHERE pa.police_id = $1 AND c.statut = 'ACTIVE'`, [p.policeId])).rows[0];
  return { ...p, carteId: k.id as string, tiers: k.tiers_id as string, tel: await telephone(p.souscripteur) };
}
async function pec(pro: Acteur, a: { carteId: string; tel: string }) {
  await transaction(pro.utilisateurId, q => demanderCode(q, pro, a.carteId));
  const p = await transaction(pro.utilisateurId, q => ouvrir(q, pro, { carteId: a.carteId, code: sms.dernier(a.tel)!.texte.match(/code (\d{6})/)![1]! }));
  if (p instanceof Refus) throw p.erreur;
  return p.id;
}
const lire = (pro: Acteur, pecId: string, urgence?: string) => transaction(pro.utilisateurId, q => lireCarnet(q, pro, pecId, urgence === undefined ? {} : { urgence }));
const telDe = async (a: Acteur) => (await getPool().query('SELECT t.telephone FROM utilisateur u JOIN tiers t ON t.id = u.tiers_id WHERE u.id = $1', [a.utilisateurId])).rows[0].telephone as string;

beforeAll(async () => {
  await ouvrirBase();
  c = await preparer();
  r = await reseau(c);
  for (const [code, libelle, famille] of [['C01', 'Consultation', 'CONSULTATION'], ['B01', 'Numération sanguine', 'ANALYSE']]) {
    await transaction(r.gest.utilisateurId, q => enregistrerActe(q, r.gest, { code: code!, libelle: libelle!, famille: famille! }));
  }
  await transaction(r.gest.utilisateurId, q => enregistrerMedicament(q, r.gest, { code: 'AMOX', denomination: 'Amoxicilline 500 mg', dci: 'amoxicilline', generique: true, couvert: true }));
  await getPool().query(`INSERT INTO diagnostic (code, libelle, categorie_sensible) VALUES ('J03.9', 'Amygdalite aiguë, sans précision', false), ('B24', 'Maladie due au VIH, sans précision', true)`);
  const comite = new Acteur((await getPool().query(`SELECT id FROM utilisateur WHERE identifiant = 'comite'`)).rows[0].id);
  const modele = async (code: string) => (await getPool().query(`SELECT id FROM modele_document WHERE code = $1`, [code])).rows[0].id;
  const d = await transaction(c.gest.utilisateurId, async q => proposerCatalogue(q, c.gest, { type: 'CREER_PRODUIT', dateEffet: T, produit: {
    code: '24', libelle: 'Santé carnet', brancheBcrg: 'MALADIE', typeCouverture: 'FAMILLE', typeContrat: 'INDIVIDUEL', ageMin: 18, ageMax: 65,
    modeleCgId: await modele('CONDITIONS_GENERALES'), modeleCpId: await modele('BULLETIN_ADHESION'), taxes: [],
    formules: [{ code: 'CAR', libelle: 'Carnet', composition: { conjointsMax: 1, enfantsMax: 4, personnesMax: 6 }, accessoires: 10_000, ticketModerateur: 0.2, plafondAnnuelPersonne: 5_000_000,
      garanties: [{ code: 'SOINS', libelle: 'Frais de soins', type: 'FRAIS_SOINS', tauxPriseEnCharge: 0.8, carenceJours: 0, beneficiaires: 'VICTIME', modeCalcul: 'COUT_REEL' }],
      tarifs: [{ qualite: 'ASSURE_PRINCIPAL', ageMin: 18, ageMax: 65, primeNette: 500_000 }] }] } }, 'Produit de test'));
  await valider(comite, d.id);
  formuleId = (await formuleEnVigueur(getPool(), d.objet_id, 'CAR', T)).id;
  clinique = await structureAgreee(r, 'CLINIQUE A', 'CLINIQUE', [['C01', 100_000]]);
  const cabinet = await structureAgreee(r, 'CABINET B', 'CABINET_MEDICAL', [['C01', 100_000]]);
  const officine = await structureAgreee(r, 'PHARMACIE C', 'PHARMACIE', [['AMOX', 5_000, 'MEDICAMENT']]);
  const labo = await structureAgreee(r, 'LABORATOIRE L', 'LABORATOIRE', [['B01', 40_000]]);
  drA = await professionnelAgree(r, clinique, 'MEDECIN', 'dr.alpha', 'Médecine générale');
  drB = await professionnelAgree(r, cabinet, 'MEDECIN', 'dr.beta', 'Médecine générale');
  pharmacien = await professionnelAgree(r, officine, 'PHARMACIEN', 'ph.gamma');
  biologiste = await professionnelAgree(r, labo, 'BIOLOGISTE', 'bio.delta');
}, 180_000);
afterAll(fermer);

describe('Carnet de santé (SAN-RG-050 à 052)', () => {
  it('chiffré ; CA-SAN-12 : historique d\'une autre structure ; CA-SAN-29 : vue du pharmacien ; CA-SAN-14 : résultats au carnet, prescripteur notifié', async () => {
    const a = await assure('DIALLO');
    const p1 = await pec(drA, a);
    await transaction(drA.utilisateurId, q => ecrire(q, drA, p1, { type: 'DIAGNOSTIC', code: 'J03.9', texte: 'Fièvre 39 °C depuis 48 h' }));
    await transaction(drA.utilisateurId, q => ecrire(q, drA, p1, { type: 'ALLERGIE', texte: 'Allergie à la pénicilline' }));
    await transaction(drA.utilisateurId, q => ecrire(q, drA, p1, { type: 'TRAITEMENT', texte: 'Metformine 500 mg, 2 fois par jour' }));
    await transaction(drA.utilisateurId, q => prescrire(q, drA, p1, { lignes: [{ medicamentCode: 'AMOX', posologie: '1 gélule matin et soir', quantite: 1 }] }));
    const bon = await transaction(drA.utilisateurId, q => prescrireExamens(q, drA, p1, { type: 'ANALYSE', actes: ['B01'] }));
    // Données médicales chiffrées en base
    const brut = (await getPool().query(`SELECT contenu FROM carnet_entree WHERE tiers_id = $1 AND type = 'DIAGNOSTIC'`, [a.tiers])).rows[0].contenu as Buffer;
    expect(brut.toString('latin1')).not.toContain('Amygdalite');
    // CA-SAN-12 : le médecin du cabinet B voit l'historique de la clinique A
    const pB = await pec(drB, a);
    const vB = await lire(drB, pB);
    expect(vB.vue).toBe('COMPLETE');
    expect(vB.entrees.find(e => e.type === 'DIAGNOSTIC')).toMatchObject({ structure: 'CLINIQUE A', contenu: { code: 'J03.9', libelle: 'Amygdalite aiguë, sans précision' } });
    // CA-SAN-29 : le pharmacien voit ordonnances, allergies, traitements ; aucun diagnostic
    const pP = await pec(pharmacien, a);
    const vP = await lire(pharmacien, pP);
    expect(vP.entrees.map(e => e.type).sort()).toEqual(['ALLERGIE', 'ORDONNANCE', 'TRAITEMENT']);
    await expect(transaction(pharmacien.utilisateurId, q => ecrire(q, pharmacien, pP, { type: 'DIAGNOSTIC', code: 'J03.9', texte: 'x' }))).rejects.toMatchObject({ code: 'VUE_INSUFFISANTE' });
    // CA-SAN-14 : le laboratoire voit le bon et les allergies, dépose le résultat ; prescripteur et assuré notifiés
    const pL = await pec(biologiste, a);
    expect((await lire(biologiste, pL)).entrees.map(e => e.type).sort()).toEqual(['ALLERGIE', 'BON_EXAMEN']);
    await transaction(biologiste.utilisateurId, q => deposerResultat(q, biologiste, pL, { bonId: bon.id, examen: 'Numération formule sanguine', texte: 'Leucocytes 14 000/mm³' }));
    expect(sms.dernier(await telDe(drA))!.texte).toContain(bon.numero);
    expect(sms.dernier(a.tel)!.texte).toContain('Numération formule sanguine');
    expect((await lire(biologiste, pL)).entrees.map(e => e.type)).toContain('RESULTAT');
    const p2 = await pec(drA, a);
    expect((await lire(drA, p2)).entrees.find(e => e.type === 'RESULTAT')).toMatchObject({ structure: 'LABORATOIRE L', contenu: { texte: 'Leucocytes 14 000/mm³' } });
    // Accès limité à la durée de la prise en charge
    await getPool().query(`UPDATE prise_en_charge SET acces_carnet_jusqu_au = now() - interval '1 minute' WHERE id = $1`, [pB]);
    await expect(lire(drB, pB)).rejects.toMatchObject({ code: 'ACCES_CARNET_EXPIRE' });
  });

  it('CA-SAN-04 : gestionnaire de la Compagnie refusé et journalisé ; le médecin-conseil lit ; CA-SAN-13 : médecin non agréé sans accès', async () => {
    const a = await assure('BALDE');
    const p = await pec(drA, a);
    await transaction(drA.utilisateurId, q => ecrire(q, drA, p, { type: 'ANTECEDENT', texte: 'Appendicectomie en 2015' }));
    expect(await transaction(r.gest.utilisateurId, q => carnetPourCompagnie(q, r.gest, a.tiers, 'Curiosité'))).toBeInstanceOf(Refus);
    expect((await getPool().query(`SELECT refuse FROM journal_acces_carnet WHERE tiers_id = $1 AND utilisateur_id = $2`, [a.tiers, r.gest.utilisateurId])).rows).toEqual([{ refuse: true }]);
    const mc = await transaction(r.mc.utilisateurId, q => carnetPourCompagnie(q, r.mc, a.tiers, 'Examen d\'un accord préalable'));
    expect(mc).not.toBeInstanceOf(Refus);
    expect((mc as { entrees: { type: string }[] }).entrees.map(e => e.type)).toEqual(['ANTECEDENT']);
    // Médecin créé par la structure, pas encore agréé par la Compagnie
    const d = await transaction(clinique.admin.utilisateurId, async q => ajouterProfessionnel(q, clinique.admin, {
      nom: 'NONAGREE', prenoms: 'Docteur', telephone: '+224620999001', typePiece: 'CNI', numeroPiece: 'CNI-X1', profession: 'MEDECIN', numeroOrdre: `ORD${randomBytes(3).toString('hex')}`,
      identifiant: 'dr.nonagree', motDePasse: MDP, diplomeDocumentId: await pieceFictive('prestataire'), pieceDocumentId: await pieceFictive('prestataire') }));
    const nonAgree = new Acteur(d.utilisateurId);
    await expect(lire(nonAgree, p)).rejects.toMatchObject({ code: 'INTERDIT' });
  });

  it('SAN-RG-053 à 056 : l\'assuré masque une entrée sensible ; levée en urgence (motif, alerte, notification) ; liste des accès ; export', async () => {
    const a = await assure('SOW');
    const p = await pec(drA, a);
    const sensible = await transaction(drA.utilisateurId, q => ecrire(q, drA, p, { type: 'DIAGNOSTIC', code: 'B24', texte: 'Suivi au long cours' }));
    expect(sensible.sensible).toBe(true);
    await expect(transaction(null, q => masquer(q, a.souscripteur, sensible.id, true))).resolves.toBeUndefined();
    // L'auteur la voit encore ; un autre médecin non, sauf en urgence
    expect((await lire(drA, p)).entrees.map(e => e.id)).toContain(sensible.id);
    const pB = await pec(drB, a);
    expect((await lire(drB, pB)).entrees.map(e => e.id)).not.toContain(sensible.id);
    await expect(lire(drB, pB, '')).rejects.toMatchObject({ code: 'MOTIF_REQUIS' });
    const u = await lire(drB, pB, 'Patient inconscient, recherche d\'antécédents');
    expect(u).toMatchObject({ urgence: true });
    expect(u.entrees.map(e => e.id)).toContain(sensible.id);
    expect((await getPool().query(`SELECT type FROM alerte_conformite WHERE objet_id = $1`, [pB])).rows).toEqual([{ type: 'ACCES_URGENCE_CARNET' }]);
    expect(sms.dernier(a.tel)!.texte).toContain('accès d\'urgence');
    // Espace de l'assuré : tout, y compris le masqué ; liste des accès ; export rendu à la demande
    const espace = await transaction(null, q => carnetDuClient(q, a.souscripteur, a.tiers));
    expect(espace.entrees.find(e => e.id === sensible.id)).toMatchObject({ masque: true, categorie: 'AUTRE_SENSIBLE' });
    expect(espace.acces.filter(x => x.acces_urgence)).toHaveLength(1);
    expect(espace.acces.length).toBeGreaterThanOrEqual(3);
    const pdf = await transaction(null, q => exporterCarnet(q, a.souscripteur, a.tiers));
    expect(pdf.subarray(0, 4).toString()).toBe('%PDF');
    await expect(transaction(null, q => carnetDuClient(q, c.agent, a.tiers))).rejects.toMatchObject({ code: 'INTERDIT' });
  });
});
