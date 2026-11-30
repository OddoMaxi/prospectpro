/** Lot 4, sous-lot 4.4 – Déclaration de sinistre : CA-SIN-02, 06, 07, 08, 09, 10 ; SIN-RG-001 à 006, 010 à 013. */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { getPool, transaction } from '../src/db/pool.js';
import { ajouterJours, aujourdhui } from '../src/noyau/dates.js';
import { Acteur } from '../src/noyau/acteur.js';
import { Refus } from '../src/modules/auth/service.js';
import { verifierCarte } from '../src/modules/sante/cartes.js';
import {
  confirmerDeclaration, corbeilleSinistres, declarerDecesErrone, deciderDoublon, deposerPieceSinistre, ficheSinistre, preparerDeclaration, relancerPieces, verifierPiece, type Declaration,
} from '../src/modules/sinistres/declaration.js';
import { emettrePolice, personne, preparer, telephone, type Contexte } from './contexte-production.js';
import { contratCollectif, listeDistincte, produitCollectif, type ProduitCollectif } from './contexte-collectif.js';
import { fermer, ouvrir, pieceFictive, sms, utilisateur } from './outils.js';

let c: Contexte, gs: Acteur, gp: Acteur, p: ProduitCollectif;
const T = aujourdhui(), sys = new Acteur(null);
const codeDe = async (tiersId: string) => sms.dernier(await telephone(tiersId))!.texte.match(/code (\d{6})/)![1]!;
const cartes = async (policeId: string, tiersId: string) => (await getPool().query(
  `SELECT c.numero FROM carte_assure c JOIN police_assure pa ON pa.id = c.police_assure_id WHERE pa.police_id = $1 AND pa.tiers_id = $2`, [policeId, tiersId])).rows.map(x => x.numero as string);
const tiersAdherent = async (policeId: string, nom: string) => (await getPool().query(`SELECT ad.tiers_id FROM adhesion ad JOIN tiers t ON t.id = ad.tiers_id WHERE ad.police_id = $1 AND t.nom = $2`, [policeId, nom])).rows[0].tiers_id as string;
const conjoint = async (policeId: string, nom: string) => (await getPool().query(`SELECT pa.tiers_id FROM police_assure pa JOIN tiers t ON t.id = pa.tiers_id WHERE pa.police_id = $1 AND t.nom = $2 AND pa.qualite <> 'ADHERENT'`, [policeId, nom])).rows[0].tiers_id as string;

/** Déclaration complète : présentation, code reçu par le déclarant, confirmation. */
async function declarer(qui: Acteur, d: Declaration, assiste = false) {
  const pr = await transaction(qui.utilisateurId, q => preparerDeclaration(q, qui, d, { assiste }));
  const code = await codeDe(d.declarantTiersId);
  const r = await transaction(qui.utilisateurId, q => confirmerDeclaration(q, qui, pr.declarationId, code));
  if (r instanceof Refus) throw r.erreur;
  return r;
}
const base = (x: Partial<Declaration> & Pick<Declaration, 'declarantTiersId' | 'policeId' | 'victimeId'>): Declaration =>
  ({ type: 'ACCIDENT_SOINS', dateEvenement: ajouterJours(T, -2), lieu: 'Kaloum', circonstances: 'Chute dans un escalier', ...x });

beforeAll(async () => {
  await ouvrir();
  c = await preparer();
  gs = await utilisateur(c.admin, 'gest.sinistres', [{ code: 'GEST_SINISTRES' }], c.dg);
  gp = await utilisateur(c.admin, 'gest.collectif', [{ code: 'GEST_PRODUCTION' }], c.dg);
  p = await produitCollectif(c);
}, 120_000);
afterAll(fermer);

describe('Déclaration (SIN-RG-001, 002, 010 à 012)', () => {
  it('contrat individuel : l\'assuré déclare, assisté par l\'agent ; dossier incomplet, gestionnaire désigné, accusé de réception ; tiers étranger refusé', async () => {
    const pol = await emettrePolice(c, 'SANGARE');
    const intrus = await personne(c.admin, 'INTRUS', '1980-01-01', true);
    await expect(transaction(c.agentU.utilisateurId, q => preparerDeclaration(q, c.agentU, base({ declarantTiersId: intrus, policeId: pol.policeId, victimeId: pol.souscripteur }))))
      .rejects.toMatchObject({ code: 'INTERDIT' });
    await expect(transaction(c.agentU.utilisateurId, q => preparerDeclaration(q, c.agentU, base({ declarantTiersId: pol.souscripteur, policeId: pol.policeId, victimeId: intrus }))))
      .rejects.toMatchObject({ code: 'VICTIME_NON_COUVERTE' });
    const r = await declarer(c.agentU, base({ declarantTiersId: pol.souscripteur, policeId: pol.policeId, victimeId: pol.souscripteur }), true);
    expect(r).toMatchObject({ existant: false, tardif: false, doublonProbable: false });
    expect(r.gestionnaire).toBeTruthy();
    expect(r.numero).toMatch(new RegExp(`^SIN${T.slice(0, 4)}\\d{6}$`));
    expect(r.piecesManquantes).toEqual(['Certificat médical initial', 'Factures et ordonnances des soins']);
    const f = await ficheSinistre(getPool(), r.sinistreId);
    expect(f).toMatchObject({ statut: 'INCOMPLET', gestionnaire: 'gest.sinistres', assiste: 'agent.sow', lien_assure: 'ASSURE' });
    expect(f.garanties.map((g: { code: string }) => g.code)).toEqual(['SOINS']);
    expect(f.declaration_preuve_id).toBeTruthy();
    expect(sms.dernier(await telephone(pol.souscripteur))!.texte).toContain(`n° ${r.numero}`);
    expect(sms.dernier(await telephone(pol.souscripteur))!.texte).toContain('Pièces manquantes : Certificat médical initial');
    expect((await corbeilleSinistres(getPool(), { statut: 'INCOMPLET' })).map(x => x.numero)).toContain(r.numero);
  });

  it('déclaration tardive (au-delà de 10 jours ouvrables) enregistrée et signalée ; force majeure : 5 jours de plus', async () => {
    const pol = await emettrePolice(c, 'CAMARA');
    const d = (date: string, forceMajeure = false) => base({ declarantTiersId: pol.souscripteur, policeId: pol.policeId, victimeId: pol.souscripteur, dateEvenement: date, forceMajeure, type: 'INCAPACITE_TEMPORAIRE' });
    expect((await declarer(c.agentU, d(ajouterJours(T, -30)))).tardif).toBe(true);
    // 15 jours calendaires : 11 jours ouvrables au moins ; avec la force majeure (15 jours ouvrables), dans les délais
    const r = await declarer(c.agentU, d(ajouterJours(T, -16), true));
    expect(r.tardif).toBe(false);
  });
});

describe('Doublons (SIN-RG-003 à 005 ; CA-SIN-07, 08)', () => {
  it('CA-SIN-08 : deux saisies simultanées du même sinistre ne créent qu\'un dossier ; le second déclarant reçoit le numéro existant', async () => {
    const pol = await emettrePolice(c, 'BARRY');
    const d = base({ declarantTiersId: pol.souscripteur, policeId: pol.policeId, victimeId: pol.souscripteur, dateEvenement: ajouterJours(T, -1) });
    const a = await transaction(c.agentU.utilisateurId, q => preparerDeclaration(q, c.agentU, d));
    const codeA = await codeDe(pol.souscripteur);
    const b = await transaction(c.agentU.utilisateurId, q => preparerDeclaration(q, c.agentU, d));
    const codeB = await codeDe(pol.souscripteur);
    const [ra, rb] = await Promise.all([
      transaction(c.agentU.utilisateurId, q => confirmerDeclaration(q, c.agentU, a.declarationId, codeA)),
      transaction(gs.utilisateurId, q => confirmerDeclaration(q, gs, b.declarationId, codeB)),
    ]) as { numero: string; existant: boolean }[];
    expect(ra!.numero).toBe(rb!.numero);
    expect([ra!.existant, rb!.existant].sort()).toEqual([false, true]);
    expect((await getPool().query('SELECT count(*)::int AS n FROM sinistre WHERE police_id = $1', [pol.policeId])).rows[0].n).toBe(1);
  });

  it('accident de la même victime à ± 1 jour : doublon probable, confirmé distinct ou rattaché par le gestionnaire', async () => {
    const pol = await emettrePolice(c, 'TOURE');
    const d = (j: number, lieu: string) => base({ declarantTiersId: pol.souscripteur, policeId: pol.policeId, victimeId: pol.souscripteur, dateEvenement: ajouterJours(T, j), lieu });
    const premier = await declarer(c.agentU, d(-3, 'Matam'));
    const second = await declarer(c.agentU, d(-2, 'Ratoma'));
    expect(second.doublonProbable).toBe(true);
    expect((await ficheSinistre(getPool(), second.sinistreId)).doublon_de).toBe(premier.numero);
    await expect(transaction(gs.utilisateurId, q => deciderDoublon(q, gs, second.sinistreId, { decision: 'RATTACHE', motif: '' }))).rejects.toMatchObject({ code: 'MOTIF_REQUIS' });
    await transaction(gs.utilisateurId, q => deciderDoublon(q, gs, second.sinistreId, { decision: 'RATTACHE', motif: 'Même chute, déclarée deux fois' }));
    expect(await ficheSinistre(getPool(), second.sinistreId)).toMatchObject({ statut: 'CLOS', doublon_decision: 'RATTACHE' });
    const troisieme = await declarer(c.agentU, d(-4, 'Dixinn'));
    expect(troisieme.doublonProbable).toBe(true);
    await transaction(gs.utilisateurId, q => deciderDoublon(q, gs, troisieme.sinistreId, { decision: 'DISTINCT', motif: 'Accident de moto distinct' }));
    expect(await ficheSinistre(getPool(), troisieme.sinistreId)).toMatchObject({ statut: 'INCOMPLET', doublon_decision: 'DISTINCT' });
  });
});

describe('Contrat collectif et décès (SIN-RG-001, 003, 006 ; CA-SIN-06, 07, 09)', () => {
  it('CA-SIN-06 : le salarié ne déclare pas pour le contrat de son employeur ; le représentant habilité déclare', async () => {
    const L = listeDistincte('+2246225001');
    const k = await contratCollectif(c, gp, p, L.liste);
    const balde = await tiersAdherent(k.policeId, L.autre);
    await getPool().query('UPDATE tiers SET telephone_verifie = true WHERE id = $1', [balde]);
    await expect(transaction(c.agentU.utilisateurId, q => preparerDeclaration(q, c.agentU, base({ declarantTiersId: balde, policeId: k.policeId, victimeId: balde }))))
      .rejects.toMatchObject({ code: 'INTERDIT', message: expect.stringContaining('représentants habilités') });
    const r = await declarer(c.agentU, base({ declarantTiersId: k.representant, policeId: k.policeId, victimeId: balde }));
    expect((await ficheSinistre(getPool(), r.sinistreId)).lien_assure).toBe('REPRESENTANT_HABILITE');
  });

  it('CA-SIN-09 et 07 : décès déclaré : seule la carte du défunt est bloquée, souscripteur notifié ; second décès renvoyé au dossier ; acte de décès : définitif, sortie de l\'effectif', async () => {
    const L = listeDistincte('+2246225002');
    const k = await contratCollectif(c, gp, p, L.liste);
    const defunt = await tiersAdherent(k.policeId, L.nom), veuve = await conjoint(k.policeId, L.nom);
    const date = ajouterJours(T, -1);
    const r = await declarer(c.agentU, base({ declarantTiersId: k.representant, policeId: k.policeId, victimeId: defunt, type: 'DECES_ACCIDENTEL', dateEvenement: date, circonstances: 'Accident de la route' }));
    const [carteDefunt] = await cartes(k.policeId, defunt), [carteVeuve] = await cartes(k.policeId, veuve);
    expect(await verifierCarte(getPool(), { numero: carteDefunt! })).toMatchObject({ valide: false });
    expect((await verifierCarte(getPool(), { numero: carteVeuve! })).valide).toBe(true);
    expect(sms.dernier(await telephone(k.souscripteur))!.texte).toContain('suspendue à titre conservatoire');
    // Un second décès de la même personne : renvoyé au dossier existant
    await expect(transaction(c.agentU.utilisateurId, q => preparerDeclaration(q, c.agentU, base({ declarantTiersId: k.representant, policeId: k.policeId, victimeId: defunt, type: 'DECES_ACCIDENTEL', dateEvenement: T }))))
      .rejects.toMatchObject({ code: 'DECES_DEJA_DECLARE', message: expect.stringContaining(r.numero) });
    // Acte de décès conforme : blocage définitif, sortie de l'effectif à la date du décès
    const f = await ficheSinistre(getPool(), r.sinistreId);
    const acte = f.pieces.find((x: { code: string }) => x.code === 'ACTE_DECES')!;
    await transaction(c.agentU.utilisateurId, async q => deposerPieceSinistre(q, c.agentU, r.sinistreId, { pieceExigeeId: acte.id, documentId: await pieceFictive('sinistre') }));
    const recue = (await ficheSinistre(getPool(), r.sinistreId)).pieces.find((x: { code: string }) => x.code === 'ACTE_DECES')!;
    await transaction(gs.utilisateurId, q => verifierPiece(q, gs, recue.piece_recue_id!, { conforme: true }));
    const motifs = (await getPool().query(`SELECT r.code, m.date_fin IS NULL AS actif FROM motif_blocage m JOIN motif_blocage_ref r ON r.id = m.motif_ref_id JOIN carte_assure c ON c.id = m.carte_assure_id WHERE c.numero = $1 ORDER BY m.date_debut`, [carteDefunt])).rows;
    expect(motifs).toEqual([{ code: 'DECES_DECLARE', actif: false }, { code: 'DECES_CONSTATE', actif: true }]);
    const ad = (await getPool().query(`SELECT date_sortie::text FROM adhesion WHERE police_id = $1 AND tiers_id = $2`, [k.policeId, defunt])).rows[0];
    expect(ad.date_sortie).toBe(date);
    expect((await verifierCarte(getPool(), { numero: carteVeuve! })).valide).toBe(true);
  });

  it('CA-SIN-10 : déclaration de décès erronée : blocage levé sans délai, Conformité alertée, dossier rejeté', async () => {
    const L = listeDistincte('+2246225003');
    const k = await contratCollectif(c, gp, p, L.liste);
    const vivant = await tiersAdherent(k.policeId, L.autre);
    const r = await declarer(c.agentU, base({ declarantTiersId: k.representant, policeId: k.policeId, victimeId: vivant, type: 'DECES_ACCIDENTEL' }));
    const [carte] = await cartes(k.policeId, vivant);
    expect((await verifierCarte(getPool(), { numero: carte! })).valide).toBe(false);
    await transaction(gs.utilisateurId, q => declarerDecesErrone(q, gs, r.sinistreId, 'L\'assuré s\'est présenté au bureau'));
    expect((await verifierCarte(getPool(), { numero: carte! })).valide).toBe(true);
    expect(await ficheSinistre(getPool(), r.sinistreId)).toMatchObject({ statut: 'REJETE' });
    const alerte = (await getPool().query(`SELECT gravite FROM alerte_conformite WHERE type = 'DECLARATION_DECES_ERRONEE' AND objet_id = $1`, [r.sinistreId])).rows[0];
    expect(alerte).toMatchObject({ gravite: 'FORTE' });
  });
});

describe('Pièces et relances (SIN-RG-012, 013 ; CA-SIN-02)', () => {
  it('dossier complet à la dernière pièce ; pièce non conforme : de nouveau incomplet ; relance des pièces manquantes', async () => {
    const pol = await emettrePolice(c, 'KOUYATE');
    const r = await declarer(c.agentU, base({ declarantTiersId: pol.souscripteur, policeId: pol.policeId, victimeId: pol.souscripteur }));
    const pieces = (await ficheSinistre(getPool(), r.sinistreId)).pieces as { id: string; code: string; piece_recue_id: string | null }[];
    // Relance : dossier déclaré il y a 8 jours, pièces toujours manquantes
    await getPool().query(`UPDATE sinistre SET declare_le = now() - interval '8 days' WHERE id = $1`, [r.sinistreId]);
    expect((await transaction(null, q => relancerPieces(q, sys))).relances).toBeGreaterThanOrEqual(1);
    expect(sms.dernier(await telephone(pol.souscripteur))!.texte).toContain(`${r.numero} incomplet`);
    expect((await transaction(null, q => relancerPieces(q, sys))).relances).toBe(0);
    let etat = { complet: false };
    for (const x of pieces) etat = await transaction(c.agentU.utilisateurId, async q => deposerPieceSinistre(q, c.agentU, r.sinistreId, { pieceExigeeId: x.id, documentId: await pieceFictive('sinistre') }));
    expect(etat.complet).toBe(true);
    let f = await ficheSinistre(getPool(), r.sinistreId);
    expect(f.statut).toBe('DECLARE');
    expect(f.dossier_complet_le).toBeTruthy();
    const certificat = f.pieces.find((x: { code: string }) => x.code === 'CERTIFICAT_MEDICAL')!;
    await expect(transaction(gs.utilisateurId, q => verifierPiece(q, gs, certificat.piece_recue_id!, { conforme: false }))).rejects.toMatchObject({ code: 'MOTIF_REQUIS' });
    const v = await transaction(gs.utilisateurId, q => verifierPiece(q, gs, certificat.piece_recue_id!, { conforme: false, motif: 'Illisible' }));
    expect(v).toEqual({ complet: false, manquantes: ['Certificat médical initial'] });
    f = await ficheSinistre(getPool(), r.sinistreId);
    expect(f).toMatchObject({ statut: 'INCOMPLET', dossier_complet_le: null });
  });
});
