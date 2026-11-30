/** Lot 3, sous-lot 3.8 – Téléconsultation : CA-SAN-21, 22, 25, 30 ; SAN-RG-070 à 077. */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { getPool, transaction } from '../src/db/pool.js';
import { aujourdhui } from '../src/noyau/dates.js';
import { Acteur } from '../src/noyau/acteur.js';
import { Refus } from '../src/modules/auth/service.js';
import { formuleEnVigueur, proposerCatalogue } from '../src/modules/catalogue/service.js';
import { enregistrerActe } from '../src/modules/sante/nomenclatures.js';
import { habiliterTeleconsultation } from '../src/modules/sante/prestataires.js';
import { soldes } from '../src/modules/sante/droits.js';
import { demanderCode } from '../src/modules/sante/prisesEnCharge.js';
import {
  annulerRdv, cloturerTeleconsultation, creneauxDisponibles, demarrer, envoyerRappelsRdv, lancerAppel, publierCreneaux, reserverRdv, terminerAppel,
} from '../src/modules/sante/teleconsultation.js';
import { brancherFournisseurAppel, SimulateurAppel } from '../src/moteurs/appels.js';
import { emettrePolice, preparer, telephone, valider, type Contexte } from './contexte-production.js';
import { professionnelAgree, reseau, structureAgreee, type Reseau } from './contexte-sante.js';
import { fermer, ouvrir as ouvrirBase, sms } from './outils.js';

let c: Contexte, r: Reseau, formuleId: string, drTele: Acteur, drNon: Acteur;
const T = aujourdhui();
const appels = new SimulateurAppel();
const demain = (h: number, m = 0) => { const d = new Date(Date.now() + 86_400_000); d.setUTCHours(h, m, 0, 0); return d.toISOString(); };

async function assure(nom: string) {
  const p = await emettrePolice({ ...c, formuleId }, nom);
  const k = (await getPool().query(`SELECT c.id, c.police_assure_id FROM carte_assure c JOIN police_assure pa ON pa.id = c.police_assure_id WHERE pa.police_id = $1 AND c.statut = 'ACTIVE'`, [p.policeId])).rows[0];
  return { ...p, carteId: k.id as string, pa: k.police_assure_id as string, tel: await telephone(p.souscripteur) };
}
const codeRecu = (tel: string) => sms.dernier(tel)!.texte.match(/code (\d{6})/)![1]!;
const creneaux = async () => (await creneauxDisponibles(getPool())) as { id: string; medecin: string; debut: string }[];
async function reserver(a: Awaited<ReturnType<typeof assure>>, creneauId: string) {
  const x = await transaction(null, q => reserverRdv(q, new Acteur(null), { creneauId, carteId: a.carteId, motif: 'Toux persistante', clientTiersId: a.souscripteur }));
  if (x instanceof Refus) throw x.erreur;
  return x;
}
async function commencer(rdvId: string, a: { carteId: string; tel: string }) {
  await transaction(drTele.utilisateurId, q => demanderCode(q, drTele, a.carteId));
  const p = await transaction(drTele.utilisateurId, q => demarrer(q, drTele, rdvId, { code: codeRecu(a.tel), photoComparee: true, consentement: true }));
  if (p instanceof Refus) throw p.erreur;
  return p;
}
async function clore(rdvId: string, a: { carteId: string; tel: string }) {
  await transaction(drTele.utilisateurId, q => demanderCode(q, drTele, a.carteId));
  const x = await transaction(drTele.utilisateurId, q => cloturerTeleconsultation(q, drTele, rdvId, { code: codeRecu(a.tel) }));
  if (x instanceof Refus) throw x.erreur;
  return x;
}

beforeAll(async () => {
  await ouvrirBase();
  brancherFournisseurAppel(appels);
  c = await preparer();
  r = await reseau(c);
  await transaction(r.gest.utilisateurId, q => enregistrerActe(q, r.gest, { code: 'T01', libelle: 'Téléconsultation de médecine générale', famille: 'TELECONSULTATION' }));
  const comite = new Acteur((await getPool().query(`SELECT id FROM utilisateur WHERE identifiant = 'comite'`)).rows[0].id);
  const modele = async (code: string) => (await getPool().query(`SELECT id FROM modele_document WHERE code = $1`, [code])).rows[0].id;
  const d = await transaction(c.gest.utilisateurId, async q => proposerCatalogue(q, c.gest, { type: 'CREER_PRODUIT', dateEffet: T, produit: {
    code: '25', libelle: 'Santé connectée', brancheBcrg: 'MALADIE', typeCouverture: 'FAMILLE', typeContrat: 'INDIVIDUEL', ageMin: 18, ageMax: 65,
    modeleCgId: await modele('CONDITIONS_GENERALES'), modeleCpId: await modele('BULLETIN_ADHESION'), taxes: [],
    formules: [{ code: 'TEL', libelle: 'Connectée', composition: { conjointsMax: 1, enfantsMax: 4, personnesMax: 6 }, accessoires: 10_000, ticketModerateur: 0.2, plafondAnnuelPersonne: 5_000_000,
      garanties: [{ code: 'SOINS', libelle: 'Frais de soins', type: 'FRAIS_SOINS', tauxPriseEnCharge: 0.8, carenceJours: 0, beneficiaires: 'VICTIME', modeCalcul: 'COUT_REEL' },
        { code: 'TELE', libelle: 'Téléconsultation', type: 'TELECONSULTATION', tauxPriseEnCharge: 0.8, carenceJours: 0, beneficiaires: 'VICTIME', modeCalcul: 'COUT_REEL', nombreActes: 6 }],
      tarifs: [{ qualite: 'ASSURE_PRINCIPAL', ageMin: 18, ageMax: 65, primeNette: 500_000 }] }] } }, 'Produit de test'));
  await valider(comite, d.id);
  formuleId = (await formuleEnVigueur(getPool(), d.objet_id, 'TEL', T)).id;
  const cabinet = await structureAgreee(r, 'CABINET TELESANTE', 'CABINET_MEDICAL', [['T01', 50_000]]);
  drTele = await professionnelAgree(r, cabinet, 'MEDECIN', 'dr.tele', 'Médecine générale');
  drNon = await professionnelAgree(r, cabinet, 'MEDECIN', 'dr.cabinet', 'Médecine générale');
  const pro = (await getPool().query('SELECT professionnel_id FROM exercice_professionnel WHERE utilisateur_id = $1', [drTele.utilisateurId])).rows[0].professionnel_id;
  await transaction(r.gest.utilisateurId, q => habiliterTeleconsultation(q, r.gest, pro, true));
  await transaction(drTele.utilisateurId, q => publierCreneaux(q, drTele, { debut: demain(9), fin: demain(11), dureeMinutes: 20 }));
}, 180_000);
afterAll(fermer);

describe('Agenda et réservation (SAN-RG-071, 072)', () => {
  it('CA-SAN-22 : médecin non habilité absent de l\'agenda ; CA-SAN-21 : police suspendue, réservation refusée, motif affiché', async () => {
    await expect(transaction(drNon.utilisateurId, q => publierCreneaux(q, drNon, { debut: demain(14), fin: demain(15), dureeMinutes: 20 }))).rejects.toMatchObject({ code: 'NON_HABILITE' });
    const pro = (await getPool().query('SELECT professionnel_id, prestataire_id FROM exercice_professionnel WHERE utilisateur_id = $1', [drNon.utilisateurId])).rows[0];
    await getPool().query(`INSERT INTO creneau (professionnel_id, prestataire_id, debut, duree_minutes, disponible) VALUES ($1,$2,$3,20,true)`, [pro.professionnel_id, pro.prestataire_id, demain(16)]);
    const l = await creneaux();
    expect(l).toHaveLength(6);
    expect(new Set(l.map(x => x.medecin))).toEqual(new Set(['Docteur DRTELE']));
    const a = await assure('SUSPENDU');
    await getPool().query(`UPDATE police SET statut = 'SUSPENDUE' WHERE id = $1`, [a.policeId]);
    const x = await transaction(null, q => reserverRdv(q, new Acteur(null), { creneauId: l[0]!.id, carteId: a.carteId, clientTiersId: a.souscripteur }));
    expect(x).toBeInstanceOf(Refus);
    expect((x as Refus).erreur.message).toBe('Réservation refusée : Police suspendue pour non-paiement');
  });

  it('réservation : numéro, avertissement, ticket modérateur vers la structure ; annulation libre jusqu\'à 2 h avant, ticket à rembourser ; rappel la veille', async () => {
    const a = await assure('KABA');
    const [c1] = await creneaux();
    const rdv = await reserver(a, c1!.id);
    expect(rdv).toMatchObject({ ticketModerateur: 10_000, referencePaiement: `TM-${rdv.numero}` });
    expect(rdv.numero).toMatch(/^RDV\d{12}$/);
    const texte = sms.dernier(a.tel)!.texte;
    expect(texte).toContain(rdv.numero);
    expect(texte).toContain('pas un service d\'urgence');
    expect(texte).toContain(`TM-${rdv.numero}`);
    expect((await creneaux()).map(x => x.id)).not.toContain(c1!.id);
    expect(await transaction(null, q => envoyerRappelsRdv(q))).toMatchObject({ rappels: 1 });
    await transaction(null, q => annulerRdv(q, new Acteur(null), rdv.id, { motif: 'Empêchement', clientTiersId: a.souscripteur }));
    expect((await getPool().query('SELECT statut, remboursement_tm FROM rendez_vous WHERE id = $1', [rdv.id])).rows[0]).toEqual({ statut: 'ANNULE', remboursement_tm: 'A_REMBOURSER' });
    expect((await creneaux()).map(x => x.id)).toContain(c1!.id);
    // Moins de 2 heures avant : annulation refusée à l'assuré
    const rdv2 = await reserver(a, c1!.id);
    await getPool().query(`UPDATE creneau SET debut = now() + interval '1 hour' WHERE id = $1`, [c1!.id]);
    await expect(transaction(null, q => annulerRdv(q, new Acteur(null), rdv2.id, { motif: 'Trop tard', clientTiersId: a.souscripteur }))).rejects.toMatchObject({ code: 'ANNULATION_TARDIVE' });
  });
});

describe('Consultation (SAN-RG-073 à 076)', () => {
  it('CA-SAN-25 : WhatsApp indisponible, bascule sur appel téléphonique tracée ; confirmée par l\'assuré, facturée à la structure', async () => {
    const a = await assure('TRAORE');
    const rdv = await reserver(a, (await creneaux())[0]!.id);
    await expect(transaction(drTele.utilisateurId, q => lancerAppel(q, drTele, rdv.id))).rejects.toMatchObject({ code: 'NON_DEMARRE' });
    const p = await commencer(rdv.id, a);
    expect(p.acte).toMatchObject({ montant: 50_000, partCompagnie: 40_000 });
    appels.indisponibles.add('WHATSAPP_VIDEO');
    const appel = await transaction(drTele.utilisateurId, q => lancerAppel(q, drTele, rdv.id));
    appels.indisponibles.clear();
    expect(appel).toMatchObject({ canal: 'TELEPHONE', bascule: 'Bascule sur appel téléphonique : WhatsApp indisponible' });
    expect(appels.appels.at(-1)).toMatchObject({ canal: 'TELEPHONE', numero: a.tel });
    await transaction(drTele.utilisateurId, q => terminerAppel(q, drTele, rdv.id));
    const journal = (await getPool().query('SELECT canal, motif_bascule, duree_secondes FROM appel_teleconsultation WHERE rendez_vous_id = $1', [rdv.id])).rows[0];
    expect(journal).toMatchObject({ canal: 'TELEPHONE' });
    expect(journal.duree_secondes).toBeGreaterThanOrEqual(1);
    const f = await clore(rdv.id, a);
    expect(f).toMatchObject({ facturee: true, facture: { statut: 'CONFORME', montantCompagnie: 40_000 } });
    expect((await getPool().query('SELECT statut, confirme_par_assure_le IS NOT NULL AS confirme FROM rendez_vous WHERE id = $1', [rdv.id])).rows[0]).toEqual({ statut: 'REALISE', confirme: true });
    expect((await soldes(getPool(), a.pa)).soldes.find(s => s.garantie === 'Téléconsultation')).toMatchObject({ consomme: 40_000, actes: 1 });
  });

  it('CA-SAN-30 : clôturée sans journal d\'appel : facture non générée, alerte au service médical, compteurs libérés', async () => {
    const a = await assure('BAH');
    const rdv = await reserver(a, (await creneaux())[0]!.id);
    await commencer(rdv.id, a);
    const f = await clore(rdv.id, a);
    expect(f).toMatchObject({ facturee: false, motif: 'Téléconsultation sans journal d\'appel : non facturable' });
    expect((await getPool().query(`SELECT count(*)::int AS n FROM facture_prestation f JOIN rendez_vous r ON r.prise_en_charge_id = f.prise_en_charge_id WHERE r.id = $1`, [rdv.id])).rows[0].n).toBe(0);
    expect((await getPool().query(`SELECT type FROM alerte_conformite WHERE objet_id = $1`, [rdv.id])).rows).toEqual([{ type: 'TELECONSULTATION_NON_FACTURABLE' }]);
    expect((await soldes(getPool(), a.pa)).soldes.find(s => s.garantie === 'Téléconsultation')).toMatchObject({ consomme: 0, reserve: 0, actes: 0 });
  });
});
