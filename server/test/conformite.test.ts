/** Lot 5, sous-lot 5.5 – Conformité avancée : CONF-RG-001 à 008 ; CA-CONF-01 à 04. */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { getPool, transaction } from '../src/db/pool.js';
import type { Acteur } from '../src/noyau/acteur.js';
import { aujourdhui } from '../src/noyau/dates.js';
import { Refus } from '../src/modules/auth/service.js';
import { compteProductionDuBureau, declarerApprovisionnement } from '../src/modules/commercial/comptesProduction.js';
import { accepterRecapitulatif, enregistrerDonnees, ouvrirDossier, presenterRecapitulatif, tarifierDossier } from '../src/modules/production/dossiers.js';
import { emettre } from '../src/modules/production/emission.js';
import { deciderCriblage, importerListe, listerCriblages, scoreCriblage } from '../src/modules/conformite/sanctions.js';
import { deciderVigilance, listerVigilance } from '../src/modules/conformite/vigilance.js';
import { creerDeclaration, lireDeclaration, listerDeclarations, transmettreDeclaration } from '../src/modules/conformite/declarations.js';
import { consentementsDe, enregistrerDemandeDroit, purgerDonnees, registreTraitements, traiterDemandeDroit, validerTransfert } from '../src/modules/conformite/donnees.js';
import { chiffreur } from '../src/modules/sante/carnet.js';
import { emettrePolice, personne, preparer, telephone, type Contexte } from './contexte-production.js';
import { fermer, ouvrir, sms, utilisateur } from './outils.js';

let c: Contexte, conf: Acteur, cpId: string;
const alertes = async (type: string, objetId: string) => (await getPool().query(`SELECT gravite, statut, description FROM alerte_conformite WHERE type = $1 AND objet_id = $2`, [type, objetId])).rows;
const especes = (montant: number) => transaction(c.caissier.utilisateurId, q => declarerApprovisionnement(q, c.caissier, { compteId: cpId, moyen: 'ESPECES_SIEGE', montant }));

beforeAll(async () => {
  await ouvrir();
  c = await preparer();
  conf = await utilisateur(c.admin, 'resp.conformite', [{ code: 'CONFORMITE' }], c.dg);
  cpId = (await compteProductionDuBureau(getPool(), c.bureau)).id;
}, 120_000);
afterAll(fermer);

describe('Criblage des sanctions (CONF-RG-003, CA-CONF-01)', () => {
  it('score : identifiant identique, nom et date de naissance', () => {
    const t = { id: 'x', nom: 'Camara', prenoms: 'Mamadou', date_naissance: '1980-01-01', numero_piece: 'AB 123', nif: null, rccm: null };
    const e = { id: 'e', source: 'S', nom: 'MAMADOU CAMARA', nom_normalise: 'MAMADOU CAMARA', date_naissance: '1980-01-01', identifiants: [] };
    expect(scoreCriblage(t, e)).toBe(100);
    expect(scoreCriblage(t, { ...e, date_naissance: '1990-05-05' })).toBe(80);
    expect(scoreCriblage({ ...t, nom: 'Diallo' }, { ...e, nom: 'X', identifiants: ['ab123'] })).toBe(100);
  });

  it('un tiers présent sur une liste : opérations financières suspendues et alerte ; faux positif : suspension levée', async () => {
    // Liste importée après la création de l'agent : tous les tiers sont criblés
    const agentTiers = (await getPool().query(`SELECT t.id FROM intervenant i JOIN tiers t ON t.id = i.tiers_id WHERE i.id = $1`, [c.agent])).rows[0].id;
    const r = await transaction(conf.utilisateurId, q => importerListe(q, conf, { source: 'ONU', contenu: 'nom;date_naissance;reference\nSOW Test;01/01/1975;QDi.001\nKOUYATE Test;1984-02-02;QDi.002\n' }));
    expect(r).toMatchObject({ entrees: 2, correspondances: 1 });
    expect((await getPool().query('SELECT operations_suspendues FROM tiers WHERE id = $1', [agentTiers])).rows[0].operations_suspendues).toBe(true);
    expect(await alertes('LISTE_SANCTIONS', agentTiers)).toMatchObject([{ gravite: 'FORTE', statut: 'OUVERTE' }]);
    // L'approvisionnement, la restitution et l'émission sont refusés, sans mention des sanctions
    await expect(especes(1_000_000)).rejects.toMatchObject({ code: 'OPERATIONS_SUSPENDUES', message: expect.not.stringMatching(/sanction/i) });
    await expect(emettrePolice(c, 'DIALLO')).rejects.toMatchObject({ code: 'OPERATIONS_SUSPENDUES' });
    // Décision tracée de la Conformité
    const k = (await listerCriblages(getPool(), { statut: 'A_EXAMINER' })).find(x => x.tiers_id === agentTiers)!;
    await expect(transaction(conf.utilisateurId, q => deciderCriblage(q, conf, k.id, { decision: 'FAUX_POSITIF', motif: '' }))).rejects.toMatchObject({ code: 'MOTIF_REQUIS' });
    expect(await transaction(conf.utilisateurId, q => deciderCriblage(q, conf, k.id, { decision: 'FAUX_POSITIF', motif: 'Homonyme : pièce et filiation différentes' }))).toEqual({ operationsSuspendues: false });
    expect(await alertes('LISTE_SANCTIONS', agentTiers)).toMatchObject([{ statut: 'CLOSE' }]);
    await especes(1_000_000);
  });

  it('criblage à la création d\'un tiers ; correspondance confirmée : suspension maintenue', async () => {
    await expect(emettrePolice(c, 'KOUYATE')).rejects.toMatchObject({ code: 'OPERATIONS_SUSPENDUES' });
    const k = (await listerCriblages(getPool(), { statut: 'A_EXAMINER' })).find(x => x.tiers === 'KOUYATE Test')!;
    expect(Number(k.score)).toBeGreaterThanOrEqual(85);
    expect(await transaction(conf.utilisateurId, q => deciderCriblage(q, conf, k.id, { decision: 'CONFIRME', motif: 'Identité confirmée' }))).toEqual({ operationsSuspendues: true });
  });
});

describe('Alertes automatiques (CONF-RG-004, CA-CONF-03)', () => {
  it('trois approvisionnements en espèces juste sous le plafond dans la journée : alerte de fractionnement', async () => {
    await especes(49_000_000);
    await especes(48_000_000);
    expect(await alertes('FRACTIONNEMENT_ESPECES', cpId)).toHaveLength(0);
    await especes(49_500_000);
    expect(await alertes('FRACTIONNEMENT_ESPECES', cpId)).toMatchObject([{ gravite: 'FORTE', statut: 'OUVERTE' }]);
    // Cumul du mois au-delà du plafond (préparation : 100 M + 2 M + 146,5 M) : règle en mode alerte par défaut
    expect((await alertes('PLAFOND_ESPECES', cpId))[0]!.description).toMatch(/cumul du mois/);
  });

  it('plafond par opération en mode bloquant (règle LBC_ESPECES paramétrée)', async () => {
    await getPool().query(`UPDATE regle_legale SET mode = 'BLOQUANT' WHERE code = 'LBC_ESPECES'`);
    await expect(especes(60_000_000)).rejects.toMatchObject({ code: 'PLAFOND_ESPECES' });
    await getPool().query(`UPDATE regle_legale SET mode = 'ALERTE' WHERE code = 'LBC_ESPECES'`);
  });
});

describe('Vigilance (CONF-RG-001, 002)', () => {
  it('personne politiquement exposée : vigilance renforcée, émission après validation du responsable conformité', async () => {
    const s = await personne(c.admin, 'TOURE', '1970-03-03', true);
    await getPool().query('UPDATE tiers SET numero_piece = $2, type_piece = $3 WHERE id = $1', [s, 'PPE-1', 'CNI']);
    const o = await transaction(c.agentU.utilisateurId, q => ouvrirDossier(q, c.agentU, { souscripteurId: s, formuleId: c.formuleId, bureauId: c.bureau }));
    await transaction(c.agentU.utilisateurId, q => enregistrerDonnees(q, c.agentU, o.id, { dateEffet: aujourdhui(), assures: [{ tiersId: s, qualite: 'ASSURE_PRINCIPAL' }], consentementsDeces: [], pieces: [],
      declarationsConformite: { pep: true, origineFonds: 'Salaire' } }, 5));
    await transaction(c.agentU.utilisateurId, q => tarifierDossier(q, c.agentU, o.id));
    const r = await transaction(c.agentU.utilisateurId, q => presenterRecapitulatif(q, c.agentU, o.id));
    const code = sms.dernier(await telephone(s))!.texte.match(/code (\d{6})/)![1]!;
    await transaction(c.agentU.utilisateurId, q => accepterRecapitulatif(q, c.agentU, o.id, r.documentId, code));
    // Déclaration du client validée par le code : fiche mise à jour, dossier de vigilance renforcée à valider, alerte
    expect((await getPool().query('SELECT pep FROM tiers WHERE id = $1', [s])).rows[0].pep).toBe(true);
    const v = (await listerVigilance(getPool(), { statut: 'A_VALIDER' })).find(x => x.tiers_id === s)!;
    expect(v).toMatchObject({ niveau: 'RENFORCEE', origine_fonds: 'Salaire' });
    expect(v.motif).toMatch(/politiquement exposée/);
    expect(await alertes('VIGILANCE_RENFORCEE', v.id)).toHaveLength(1);
    await expect(transaction(c.agentU.utilisateurId, q => emettre(q, c.agentU, o.id))).rejects.toMatchObject({ code: 'VIGILANCE_A_VALIDER' });
    await transaction(conf.utilisateurId, q => deciderVigilance(q, conf, v.id, { decision: 'VALIDE', motif: 'Fonction publique déclarée, revenus cohérents' }));
    expect((await transaction(c.agentU.utilisateurId, q => emettre(q, c.agentU, o.id))).policeId).toBeTruthy();
    expect(await alertes('VIGILANCE_RENFORCEE', v.id)).toMatchObject([{ statut: 'CLOSE' }]);
  });

  it('une souscription ordinaire est en vigilance standard, validée d\'office ; consentements recueillis', async () => {
    const p = await emettrePolice(c, 'BAH');
    expect((await getPool().query(`SELECT niveau, statut FROM dossier_vigilance WHERE tiers_id = $1`, [p.souscripteur])).rows).toEqual([{ niveau: 'STANDARD', statut: 'VALIDE' }]);
    expect((await consentementsDe(getPool(), p.souscripteur)).map(x => x.type).sort()).toEqual(['DONNEES_PERSONNELLES', 'DONNEES_SANTE']);
  });
});

describe('Déclarations de soupçon (CONF-RG-005, CA-CONF-02)', () => {
  it('le responsable conformité déclare, lit et transmet ; un agent du réseau est refusé et la tentative journalisée', async () => {
    const t = await personne(c.admin, 'SYLLA', '1977-07-07');
    const d = await transaction(conf.utilisateurId, q => creerDeclaration(q, conf, { tiersId: t, contenu: 'Versements fractionnés en espèces sans justification économique' }));
    expect(d).toMatchObject({ reference: expect.stringMatching(/^DS-\d{4}-0001$/) });
    // Contenu chiffré en base
    expect(String((await getPool().query('SELECT contenu FROM declaration_soupcon WHERE id = $1', [(d as { id: string }).id])).rows[0].contenu)).not.toMatch(/fractionnés/);
    const id = (d as { id: string }).id;
    expect(await transaction(conf.utilisateurId, q => lireDeclaration(q, conf, id))).toMatchObject({ contenu: expect.stringMatching(/fractionnés/) });
    await transaction(conf.utilisateurId, q => transmettreDeclaration(q, conf, id, aujourdhui()));
    await expect(transaction(conf.utilisateurId, q => transmettreDeclaration(q, conf, id, aujourdhui()))).rejects.toMatchObject({ code: 'DEJA_TRANSMISE' });
    await expect(getPool().query(`UPDATE declaration_soupcon SET tiers_id = $2 WHERE id = $1`, [id, t])).rejects.toThrow(/seule la date de transmission/);
    // CA-CONF-02 : refus, journalisé (la transaction est validée avec l'entrée d'audit)
    const refus = await transaction(c.agentU.utilisateurId, q => lireDeclaration(q, c.agentU, id));
    expect(refus).toBeInstanceOf(Refus);
    expect((refus as Refus).erreur).toMatchObject({ statut: 403 });
    expect(await transaction(c.agentU.utilisateurId, q => listerDeclarations(q, c.agentU))).toBeInstanceOf(Refus);
    const audit = (await getPool().query(`SELECT action, objet_id FROM journal_audit WHERE objet_type = 'declaration_soupcon' AND utilisateur_id = $1`, [c.agentU.utilisateurId])).rows;
    expect(audit).toEqual(expect.arrayContaining([{ action: 'REJET', objet_id: id }, { action: 'REJET', objet_id: null }]));
    // Rien ne transparaît vers le réseau ni le client : aucune notification
    expect((await getPool().query(`SELECT count(*)::int AS n FROM notification WHERE destinataire_tiers_id = $1`, [t])).rows[0].n).toBe(0);
  });
});

describe('Droits des personnes et conservation (CONF-RG-006, 007, CA-CONF-04)', () => {
  it('effacement refusé pendant le contrat ; après, données non nécessaires effacées, identité archivée et isolée, réponse motivée', async () => {
    const p = await emettrePolice(c, 'CAMARA');
    const dem1 = await transaction(conf.utilisateurId, q => enregistrerDemandeDroit(q, conf, { tiersId: p.souscripteur, droit: 'EFFACEMENT' }));
    expect(await transaction(conf.utilisateurId, q => traiterDemandeDroit(q, conf, dem1.id))).toMatchObject({ statut: 'REFUSEE', reponse: expect.stringMatching(/contrat\(s\) en cours/) });
    // Contrat résilié : les pièces comptables (quittance, écritures) ont moins de dix ans
    await getPool().query(`UPDATE police SET statut = 'RESILIEE' WHERE id = $1`, [p.policeId]);
    const dem2 = await transaction(conf.utilisateurId, q => enregistrerDemandeDroit(q, conf, { tiersId: p.souscripteur, droit: 'EFFACEMENT', precisions: 'Ne souhaite plus être client' }));
    const r = await transaction(conf.utilisateurId, q => traiterDemandeDroit(q, conf, dem2.id));
    expect(r).toMatchObject({ statut: 'TRAITEE', documentId: expect.any(String) });
    const t = (await getPool().query(`SELECT nom, telephone, date_naissance, numero_piece, statut, traitement_limite, efface_le FROM tiers WHERE id = $1`, [p.souscripteur])).rows[0];
    expect(t).toMatchObject({ nom: 'CAMARA', telephone: null, date_naissance: null, statut: 'ARCHIVE', traitement_limite: true });
    const a = (await getPool().query(`SELECT id, contenu, conserver_jusqu_au::text AS jusqu_au FROM archive_isolee WHERE tiers_id = $1`, [p.souscripteur])).rows[0];
    expect(Number(a.jusqu_au.slice(0, 4))).toBeGreaterThanOrEqual(Number(aujourdhui().slice(0, 4)) + 10);
    const identite = JSON.parse(await chiffreur().dechiffrer(getPool(), 'conformite', Buffer.from(a.contenu, 'base64'), { table: 'archive_isolee', colonne: 'contenu', id: a.id }));
    expect(identite).toMatchObject({ nom: 'CAMARA', date_naissance: '1984-02-02' });
    expect((await consentementsDe(getPool(), p.souscripteur)).every(x => x.retire_le)).toBe(true);
    const rec = (await getPool().query(`SELECT r.statut, r.reponse FROM reclamation r JOIN demande_droit d ON d.reclamation_id = r.id WHERE d.id = $1`, [dem2.id])).rows[0];
    expect(rec).toMatchObject({ statut: 'REPONDUE', reponse: expect.stringMatching(/archivées séparément/) });
    await expect(transaction(conf.utilisateurId, q => enregistrerDemandeDroit(q, conf, { tiersId: p.souscripteur, droit: 'ACCES' }))).rejects.toMatchObject({ code: 'DEJA_EFFACE' });
  });

  it('sans obligation de conservation : fiche anonymisée ; accès : réponse motivée', async () => {
    const t = await personne(c.admin, 'KEITA', '1990-09-09');
    const acc = await transaction(conf.utilisateurId, q => enregistrerDemandeDroit(q, conf, { tiersId: t, droit: 'ACCES' }));
    await expect(transaction(conf.utilisateurId, q => traiterDemandeDroit(q, conf, acc.id))).rejects.toMatchObject({ code: 'REPONSE_REQUISE' });
    await transaction(conf.utilisateurId, q => traiterDemandeDroit(q, conf, acc.id, { reponse: 'Extrait de vos données remis au bureau' }));
    const ef = await transaction(conf.utilisateurId, q => enregistrerDemandeDroit(q, conf, { tiersId: t, droit: 'EFFACEMENT' }));
    expect(await transaction(conf.utilisateurId, q => traiterDemandeDroit(q, conf, ef.id))).toMatchObject({ statut: 'TRAITEE' });
    expect((await getPool().query('SELECT nom, date_naissance, statut FROM tiers WHERE id = $1', [t])).rows[0]).toMatchObject({ nom: 'DONNÉES EFFACÉES', date_naissance: null, statut: 'ARCHIVE' });
    expect((await getPool().query('SELECT count(*)::int AS n FROM archive_isolee WHERE tiers_id = $1', [t])).rows[0].n).toBe(0);
  });

  it('registre des traitements et transfert hors de Guinée validé ; purge des dossiers non aboutis', async () => {
    const reg = await registreTraitements(getPool());
    const tele = reg.find(x => x.traitement === 'Téléconsultation')!;
    expect(tele).toMatchObject({ transfert_hors_guinee: true, transfert_valide_par: null });
    await transaction(conf.utilisateurId, q => validerTransfert(q, conf, tele.id));
    expect((await registreTraitements(getPool())).find(x => x.id === tele.id)!.transfert_valide_par).toBe('resp.conformite');
    const s = await personne(c.admin, 'BARRY', '1985-05-05', true);
    const o = await transaction(c.agentU.utilisateurId, q => ouvrirDossier(q, c.agentU, { souscripteurId: s, formuleId: c.formuleId, bureauId: c.bureau }));
    await getPool().query(`UPDATE dossier_souscription SET statut = 'EXPIRE' WHERE id = $1`, [o.id]);
    const b = await transaction(conf.utilisateurId, q => purgerDonnees(q, conf, `${Number(aujourdhui().slice(0, 4)) + 3}-01-01`));
    expect(b.dossiers).toBeGreaterThanOrEqual(1);
    expect((await getPool().query('SELECT purge_le IS NOT NULL AS purge, donnees->\'assures\' AS assures FROM dossier_souscription WHERE id = $1', [o.id])).rows[0]).toEqual({ purge: true, assures: [] });
  });
});
