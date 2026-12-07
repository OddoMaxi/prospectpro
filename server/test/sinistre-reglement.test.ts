/** Lot 4, sous-lot 4.6 – Offre, règlement et recours : CA-SIN-04, 05, 11, 12 ; SIN-RG-030 à 035, 038. */
import { randomBytes } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { getPool, transaction } from '../src/db/pool.js';
import { ajouterJours, aujourdhui } from '../src/noyau/dates.js';
import { Acteur } from '../src/noyau/acteur.js';
import { Refus } from '../src/modules/auth/service.js';
import { decider } from '../src/moteurs/validation.js';
import { GardienLocal, MoteurChiffrement } from '../src/moteurs/chiffrement.js';
import { proposerCoordonnee } from '../src/modules/referentiels/coordonnees.js';
import { creerTiers } from '../src/modules/referentiels/tiers.js';
import { executerOrdre } from '../src/modules/finances/paiements.js';
import { normaliserNumero } from '../src/modules/comptabilite/plan.js';
import { confirmerDeclaration, deposerPieceSinistre, ficheSinistre, preparerDeclaration, type Declaration } from '../src/modules/sinistres/declaration.js';
import { calculerGarantie, proposerDecision } from '../src/modules/sinistres/instruction.js';
import {
  accepterPart, demanderAcceptationPart, demanderReouverture, designerTuteur, dossiersAProvisionner, encaisserRecours, etablirOffre, ordonnerReglements, ouvrirRecours, reconnaitreRecours,
  reglementDuDossier, relancerRecours, repartir,
} from '../src/modules/sinistres/reglement.js';
import { emettrePolice, personne, preparer, telephone, type Contexte } from './contexte-production.js';
import { contratCollectif, listeDistincte, produitCollectif, type ProduitCollectif } from './contexte-collectif.js';
import { fermer, ouvrir, pieceFictive, sms, utilisateur } from './outils.js';

let c: Contexte, gs: Acteur, gs2: Acteur, gp: Acteur, comptable: Acteur, p: ProduitCollectif;
const T = aujourdhui();
const codeDe = async (tiersId: string) => sms.dernier(await telephone(tiersId))!.texte.match(/code (\d{6})/)![1]!;
const valider = (qui: Acteur, id: string) => transaction(qui.utilisateurId, q => decider(q, qui, id, 'VALIDE'));
const solde = async (numero: string, tiersId?: string) => Number((await getPool().query(
  `SELECT COALESCE(sum(l.debit - l.credit), 0)::bigint AS s FROM ligne_ecriture l JOIN compte k ON k.id = l.compte_id LEFT JOIN compte_auxiliaire a ON a.id = l.compte_auxiliaire_id
    WHERE k.numero = $1 AND ($2::uuid IS NULL OR a.tiers_id = $2)`, [normaliserNumero(numero), tiersId ?? null])).rows[0].s);

async function anciennete(policeId: string) {
  for (const t of ['police_assure', 'adhesion']) await getPool().query(`UPDATE ${t} SET date_entree = date_entree - 90 WHERE police_id = $1`, [policeId]);
  await getPool().query('UPDATE police_periode SET date_debut = date_debut - 90 WHERE police_id = $1', [policeId]);
}
async function declarer(d: Partial<Declaration> & Pick<Declaration, 'declarantTiersId' | 'policeId' | 'victimeId'>) {
  const x: Declaration = { type: 'ACCIDENT_SOINS', dateEvenement: ajouterJours(T, -2), lieu: 'Route Le Prince', circonstances: 'Collision entre une moto et un véhicule', ...d };
  const pr = await transaction(c.agentU.utilisateurId, q => preparerDeclaration(q, c.agentU, x, { assiste: true }));
  const r = await transaction(c.agentU.utilisateurId, async q => confirmerDeclaration(q, c.agentU, pr.declarationId, await codeDe(x.declarantTiersId)));
  if (r instanceof Refus) throw r.erreur;
  for (const pc of (await ficheSinistre(getPool(), r.sinistreId)).pieces as { id: string }[]) {
    await transaction(c.agentU.utilisateurId, async q => deposerPieceSinistre(q, c.agentU, r.sinistreId, { pieceExigeeId: pc.id, documentId: await pieceFictive('sinistre') }));
  }
  return r;
}
/** Instruction jusqu'à l'acceptation validée : calcul de chaque garantie, décision, validations. */
async function accepter(sinistreId: string, calcul: { fraisReels?: number } = {}) {
  for (const g of (await ficheSinistre(getPool(), sinistreId)).garanties as { id: string }[]) await transaction(gs.utilisateurId, q => calculerGarantie(q, gs, g.id, calcul));
  const d = await transaction(gs.utilisateurId, q => proposerDecision(q, gs, sinistreId, { decision: 'ACCEPTE', motif: 'Sinistre garanti' }));
  await valider(gs2, d.demandeId);
  if (d.niveaux > 1) await valider(c.daf, d.demandeId);
}
async function coordonnees(tiersId: string) {
  const ch = new MoteurChiffrement(new GardienLocal(Buffer.alloc(32, 7)));
  const k = await transaction(c.admin.utilisateurId, q => proposerCoordonnee(q, c.admin, ch, { tiersId, type: 'MONNAIE_ELECTRONIQUE', etablissement: 'Orange Money', numero: `+22462${String(randomBytes(4).readUInt32BE(0) % 10_000_000).padStart(7, '0')}`, intitule: 'Bénéficiaire' }));
  await valider(comptable, k.demandeValidation);
  await getPool().query(`UPDATE coordonnee_paiement SET carence_jusqu_au = NULL WHERE tiers_id = $1`, [tiersId]);
}
/** Acceptation d'une part par son signataire (bénéficiaire ou représentant légal), en ligne. */
async function accepterEnLigne(partId: string, signataire: string) {
  await transaction(null, q => demanderAcceptationPart(q, new Acteur(null), partId, { tiersId: signataire }));
  const r = await transaction(null, async q => accepterPart(q, new Acteur(null), partId, await codeDe(signataire), { tiersId: signataire }));
  if (r instanceof Refus) throw r.erreur;
}
/** Ordonnancement, validation DAF et exécution par la Trésorerie de tous les ordres du dossier. */
async function payer(sinistreId: string) {
  const o = await transaction(gs.utilisateurId, q => ordonnerReglements(q, gs, sinistreId));
  const ordres = (await getPool().query(
    `SELECT o.id, o.demande_validation_id FROM ordre_paiement o JOIN beneficiaire_reglement br ON br.ordre_paiement_id = o.id JOIN offre_indemnite oi ON oi.id = br.offre_id
      WHERE oi.sinistre_id = $1 AND o.statut = 'ORDONNANCE'`, [sinistreId])).rows;
  for (const x of ordres) {
    await valider(c.daf, x.demande_validation_id);
    await transaction(c.tresorier.utilisateurId, q => executerOrdre(q, c.tresorier, x.id, { banque: 'OM' }));
  }
  return o;
}

beforeAll(async () => {
  await ouvrir();
  c = await preparer();
  gs = await utilisateur(c.admin, 'gest.sinistres', [{ code: 'GEST_SINISTRES' }], c.dg);
  gs2 = await utilisateur(c.admin, 'chef.sinistres', [{ code: 'GEST_SINISTRES' }], c.dg);
  gp = await utilisateur(c.admin, 'gest.collectif', [{ code: 'GEST_PRODUCTION' }], c.dg);
  comptable = await utilisateur(c.admin, 'comptable', [{ code: 'COMPTABLE' }], c.dg);
  p = await produitCollectif(c);
}, 120_000);
afterAll(fermer);

describe('Offre et répartition (SIN-RG-030, 031, 038 ; CA-SIN-04, 05, 12)', () => {
  it('CA-SIN-04 : capital de 346 500 000 réparti à 30 % et 4 × 17,5 % : une part de 103 950 000 et quatre de 60 637 500', () => {
    expect(repartir(346_500_000, [30, 17.5, 17.5, 17.5, 17.5])).toEqual([103_950_000, 60_637_500, 60_637_500, 60_637_500, 60_637_500]);
    expect(repartir(100, [1, 1, 1]).reduce((s, x) => s + x, 0)).toBe(100);
  });

  it('décès : une dette par bénéficiaire à l\'acceptation (EVT-10) ; part du mineur sans représentant conservée jusqu\'au tuteur (CA-SIN-12) ; tout payé : dossier clos, provision nulle (CA-SIN-05)', async () => {
    const L = listeDistincte('+2246227001');
    const k = await contratCollectif(c, gp, p, L.liste);
    await anciennete(k.policeId);
    const defunt = (await getPool().query(`SELECT ad.tiers_id FROM adhesion ad JOIN tiers t ON t.id = ad.tiers_id WHERE ad.police_id = $1 AND t.nom = $2`, [k.policeId, L.nom])).rows[0].tiers_id;
    const veuve = (await getPool().query(`SELECT pa.tiers_id FROM police_assure pa JOIN tiers t ON t.id = pa.tiers_id WHERE pa.police_id = $1 AND t.nom = $2 AND pa.qualite <> 'ADHERENT'`, [k.policeId, L.nom])).rows[0].tiers_id;
    await getPool().query(`UPDATE tiers SET telephone = '+224629990001', telephone_verifie = true WHERE id = $1`, [veuve]);
    const e1 = await personne(c.admin, 'ENFANT UN', '2001-01-01', true), e2 = await personne(c.admin, 'ENFANT DEUX', '2003-03-03', true);
    const m1 = await personne(c.admin, 'MINEUR UN', '2014-04-04'), m2 = await personne(c.admin, 'MINEUR DEUX', '2016-06-06');
    const r = await declarer({ declarantTiersId: k.representant, policeId: k.policeId, victimeId: defunt, type: 'DECES_ACCIDENTEL' });
    await accepter(r.sinistreId);
    expect((await ficheSinistre(getPool(), r.sinistreId))).toMatchObject({ statut: 'ACCEPTE', provision_courante: 10_000_000 });
    const liste = [{ tiersId: veuve, quotite: 30 }, ...[e1, e2, m1, m2].map(tiersId => ({ tiersId, quotite: 17.5 }))];
    await expect(transaction(gs.utilisateurId, q => etablirOffre(q, gs, r.sinistreId, {}))).rejects.toMatchObject({ code: 'BENEFICIAIRES_REQUIS' });
    await expect(transaction(gs.utilisateurId, q => etablirOffre(q, gs, r.sinistreId, { beneficiaires: liste }))).rejects.toMatchObject({ code: 'REPRESENTANT_REQUIS' });
    const o = await transaction(gs.utilisateurId, q => etablirOffre(q, gs, r.sinistreId, { beneficiaires: liste, representants: { [m1]: veuve, [m2]: null } }));
    expect(o.total).toBe(10_000_000);
    expect(o.parts.map(x => x.montant).sort((a, b) => b - a)).toEqual([3_000_000, 1_750_000, 1_750_000, 1_750_000, 1_750_000]);
    expect(o.parts.filter(x => x.bloque)).toHaveLength(1);
    const reg = await reglementDuDossier(getPool(), r.sinistreId);
    const partDe = (t: string) => (reg.parts as { id: string; tiers_id: string }[]).find(x => x.tiers_id === t)!.id;
    // La veuve accepte sa part et celle du mineur qu'elle représente ; un tiers ne peut accepter la part d'un autre
    await expect(transaction(null, q => demanderAcceptationPart(q, new Acteur(null), partDe(e1), { tiersId: veuve }))).rejects.toMatchObject({ code: 'INTERDIT' });
    await expect(transaction(null, q => demanderAcceptationPart(q, new Acteur(null), partDe(m2), { tiersId: veuve }))).rejects.toMatchObject({ code: 'TUTELLE_ATTENDUE' });
    for (const [part, sig] of [[partDe(veuve), veuve], [partDe(m1), veuve], [partDe(e1), e1]] as const) await accepterEnLigne(part, sig);
    expect((await ficheSinistre(getPool(), r.sinistreId)).statut).toBe('ACCEPTE');
    await accepterEnLigne(partDe(e2), e2);
    // Toutes les parts acceptables acceptées : la part du mineur sans représentant est constatée en compte
    expect(await ficheSinistre(getPool(), r.sinistreId)).toMatchObject({ statut: 'OFFRE_ACCEPTEE', provision_courante: 0 });
    expect(await solde('60212')).toBeGreaterThanOrEqual(10_000_000);
    expect(await solde('4161', veuve)).toBe(-3_000_000);
    expect(await solde('4161', m2)).toBe(-1_750_000);
    // Paiement : à la veuve pour elle et pour le mineur qu'elle représente, aux enfants majeurs ; rien pour le mineur sans tuteur
    for (const t of [veuve, e1, e2]) await coordonnees(t);
    expect((await payer(r.sinistreId)).ordonnes).toHaveLength(4);
    expect(await solde('4161', veuve)).toBe(0);
    expect(await solde('4161', m1)).toBe(0);
    expect(await ficheSinistre(getPool(), r.sinistreId)).toMatchObject({ statut: 'EN_PAIEMENT' });
    // Décision de justice désignant le tuteur : il accepte, la part lui est versée, le dossier se clôt
    const tuteur = await personne(c.admin, 'TUTEUR', '1970-07-07', true);
    await transaction(gs.utilisateurId, async q => designerTuteur(q, gs, partDe(m2), { tuteurTiersId: tuteur, decisionDocumentId: await pieceFictive('sinistre') }));
    await accepterEnLigne(partDe(m2), tuteur);
    await coordonnees(tuteur);
    await payer(r.sinistreId);
    expect(await solde('4161', m2)).toBe(0);
    const f = await ficheSinistre(getPool(), r.sinistreId);
    expect(f).toMatchObject({ statut: 'CLOS', provision_courante: 0 });
    expect(f.clos_le).toBeTruthy();
  });
});

describe('Recours, réouverture et provision (SIN-RG-021, 033, 035 ; CA-SIN-11)', () => {
  it('CA-SIN-11 : accident avec tiers responsable, indemnité versée : recours à concurrence des sommes versées, reconnu puis encaissé (EVT-25), relances', async () => {
    const pol = await emettrePolice(c, 'DIALLO');
    await anciennete(pol.policeId);
    const r = await declarer({ declarantTiersId: pol.souscripteur, policeId: pol.policeId, victimeId: pol.souscripteur });
    await accepter(r.sinistreId, { fraisReels: 2_500_000 });
    await expect(transaction(gs.utilisateurId, q => ouvrirRecours(q, gs, r.sinistreId, { tiersResponsableId: pol.souscripteur, motif: 'Avant paiement' }))).rejects.toMatchObject({ code: 'MONTANT_INVALIDE' });
    const o = await transaction(gs.utilisateurId, q => etablirOffre(q, gs, r.sinistreId));
    expect(sms.dernier(await telephone(pol.souscripteur))!.texte).toContain('une indemnité de 2 000 000 GNF vous est proposée');
    await accepterEnLigne(o.parts[0]!.id, pol.souscripteur);
    await coordonnees(pol.souscripteur);
    await payer(r.sinistreId);
    expect((await ficheSinistre(getPool(), r.sinistreId)).statut).toBe('CLOS');
    const assureur = await transaction(c.admin.utilisateurId, q => creerTiers(q, c.admin, { nature: 'MORALE', nom: 'ASSURANCES DU TIERS', telephone: '+224621777001' }));
    const rec = await transaction(gs.utilisateurId, q => ouvrirRecours(q, gs, r.sinistreId, { tiersResponsableId: assureur, motif: 'Conducteur du véhicule responsable, assuré chez ASSURANCES DU TIERS' }));
    expect(rec.montant).toBe(2_000_000);
    await expect(transaction(gs.utilisateurId, q => ouvrirRecours(q, gs, r.sinistreId, { tiersResponsableId: assureur, motif: 'Doublon' }))).rejects.toMatchObject({ code: 'MONTANT_INVALIDE' });
    await transaction(gs.utilisateurId, async q => reconnaitreRecours(q, gs, rec.id, { montant: 2_000_000, pieceDocumentId: await pieceFictive('sinistre') }));
    expect(await solde('4162', assureur)).toBe(2_000_000);
    expect(await solde('7581')).toBe(-2_000_000);
    await transaction(c.tresorier.utilisateurId, async q => encaisserRecours(q, c.tresorier, rec.id, { montant: 500_000, banque: 'OM', reference: 'VIR-REC-1', pieceDocumentId: await pieceFictive('sinistre') }));
    await getPool().query(`UPDATE recours SET derniere_relance_le = now() - interval '20 days' WHERE id = $1`, [rec.id]);
    expect((await transaction(null, q => relancerRecours(q))).relances).toBe(1);
    expect(sms.dernier('+224621777001')!.texte).toContain('1 500 000 GNF restent dus');
    const fin = await transaction(c.tresorier.utilisateurId, async q => encaisserRecours(q, c.tresorier, rec.id, { montant: 1_500_000, banque: 'OM', reference: 'VIR-REC-2', pieceDocumentId: await pieceFictive('sinistre') }));
    expect(fin.solde).toBe(true);
    expect(await solde('4162', assureur)).toBe(0);
    expect((await reglementDuDossier(getPool(), r.sinistreId)).recours).toEqual([expect.objectContaining({ statut: 'ENCAISSE', montant_encaisse: 2_000_000 })]);
    // Réouverture motivée, validée par un second gestionnaire
    const d = await transaction(gs.utilisateurId, q => demanderReouverture(q, gs, r.sinistreId, 'Aggravation : nouvelle intervention chirurgicale'));
    await valider(gs2, d.demandeId);
    expect((await ficheSinistre(getPool(), r.sinistreId)).statut).toBe('ROUVERT');
  });

  it('provision pour sinistres à payer : provision des dossiers ouverts à la date d\'arrêté', async () => {
    const pol = await emettrePolice(c, 'SOUMAH');
    await anciennete(pol.policeId);
    const r = await declarer({ declarantTiersId: pol.souscripteur, policeId: pol.policeId, victimeId: pol.souscripteur });
    const l = await dossiersAProvisionner(getPool(), T);
    expect(l.find(x => x.sinistre_id === r.sinistreId)).toMatchObject({ montant: 1_000_000 });
    expect(l.every(x => Number(x.montant) > 0)).toBe(true);
    expect((await dossiersAProvisionner(getPool(), ajouterJours(T, -1))).find(x => x.sinistre_id === r.sinistreId)).toBeUndefined();
  });
});
