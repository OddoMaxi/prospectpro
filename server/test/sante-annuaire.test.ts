/** Lot 3, sous-lot 3.9 – Annuaire des partenaires et mode dégradé : CA-SAN-23, 26 ; SAN-RG-060 à 063, 080, 081. */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { getPool, transaction } from '../src/db/pool.js';
import { aujourdhui } from '../src/noyau/dates.js';
import { Acteur } from '../src/noyau/acteur.js';
import { enregistrerActe } from '../src/modules/sante/nomenclatures.js';
import { changerStatutPrestataire, changerStatutProfessionnel, modifierPrestataire } from '../src/modules/sante/prestataires.js';
import { annuaire, annuaireParSms } from '../src/modules/sante/annuaire.js';
import { definirCodeSecours, definirPin, recevoirMessage } from '../src/modules/sante/modeDegrade.js';
import { ajouterActe } from '../src/modules/sante/prisesEnCharge.js';
import { emettrePolice, preparer, telephone, type Contexte } from './contexte-production.js';
import { professionnelAgree, reseau, structureAgreee, type Reseau } from './contexte-sante.js';
import { fermer, ouvrir as ouvrirBase, sms } from './outils.js';

let c: Contexte, r: Reseau;
let clinique: { id: string; admin: Acteur }, cabinet: { id: string; admin: Acteur }, drA: Acteur, drB: Acteur;
const TEL_CLINIQUE = '+224622000777';
const message = (texte: string, de = TEL_CLINIQUE) => transaction(null, q => recevoirMessage(q, { de, texte, canal: 'SMS' })).then(x => x.reponse);

async function assure(nom: string) {
  const p = await emettrePolice(c, nom);
  const k = (await getPool().query(`SELECT c.id, c.numero FROM carte_assure c JOIN police_assure pa ON pa.id = c.police_assure_id WHERE pa.police_id = $1 AND c.statut = 'ACTIVE'`, [p.policeId])).rows[0];
  // Carence de 30 jours du produit de test acquise
  await getPool().query(`UPDATE police_assure SET date_entree = current_date - 60 WHERE police_id = $1`, [p.policeId]);
  return { ...p, carteId: k.id as string, carte: k.numero as string, tel: await telephone(p.souscripteur) };
}

beforeAll(async () => {
  await ouvrirBase();
  c = await preparer();
  r = await reseau(c);
  await transaction(r.gest.utilisateurId, q => enregistrerActe(q, r.gest, { code: 'C01', libelle: 'Consultation', famille: 'CONSULTATION' }));
  clinique = await structureAgreee(r, 'CLINIQUE DE KALOUM', 'CLINIQUE', [['C01', 100_000]]);
  cabinet = await structureAgreee(r, 'CABINET DE RATOMA', 'CABINET_MEDICAL', [['C01', 80_000]]);
  await transaction(r.gest.utilisateurId, q => modifierPrestataire(q, r.gest, clinique.id, { ville: 'Conakry', quartier: 'Kaloum', telephoneModeDegrade: TEL_CLINIQUE }));
  await transaction(r.gest.utilisateurId, q => modifierPrestataire(q, r.gest, cabinet.id, { ville: 'Conakry', quartier: 'Ratoma' }));
  drA = await professionnelAgree(r, clinique, 'MEDECIN', 'dr.kaloum', 'Pédiatrie');
  drB = await professionnelAgree(r, cabinet, 'MEDECIN', 'dr.ratoma', 'Médecine générale');
}, 180_000);
afterAll(fermer);

describe('Annuaire des partenaires (SAN-RG-061 à 063)', () => {
  it('structures agréées et leurs médecins, filtres ; CA-SAN-23 : structure suspendue retirée immédiatement ; aucune donnée d\'assuré', async () => {
    const tous = await annuaire(getPool(), { ville: 'conakry' });
    expect(tous.map(s => s.nom)).toEqual(['CABINET DE RATOMA', 'CLINIQUE DE KALOUM']);
    expect(tous.find(s => s.nom === 'CLINIQUE DE KALOUM')).toMatchObject({ quartier: 'Kaloum', typeLibelle: 'Clinique', options: ['H24', 'HOSPITALISATION', 'URGENCES'],
      professionnels: [{ nom: 'Docteur DRKALOUM', specialite: 'Pédiatrie', teleconsultation: false }] });
    expect((await annuaire(getPool(), { specialite: 'pédiatrie' })).map(s => s.nom)).toEqual(['CLINIQUE DE KALOUM']);
    expect((await annuaire(getPool(), { option: 'URGENCES' })).map(s => s.nom)).toEqual(['CLINIQUE DE KALOUM']);
    expect(await annuaireParSms(getPool(), 'Conakry')).toContain('CABINET DE RATOMA (Cabinet médical, Ratoma)');
    expect(JSON.stringify(tous)).not.toMatch(/police|carte|assure/i);
    // Un professionnel suspendu disparaît ; une structure suspendue aussi, immédiatement
    const pro = (await getPool().query('SELECT professionnel_id FROM exercice_professionnel WHERE utilisateur_id = $1', [drB.utilisateurId])).rows[0].professionnel_id;
    await transaction(r.gest.utilisateurId, q => changerStatutProfessionnel(q, r.gest, pro, false, 'Contrôle en cours'));
    expect((await annuaire(getPool(), { quartier: 'Ratoma' }))[0]!.professionnels).toEqual([]);
    await transaction(r.gest.utilisateurId, q => changerStatutPrestataire(q, r.gest, cabinet.id, 'SUSPENDU', 'Manquement à la convention'));
    expect((await annuaire(getPool(), { ville: 'Conakry' })).map(s => s.nom)).toEqual(['CLINIQUE DE KALOUM']);
  });
});

describe('Mode dégradé (SAN-RG-080, 081)', () => {
  it('CA-SAN-26 : prise en charge par SMS, réponse sur les droits, code envoyé à l\'assuré, numéro provisoire ; actes saisis au retour dans les 72 heures', async () => {
    await transaction(clinique.admin.utilisateurId, q => definirPin(q, clinique.admin, '4821'));
    const a = await assure('CAMARA');
    const rep = await message(`PEC 4821 ${a.carte}`);
    expect(rep).toMatch(new RegExp(`^Droits ouverts pour Test CAMARA .* Prise en charge provisoire PEC${aujourdhui().slice(0, 4)}\\d{8}\\.`));
    expect(sms.dernier(TEL_CLINIQUE)!.texte).toBe(rep);
    const numero = rep.match(/PEC\d{12}/)![0];
    const pec = (await getPool().query('SELECT id, type, statut, code_assure_verifie FROM prise_en_charge WHERE numero = $1', [numero])).rows[0];
    expect(pec).toMatchObject({ type: 'MODE_DEGRADE', statut: 'PROVISOIRE', code_assure_verifie: false });
    // Pas d'acte avant la confirmation par le code de l'assuré
    await expect(transaction(drA.utilisateurId, q => ajouterActe(q, drA, pec.id, { acteCode: 'C01' }))).rejects.toMatchObject({ code: 'CODE_REQUIS' });
    expect(await message(`CODE ${numero} 000000`)).toBe('Code incorrect.');
    const code = sms.dernier(a.tel)!.texte.match(/code (\d{6})/)![1]!;
    expect(await message(`CODE ${numero} ${code}`)).toContain(`Prise en charge ${numero} confirmée`);
    expect(await transaction(drA.utilisateurId, q => ajouterActe(q, drA, pec.id, { acteCode: 'C01' }))).toMatchObject({ montant: 100_000, partCompagnie: 80_000 });
    // Au-delà de 72 heures, la saisie différée est refusée
    await getPool().query(`UPDATE prise_en_charge SET ouverte_le = now() - interval '73 hours' WHERE id = $1`, [pec.id]);
    await expect(transaction(drA.utilisateurId, q => ajouterActe(q, drA, pec.id, { acteCode: 'C01' }))).rejects.toMatchObject({ code: 'DELAI_SAISIE_DEPASSE' });
  });

  it('code personnel de secours de l\'assuré ; carte d\'une police suspendue refusée ; numéro non enregistré ; PIN faux : blocage après 5 essais', async () => {
    const a = await assure('SYLLA');
    await expect(transaction(null, q => definirCodeSecours(q, a.souscripteur, a.carteId, '111111'))).rejects.toMatchObject({ code: 'CODE_FAIBLE' });
    await transaction(null, q => definirCodeSecours(q, a.souscripteur, a.carteId, '739154'));
    const numero = (await message(`PEC 4821 ${a.carte}`)).match(/PEC\d{12}/)![0];
    expect(await message(`CODE ${numero} 739154`)).toContain('confirmée (code de secours)');
    const b = await assure('BAH');
    await getPool().query(`UPDATE police SET statut = 'SUSPENDUE' WHERE id = $1`, [b.policeId]);
    expect(await message(`PEC 4821 ${b.carte}`)).toBe(`Prise en charge refusée pour la carte ${b.carte} : Police suspendue pour non-paiement.`);
    expect(await message(`PEC 4821 ${a.carte}`, '+224620000000')).toBe('Numéro non enregistré pour le mode dégradé : contactez la Compagnie.');
    for (let i = 0; i < 4; i++) await message(`PEC 0000 ${a.carte}`);
    expect(await message(`PEC 0000 ${a.carte}`)).toBe('PIN faux : mode dégradé bloqué pendant une heure.');
    expect(await message(`PEC 4821 ${a.carte}`)).toContain('bloqué');
    expect(await message('BONJOUR')).toMatch(/^Prospect Pro : PEC <PIN>/);
  });
});
