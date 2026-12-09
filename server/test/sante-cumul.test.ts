/** Lot 4 – Cumul d'un contrat collectif et d'un contrat individuel : SAN-RG-093 ; CA-SAN-28. */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { getPool, transaction } from '../src/db/pool.js';
import { ajouterJours, aujourdhui } from '../src/noyau/dates.js';
import { Acteur } from '../src/noyau/acteur.js';
import { Refus } from '../src/modules/auth/service.js';
import { enregistrerActe } from '../src/modules/sante/nomenclatures.js';
import { evaluerDroits, soldes } from '../src/modules/sante/droits.js';
import { ajouterActe, annuler, cloturer, demanderCode, ouvrir, verifier } from '../src/modules/sante/prisesEnCharge.js';
import { declarerEntree } from '../src/modules/production/effectif.js';
import { emettrePolice, preparer, telephone, type Contexte } from './contexte-production.js';
import { contratCollectif, listeDistincte, produitCollectif, type ProduitCollectif } from './contexte-collectif.js';
import { professionnelAgree, reseau, structureAgreee, type Reseau } from './contexte-sante.js';
import { fermer, ouvrir as ouvrirBase, sms, utilisateur } from './outils.js';

let c: Contexte, r: Reseau, p: ProduitCollectif, gest: Acteur, dr: Acteur;
const T = aujourdhui(), sys = new Acteur(null);

/** Salarié couvert par un contrat familial (hors carence) et par le contrat collectif de son entreprise (collège Cadres). */
async function salarie(nom: string, prefixeTel: string) {
  const ind = await emettrePolice(c, nom);
  const paInd = (await getPool().query(`SELECT id FROM police_assure WHERE police_id = $1`, [ind.policeId])).rows[0].id as string;
  await getPool().query(`UPDATE police_assure SET date_entree = $2 WHERE id = $1`, [paInd, ajouterJours(T, -60)]);
  const k = await contratCollectif(c, gest, p, listeDistincte(prefixeTel).liste);
  await transaction(null, q => declarerEntree(q, sys, { tiersId: k.representant }, k.policeId, { tiersId: ind.souscripteur, college: 'CAD', natureLien: 'Salariés', dateEffet: T }));
  const paCol = (await getPool().query(`SELECT id FROM police_assure WHERE police_id = $1 AND tiers_id = $2`, [k.policeId, ind.souscripteur])).rows[0].id as string;
  const carte = async (pa: string) => (await getPool().query(`SELECT id, numero FROM carte_assure WHERE police_assure_id = $1 AND statut = 'ACTIVE'`, [pa])).rows[0] as { id: string; numero: string };
  return { ind, k, paInd, paCol, carteInd: await carte(paInd), carteCol: await carte(paCol), tel: await telephone(ind.souscripteur) };
}
const personneDe = async (pa: string) => (await soldes(getPool(), pa)).soldes.find(s => s.niveau === 'PERSONNE')!;

async function pecOuverte(carteId: string, tel: string) {
  await transaction(dr.utilisateurId, q => demanderCode(q, dr, carteId));
  const code = sms.dernier(tel)!.texte.match(/code (\d{6})/)![1]!;
  const x = await transaction(dr.utilisateurId, q => ouvrir(q, dr, { carteId, code }));
  if (x instanceof Refus) throw x.erreur;
  return x;
}

beforeAll(async () => {
  await ouvrirBase();
  c = await preparer();
  gest = await utilisateur(c.admin, 'gest.collectif', [{ code: 'GEST_PRODUCTION' }], c.dg);
  p = await produitCollectif(c);
  r = await reseau(c);
  await transaction(r.gest.utilisateurId, q => enregistrerActe(q, r.gest, { code: 'C02', libelle: 'Consultation de spécialiste', famille: 'CONSULTATION' }));
  const clinique = await structureAgreee(r, 'CLINIQUE DU CUMUL', 'CLINIQUE', [['C02', 500_000]]);
  dr = await professionnelAgree(r, clinique, 'MEDECIN', 'dr.cumul', 'Cardiologie');
}, 240_000);
afterAll(fermer);

describe('Cumul de contrats (SAN-RG-093)', () => {
  it('CA-SAN-28 : consultation de 500 000, collectif d\'abord, familial en complément ; total payé au prestataire ≤ 500 000', async () => {
    const s = await salarie('CAMARA', '+2246225001');
    // Le moteur de droits signale le cumul, quelle que soit la carte présentée
    const v = await transaction(dr.utilisateurId, q => verifier(q, dr, { numero: s.carteInd.numero }));
    expect(v).toMatchObject({ valide: true, cumul: true, autresContrats: [s.k.numero] });

    // Carte du contrat familial présentée : le collectif paie quand même en premier
    const e = await evaluerDroits(getPool(), { policeAssureId: s.paInd, lignes: [{ acteCode: 'C02', montant: 500_000 }] });
    expect(e.totaux).toEqual({ montant: 500_000, partCompagnie: 500_000, ticketModerateur: 0, partNonCouverte: 0 });
    expect(e.cumul!.map(x => [x.police, x.collectif, x.partCompagnie])).toEqual([[s.k.numero, true, 400_000], [s.ind.numero, false, 100_000]]);
    expect(e.lignes[0]!.motif).toContain('Cumul de contrats');

    const pec = await pecOuverte(s.carteInd.id, s.tel);
    const a = await transaction(dr.utilisateurId, q => ajouterActe(q, dr, pec.id, { acteCode: 'C02' }));
    if (a instanceof Refus) throw a.erreur;
    expect(a).toMatchObject({ montant: 500_000, partCompagnie: 500_000, ticketModerateur: 0, partNonCouverte: 0, statut: 'RESERVE' });
    // Chaque contrat réserve sa part sur ses propres compteurs, et décompte l'acte
    expect(await personneDe(s.paCol)).toMatchObject({ reserve: 400_000, actes: 1 });
    expect(await personneDe(s.paInd)).toMatchObject({ reserve: 100_000, actes: 1 });

    const t = await transaction(dr.utilisateurId, q => cloturer(q, dr, pec.id));
    expect(t).toMatchObject({ partCompagnie: 500_000 });
    expect(await personneDe(s.paCol)).toMatchObject({ consomme: 400_000, reserve: 0 });
    expect(await personneDe(s.paInd)).toMatchObject({ consomme: 100_000, reserve: 0 });
    const f = (await getPool().query(`SELECT montant_compagnie, montant_total FROM facture_prestation WHERE prise_en_charge_id = $1`, [pec.id])).rows[0];
    expect(Number(f.montant_compagnie)).toBeLessThanOrEqual(Number(f.montant_total));
    expect(Number(f.montant_compagnie)).toBe(500_000);
  });

  it('collectif épuisé : le familial complète dans sa propre limite ; annulation : les deux contrats libérés', async () => {
    const s = await salarie('KABA', '+2246225002');
    // Plafond de soins du collège Cadres presque atteint : 7 900 000 consommés sur 8 000 000
    const per = (await getPool().query(`SELECT pp.id FROM police_periode pp JOIN police_assure pa ON pa.police_id = pp.police_id WHERE pa.id = $1 AND pp.date_debut <= $2 AND pp.date_fin >= $2`, [s.paCol, T])).rows[0].id;
    const soins = (await getPool().query(`SELECT g.id, g.plafond FROM garantie g WHERE g.formule_id = $1 AND g.type = 'FRAIS_SOINS'`, [p.cadre])).rows[0];
    await getPool().query(`INSERT INTO compteur_garantie (police_assure_id, garantie_id, periode_id, niveau, montant_consomme, montant_reserve, actes_consommes, actes_reserves, plafond, actes_max)
      VALUES ($1, $2, $3, 'GARANTIE', 7900000, 0, 5, 0, $4, NULL)`, [s.paCol, soins.id, per, soins.plafond]);

    const pec = await pecOuverte(s.carteCol.id, s.tel);
    const a = await transaction(dr.utilisateurId, q => ajouterActe(q, dr, pec.id, { acteCode: 'C02' }));
    if (a instanceof Refus) throw a.erreur;
    // Collectif : 100 000 (reste du plafond) ; familial : 80 % de 500 000 = 400 000, dans la limite des 400 000 restants
    expect(a).toMatchObject({ partCompagnie: 500_000, ticketModerateur: 0 });
    expect(await personneDe(s.paCol)).toMatchObject({ reserve: 100_000 });
    expect(await personneDe(s.paInd)).toMatchObject({ reserve: 400_000 });

    await transaction(dr.utilisateurId, q => annuler(q, dr, pec.id, 'Erreur de saisie'));
    expect(await personneDe(s.paCol)).toMatchObject({ reserve: 0, actes: 0 });
    expect(await personneDe(s.paInd)).toMatchObject({ reserve: 0, actes: 0 });
  });

  it('personne couverte par un seul contrat : aucun cumul signalé', async () => {
    const seul = await emettrePolice(c, 'TOLNO');
    const pa = (await getPool().query(`SELECT id FROM police_assure WHERE police_id = $1`, [seul.policeId])).rows[0].id as string;
    await getPool().query(`UPDATE police_assure SET date_entree = $2 WHERE id = $1`, [pa, ajouterJours(T, -60)]);
    const e = await evaluerDroits(getPool(), { policeAssureId: pa, lignes: [{ acteCode: 'C02', montant: 500_000 }] });
    expect(e).toMatchObject({ cumul: null, totaux: { partCompagnie: 400_000, ticketModerateur: 100_000 } });
  });
});
