/** Lot 4, sous-lot 4.5 – Instruction et décision des sinistres : CA-SIN-01, 03 ; SIN-RG-020 à 025. */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { getPool, transaction } from '../src/db/pool.js';
import { ajouterJours, aujourdhui } from '../src/noyau/dates.js';
import { Acteur } from '../src/noyau/acteur.js';
import { Refus } from '../src/modules/auth/service.js';
import { decider } from '../src/moteurs/validation.js';
import { confirmerDeclaration, corbeilleSinistres, deposerPieceSinistre, ficheSinistre, preparerDeclaration, type Declaration } from '../src/modules/sinistres/declaration.js';
import {
  calculerGarantie, contesterRejet, demanderExpertise, enregistrerConclusions, expertisesDuDossier, instructionDuDossier, proposerDecision, reevaluerProvision,
} from '../src/modules/sinistres/instruction.js';
import { emettrePolice, personne, preparer, telephone, type Contexte } from './contexte-production.js';
import { contratCollectif, listeDistincte, produitCollectif, type ProduitCollectif } from './contexte-collectif.js';
import { fermer, ouvrir, pieceFictive, sms, utilisateur } from './outils.js';

let c: Contexte, gs: Acteur, gs2: Acteur, gp: Acteur, p: ProduitCollectif;
const T = aujourdhui();
const codeDe = async (tiersId: string) => sms.dernier(await telephone(tiersId))!.texte.match(/code (\d{6})/)![1]!;

/** Police émise il y a 90 jours (victime entrée au contrat avant l'accident). */
async function anciennete(policeId: string, jours = 90) {
  await getPool().query('UPDATE police_assure SET date_entree = date_entree - $2::int WHERE police_id = $1', [policeId, jours]);
  await getPool().query('UPDATE police_periode SET date_debut = date_debut - $2::int WHERE police_id = $1', [policeId, jours]);
  await getPool().query('UPDATE adhesion SET date_entree = date_entree - $2::int WHERE police_id = $1', [policeId, jours]);
}
async function declarer(d: Partial<Declaration> & Pick<Declaration, 'declarantTiersId' | 'policeId' | 'victimeId'>) {
  const x: Declaration = { type: 'ACCIDENT_SOINS', dateEvenement: ajouterJours(T, -2), lieu: 'Kaloum', circonstances: 'Chute sur un chantier', ...d };
  const pr = await transaction(c.agentU.utilisateurId, q => preparerDeclaration(q, c.agentU, x, { assiste: true }));
  const r = await transaction(c.agentU.utilisateurId, async q => confirmerDeclaration(q, c.agentU, pr.declarationId, await codeDe(x.declarantTiersId)));
  if (r instanceof Refus) throw r.erreur;
  return r as Exclude<typeof r, Refus> & { rejetPropose: boolean; precoce: boolean; provision: number };
}
async function completer(sinistreId: string) {
  for (const x of (await ficheSinistre(getPool(), sinistreId)).pieces as { id: string; recue: boolean }[]) {
    if (!x.recue) await transaction(c.agentU.utilisateurId, async q => deposerPieceSinistre(q, c.agentU, sinistreId, { pieceExigeeId: x.id, documentId: await pieceFictive('sinistre') }));
  }
}
const garanties = async (sinistreId: string) => (await ficheSinistre(getPool(), sinistreId)).garanties as { id: string; code: string }[];
const valider = (qui: Acteur, demandeId: string, decision: 'VALIDE' | 'REJETE' = 'VALIDE', motif?: string) => transaction(qui.utilisateurId, q => decider(q, qui, demandeId, decision, motif));

beforeAll(async () => {
  await ouvrir();
  c = await preparer();
  gs = await utilisateur(c.admin, 'gest.sinistres', [{ code: 'GEST_SINISTRES' }], c.dg);
  gs2 = await utilisateur(c.admin, 'chef.sinistres', [{ code: 'GEST_SINISTRES' }], c.dg);
  gp = await utilisateur(c.admin, 'gest.collectif', [{ code: 'GEST_PRODUCTION' }], c.dg);
  p = await produitCollectif(c);
}, 120_000);
afterAll(fermer);

describe('Contrôles à l\'ouverture et provision (SIN-RG-020, 021 ; CA-SIN-01)', () => {
  it('CA-SIN-01 : accident pendant la suspension de la police : dossier ouvert, alerte « police non active à la date » et rejet proposé', async () => {
    const pol = await emettrePolice(c, 'SANGARE');
    await anciennete(pol.policeId);
    const qt = (await getPool().query('SELECT id FROM quittance WHERE police_id = $1 LIMIT 1', [pol.policeId])).rows[0].id;
    await getPool().query(`INSERT INTO mise_en_demeure (police_id, quittance_id, lettre_document_id, envoyee_le, suspension_le, resiliation_possible_le, statut)
      VALUES ($1,$2,$3,$4,$5,$6,'EN_COURS')`, [pol.policeId, qt, await pieceFictive(), ajouterJours(T, -40), ajouterJours(T, -10), ajouterJours(T, 5)]);
    await getPool().query(`UPDATE police SET statut = 'SUSPENDUE' WHERE id = $1`, [pol.policeId]);
    const r = await declarer({ declarantTiersId: pol.souscripteur, policeId: pol.policeId, victimeId: pol.souscripteur });
    expect(r.rejetPropose).toBe(true);
    const i = await instructionDuDossier(getPool(), gs, r.sinistreId);
    expect(i.rejet_propose).toContain('Police active à la date : non');
    expect(i.rejet_propose).toContain('suspendue');
    expect((i.controles as { code: string; ok: boolean }[]).find(x => x.code === 'POLICE_ACTIVE')!.ok).toBe(false);
    expect((await ficheSinistre(getPool(), r.sinistreId)).statut).toBe('INCOMPLET');
    const l = await corbeilleSinistres(getPool(), {});
    expect(l.find(x => x.numero === r.numero)).toMatchObject({ rejet_propose: expect.stringContaining('Police active') });
    // Accident survenu avant la suspension : aucun rejet proposé
    const avant = await declarer({ declarantTiersId: pol.souscripteur, policeId: pol.policeId, victimeId: pol.souscripteur, dateEvenement: ajouterJours(T, -20), type: 'INCAPACITE_TEMPORAIRE' });
    expect((await instructionDuDossier(getPool(), gs, avant.sinistreId)).controles).toContainEqual(expect.objectContaining({ code: 'POLICE_ACTIVE', ok: true }));
  });

  it('provision d\'ouverture au barème ; réévaluation motivée, au-delà du seuil validée par la DAF ; sinistre précoce signalé', async () => {
    const pol = await emettrePolice(c, 'CAMARA');
    await anciennete(pol.policeId, 10);
    const r = await declarer({ declarantTiersId: pol.souscripteur, policeId: pol.policeId, victimeId: pol.souscripteur });
    expect(r).toMatchObject({ rejetPropose: false, precoce: true, provision: 1_000_000 });
    await expect(transaction(gs.utilisateurId, q => reevaluerProvision(q, gs, r.sinistreId, { montant: 2_000_000, motif: '' }))).rejects.toMatchObject({ code: 'MOTIF_REQUIS' });
    expect(await transaction(gs.utilisateurId, q => reevaluerProvision(q, gs, r.sinistreId, { montant: 3_000_000, motif: 'Devis de chirurgie reçu' }))).toEqual({ aValider: false });
    const v = await transaction(gs.utilisateurId, q => reevaluerProvision(q, gs, r.sinistreId, { montant: 9_000_000, motif: 'Hospitalisation prolongée' }));
    expect(v.aValider).toBe(true);
    expect((await ficheSinistre(getPool(), r.sinistreId)).provision_courante).toBe(3_000_000);
    await expect(transaction(gs.utilisateurId, q => reevaluerProvision(q, gs, r.sinistreId, { montant: 4_000_000, motif: 'Autre' }))).rejects.toMatchObject({ code: 'REEVALUATION_EN_ATTENTE' });
    await valider(c.daf, v.demandeId!);
    expect((await ficheSinistre(getPool(), r.sinistreId)).provision_courante).toBe(9_000_000);
    const h = (await instructionDuDossier(getPool(), gs, r.sinistreId)).provisions as { nouvelle_valeur: string; statut: string; auteur: string | null }[];
    expect(h.map(x => [Number(x.nouvelle_valeur), x.statut, x.auteur])).toEqual([[1_000_000, 'APPLIQUE', null], [3_000_000, 'APPLIQUE', 'gest.sinistres'], [9_000_000, 'APPLIQUE', 'gest.sinistres']]);
  });
});

describe('Expertise et calcul (SIN-RG-022, 023)', () => {
  it('expertise : conclusions chiffrées, lues par le gestionnaire sinistres seulement ; frais de soins au taux dans la limite du plafond', async () => {
    const L = listeDistincte('+2246226001');
    const k = await contratCollectif(c, gp, p, L.liste);
    await anciennete(k.policeId);
    const victime = (await getPool().query(`SELECT ad.tiers_id FROM adhesion ad JOIN tiers t ON t.id = ad.tiers_id WHERE ad.police_id = $1 AND t.nom = $2`, [k.policeId, L.nom])).rows[0].tiers_id;
    const r = await declarer({ declarantTiersId: k.representant, policeId: k.policeId, victimeId: victime });
    const expert = await personne(c.admin, 'DOCTEUR EXPERT', '1965-05-05');
    const e = await transaction(gs.utilisateurId, q => demanderExpertise(q, gs, r.sinistreId, { expertTiersId: expert, objet: 'Évaluer les séquelles du poignet' }));
    await transaction(gs.utilisateurId, q => enregistrerConclusions(q, gs, e.id, 'Fracture consolidée, aucune séquelle fonctionnelle'));
    const brut = (await getPool().query('SELECT conclusions FROM expertise WHERE id = $1', [e.id])).rows[0].conclusions as Buffer;
    expect(brut.toString('utf8')).not.toContain('Fracture');
    expect((await expertisesDuDossier(getPool(), gs, r.sinistreId))[0]!.conclusions).toBe('Fracture consolidée, aucune séquelle fonctionnelle');
    expect((await expertisesDuDossier(getPool(), c.daf, r.sinistreId))[0]!.conclusions).toBe('Réservé au secret médical');
    const [soins] = await garanties(r.sinistreId);
    await expect(transaction(gs.utilisateurId, q => calculerGarantie(q, gs, soins!.id, {}))).rejects.toMatchObject({ code: 'FRAIS_REQUIS' });
    expect(await transaction(gs.utilisateurId, q => calculerGarantie(q, gs, soins!.id, { fraisReels: 20_000_000 }))).toMatchObject({ montant: 8_000_000, detail: expect.stringContaining('plafond') });
    expect((await transaction(gs.utilisateurId, q => calculerGarantie(q, gs, soins!.id, { fraisReels: 3_000_000 }))).montant).toBe(2_400_000);
    expect((await ficheSinistre(getPool(), r.sinistreId)).statut).toBe('INCOMPLET');
  });
});

describe('Décision (SIN-RG-024, 025 ; CA-SIN-03)', () => {
  it('acceptation sous le seuil : validée par un second gestionnaire, jamais par l\'instructeur ; dossier complet et calcul exigés', async () => {
    const pol = await emettrePolice(c, 'BARRY');
    await anciennete(pol.policeId);
    const r = await declarer({ declarantTiersId: pol.souscripteur, policeId: pol.policeId, victimeId: pol.souscripteur });
    await expect(transaction(gs.utilisateurId, q => proposerDecision(q, gs, r.sinistreId, { decision: 'ACCEPTE', motif: 'Accident garanti' }))).rejects.toMatchObject({ code: 'DOSSIER_INCOMPLET' });
    await completer(r.sinistreId);
    await expect(transaction(gs.utilisateurId, q => proposerDecision(q, gs, r.sinistreId, { decision: 'ACCEPTE', motif: 'Accident garanti' }))).rejects.toMatchObject({ code: 'CALCUL_INCOMPLET' });
    const [soins] = await garanties(r.sinistreId);
    await transaction(gs.utilisateurId, q => calculerGarantie(q, gs, soins!.id, { fraisReels: 2_500_000 }));
    const d = await transaction(gs.utilisateurId, q => proposerDecision(q, gs, r.sinistreId, { decision: 'ACCEPTE', motif: 'Accident garanti' }));
    expect(d).toMatchObject({ niveaux: 1, montant: 2_000_000 });
    expect((await ficheSinistre(getPool(), r.sinistreId)).statut).toBe('EN_DECISION');
    await expect(valider(gs, d.demandeId)).rejects.toMatchObject({ code: 'INTERDIT' });
    await valider(gs2, d.demandeId);
    const f = await ficheSinistre(getPool(), r.sinistreId);
    expect(f).toMatchObject({ statut: 'ACCEPTE', provision_courante: 2_000_000 });
    expect(sms.dernier(await telephone(pol.souscripteur))!.texte).toContain('accepté pour 2 000 000 GNF');
  });

  it('CA-SIN-03 : décision au-delà du seuil du gestionnaire : DAF exigée après le second gestionnaire', async () => {
    const L = listeDistincte('+2246226002');
    const k = await contratCollectif(c, gp, p, L.liste);
    await anciennete(k.policeId);
    const victime = (await getPool().query(`SELECT ad.tiers_id FROM adhesion ad JOIN tiers t ON t.id = ad.tiers_id WHERE ad.police_id = $1 AND t.nom = $2`, [k.policeId, L.nom])).rows[0].tiers_id;
    const r = await declarer({ declarantTiersId: k.representant, policeId: k.policeId, victimeId: victime, type: 'DECES_ACCIDENTEL' });
    expect(r.provision).toBe(10_000_000);
    await completer(r.sinistreId);
    const [deces] = await garanties(r.sinistreId);
    expect((await transaction(gs.utilisateurId, q => calculerGarantie(q, gs, deces!.id, {}))).montant).toBe(10_000_000);
    const d = await transaction(gs.utilisateurId, q => proposerDecision(q, gs, r.sinistreId, { decision: 'ACCEPTE', motif: 'Décès accidentel garanti' }));
    expect(d.niveaux).toBe(2);
    await valider(gs2, d.demandeId);
    expect((await ficheSinistre(getPool(), r.sinistreId)).statut).toBe('EN_DECISION');
    await expect(valider(gs2, d.demandeId)).rejects.toMatchObject({ code: 'INTERDIT' });
    await valider(c.daf, d.demandeId);
    expect((await ficheSinistre(getPool(), r.sinistreId)).statut).toBe('ACCEPTE');
  });

  it('rejet : clause exigée, lettre motivée et SMS, provision ramenée à zéro ; refus du valideur : retour en instruction ; réclamation du déclarant', async () => {
    const pol = await emettrePolice(c, 'TOURE');
    await anciennete(pol.policeId);
    const r = await declarer({ declarantTiersId: pol.souscripteur, policeId: pol.policeId, victimeId: pol.souscripteur });
    await expect(transaction(gs.utilisateurId, q => proposerDecision(q, gs, r.sinistreId, { decision: 'REJETE', motif: 'Maladie, pas un accident' }))).rejects.toMatchObject({ code: 'CLAUSE_REQUISE' });
    const prop = () => transaction(gs.utilisateurId, q => proposerDecision(q, gs, r.sinistreId, { decision: 'REJETE', motif: 'Affection d\'origine maladive, pas un accident', clause: 'Conditions générales, art. 1 : définition de l\'accident' }));
    const d1 = await prop();
    await valider(gs2, d1.demandeId, 'REJETE', 'Compléter l\'instruction : demander le certificat');
    expect((await ficheSinistre(getPool(), r.sinistreId)).statut).toBe('EN_INSTRUCTION');
    const d2 = await prop();
    await valider(gs2, d2.demandeId);
    const f = await ficheSinistre(getPool(), r.sinistreId);
    expect(f).toMatchObject({ statut: 'REJETE', provision_courante: 0 });
    const i = await instructionDuDossier(getPool(), gs, r.sinistreId);
    expect((i.decisions as { decision: string; lettre_document_id: string | null }[]).at(-1)).toMatchObject({ decision: 'REJETE', lettre_document_id: expect.any(String) });
    expect(sms.dernier(await telephone(pol.souscripteur))!.texte).toContain('n\'est pas pris en charge');
    const intrus = await personne(c.admin, 'INTRUS', '1980-01-01');
    await expect(transaction(null, q => contesterRejet(q, new Acteur(null), { tiersId: intrus, sinistreId: r.sinistreId, description: 'Je conteste' }))).rejects.toMatchObject({ code: 'INTERDIT' });
    const rec = await transaction(null, q => contesterRejet(q, new Acteur(null), { tiersId: pol.souscripteur, sinistreId: r.sinistreId, description: 'Le certificat prouve la chute' }));
    expect(rec.numero).toBeTruthy();
    await expect(transaction(null, q => contesterRejet(q, new Acteur(null), { tiersId: pol.souscripteur, sinistreId: r.sinistreId, description: 'Encore' }))).rejects.toMatchObject({ code: 'RECLAMATION_EN_COURS' });
    expect((await instructionDuDossier(getPool(), gs, r.sinistreId)).reclamations).toHaveLength(1);
  });

  it('délai de décision suivi en jours ouvrables depuis le dossier complet', async () => {
    const pol = await emettrePolice(c, 'KOUYATE');
    await anciennete(pol.policeId);
    const r = await declarer({ declarantTiersId: pol.souscripteur, policeId: pol.policeId, victimeId: pol.souscripteur });
    await completer(r.sinistreId);
    await getPool().query(`UPDATE sinistre SET dossier_complet_le = now() - interval '60 days' WHERE id = $1`, [r.sinistreId]);
    const x = (await corbeilleSinistres(getPool(), {})).find(s => s.numero === r.numero)!;
    expect(x.jours_decision).toBeGreaterThan(30);
    expect(x.delai_cible).toBe(30);
  });
});
