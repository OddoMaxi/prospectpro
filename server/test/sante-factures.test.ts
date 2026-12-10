/** Lot 3, sous-lot 3.6 – Factures et paiement des prestataires : CA-SAN-06, 07, 10, 19 ; SAN-RG-040 à 046. */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { getPool, transaction } from '../src/db/pool.js';
import { aujourdhui } from '../src/noyau/dates.js';
import { Acteur } from '../src/noyau/acteur.js';
import { Refus } from '../src/modules/auth/service.js';
import { formuleEnVigueur, proposerCatalogue } from '../src/modules/catalogue/service.js';
import { enregistrerActe } from '../src/modules/sante/nomenclatures.js';
import { soldes } from '../src/modules/sante/droits.js';
import { ajouterActe, cloturer, demanderCode, ouvrir } from '../src/modules/sante/prisesEnCharge.js';
import {
  contesterLigne, deciderContestation, echeancesProches, etablirFacturesMensuelles, examinerLigne, ficheFacture, lignesAExaminer, ordonnerPaiementFacture, prestationsAProvisionner, soumettreFacture,
} from '../src/modules/sante/factures.js';
import { executerOrdre } from '../src/modules/finances/paiements.js';
import { normaliserNumero } from '../src/modules/comptabilite/plan.js';
import { emettrePolice, preparer, telephone, valider, type Contexte } from './contexte-production.js';
import { professionnelAgree, reseau, structureAgreee, type Reseau } from './contexte-sante.js';
import { fermer, ouvrir as ouvrirBase, sms } from './outils.js';

let c: Contexte, r: Reseau, formuleId: string;
let centre: { id: string; admin: Acteur }, dr1: Acteur, dr2: Acteur, dr3: Acteur;
const T = aujourdhui(), MOIS = T.slice(0, 7);

async function assure(nom: string) {
  const p = await emettrePolice({ ...c, formuleId }, nom);
  const k = (await getPool().query(`SELECT c.id, c.police_assure_id FROM carte_assure c JOIN police_assure pa ON pa.id = c.police_assure_id WHERE pa.police_id = $1 AND c.statut = 'ACTIVE'`, [p.policeId])).rows[0];
  return { ...p, carteId: k.id as string, pa: k.police_assure_id as string, tel: await telephone(p.souscripteur) };
}
/** Prestation complète (consultation au tarif conventionné de 200 000, part Compagnie 160 000) ; ouverture antidatée au besoin. */
async function prestation(pro: Acteur, a: Awaited<ReturnType<typeof assure>>, joursAvant = 0, acte = 'C01') {
  await transaction(pro.utilisateurId, q => demanderCode(q, pro, a.carteId));
  const p = await transaction(pro.utilisateurId, q => ouvrir(q, pro, { carteId: a.carteId, code: sms.dernier(a.tel)!.texte.match(/code (\d{6})/)![1]! }));
  if (p instanceof Refus) throw p.erreur;
  await transaction(pro.utilisateurId, q => ajouterActe(q, pro, p.id, { acteCode: acte }));
  if (joursAvant) await getPool().query(`UPDATE prise_en_charge SET ouverte_le = now() - make_interval(days => $2) WHERE id = $1`, [p.id, joursAvant]);
  return transaction(pro.utilisateurId, q => cloturer(q, pro, p.id));
}
const consomme = async (pa: string) => (await soldes(getPool(), pa)).soldes.find(s => s.niveau === 'PERSONNE')!.consomme;

beforeAll(async () => {
  await ouvrirBase();
  c = await preparer();
  r = await reseau(c);
  for (const [code, libelle, famille] of [['C01', 'Consultation', 'CONSULTATION'], ['C02', 'Consultation de spécialiste', 'CONSULTATION']]) {
    await transaction(r.gest.utilisateurId, q => enregistrerActe(q, r.gest, { code: code!, libelle: libelle!, famille: famille! }));
  }
  const comite = new Acteur((await getPool().query(`SELECT id FROM utilisateur WHERE identifiant = 'comite'`)).rows[0].id);
  const modele = async (code: string) => (await getPool().query(`SELECT id FROM modele_document WHERE code = $1`, [code])).rows[0].id;
  const d = await transaction(c.gest.utilisateurId, async q => proposerCatalogue(q, c.gest, { type: 'CREER_PRODUIT', dateEffet: T, produit: {
    code: '23', libelle: 'Santé facturation', brancheBcrg: 'MALADIE', typeCouverture: 'FAMILLE', typeContrat: 'INDIVIDUEL', ageMin: 18, ageMax: 65,
    modeleCgId: await modele('CONDITIONS_GENERALES'), modeleCpId: await modele('BULLETIN_ADHESION'), taxes: [],
    formules: [{ code: 'FAC', libelle: 'Facturation', composition: { conjointsMax: 1, enfantsMax: 4, personnesMax: 6 }, accessoires: 10_000, ticketModerateur: 0.2, plafondAnnuelPersonne: 5_000_000,
      garanties: [{ code: 'SOINS', libelle: 'Frais de soins', type: 'FRAIS_SOINS', tauxPriseEnCharge: 0.8, carenceJours: 0, beneficiaires: 'VICTIME', modeCalcul: 'COUT_REEL' }],
      tarifs: [{ qualite: 'ASSURE_PRINCIPAL', ageMin: 18, ageMax: 65, primeNette: 500_000 }] }] } }, 'Produit de test'));
  await valider(comite, d.id);
  formuleId = (await formuleEnVigueur(getPool(), d.objet_id, 'FAC', T)).id;
  centre = await structureAgreee(r, 'CENTRE MEDICAL ESPOIR', 'CABINET_MEDICAL', [['C01', 200_000], ['C02', 300_000]]);
  dr1 = await professionnelAgree(r, centre, 'MEDECIN', 'dr.barry', 'Médecine générale');
  dr2 = await professionnelAgree(r, centre, 'MEDECIN', 'dr.cisse', 'Pédiatrie');
  dr3 = await professionnelAgree(r, centre, 'MEDECIN', 'dr.dore', 'Cardiologie');
}, 180_000);
afterAll(fermer);

describe('Facture de prestation (SAN-RG-040, 046)', () => {
  it('générée à la clôture et contrôlée ; CA-SAN-19 : 50 jours après l\'acte, rejetée et compteurs rendus ; doublon probable à examiner', async () => {
    const a = await assure('KABA');
    const ok = await prestation(dr1, a);
    expect(ok.facture).toMatchObject({ statut: 'CONFORME', montantCompagnie: 160_000 });
    const tard = await prestation(dr3, a, 50, 'C02'); // autre spécialité : pas une consultation de contrôle
    expect(tard.facture).toMatchObject({ statut: 'REJETEE', motif: 'Délai de facturation dépassé (45 jours après l\'acte)' });
    expect(await consomme(a.pa)).toBe(160_000);
    // Mêmes actes, même assuré, même jour, même structure : doublon probable (un autre médecin)
    const doublon = await prestation(dr2, a);
    expect(doublon.facture).toMatchObject({ statut: 'A_EXAMINER' });
    expect((await lignesAExaminer(getPool())).map(x => x.id)).toContain(doublon.facture!.id);
    await transaction(r.gest.utilisateurId, q => examinerLigne(q, r.gest, doublon.facture!.id, { decision: 'REJETEE', motif: 'Prestation facturée deux fois' }));
    expect(await consomme(a.pa)).toBe(160_000);
  });
});

describe('Facture mensuelle et paiement (SAN-RG-041 à 045)', () => {
  it('CA-SAN-06, 07, 10, CA-FIN-32 : une facture unique par structure, détaillée par médecin ; contestation ; soumission, validation (EVT-08), alerte J-5, paiement (EVT-09)', async () => {
    const [a1, a2, a3] = [await assure('CONDE'), await assure('LAMAH'), await assure('MARA')];
    await prestation(dr1, a1);
    await prestation(dr2, a2, 0, 'C02');
    await prestation(dr3, a3);
    // Provision avant facturation : toutes les prestations conformes ou à examiner (SAN-RG-045)
    const avant = (await prestationsAProvisionner(getPool(), T)).find(x => x.prestataire_id === centre.id)!;
    const f = await transaction(null, q => etablirFacturesMensuelles(q, Acteur.systeme(), MOIS));
    expect(f).toHaveLength(1);
    expect(await transaction(null, q => etablirFacturesMensuelles(q, Acteur.systeme(), MOIS))).toHaveLength(0);
    const fm = await ficheFacture(getPool(), f[0]!.id);
    // KABA (160 000) + CONDE (160 000) + LAMAH (240 000) + MARA (160 000) ; le rejeté et le doublon n'y sont pas
    expect(Number(fm.montant)).toBe(720_000);
    expect(Number(avant.montant)).toBe(720_000);
    expect(fm.numero).toMatch(new RegExp(`^FM${MOIS.replace('-', '')}\\d{6}$`));
    expect(fm.parProfessionnel.map(x => [x.professionnel, x.nombre, x.montant]).sort()).toEqual([['Docteur DRBARRY', 2, 320_000], ['Docteur DRCISSE', 1, 240_000], ['Docteur DRDORE', 1, 160_000]]);
    // Contestation d'une ligne : la facture attend ; acceptée, la ligne sort et repasse à examiner
    const ligne = fm.lignes.find(l => l.assure === 'Test MARA')!;
    await transaction(centre.admin.utilisateurId, q => contesterLigne(q, centre.admin, fm.id, ligne.id, 'Patient vu pour un certificat, non facturable'));
    await expect(transaction(centre.admin.utilisateurId, q => soumettreFacture(q, centre.admin, fm.id))).rejects.toMatchObject({ code: 'STATUT_INVALIDE' });
    const contestation = (await ficheFacture(getPool(), fm.id)).contestations[0]!;
    await transaction(r.gest.utilisateurId, q => deciderContestation(q, r.gest, contestation.id, { decision: 'ACCEPTEE', motif: 'Ligne retirée pour correction' }));
    expect(await ficheFacture(getPool(), fm.id)).toMatchObject({ statut: 'GENEREE', montant: 560_000 });
    // Soumission : échéance à 30 jours, validation gestionnaire santé puis DAF, dette envers le prestataire
    const s = await transaction(centre.admin.utilisateurId, q => soumettreFacture(q, centre.admin, fm.id));
    expect(s.echeance > T).toBe(true);
    expect(await echeancesProches(getPool())).toHaveLength(0);
    // CA-FIN-32 : facture soumise non validée (560 000) comptée une seule fois, avec la ligne contestée revenue à examiner
    expect(Number((await prestationsAProvisionner(getPool(), T)).find(x => x.prestataire_id === centre.id)!.montant)).toBe(720_000);
    await valider(r.gest, s.demandeValidation);
    await valider(r.daf, s.demandeValidation);
    const v = (await getPool().query(`SELECT statut, ecriture_id FROM facture_mensuelle WHERE id = $1`, [fm.id])).rows[0];
    expect(v.statut).toBe('VALIDEE');
    const lignesEcriture = (await getPool().query(`SELECT c.numero, l.debit::bigint AS debit, l.credit::bigint AS credit FROM ligne_ecriture l JOIN compte c ON c.id = l.compte_id WHERE l.ecriture_id = $1 ORDER BY c.numero`, [v.ecriture_id])).rows;
    expect(lignesEcriture).toEqual([{ numero: normaliserNumero('4681'), debit: 0, credit: 560_000 }, { numero: normaliserNumero('60211'), debit: 560_000, credit: 0 }]);
    // Validée, elle sort de la provision ; la ligne contestée, à examiner hors facture, y reste
    expect((await prestationsAProvisionner(getPool(), T)).find(x => x.prestataire_id === centre.id)).toMatchObject({ montant: 160_000, nombre: 1 });
    // CA-SAN-07 : J-5 avant l'échéance, alerte à la Trésorerie
    await getPool().query(`UPDATE facture_mensuelle SET echeance_paiement = current_date + 5 WHERE id = $1`, [fm.id]);
    expect((await echeancesProches(getPool())).map(x => x.numero)).toEqual([fm.numero]);
    // Paiement sur le compte de la structure : ordonnancé, validé par la DAF, exécuté par la Trésorerie
    const o = await transaction(r.gest.utilisateurId, q => ordonnerPaiementFacture(q, r.gest, fm.id));
    await valider(r.daf, o.demandeValidation);
    // Coordonnées de la structure hors de leur carence anti-fraude (REF-RG-005)
    await getPool().query(`UPDATE coordonnee_paiement SET carence_jusqu_au = NULL WHERE tiers_id = (SELECT tiers_id FROM prestataire WHERE id = $1)`, [centre.id]);
    await transaction(c.tresorier.utilisateurId, q => executerOrdre(q, c.tresorier, o.ordreId, { banque: 'OM' }));
    expect((await getPool().query(`SELECT statut FROM facture_mensuelle WHERE id = $1`, [fm.id])).rows[0].statut).toBe('PAYEE');
    const solde = (await getPool().query(`SELECT sum(l.credit - l.debit)::bigint AS s, count(l.lettrage_id)::int AS lettrees FROM ligne_ecriture l JOIN compte_auxiliaire a ON a.id = l.compte_auxiliaire_id
      JOIN tiers_role tr ON tr.compte_auxiliaire_id = a.id JOIN prestataire p ON p.tiers_id = tr.tiers_id WHERE p.id = $1`, [centre.id])).rows[0];
    expect(solde).toEqual({ s: 0, lettrees: 2 });
    expect(await echeancesProches(getPool())).toHaveLength(0);
  });
});
