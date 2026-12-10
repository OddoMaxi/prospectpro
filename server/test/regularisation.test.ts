/** Lot 4, sous-lot 4.3 – Régularisations et vie du contrat collectif : CA-PROD-09, 10, 14, 21 ; PROD-RG-031, 033, 038, 039. */
import { randomBytes } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { getPool, transaction } from '../src/db/pool.js';
import { ajouterJours, aujourdhui } from '../src/noyau/dates.js';
import { Acteur } from '../src/noyau/acteur.js';
import { GardienLocal, MoteurChiffrement } from '../src/moteurs/chiffrement.js';
import { normaliserNumero } from '../src/modules/comptabilite/plan.js';
import { proposerCoordonnee } from '../src/modules/referentiels/coordonnees.js';
import { verifierCarte } from '../src/modules/sante/cartes.js';
import { traiterImpayes } from '../src/modules/production/nonPaiement.js';
import { anomalies } from '../src/modules/finances/cloture.js';
import { appelsRenouvellement, emettreAppelPrime, recevoirPaiementAppel } from '../src/modules/production/collectif.js';
import { declarerEntree, declarerSortie } from '../src/modules/production/effectif.js';
import { abandonnerProposition, etablirRegularisation, exclureAdherent } from '../src/modules/production/regularisation.js';
import { executerOrdre } from '../src/modules/finances/paiements.js';
import { preparer, valider, type Contexte } from './contexte-production.js';
import { contratCollectif, listeDistincte, produitCollectif, type ProduitCollectif } from './contexte-collectif.js';
import { fermer, ouvrir, utilisateur } from './outils.js';

let c: Contexte, gest: Acteur, comptable: Acteur, p: ProduitCollectif;
const T = aujourdhui(), MOIS = T.slice(0, 7), sys = new Acteur(null);
const moisSuivant = () => { const d = new Date(`${MOIS}-01T00:00:00Z`); d.setUTCMonth(d.getUTCMonth() + 1); return d.toISOString().slice(0, 7); };
const soldeClient = async (souscripteur: string) => Number((await getPool().query(`SELECT COALESCE(sum(l.debit - l.credit), 0)::bigint AS s FROM ligne_ecriture l
  JOIN tiers_role r ON r.compte_auxiliaire_id = l.compte_auxiliaire_id WHERE r.tiers_id = $1 AND r.role = 'SOUSCRIPTEUR'`, [souscripteur])).rows[0].s);
const finPeriode = (policeId: string, fin: string) => getPool().query(`UPDATE police_periode SET date_fin = $2 WHERE police_id = $1`, [policeId, fin]);
async function entrer(k: { policeId: string; representant: string }, nom: string, tel: string) {
  return transaction(null, q => declarerEntree(q, sys, { tiersId: k.representant }, k.policeId, { identite: { nom, prenoms: 'Test', dateNaissance: '1990-01-01', telephone: tel }, college: 'EMP', natureLien: 'Salariés', dateEffet: T }));
}
async function coordonnees(tiersId: string) {
  const ch = new MoteurChiffrement(new GardienLocal(randomBytes(32)));
  const k = await transaction(c.admin.utilisateurId, q => proposerCoordonnee(q, c.admin, ch, { tiersId, type: 'BANQUE', etablissement: 'Ecobank', numero: `GN00${randomBytes(6).toString('hex')}`, intitule: 'Compte de l\'entreprise' }));
  await valider(comptable, k.demandeValidation);
  await getPool().query(`UPDATE coordonnee_paiement SET carence_jusqu_au = NULL WHERE tiers_id = $1`, [tiersId]);
}

beforeAll(async () => {
  await ouvrir();
  c = await preparer();
  gest = await utilisateur(c.admin, 'gest.collectif', [{ code: 'GEST_PRODUCTION' }], c.dg);
  comptable = await utilisateur(c.admin, 'comptable', [{ code: 'COMPTABLE' }], c.dg);
  p = await produitCollectif(c);
}, 120_000);
afterAll(fermer);

describe('Régularisation mensuelle (PROD-RG-033)', () => {
  it('CA-PROD-09 et 10 : entrée 291 jours avant l\'échéance : 2 910 000 ; sortie 92 jours avant : carte bloquée, ristourne de 920 000', async () => {
    const L = listeDistincte('+2246226001');
    const k = await contratCollectif(c, gest, p, L.liste);
    await getPool().query(`UPDATE college SET tarif_adulte = 3650000 WHERE police_id = $1 AND code = 'EMP'`, [k.policeId]);
    await finPeriode(k.policeId, ajouterJours(T, 290));
    const e = await entrer(k, 'MAGASSOUBA', '+224622600199');
    const avant = await soldeClient(k.souscripteur);
    const r = await transaction(null, q => etablirRegularisation(q, sys, k.policeId, MOIS));
    // Prime de 2 910 000 et taxe de 5 % sur primes : appel à terme légal de 3 055 500
    expect(r).toMatchObject({ statut: 'A_PAYER', total: 3_055_500 });
    expect((await getPool().query('SELECT prime_entrees, ristourne_sorties FROM regularisation WHERE id = $1', [r!.regularisationId])).rows[0]).toEqual({ prime_entrees: 2_910_000, ristourne_sorties: 0 });
    expect((await getPool().query(`SELECT statut, type FROM quittance WHERE numero = $1`, [r!.quittance])).rows[0]).toEqual({ statut: 'A_TERME_LEGAL', type: 'REGULARISATION' });
    expect(await soldeClient(k.souscripteur) - avant).toBe(3_055_500);
    expect(await transaction(null, q => etablirRegularisation(q, sys, k.policeId, MOIS))).toBeNull();
    // Sortie du même adhérent, 92 jours avant l'échéance : carte bloquée à sa date, ristourne au mois suivant
    await finPeriode(k.policeId, ajouterJours(T, 92));
    await transaction(null, q => declarerSortie(q, sys, { tiersId: k.representant }, e.adhesionId, { dateEffet: T, motif: 'Fin de contrat de travail' }));
    const carte = (await getPool().query(`SELECT c.numero FROM carte_assure c JOIN police_assure pa ON pa.id = c.police_assure_id WHERE pa.adhesion_id = $1`, [e.adhesionId])).rows[0].numero;
    expect((await verifierCarte(getPool(), { numero: carte })).valide).toBe(false);
    const s = await transaction(null, q => etablirRegularisation(q, sys, k.policeId, moisSuivant()));
    expect(s).toMatchObject({ statut: 'A_REMBOURSER', total: -966_000 });
    expect((await getPool().query('SELECT ristourne_sorties FROM regularisation WHERE id = $1', [s!.regularisationId])).rows[0].ristourne_sorties).toBe(920_000);
  });

  it('CA-PROD-14 et 21 : régularisation impayée : quittance à terme légal hors anomalies de clôture, relance, mise en demeure, cartes actives ; virement : réglée, mise en demeure levée', async () => {
    const L = listeDistincte('+2246226002');
    const k = await contratCollectif(c, gest, p, L.liste);
    await entrer(k, 'ONIVOGUI', '+224622600299');
    const r = await transaction(null, q => etablirRegularisation(q, sys, k.policeId, MOIS));
    const echeance = (await getPool().query('SELECT echeance::text AS e FROM appel_prime WHERE id = $1', [r!.appelId])).rows[0].e as string;
    expect(echeance).toBe(ajouterJours(T, 15));
    expect((await anomalies(getPool(), T)).join(' ')).not.toContain(r!.quittance!);
    await transaction(null, q => traiterImpayes(q, sys, echeance));
    expect((await getPool().query(`SELECT count(*)::int AS n FROM notification n JOIN modele_notification m ON m.id = n.modele_notification_id JOIN quittance qt ON qt.id = n.objet_id
      WHERE m.code = 'RELANCE_PRIME' AND qt.numero = $1`, [r!.quittance])).rows[0].n).toBe(1);
    await transaction(null, q => traiterImpayes(q, sys, ajouterJours(echeance, 10)));
    expect((await getPool().query(`SELECT count(*)::int AS n FROM mise_en_demeure m JOIN quittance qt ON qt.id = m.quittance_id WHERE qt.numero = $1`, [r!.quittance])).rows[0].n).toBe(1);
    expect((await getPool().query('SELECT statut FROM police WHERE id = $1', [k.policeId])).rows[0].statut).toBe('ACTIVE');
    const x = await transaction(c.tresorier.utilisateurId, q => recevoirPaiementAppel(q, c.tresorier, r!.appelId!, { montant: r!.total, moyen: 'BANQUE', banque: 'OM', reference: `REG-${Date.now()}` }));
    expect(x).toMatchObject({ complet: true });
    expect((await getPool().query(`SELECT statut FROM quittance WHERE numero = $1`, [r!.quittance])).rows[0].statut).toBe('SOLDEE');
    expect((await getPool().query(`SELECT m.statut FROM mise_en_demeure m JOIN quittance qt ON qt.id = m.quittance_id WHERE qt.numero = $1`, [r!.quittance])).rows[0].statut).toBe('ANNULEE');
    expect((await getPool().query('SELECT statut FROM regularisation WHERE id = $1', [r!.regularisationId])).rows[0].statut).toBe('PAYEE');
  });
});

describe('Vie du contrat collectif (PROD-RG-031, 038, 039)', () => {
  it('CA-PROD-16 : exclusion pour non-paiement de la part : mise en demeure au plus tôt J+10, exclusion à partir de 40 jours ; fraude établie par la Compagnie seulement', async () => {
    const L = listeDistincte('+2246226003');
    const k = await contratCollectif(c, gest, p, L.liste);
    const ad = (await getPool().query(`SELECT ad.id FROM adhesion ad JOIN tiers t ON t.id = ad.tiers_id WHERE ad.police_id = $1 AND t.nom = $2`, [k.policeId, L.autre])).rows[0].id;
    const exclure = (d: Partial<Parameters<typeof exclureAdherent>[4]>, auteur: { tiersId: string } | { utilisateurId: string } = { tiersId: k.representant }) =>
      transaction(null, q => exclureAdherent(q, sys, auteur, ad, { motif: 'NON_PAIEMENT_PART', justification: 'Cotisation impayée', dateEffet: T, ...d }));
    await expect(exclure({ echeancePart: ajouterJours(T, -60), miseEnDemeureLe: ajouterJours(T, -55) })).rejects.toMatchObject({ code: 'MISE_EN_DEMEURE_PREMATUREE' });
    await expect(exclure({ echeancePart: ajouterJours(T, -40), miseEnDemeureLe: ajouterJours(T, -30) })).rejects.toMatchObject({ code: 'EXCLUSION_PREMATUREE' });
    await expect(exclure({ motif: 'FRAUDE' })).rejects.toMatchObject({ code: 'INTERDIT' });
    await exclure({ echeancePart: ajouterJours(T, -60), miseEnDemeureLe: ajouterJours(T, -45) });
    expect((await getPool().query('SELECT exclusion_motif, date_sortie::text FROM adhesion WHERE id = $1', [ad])).rows[0]).toEqual({ exclusion_motif: 'Non-paiement de la part de l\'adhérent : Cotisation impayée', date_sortie: T });
  });

  it('proposition abandonnée : virement partiel remboursé par la chaîne de paiement (EVT-24)', async () => {
    const L = listeDistincte('+2246226004');
    const k = await contratCollectif(c, gest, p, L.liste, { emettre: false });
    const ap = await transaction(gest.utilisateurId, q => emettreAppelPrime(q, gest, k.policeId));
    await transaction(c.tresorier.utilisateurId, q => recevoirPaiementAppel(q, c.tresorier, ap.appelId, { montant: 500_000, moyen: 'BANQUE', banque: 'OM', reference: `PART-${Date.now()}` }));
    await expect(transaction(gest.utilisateurId, q => abandonnerProposition(q, gest, k.policeId, 'Le client renonce'))).rejects.toMatchObject({ code: 'COORDONNEE_ABSENTE' });
    await coordonnees(k.souscripteur);
    const r = await transaction(gest.utilisateurId, q => abandonnerProposition(q, gest, k.policeId, 'Le client renonce'));
    expect(r.remboursements).toHaveLength(1);
    await valider(c.daf, r.remboursements[0]!.demandeValidation);
    await transaction(c.tresorier.utilisateurId, q => executerOrdre(q, c.tresorier, r.remboursements[0]!.ordreId, { banque: 'OM' }));
    expect((await getPool().query(`SELECT statut FROM encaissement_attente WHERE appel_prime_id = $1`, [ap.appelId])).rows[0].statut).toBe('REMBOURSE');
    expect((await getPool().query('SELECT statut FROM police WHERE id = $1', [k.policeId])).rows[0].statut).toBe('ANNULEE');
    const total471 = Number((await getPool().query(`SELECT COALESCE(sum(l.debit - l.credit), 0)::bigint AS s FROM ligne_ecriture l JOIN compte k ON k.id = l.compte_id JOIN ecriture e ON e.id = l.ecriture_id
      WHERE k.numero = $1 AND (e.reference LIKE 'PART-%' OR e.reference LIKE 'RMB PART-%')`, [normaliserNumero('471')])).rows[0].s);
    expect(total471).toBe(0);
  });

  it('renouvellement à J-45 : appel sur l\'effectif à jour ; payé, nouvelle période et quittance de renouvellement', async () => {
    const L = listeDistincte('+2246226005');
    const k = await contratCollectif(c, gest, p, L.liste);
    await finPeriode(k.policeId, ajouterJours(T, 30));
    const a = await transaction(null, q => appelsRenouvellement(q, sys));
    expect(a.appels).toBeGreaterThanOrEqual(1);
    const appel = (await getPool().query(`SELECT id, montant, echeance::text FROM appel_prime WHERE police_id = $1 AND type = 'RENOUVELLEMENT'`, [k.policeId])).rows[0];
    expect(appel.echeance).toBe(ajouterJours(T, 31));
    expect((await transaction(null, q => appelsRenouvellement(q, sys))).appels).toBe(0);
    await transaction(c.tresorier.utilisateurId, q => recevoirPaiementAppel(q, c.tresorier, appel.id, { montant: Number(appel.montant), moyen: 'BANQUE', banque: 'OM', reference: `REN-${Date.now()}` }));
    const periodes = (await getPool().query(`SELECT rang, date_debut::text FROM police_periode WHERE police_id = $1 ORDER BY rang`, [k.policeId])).rows;
    expect(periodes.map(x => x.rang)).toEqual([1, 2]);
    expect(periodes[1].date_debut).toBe(ajouterJours(T, 31));
    expect((await getPool().query(`SELECT count(*)::int AS n FROM quittance WHERE police_id = $1 AND type = 'RENOUVELLEMENT' AND statut = 'SOLDEE'`, [k.policeId])).rows[0].n).toBe(1);
  });
});
