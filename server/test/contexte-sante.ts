/** Réseau de soins de test : structures agréées et professionnels agréés, sur le contexte de production. */
import { randomBytes } from 'node:crypto';
import { getPool, transaction } from '../src/db/pool.js';
import { Acteur } from '../src/noyau/acteur.js';
import { GardienLocal, MoteurChiffrement } from '../src/moteurs/chiffrement.js';
import { creerTiers } from '../src/modules/referentiels/tiers.js';
import { proposerCoordonnee } from '../src/modules/referentiels/coordonnees.js';
import { ajouterProfessionnel, ajouterTarif, creerPrestataire, modifierPrestataire, proposerAgrementPrestataire, type Profession } from '../src/modules/sante/prestataires.js';
import { valider, type Contexte } from './contexte-production.js';
import { MDP, pieceFictive, utilisateur } from './outils.js';

const chiffrement = new MoteurChiffrement(new GardienLocal(randomBytes(32)));
let n = 0;
const tel = () => `+2246266${String(++n).padStart(4, '0')}`;

export interface Reseau { gest: Acteur; mc: Acteur; comptable: Acteur; daf: Acteur }

export async function reseau(c: Contexte): Promise<Reseau> {
  const gest = await utilisateur(c.admin, 'gest.sante', [{ code: 'GEST_SANTE' }], c.dg);
  const mc = await utilisateur(c.admin, 'medecin.conseil', [{ code: 'MEDECIN_CONSEIL' }], c.dg);
  const comptable = await utilisateur(c.admin, 'comptable', [{ code: 'COMPTABLE' }], c.dg);
  return { gest, mc, comptable, daf: c.daf };
}

/** Structure agréée (convention, coordonnées vérifiées, tarifs, administrateur), validée par le médecin-conseil puis la DAF. */
/** Tarifs : [code d'acte, tarif] ou [code de médicament, tarif, 'MEDICAMENT']. */
export async function structureAgreee(r: Reseau, nom: string, type: string, tarifs: ([string, number] | [string, number, 'MEDICAMENT'])[] = []) {
  const { gest } = r;
  const tiersId = await transaction(gest.utilisateurId, q => creerTiers(q, gest, { nature: 'MORALE', nom, telephone: tel(), adresse: 'Conakry' }));
  const p = await transaction(gest.utilisateurId, q => creerPrestataire(q, gest, { tiersId, type }));
  for (const [code, tarif, nature] of tarifs) await transaction(gest.utilisateurId, q => ajouterTarif(q, gest, p.id, nature ? { medicamentCode: code, tarif, dateEffet: '2020-01-01' } : { acteCode: code, tarif, dateEffet: '2020-01-01' }));
  await transaction(gest.utilisateurId, async q => modifierPrestataire(q, gest, p.id, { conventionDocumentId: await pieceFictive('prestataire') }));
  const k = await transaction(gest.utilisateurId, q => proposerCoordonnee(q, gest, chiffrement, { tiersId, type: 'BANQUE', etablissement: 'Ecobank', numero: `GN00${randomBytes(6).toString('hex')}`, intitule: nom }));
  await valider(r.comptable, k.demandeValidation);
  const resp = await transaction(gest.utilisateurId, q => creerTiers(q, gest, { nature: 'PHYSIQUE', nom: `ADMIN ${nom}`, prenoms: 'Responsable', telephone: tel() }));
  const a = await transaction(gest.utilisateurId, q => proposerAgrementPrestataire(q, gest, p.id, { tiersId: resp, identifiant: `admin.${nom.toLowerCase().replace(/\W/g, '')}`, motDePasse: MDP }));
  await valider(r.mc, a.demandeValidation);
  await valider(r.daf, a.demandeValidation);
  return { id: p.id, tiersId, admin: new Acteur(a.administrateurId) };
}

/** Professionnel créé par l'administrateur de la structure, agréé par le médecin-conseil : compte actif. */
export async function professionnelAgree(r: Reseau, s: { admin: Acteur }, profession: Profession, identifiant: string, specialite?: string) {
  const numeroOrdre = `ORD${randomBytes(4).toString('hex')}`;
  const d = await transaction(s.admin.utilisateurId, async q => ajouterProfessionnel(q, s.admin, {
    nom: identifiant.toUpperCase().replace(/\W/g, ''), prenoms: 'Docteur', telephone: tel(), typePiece: 'CNI', numeroPiece: `CNI${numeroOrdre}`, profession, specialite, numeroOrdre,
    identifiant, motDePasse: MDP, diplomeDocumentId: await pieceFictive('prestataire'), pieceDocumentId: await pieceFictive('prestataire'),
  }));
  if (d.demandeAgrement) await valider(r.mc, d.demandeAgrement);
  const u = (await getPool().query('SELECT statut FROM utilisateur WHERE id = $1', [d.utilisateurId])).rows[0].statut;
  if (u !== 'ACTIF') throw new Error(`Compte ${identifiant} non actif (${u})`);
  return new Acteur(d.utilisateurId);
}
