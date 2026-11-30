/** Lot 3, sous-lot 3.5 – Ordonnances, pharmacie, examens : CA-SAN-05, 14, 16, 18 ; SAN-RG-023, 026, 027, 030 à 035. */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { getPool, transaction } from '../src/db/pool.js';
import { aujourdhui } from '../src/noyau/dates.js';
import { Acteur } from '../src/noyau/acteur.js';
import { Refus } from '../src/modules/auth/service.js';
import { formuleEnVigueur, proposerCatalogue } from '../src/modules/catalogue/service.js';
import { enregistrerActe, enregistrerMedicament } from '../src/modules/sante/nomenclatures.js';
import { soldes } from '../src/modules/sante/droits.js';
import { ajouterActe, cloturer, corbeilleAccords, deciderAccord, demanderCode, ficheDetaillee, ouvrir } from '../src/modules/sante/prisesEnCharge.js';
import { dispenser, expirerPrescriptions, prescrire, prescrireExamens, prescriptionsDuClient, prescriptionsEnCours } from '../src/modules/sante/ordonnances.js';
import { emettrePolice, preparer, telephone, valider, type Contexte } from './contexte-production.js';
import { professionnelAgree, reseau, structureAgreee, type Reseau } from './contexte-sante.js';
import { fermer, ouvrir as ouvrirBase, sms } from './outils.js';

let c: Contexte, r: Reseau, formuleId: string;
let dr: Acteur, pharmaA: Acteur, pharmaB: Acteur, biologiste: Acteur;
const T = aujourdhui();

async function assure(nom: string) {
  const p = await emettrePolice({ ...c, formuleId }, nom);
  const k = (await getPool().query(`SELECT c.id, c.police_assure_id FROM carte_assure c JOIN police_assure pa ON pa.id = c.police_assure_id WHERE pa.police_id = $1 AND c.statut = 'ACTIVE'`, [p.policeId])).rows[0];
  return { ...p, carteId: k.id as string, pa: k.police_assure_id as string, tel: await telephone(p.souscripteur) };
}
async function ouvrirPec(pro: Acteur, a: { carteId: string; tel: string }) {
  await transaction(pro.utilisateurId, q => demanderCode(q, pro, a.carteId));
  const p = await transaction(pro.utilisateurId, q => ouvrir(q, pro, { carteId: a.carteId, code: sms.dernier(a.tel)!.texte.match(/code (\d{6})/)![1]! }));
  if (p instanceof Refus) throw p.erreur;
  return p;
}
/** Consultation chez le médecin, avec une ordonnance (et éventuellement une durée de traitement). */
async function consultation(a: Awaited<ReturnType<typeof assure>>, lignes = [{ medicamentCode: 'AMOX', posologie: '1 gélule matin et soir', quantite: 2 }], duree?: number) {
  const p = await ouvrirPec(dr, a);
  await transaction(dr.utilisateurId, q => ajouterActe(q, dr, p.id, { acteCode: 'C01' }));
  const o = await transaction(dr.utilisateurId, q => prescrire(q, dr, p.id, { lignes, dureeTraitementJours: duree }));
  await transaction(dr.utilisateurId, q => cloturer(q, dr, p.id));
  return { pec: p, o };
}
const ligne = async (pa: string) => (await prescriptionsEnCours(getPool(), pa)).ordonnances[0]!.lignes[0]!;
const servir = (pro: Acteur, pecId: string, d: Parameters<typeof dispenser>[3]) => transaction(pro.utilisateurId, q => dispenser(q, pro, pecId, d));
const actes = async (pa: string) => (await soldes(getPool(), pa)).soldes.find(s => s.niveau === 'PERSONNE')!.actes;

beforeAll(async () => {
  await ouvrirBase();
  c = await preparer();
  r = await reseau(c);
  for (const [code, libelle, famille] of [['C01', 'Consultation', 'CONSULTATION'], ['B01', 'Numération sanguine', 'ANALYSE'], ['B02', 'Goutte épaisse', 'ANALYSE'], ['B03', 'Glycémie', 'ANALYSE']]) {
    await transaction(r.gest.utilisateurId, q => enregistrerActe(q, r.gest, { code: code!, libelle: libelle!, famille: famille! }));
  }
  for (const m of [{ code: 'AMOX', denomination: 'Clamoxyl 500 mg', dci: 'amoxicilline', generique: false, couvert: true, quantiteMaxOrdonnance: 3 },
    { code: 'AMOXG', denomination: 'Amoxicilline 500 mg Biogaran', dci: 'Amoxicilline', generique: true, couvert: true },
    { code: 'PARA', denomination: 'Paracétamol 500 mg', dci: 'paracétamol', generique: true, couvert: true }]) {
    await transaction(r.gest.utilisateurId, q => enregistrerMedicament(q, r.gest, m));
  }
  const comite = new Acteur((await getPool().query(`SELECT id FROM utilisateur WHERE identifiant = 'comite'`)).rows[0].id);
  const modele = async (code: string) => (await getPool().query(`SELECT id FROM modele_document WHERE code = $1`, [code])).rows[0].id;
  const g = (code: string, libelle: string, o: Record<string, unknown>) => ({ code, libelle, type: 'FRAIS_SOINS', tauxPriseEnCharge: 0.8, carenceJours: 0, beneficiaires: 'VICTIME', modeCalcul: 'COUT_REEL', ...o });
  const d = await transaction(c.gest.utilisateurId, async q => proposerCatalogue(q, c.gest, { type: 'CREER_PRODUIT', dateEffet: T, produit: {
    code: '22', libelle: 'Santé ambulatoire', brancheBcrg: 'MALADIE', typeCouverture: 'FAMILLE', typeContrat: 'INDIVIDUEL', ageMin: 18, ageMax: 65,
    modeleCgId: await modele('CONDITIONS_GENERALES'), modeleCpId: await modele('BULLETIN_ADHESION'), taxes: [],
    formules: [{ code: 'AMB', libelle: 'Ambulatoire', composition: { conjointsMax: 1, enfantsMax: 4, personnesMax: 6 }, accessoires: 10_000, ticketModerateur: 0.2, plafondAnnuelPersonne: 5_000_000, nombreActesAnnuel: 20,
      garanties: [g('CONSULT', 'Consultations', { famillesActes: ['CONSULTATION'] }), g('PHARMA', 'Pharmacie', { famillesActes: ['MEDICAMENT'] }), g('LABO', 'Analyses', { famillesActes: ['ANALYSE'] })],
      tarifs: [{ qualite: 'ASSURE_PRINCIPAL', ageMin: 18, ageMax: 65, primeNette: 500_000 }] }] } }, 'Produit de test'));
  await valider(comite, d.id);
  formuleId = (await formuleEnVigueur(getPool(), d.objet_id, 'AMB', T)).id;
  const clinique = await structureAgreee(r, 'CLINIQUE DONKA', 'CLINIQUE', [['C01', 100_000]]);
  const officineA = await structureAgreee(r, 'PHARMACIE CENTRALE', 'PHARMACIE', [['AMOX', 8_000, 'MEDICAMENT'], ['AMOXG', 5_000, 'MEDICAMENT']]);
  const officineB = await structureAgreee(r, 'PHARMACIE DU PORT', 'PHARMACIE', [['AMOX', 8_000, 'MEDICAMENT'], ['AMOXG', 5_000, 'MEDICAMENT']]);
  const labo = await structureAgreee(r, 'LABORATOIRE MADINA', 'LABORATOIRE', [['B01', 40_000], ['B02', 30_000]]);
  dr = await professionnelAgree(r, clinique, 'MEDECIN', 'dr.kaba', 'Médecine générale');
  pharmaA = await professionnelAgree(r, officineA, 'PHARMACIEN', 'ph.sow');
  pharmaB = await professionnelAgree(r, officineB, 'PHARMACIEN', 'ph.bah');
  biologiste = await professionnelAgree(r, labo, 'BIOLOGISTE', 'bio.conte');
}, 180_000);
afterAll(fermer);

describe('Ordonnance et pharmacie (§ 9.8)', () => {
  it('ordonnance numérique signée, transmise à l\'assuré ; servie en deux fois dans deux pharmacies, générique tracé ; CA-SAN-05 : servie, elle est refusée ensuite', async () => {
    const a = await assure('KANTE');
    const { o } = await consultation(a);
    expect(o.numero).toMatch(new RegExp(`^BO${T.slice(0, 4)}\\d{8}$`));
    expect(sms.dernier(a.tel)!.texte).toContain(o.numero);
    expect((await getPool().query('SELECT niveau FROM dossier_preuve p JOIN ordonnance o ON o.signature_preuve_id = p.id WHERE o.id = $1', [o.id])).rows[0].niveau).toBe('SESSION_AUTHENTIFIEE');
    expect((await prescriptionsDuClient(getPool(), a.souscripteur))[0]!.ordonnances.map(x => x.numero)).toEqual([o.numero]);
    expect(await actes(a.pa)).toBe(1);
    // Pharmacie A : une boîte, générique de même DCI, au tarif conventionné
    const pA = await ouvrirPec(pharmaA, a);
    const l = await ligne(a.pa);
    const d1 = await servir(pharmaA, pA.id, { ligneOrdonnanceId: l.id, quantite: 1, medicamentDelivreCode: 'AMOXG' });
    expect(d1).toMatchObject({ substitution: true, montant: 5_000, partCompagnie: 4_000, reste: 1 });
    await transaction(pharmaA.utilisateurId, q => cloturer(q, pharmaA, pA.id));
    expect(await actes(a.pa)).toBe(2);
    expect((await getPool().query('SELECT statut FROM ordonnance WHERE id = $1', [o.id])).rows[0].statut).toBe('PARTIELLEMENT_SERVIE');
    // Pharmacie B : le reste ; une ordonnance servie en plusieurs fois compte pour un seul acte
    const pB = await ouvrirPec(pharmaB, a);
    await expect(servir(pharmaB, pB.id, { ligneOrdonnanceId: l.id, quantite: 1, medicamentDelivreCode: 'PARA' })).rejects.toMatchObject({ code: 'SUBSTITUTION_INTERDITE' });
    await expect(servir(pharmaB, pB.id, { ligneOrdonnanceId: l.id, quantite: 2 })).rejects.toMatchObject({ code: 'QUANTITE_DEPASSEE' });
    expect(await servir(pharmaB, pB.id, { ligneOrdonnanceId: l.id, quantite: 1 })).toMatchObject({ substitution: false, montant: 8_000, reste: 0 });
    await transaction(pharmaB.utilisateurId, q => cloturer(q, pharmaB, pB.id));
    expect(await actes(a.pa)).toBe(2);
    expect((await getPool().query('SELECT statut FROM ordonnance WHERE id = $1', [o.id])).rows[0].statut).toBe('SERVIE');
    const pC = await ouvrirPec(pharmaA, a);
    await expect(servir(pharmaA, pC.id, { ligneOrdonnanceId: l.id, quantite: 1 })).rejects.toMatchObject({ code: 'ORDONNANCE_SERVIE' });
    expect((await soldes(getPool(), a.pa)).soldes.find(s => s.garantie === 'Pharmacie')).toMatchObject({ consomme: 10_400 });
  });

  it('CA-SAN-16 : ordonnance présentée après sa validité de 7 jours : refusée ; marquée expirée', async () => {
    const a = await assure('SOUARE');
    const { o } = await consultation(a);
    expect((await getPool().query('SELECT valide_jusqu_au::text AS v FROM ordonnance WHERE id = $1', [o.id])).rows[0].v).toBe(o.validite);
    const l = await ligne(a.pa);
    await getPool().query(`UPDATE ordonnance SET valide_jusqu_au = current_date - 1 WHERE id = $1`, [o.id]);
    const p = await ouvrirPec(pharmaA, a);
    await expect(servir(pharmaA, p.id, { ligneOrdonnanceId: l.id, quantite: 1 })).rejects.toMatchObject({ code: 'ORDONNANCE_EXPIREE' });
    expect((await transaction(null, q => expirerPrescriptions(q))).ordonnances).toBeGreaterThanOrEqual(1);
    expect((await getPool().query('SELECT statut FROM ordonnance WHERE id = $1', [o.id])).rows[0].statut).toBe('EXPIREE');
    expect((await prescriptionsEnCours(getPool(), a.pa)).ordonnances).toHaveLength(0);
  });

  it('CA-SAN-18 : traitement de 3 mois : accord préalable exigé ; dispensation possible après l\'accord', async () => {
    const a = await assure('BERETE');
    const { o } = await consultation(a, [{ medicamentCode: 'PARA', posologie: '1 comprimé par jour', quantite: 3 }], 90);
    expect(o.accordPrealable).toBe(true);
    const l = await ligne(a.pa);
    const p = await ouvrirPec(pharmaA, a);
    await expect(servir(pharmaA, p.id, { ligneOrdonnanceId: l.id, quantite: 1, montant: 2_000 })).rejects.toMatchObject({ code: 'ACCORD_REQUIS' });
    const accord = (await corbeilleAccords(getPool())).find(x => x.type === 'TRAITEMENT_LONG' && x.motif.includes(o.numero))!;
    await transaction(r.mc.utilisateurId, q => deciderAccord(q, r.mc, accord.id, { decision: 'ACCORDE', motivation: 'Traitement chronique justifié' }));
    expect(await servir(pharmaA, p.id, { ligneOrdonnanceId: l.id, quantite: 1, montant: 2_000 })).toMatchObject({ partCompagnie: 1_600 });
  });
});

describe('Examens (§ 9.8.1)', () => {
  it('CA-SAN-14 : bon prescrit à la clinique, réalisé au laboratoire ; une fois par bon ; examen non prescrit : accord préalable', async () => {
    const a = await assure('FOFANA');
    const p = await ouvrirPec(dr, a);
    await transaction(dr.utilisateurId, q => ajouterActe(q, dr, p.id, { acteCode: 'C01' }));
    await expect(transaction(dr.utilisateurId, q => prescrireExamens(q, dr, p.id, { type: 'ANALYSE', actes: ['B01', 'C01'] }))).rejects.toMatchObject({ code: 'FAMILLE_INCOHERENTE' });
    const b = await transaction(dr.utilisateurId, q => prescrireExamens(q, dr, p.id, { type: 'ANALYSE', actes: ['B01', 'B02'] }));
    expect(b.numero).toMatch(/^BA\d{12}$/);
    await transaction(dr.utilisateurId, q => cloturer(q, dr, p.id));
    // Le laboratoire voit le bon, quel que soit le prescripteur
    const pl = await ouvrirPec(biologiste, a);
    expect((await prescriptionsEnCours(getPool(), a.pa)).bons.map((x: { numero: string }) => x.numero)).toEqual([b.numero]);
    const x = await transaction(biologiste.utilisateurId, q => ajouterActe(q, biologiste, pl.id, { acteCode: 'B01', bonId: b.id }));
    expect(x).toMatchObject({ statut: 'RESERVE', montant: 40_000, partCompagnie: 32_000 });
    expect((await getPool().query('SELECT statut FROM bon_examen WHERE id = $1', [b.id])).rows[0].statut).toBe('PARTIELLEMENT_SERVIE');
    await expect(transaction(biologiste.utilisateurId, q => ajouterActe(q, biologiste, pl.id, { acteCode: 'B01', bonId: b.id }))).rejects.toMatchObject({ code: 'EXAMEN_DEJA_REALISE' });
    await transaction(biologiste.utilisateurId, q => ajouterActe(q, biologiste, pl.id, { acteCode: 'B02', bonId: b.id }));
    expect((await getPool().query('SELECT statut FROM bon_examen WHERE id = $1', [b.id])).rows[0].statut).toBe('SERVIE');
    // Examen non prescrit : soumis à l'accord du médecin-conseil
    expect(await transaction(biologiste.utilisateurId, q => ajouterActe(q, biologiste, pl.id, { acteCode: 'B03', montant: 20_000 }))).toMatchObject({ statut: 'EN_ATTENTE_ACCORD', accordPrealable: true });
    const f = await ficheDetaillee(getPool(), pl.id);
    expect(f.prestataire).toBe('LABORATOIRE MADINA'); // la prestation est due au laboratoire
    expect(f.actes.map((y: { realise_par: string }) => y.realise_par)).toEqual(['bio.conte', 'bio.conte', 'bio.conte']);
  });
});
