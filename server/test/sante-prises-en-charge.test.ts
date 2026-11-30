/** Lot 3, sous-lot 3.4 – Prises en charge : CA-SAN-09, 15, 17, 27, 31, 32 ; § 9.7 ; SAN-RG-024, 090 à 092. */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { getPool, transaction } from '../src/db/pool.js';
import { aujourdhui } from '../src/noyau/dates.js';
import { Acteur } from '../src/noyau/acteur.js';
import { Refus } from '../src/modules/auth/service.js';
import { formuleEnVigueur, proposerCatalogue } from '../src/modules/catalogue/service.js';
import { enregistrerActe } from '../src/modules/sante/nomenclatures.js';
import { soldes } from '../src/modules/sante/droits.js';
import {
  ajouterActe, annuler, cloturer, confirmerUrgence, corbeilleAccords, deciderAccord, demanderCode, demanderProlongation, expirerUrgences, ficheDetaillee, ouvrir,
  ouvrirHospitalisation, ouvrirUrgence, sortir, verifier,
} from '../src/modules/sante/prisesEnCharge.js';
import { emettrePolice, preparer, telephone, valider, type Contexte } from './contexte-production.js';
import { professionnelAgree, reseau, structureAgreee, type Reseau } from './contexte-sante.js';
import { fermer, ouvrir as ouvrirBase, sms } from './outils.js';

let c: Contexte, r: Reseau, formuleId: string;
let clinique: { id: string; admin: Acteur }, cabinet: { id: string; admin: Acteur };
let dr1: Acteur, dr2: Acteur, dr3: Acteur, drCabinet: Acteur;
const T = aujourdhui();

/** Police santé émise, carte de l'assuré principal, téléphone qui reçoit les codes. */
async function assure(nom: string) {
  const p = await emettrePolice({ ...c, formuleId }, nom);
  const k = (await getPool().query(`SELECT c.id, c.numero, c.police_assure_id FROM carte_assure c JOIN police_assure pa ON pa.id = c.police_assure_id WHERE pa.police_id = $1 AND c.statut = 'ACTIVE'`, [p.policeId])).rows[0];
  return { ...p, carteId: k.id as string, carte: k.numero as string, pa: k.police_assure_id as string, tel: await telephone(p.souscripteur) };
}
const codeRecu = (tel: string) => sms.dernier(tel)!.texte.match(/code (\d{6})/)![1]!;
/** Ouverture complète par le code de l'assuré. */
async function ouvrirPec(pro: Acteur, a: { carteId: string; tel: string }, accident?: { circonstances: string }) {
  await transaction(pro.utilisateurId, q => demanderCode(q, pro, a.carteId));
  const p = await transaction(pro.utilisateurId, q => ouvrir(q, pro, { carteId: a.carteId, code: codeRecu(a.tel), accident }));
  if (p instanceof Refus) throw p.erreur;
  return p;
}
const acte = async (pro: Acteur, pecId: string, d: Parameters<typeof ajouterActe>[3]) => transaction(pro.utilisateurId, q => ajouterActe(q, pro, pecId, d));
const solde = async (pa: string, niveau = 'PERSONNE') => (await soldes(getPool(), pa)).soldes.find(s => s.niveau === niveau)!;
const accordDe = async (pecId: string, type: string) => (await corbeilleAccords(getPool())).find(a => a.pec_id === pecId && a.type === type)!;
const decider = (id: string, decision: 'ACCORDE' | 'REFUSE', motivation = 'Pièces examinées') => transaction(r.mc.utilisateurId, q => deciderAccord(q, r.mc, id, { decision, motivation }));

beforeAll(async () => {
  await ouvrirBase();
  c = await preparer();
  r = await reseau(c);
  for (const [code, libelle, famille] of [['C01', 'Consultation de médecine générale', 'CONSULTATION'], ['R10', 'IRM', 'IMAGERIE'], ['H01', 'Journée d\'hospitalisation', 'HOSPITALISATION'],
    ['M01', 'Échographie obstétricale', 'MATERNITE'], ['S01', 'Pansement', 'AUTRE']]) {
    await transaction(r.gest.utilisateurId, q => enregistrerActe(q, r.gest, { code: code!, libelle: libelle!, famille: famille! }));
  }
  const comite = new Acteur((await getPool().query(`SELECT id FROM utilisateur WHERE identifiant = 'comite'`)).rows[0].id);
  const modele = async (code: string) => (await getPool().query(`SELECT id FROM modele_document WHERE code = $1`, [code])).rows[0].id;
  const g = (code: string, libelle: string, o: Record<string, unknown>) => ({ code, libelle, type: 'FRAIS_SOINS', tauxPriseEnCharge: 0.8, carenceJours: 0, beneficiaires: 'VICTIME', modeCalcul: 'COUT_REEL', ...o });
  const d = await transaction(c.gest.utilisateurId, async q => proposerCatalogue(q, c.gest, { type: 'CREER_PRODUIT', dateEffet: T, produit: {
    code: '21', libelle: 'Santé hospitalière', brancheBcrg: 'MALADIE', typeCouverture: 'FAMILLE', typeContrat: 'INDIVIDUEL', ageMin: 18, ageMax: 65,
    modeleCgId: await modele('CONDITIONS_GENERALES'), modeleCpId: await modele('BULLETIN_ADHESION'), taxes: [],
    formules: [{ code: 'HOS', libelle: 'Hospitalière', composition: { conjointsMax: 1, enfantsMax: 4, personnesMax: 6 }, accessoires: 10_000, ticketModerateur: 0.2,
      plafondAnnuelPersonne: 20_000_000, nombreActesAnnuel: 20,
      garanties: [g('CONSULT', 'Consultations', { famillesActes: ['CONSULTATION'] }), g('IMAGE', 'Imagerie', { famillesActes: ['IMAGERIE'], accordPrealable: true, seuilAccordPrealable: 200_000 }),
        g('HOSP', 'Hospitalisation', { famillesActes: ['HOSPITALISATION'], accordPrealable: true, tauxPriseEnCharge: 0.9, plafond: 10_000_000 }),
        g('MATER', 'Maternité', { famillesActes: ['MATERNITE'], carenceJours: 270 }), g('SOINS', 'Autres soins', {})],
      tarifs: [{ qualite: 'ASSURE_PRINCIPAL', ageMin: 18, ageMax: 65, primeNette: 500_000 }] }] } }, 'Produit de test'));
  await valider(comite, d.id);
  formuleId = (await formuleEnVigueur(getPool(), d.objet_id, 'HOS', T)).id;
  clinique = await structureAgreee(r, 'CLINIQUE AMBROISE', 'CLINIQUE', [['C01', 150_000]]);
  cabinet = await structureAgreee(r, 'CABINET DIXINN', 'CABINET_MEDICAL', [['C01', 120_000]]);
  dr1 = await professionnelAgree(r, clinique, 'MEDECIN', 'dr.bah', 'Médecine générale');
  dr2 = await professionnelAgree(r, clinique, 'MEDECIN', 'dr.diallo', 'Médecine générale');
  dr3 = await professionnelAgree(r, clinique, 'MEDECIN', 'dr.sylla', 'Cardiologie');
  drCabinet = await professionnelAgree(r, cabinet, 'MEDECIN', 'dr.conde', 'Médecine générale');
}, 180_000);
afterAll(fermer);

describe('Parcours chez le prestataire (§ 9.7)', () => {
  it('vérification, code de l\'assuré, actes au tarif conventionné, clôture : compteurs réservés puis consommés', async () => {
    const a = await assure('BARRY');
    const v = await transaction(dr1.utilisateurId, q => verifier(q, dr1, { numero: a.carte }));
    expect(v).toMatchObject({ valide: true, cumul: false });
    expect(v.carences.map(x => x.garantie)).toEqual(['Maternité']);
    await transaction(dr1.utilisateurId, q => demanderCode(q, dr1, a.carteId));
    expect(sms.dernier(a.tel)!.texte).toContain('CLINIQUE AMBROISE');
    // Un code faux est compté ; un code d'une autre structure ne vaut pas ici
    expect(await transaction(dr1.utilisateurId, q => ouvrir(q, dr1, { carteId: a.carteId, code: '000000' }))).toBeInstanceOf(Refus);
    expect(await transaction(drCabinet.utilisateurId, q => ouvrir(q, drCabinet, { carteId: a.carteId, code: codeRecu(a.tel) }))).toMatchObject({ erreur: { code: 'CODE_EXPIRE' } });
    const p = await transaction(dr1.utilisateurId, q => ouvrir(q, dr1, { carteId: a.carteId, code: codeRecu(a.tel) }));
    if (p instanceof Refus) throw p.erreur;
    expect(p.numero).toMatch(new RegExp(`^PEC${T.slice(0, 4)}\\d{8}$`));
    const x = await acte(dr1, p.id, { acteCode: 'C01', montant: 999_999 }); // le tarif conventionné prime
    expect(x).toMatchObject({ montant: 150_000, partCompagnie: 120_000, ticketModerateur: 30_000, statut: 'RESERVE' });
    await acte(dr1, p.id, { acteCode: 'S01', montant: 20_000 });
    expect(await solde(a.pa)).toMatchObject({ reserve: 136_000, consomme: 0, actes: 1 }); // une prestation = un acte décompté
    const t = await transaction(dr1.utilisateurId, q => cloturer(q, dr1, p.id));
    expect(t).toMatchObject({ partCompagnie: 136_000, ticketModerateur: 34_000 });
    expect(await solde(a.pa)).toMatchObject({ reserve: 0, consomme: 136_000, actes: 1 });
  });

  it('CA-SAN-09 et 15 : trois médecins ouvrent en parallèle ; un confrère poursuit une prise en charge, en son nom', async () => {
    const [a1, a2, a3] = [await assure('CAMARA'), await assure('KEITA'), await assure('TOURE')];
    const pecs = await Promise.all([[dr1, a1], [dr2, a2], [dr3, a3]].map(([d, a]) => ouvrirPec(d as Acteur, a as typeof a1)));
    expect(new Set(pecs.map(p => p.numero)).size).toBe(3);
    await acte(dr1, pecs[0]!.id, { acteCode: 'C01' });
    await acte(dr2, pecs[0]!.id, { acteCode: 'S01', montant: 10_000 }); // dr.bah absent : dr.diallo poursuit
    await transaction(dr2.utilisateurId, q => cloturer(q, dr2, pecs[0]!.id));
    const f = await ficheDetaillee(getPool(), pecs[0]!.id);
    expect(f.actes.map((x: { realise_par: string }) => x.realise_par)).toEqual(['dr.bah', 'dr.diallo']);
    expect(f).toMatchObject({ statut: 'CLOTUREE', ouverte_par: 'dr.bah' });
    // Une autre structure ne voit pas cette prise en charge
    await expect(acte(drCabinet, pecs[1]!.id, { acteCode: 'C01' })).rejects.toMatchObject({ code: 'NON_TROUVE' });
  });

  it('CA-SAN-17 et 32 : consultation de contrôle chez le même médecin ; même spécialité ailleurs : facturable et alerte', async () => {
    const a = await assure('DIABATE');
    const p1 = await ouvrirPec(dr1, a);
    await acte(dr1, p1.id, { acteCode: 'C01' });
    await transaction(dr1.utilisateurId, q => cloturer(q, dr1, p1.id));
    await getPool().query(`UPDATE acte SET realise_le = now() - interval '5 days' WHERE prise_en_charge_id = $1`, [p1.id]);
    const p2 = await ouvrirPec(dr1, a);
    expect(await acte(dr1, p2.id, { acteCode: 'C01' })).toMatchObject({ consultationControle: true, partCompagnie: 0, ticketModerateur: 0 });
    await transaction(dr1.utilisateurId, q => cloturer(q, dr1, p2.id));
    expect(await solde(a.pa)).toMatchObject({ consomme: 120_000, actes: 1 });
    // Même spécialité, autre structure, 5 jours après : facturable, décomptée, alerte au service médical
    const p3 = await ouvrirPec(drCabinet, a);
    expect(await acte(drCabinet, p3.id, { acteCode: 'C01' })).toMatchObject({ consultationControle: false, partCompagnie: 96_000 });
    expect(await solde(a.pa)).toMatchObject({ actes: 2 });
    const alerte = (await getPool().query(`SELECT type FROM alerte_conformite WHERE objet_id = $1`, [a.pa])).rows.map(x => x.type);
    expect(alerte).toEqual(['CONSULTATIONS_RAPPROCHEES']);
  });

  it('accord préalable : acte retenu, clôture impossible ; refus : compteurs libérés ; accord : couvert', async () => {
    const a = await assure('SOUMAORO');
    const p = await ouvrirPec(dr1, a);
    const irm = await acte(dr1, p.id, { acteCode: 'R10', montant: 600_000, accordPrealable: { motif: 'IRM lombaire' } });
    expect(irm).toMatchObject({ statut: 'EN_ATTENTE_ACCORD', accordPrealable: true });
    await expect(transaction(dr1.utilisateurId, q => cloturer(q, dr1, p.id))).rejects.toMatchObject({ code: 'ACCORD_EN_ATTENTE' });
    expect(await solde(a.pa)).toMatchObject({ reserve: 480_000 });
    await decider((await accordDe(p.id, 'ACTE')).id, 'REFUSE', 'Indication non établie');
    expect(await solde(a.pa)).toMatchObject({ reserve: 0 });
    await acte(dr1, p.id, { acteCode: 'R10', montant: 600_000 });
    await decider((await accordDe(p.id, 'ACTE')).id, 'ACCORDE');
    await transaction(dr1.utilisateurId, q => cloturer(q, dr1, p.id));
    expect((await ficheDetaillee(getPool(), p.id)).actes.map((x: { statut: string }) => x.statut)).toEqual(['REJETE', 'VALIDE']);
    expect(await solde(a.pa)).toMatchObject({ consomme: 480_000, reserve: 0 });
  });

  it('acte non couvert (carence) : refusé, motif affiché, assuré informé ; annulation : compteurs libérés', async () => {
    const a = await assure('BANGOURA');
    const p = await ouvrirPec(dr1, a);
    const x = await acte(dr1, p.id, { acteCode: 'M01', montant: 80_000 });
    expect(x).toBeInstanceOf(Refus);
    expect((x as Refus).erreur.message).toMatch(/^Garantie « Maternité » en carence/);
    expect(sms.dernier(a.tel)!.texte).toContain('prise en charge refusée');
    await acte(dr1, p.id, { acteCode: 'C01' });
    await transaction(dr1.utilisateurId, q => annuler(q, dr1, p.id, 'Patient reparti'));
    expect(await solde(a.pa)).toMatchObject({ reserve: 0, consomme: 0, actes: 0 });
  });
});

describe('Urgence, hospitalisation, accident (SAN-RG-090 à 092)', () => {
  it('CA-SAN-27 : urgence sans code, provisoire 72 h, médecin-conseil alerté ; non confirmée : actes non urgents rejetés', async () => {
    const a = await assure('KOUROUMA');
    await expect(transaction(dr1.utilisateurId, q => ouvrirUrgence(q, dr1, { carteId: a.carteId, motif: 'Inconscient', photoComparee: false }))).rejects.toMatchObject({ code: 'PHOTO_REQUISE' });
    const p = await transaction(dr1.utilisateurId, q => ouvrirUrgence(q, dr1, { carteId: a.carteId, motif: 'Assuré inconscient admis aux urgences', photoComparee: true }));
    const f = await ficheDetaillee(getPool(), p.id);
    expect(f).toMatchObject({ statut: 'PROVISOIRE', code_assure_verifie: false });
    expect(new Date(f.provisoire_jusqu_au).getTime() - new Date(f.ouverte_le).getTime()).toBe(72 * 3600_000);
    expect(await accordDe(p.id, 'URGENCE')).toBeDefined();
    expect(sms.dernier(a.tel)!.texte).toContain('urgence');
    await acte(dr1, p.id, { acteCode: 'C01', urgent: true });
    await acte(dr1, p.id, { acteCode: 'S01', montant: 50_000 });
    await expect(transaction(dr1.utilisateurId, q => cloturer(q, dr1, p.id))).rejects.toMatchObject({ code: 'STATUT_INVALIDE' });
    await getPool().query(`UPDATE prise_en_charge SET provisoire_jusqu_au = now() - interval '1 minute' WHERE id = $1`, [p.id]);
    expect(await transaction(null, q => expirerUrgences(q, Acteur.systeme()))).toMatchObject({ expirees: 1 });
    expect((await ficheDetaillee(getPool(), p.id)).actes.map((x: { statut: string }) => x.statut)).toEqual(['RESERVE', 'REJETE']);
    expect(await acte(dr1, p.id, { acteCode: 'S01', montant: 10_000 }).catch(e => e.code)).toBe('URGENCE_NON_CONFIRMEE');
    await transaction(dr1.utilisateurId, q => cloturer(q, dr1, p.id));
    expect(await solde(a.pa)).toMatchObject({ consomme: 120_000, reserve: 0 });
    // Une autre urgence, confirmée par l'assuré avec son code
    const p2 = await transaction(dr2.utilisateurId, q => ouvrirUrgence(q, dr2, { carteId: a.carteId, motif: 'Malaise', photoComparee: true }));
    await transaction(dr2.utilisateurId, q => demanderCode(q, dr2, a.carteId));
    await transaction(dr2.utilisateurId, q => confirmerUrgence(q, dr2, p2.id, codeRecu(a.tel)));
    expect(await ficheDetaillee(getPool(), p2.id)).toMatchObject({ statut: 'OUVERTE', code_assure_verifie: true });
    expect(await accordDe(p2.id, 'URGENCE')).toBeUndefined();
  });

  it('hospitalisation : devis réservé après accord, prolongation, écart au-delà du seuil soumis au médecin-conseil', async () => {
    const a = await assure('CISSE');
    await transaction(dr1.utilisateurId, q => demanderCode(q, dr1, a.carteId));
    const h = await transaction(dr1.utilisateurId, q => ouvrirHospitalisation(q, dr1, { carteId: a.carteId, code: codeRecu(a.tel), dateEntree: T, dureePrevueJours: 3, devis: 3_000_000, motif: 'Appendicectomie' }));
    if (h instanceof Refus) throw h.erreur;
    expect(h.partCompagnie).toBe(2_700_000);
    expect(await solde(a.pa, 'PERSONNE')).toMatchObject({ reserve: 2_700_000 });
    await decider(h.accordId, 'ACCORDE');
    const pr = await transaction(dr1.utilisateurId, q => demanderProlongation(q, dr1, h.id, { jours: 2, montant: 1_000_000, motif: 'Complication' }));
    await decider(pr.id, 'ACCORDE');
    const f = await ficheDetaillee(getPool(), h.id);
    expect(f.hospitalisation).toMatchObject({ duree_prevue_jours: 5 });
    // Facture de 4 600 000 pour 4 000 000 couverts : écart de 600 000 > 10 %
    expect(await transaction(dr1.utilisateurId, q => sortir(q, dr1, h.id, { dateSortie: T, montantFacture: 4_600_000 }))).toMatchObject({ ecart: 600_000, soumisMedecinConseil: true });
    await expect(transaction(dr1.utilisateurId, q => cloturer(q, dr1, h.id))).rejects.toMatchObject({ code: 'ACCORD_EN_ATTENTE' });
    await decider((await accordDe(h.id, 'ECART_DEVIS')).id, 'ACCORDE', 'Complication justifiée');
    const t = await transaction(dr1.utilisateurId, q => cloturer(q, dr1, h.id));
    expect(t).toMatchObject({ montant: 4_600_000, partCompagnie: 4_140_000 });
    expect(await solde(a.pa)).toMatchObject({ consomme: 4_140_000, reserve: 0, actes: 1 });
  });

  it('CA-SAN-31 : accident sans déclaration rattachée soumis au médecin-conseil ; requalifié, la carence s\'applique ; qualifications répétées : alerte', async () => {
    const a = await assure('SYLLA');
    const p = await ouvrirPec(dr1, a, { circonstances: 'Chute dans un escalier' });
    expect((await ficheDetaillee(getPool(), p.id)).accident_statut).toBe('A_EXAMINER');
    const x = await acte(dr1, p.id, { acteCode: 'M01', montant: 80_000 }); // carence levée provisoirement, acte retenu
    expect(x).toMatchObject({ statut: 'EN_ATTENTE_ACCORD' });
    await decider((await accordDe(p.id, 'ACCIDENT')).id, 'REFUSE', 'Pas d\'événement accidentel');
    const f = await ficheDetaillee(getPool(), p.id);
    expect(f).toMatchObject({ accident_statut: 'REQUALIFIE' });
    expect(f.actes[0]).toMatchObject({ statut: 'REJETE' });
    expect(f.actes[0].motif).toMatch(/^Accident non retenu : Garantie « Maternité » en carence/);
    expect(await solde(a.pa)).toMatchObject({ reserve: 0 });
    // Confirmé par le médecin-conseil : l'acte est couvert
    const p2 = await ouvrirPec(dr1, a, { circonstances: 'Accident de moto' });
    await acte(dr1, p2.id, { acteCode: 'S01', montant: 40_000 });
    await decider((await accordDe(p2.id, 'ACCIDENT')).id, 'ACCORDE', 'Accident avéré');
    await transaction(dr1.utilisateurId, q => cloturer(q, dr1, p2.id));
    // Troisième qualification en 30 jours : alerte de fraude
    await ouvrirPec(dr2, a, { circonstances: 'Nouvelle chute' });
    expect((await getPool().query(`SELECT gravite FROM alerte_conformite WHERE type = 'ACCIDENTS_REPETES' AND objet_id = $1`, [a.pa])).rows[0]).toMatchObject({ gravite: 'FORTE' });
  });
});
