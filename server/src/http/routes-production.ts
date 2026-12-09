/** Production (CDC chapitre 8, sous-lot 2.3) : dossiers de souscription, émission, polices, annulation pour erreur. */
import { Router, type Request } from 'express';
import { z } from 'zod';
import { getPool } from '../db/pool.js';
import { ErreurMetier } from '../noyau/erreurs.js';
import { Refus } from '../modules/auth/service.js';
import {
  accepterRecapitulatif, controlerDossier, enregistrerDonnees, lireDossier, listerDossiers, ouvrirDossier, presenterRecapitulatif, rejeterDossier, soumettreDossier, tarifierDossier,
} from '../modules/production/dossiers.js';
import { emettre, lirePolice, proposerAnnulationErreur, rechercherPolices } from '../modules/production/emission.js';
import { demanderNonRenouvellement, disponibleVersements, lirePoliceVie, policesARenouveler, primeRenouvellement, recevoirVersement, rembourserVersements, renouveler } from '../modules/production/renouvellement.js';
import { ajouterJours, aujourdhui } from '../noyau/dates.js';
import { ajouterAyantDroit, confirmerChangementBeneficiaires, enregistrerAcceptationBeneficiaire, preparerChangementBeneficiaires } from '../modules/production/avenants.js';
import {
  avenantsDePolice, confirmerChangementSouscripteur, delaiRenonciation, preparerChangementSouscripteur, proposerCorrection, proposerResiliation, reglerAvenant, renoncer, retirerAyantDroit,
} from '../modules/production/vieContrat.js';
import { listerImpayes, traiterImpayes, validerEnvoi } from '../modules/production/nonPaiement.js';
import { listerAlertes, traiterAlerte } from '../modules/conformite/alertes.js';
import { changerCollege, declarerEntree, declarerSortie, envoyerNotice } from '../modules/production/effectif.js';
import { abandonnerProposition, etablirRegularisation, exclureAdherent, ordonnerRemboursementRegularisation, regularisationsDe } from '../modules/production/regularisation.js';
import { emettreAppelRenouvellement } from '../modules/production/collectif.js';
import { ajouterAdherent, emettreAppelPrime, ficheCollectif, importerListe, listerCollectifs, proposerContratCollectif, recevoirPaiementAppel } from '../modules/production/collectif.js';
import { produireRapport, rapportsDuContrat } from '../modules/production/rapportCollectif.js';
import { droit, ecrire } from './socle.js';

const uuid = z.string().uuid();

/** Bureaux visibles : bureaux gérés (agent général et son réseau), sinon périmètre ; null = toute la Compagnie. */
async function bureauxVisibles(req: Request): Promise<string[] | null> {
  const r = await getPool().query<{ code: string }>(
    `SELECT DISTINCT b.code FROM utilisateur u JOIN intervenant i ON i.tiers_id = u.tiers_id AND i.statut <> 'SORTI'
       JOIN bureau_gestionnaire g ON g.intervenant_id = COALESCE(i.rattachement_id, i.id) AND g.date_fin IS NULL AND g.supprime_le IS NULL JOIN bureau b ON b.id = g.bureau_id
      WHERE u.id = $1`, [req.acteur.utilisateurId]);
  if (r.rowCount) return r.rows.map(x => x.code);
  return req.perimetre?.bureaux?.length ? req.perimetre.bureaux : null;
}
async function exigerPoliceVisible(req: Request, id: string) {
  const v = await bureauxVisibles(req);
  if (!v) return;
  const b = (await getPool().query<{ code: string }>('SELECT b.code FROM police p JOIN bureau b ON b.id = p.bureau_gestion_id WHERE p.id = $1', [id])).rows[0];
  if (!b || !v.includes(b.code)) throw new ErreurMetier('NON_TROUVE', 'Police introuvable', 404);
}
const paiementAvenant = z.discriminatedUnion('type', [z.object({ type: z.literal('COMPTE_PRODUCTION') }),
  z.object({ type: z.literal('PAIEMENT_DIRECT'), moyen: z.enum(['ESPECES_SIEGE', 'BANQUE', 'MONNAIE_ELECTRONIQUE']), banque: z.string().optional() })]);
const date = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
async function exigerDossierVisible(req: Request, id: string) {
  const d = await lireDossier(getPool(), id);
  const b = (await getPool().query<{ code: string }>('SELECT code FROM bureau WHERE id = $1', [d.bureau_id])).rows[0]!.code;
  const v = await bureauxVisibles(req);
  if (v && !v.includes(b)) throw new ErreurMetier('NON_TROUVE', 'Dossier introuvable', 404);
  return d;
}

export function routesProduction(): Router {
  const r = Router();

  r.get('/dossiers', droit('SOUSCRIPTION', 'CONSULTER'), async (req, res) => {
    const f = z.object({ statut: z.string().optional() }).parse(req.query);
    res.json(await listerDossiers(getPool(), { statut: f.statut, bureaux: await bureauxVisibles(req) }));
  });
  r.post('/dossiers', droit('SOUSCRIPTION', 'CREER'), async (req, res) => {
    const d = z.object({ souscripteurId: uuid, formuleId: uuid, bureauId: uuid, codePrescripteur: z.string().max(40).optional() }).parse(req.body);
    res.status(201).json(await ecrire(req, q => ouvrirDossier(q, req.acteur, d)));
  });
  r.get('/dossiers/:id', droit('SOUSCRIPTION', 'CONSULTER'), async (req, res) => {
    const d = await exigerDossierVisible(req, uuid.parse(req.params.id));
    res.json({ ...d, anomalies: await controlerDossier(getPool(), d) });
  });
  r.put('/dossiers/:id/donnees', droit('SOUSCRIPTION', 'CREER'), async (req, res) => {
    const id = uuid.parse(req.params.id);
    await exigerDossierVisible(req, id);
    const { donnees, etape } = z.object({ donnees: z.unknown(), etape: z.number().int().min(3).max(5) }).parse(req.body);
    await ecrire(req, q => enregistrerDonnees(q, req.acteur, id, donnees, etape));
    res.status(204).end();
  });
  r.post('/dossiers/:id/tarification', droit('SOUSCRIPTION', 'CREER'), async (req, res) => {
    const id = uuid.parse(req.params.id);
    await exigerDossierVisible(req, id);
    res.json(await ecrire(req, q => tarifierDossier(q, req.acteur, id)));
  });
  r.post('/dossiers/:id/recapitulatif', droit('SOUSCRIPTION', 'CREER'), async (req, res) => {
    const id = uuid.parse(req.params.id);
    await exigerDossierVisible(req, id);
    res.json(await ecrire(req, q => presenterRecapitulatif(q, req.acteur, id)));
  });
  r.post('/dossiers/:id/acceptation', droit('SOUSCRIPTION', 'CREER'), async (req, res) => {
    const id = uuid.parse(req.params.id);
    await exigerDossierVisible(req, id);
    const d = z.object({ documentId: uuid, code: z.string().regex(/^\d{6}$/) }).parse(req.body);
    const x = await ecrire(req, q => accepterRecapitulatif(q, req.acteur, id, d.documentId, d.code));
    if (x instanceof Refus) throw x.erreur;
    res.json(x);
  });
  r.post('/dossiers/:id/soumission', droit('SOUSCRIPTION', 'CREER'), async (req, res) => {
    const id = uuid.parse(req.params.id);
    await exigerDossierVisible(req, id);
    await ecrire(req, q => soumettreDossier(q, req.acteur, id));
    res.status(204).end();
  });
  r.post('/dossiers/:id/rejet', droit('SOUSCRIPTION', 'CREER'), async (req, res) => {
    const id = uuid.parse(req.params.id);
    await exigerDossierVisible(req, id);
    const { motif } = z.object({ motif: z.string().min(1) }).parse(req.body);
    await ecrire(req, q => rejeterDossier(q, req.acteur, id, motif));
    res.status(204).end();
  });
  r.post('/dossiers/:id/emission', droit('SOUSCRIPTION', 'CREER'), async (req, res) => {
    const id = uuid.parse(req.params.id);
    await exigerDossierVisible(req, id);
    res.status(201).json(await ecrire(req, q => emettre(q, req.acteur, id)));
  });

  r.get('/polices', droit('SOUSCRIPTION', 'CONSULTER'), async (req, res) => {
    const f = z.object({ recherche: z.string().max(60).optional(), statut: z.string().optional() }).parse(req.query);
    res.json(await rechercherPolices(getPool(), { ...f, bureaux: await bureauxVisibles(req) }));
  });
  r.get('/polices/:id', droit('SOUSCRIPTION', 'CONSULTER'), async (req, res) => {
    const p = await lirePolice(getPool(), uuid.parse(req.params.id));
    const v = await bureauxVisibles(req);
    if (v && !v.includes(p.bureau)) throw new ErreurMetier('NON_TROUVE', 'Police introuvable', 404);
    res.json(p);
  });
  r.post('/polices/:id/annulation-erreur', droit('ANNULATION_ERREUR', 'CREER'), async (req, res) => {
    const { motif } = z.object({ motif: z.string().min(1) }).parse(req.body);
    res.status(201).json(await ecrire(req, q => proposerAnnulationErreur(q, req.acteur, uuid.parse(req.params.id), motif)));
  });
  // ---------------------------------------------------------------- Renouvellement et versements (PR-03, AS-06)
  r.get('/polices-a-renouveler', droit('SOUSCRIPTION', 'CONSULTER'), async (req, res) => {
    const { jours } = z.object({ jours: z.coerce.number().int().min(1).max(120).default(45) }).parse(req.query);
    res.json(await policesARenouveler(getPool(), await bureauxVisibles(req), jours));
  });
  r.get('/polices/:id/renouvellement', droit('SOUSCRIPTION', 'CONSULTER'), async (req, res) => {
    const p = await lirePoliceVie(getPool(), uuid.parse(req.params.id));
    const debut = p.statut === 'ACTIVE' ? ajouterJours(p.echeance, 1) : aujourdhui();
    const { tarif } = await primeRenouvellement(getPool(), p, debut);
    res.json({ echeance: p.echeance, dateDebut: debut, tarif, versements: await disponibleVersements(getPool(), p.id), statut: p.statut, nePasRenouveler: p.ne_pas_renouveler });
  });
  r.post('/polices/:id/renouvellement', droit('SOUSCRIPTION', 'CREER'), async (req, res) => {
    const mode = z.discriminatedUnion('type', [
      z.object({ type: z.literal('COMPTE_PRODUCTION') }),
      z.object({ type: z.literal('PAIEMENT_DIRECT'), moyen: z.enum(['ESPECES_SIEGE', 'BANQUE', 'MONNAIE_ELECTRONIQUE']), banque: z.string().optional(), reference: z.string().max(60).optional() }),
      z.object({ type: z.literal('VERSEMENTS') }),
    ]).parse(req.body);
    res.status(201).json(await ecrire(req, q => renouveler(q, req.acteur, uuid.parse(req.params.id), mode)));
  });
  r.post('/polices/:id/non-renouvellement', droit('SOUSCRIPTION', 'CREER'), async (req, res) => {
    const { motif } = z.object({ motif: z.string().min(1) }).parse(req.body);
    await ecrire(req, q => demanderNonRenouvellement(q, req.acteur, uuid.parse(req.params.id), motif));
    res.status(204).end();
  });
  r.post('/polices/:id/versements', droit('SOUSCRIPTION', 'CREER'), async (req, res) => {
    const d = z.object({ montant: z.number().int().positive(), moyen: z.enum(['MONNAIE_ELECTRONIQUE', 'BUREAU']), banque: z.string().optional(), reference: z.string().max(60).optional() }).parse(req.body);
    res.status(201).json(await ecrire(req, q => recevoirVersement(q, req.acteur, { ...d, policeId: uuid.parse(req.params.id) })));
  });
  r.post('/polices/:id/versements/remboursement', droit('PAIEMENT', 'CREER'), async (req, res) => {
    const d = z.object({ banque: z.string(), pieceDocumentId: uuid }).parse(req.body);
    res.json(await ecrire(req, q => rembourserVersements(q, req.acteur, uuid.parse(req.params.id), d)));
  });
  // ---------------------------------------------------------------- Avenants (PR-04, PR-07)
  r.post('/polices/:id/avenants/ayant-droit', droit('AVENANT', 'CREER'), async (req, res) => {
    const d = z.object({
      tiersId: uuid, qualite: z.enum(['CONJOINT', 'ENFANT']), parentTiersId: uuid.optional(), categorieEnfant: z.enum(['A_CHARGE', 'ETUDIANT', 'HANDICAPE']).optional(),
      paiement: z.discriminatedUnion('type', [z.object({ type: z.literal('COMPTE_PRODUCTION') }),
        z.object({ type: z.literal('PAIEMENT_DIRECT'), moyen: z.enum(['ESPECES_SIEGE', 'BANQUE', 'MONNAIE_ELECTRONIQUE']), banque: z.string().optional() })]),
    }).parse(req.body);
    res.status(201).json(await ecrire(req, q => ajouterAyantDroit(q, req.acteur, uuid.parse(req.params.id), d)));
  });
  r.post('/polices/:id/avenants/beneficiaires', droit('BENEFICIAIRES', 'CREER'), async (req, res) => {
    const { liste } = z.object({ liste: z.array(z.object({ tiersId: uuid, quotite: z.number().positive().max(100), rang: z.number().int().positive() })).min(1) }).parse(req.body);
    res.status(201).json(await ecrire(req, q => preparerChangementBeneficiaires(q, req.acteur, uuid.parse(req.params.id), liste)));
  });
  r.post('/avenants/:id/confirmation', droit('BENEFICIAIRES', 'CREER'), async (req, res) => {
    const { code } = z.object({ code: z.string().regex(/^\d{6}$/) }).parse(req.body);
    const x = await ecrire(req, q => confirmerChangementBeneficiaires(q, req.acteur, uuid.parse(req.params.id), code));
    if (x instanceof Refus) throw x.erreur;
    res.json(x);
  });
  r.post('/polices/:id/beneficiaires/acceptation', droit('BENEFICIAIRES', 'CREER'), async (req, res) => {
    const d = z.object({ tiersId: uuid, preuveBeneficiaireId: uuid, preuveSouscripteurId: uuid, preuveAssureId: uuid.optional() }).parse(req.body);
    await ecrire(req, q => enregistrerAcceptationBeneficiaire(q, req.acteur, { ...d, policeId: uuid.parse(req.params.id) }));
    res.status(204).end();
  });
  // ---------------------------------------------------------------- Vie du contrat : correction, retrait, souscripteur, résiliation, renonciation
  r.get('/polices/:id/avenants', droit('SOUSCRIPTION', 'CONSULTER'), async (req, res) => {
    const id = uuid.parse(req.params.id);
    await exigerPoliceVisible(req, id);
    const p = (await getPool().query<{ produit_id: string; canal: string; emission: string }>(`SELECT produit_id, canal, (cree_le AT TIME ZONE 'Africa/Conakry')::date::text AS emission FROM police WHERE id = $1`, [id])).rows[0];
    if (!p) throw new ErreurMetier('NON_TROUVE', 'Police introuvable', 404);
    const delai = await delaiRenonciation(getPool(), p.produit_id);
    res.json({ avenants: await avenantsDePolice(getPool(), id), renonciation: p.canal === 'EN_LIGNE' ? { delai, limite: ajouterJours(p.emission, delai) } : null });
  });
  r.post('/polices/:id/avenants/correction', droit('AVENANT', 'CREER'), async (req, res) => {
    const id = uuid.parse(req.params.id);
    await exigerPoliceVisible(req, id);
    const d = z.object({ policeAssureId: uuid, dateNaissance: date.optional(), qualite: z.enum(['CONJOINT', 'ENFANT']).optional(), dateEffet: date.optional(),
      motif: z.string().min(1).max(500), pieceDocumentId: uuid.optional(), coordonneeId: uuid.optional() }).parse(req.body);
    res.status(201).json(await ecrire(req, q => proposerCorrection(q, req.acteur, id, d)));
  });
  r.post('/avenants/:id/reglement', droit('AVENANT', 'CREER'), async (req, res) => {
    const paiement = paiementAvenant.parse(req.body);
    res.json(await ecrire(req, q => reglerAvenant(q, req.acteur, uuid.parse(req.params.id), paiement)));
  });
  r.post('/polices/:id/avenants/retrait', droit('AVENANT', 'CREER'), async (req, res) => {
    const id = uuid.parse(req.params.id);
    await exigerPoliceVisible(req, id);
    const d = z.object({ policeAssureId: uuid, motif: z.enum(['DEMANDE', 'DECES']), dateDeces: date.optional(), pieceDocumentId: uuid.optional(), coordonneeId: uuid.optional() }).parse(req.body);
    res.status(201).json(await ecrire(req, q => retirerAyantDroit(q, req.acteur, id, d)));
  });
  r.post('/polices/:id/avenants/souscripteur', droit('AVENANT', 'CREER'), async (req, res) => {
    const id = uuid.parse(req.params.id);
    await exigerPoliceVisible(req, id);
    const d = z.object({ nouveauTiersId: uuid, motif: z.enum(['DECES_SOUSCRIPTEUR', 'ACCORD_PARTIES']) }).parse(req.body);
    res.status(201).json(await ecrire(req, q => preparerChangementSouscripteur(q, req.acteur, id, d)));
  });
  r.post('/avenants/:id/acceptation-souscripteur', droit('AVENANT', 'CREER'), async (req, res) => {
    const { code } = z.object({ code: z.string().regex(/^\d{6}$/) }).parse(req.body);
    const x = await ecrire(req, q => confirmerChangementSouscripteur(q, req.acteur, uuid.parse(req.params.id), code));
    if (x instanceof Refus) throw x.erreur;
    res.json(x);
  });
  r.post('/polices/:id/resiliation', droit('AVENANT', 'CREER'), async (req, res) => {
    const id = uuid.parse(req.params.id);
    await exigerPoliceVisible(req, id);
    const d = z.object({ motif: z.enum(['FRAUDE', 'USURPATION_IDENTITE', 'NON_PAIEMENT']), justification: z.string().min(1).max(1000), pieceDocumentId: uuid.optional(), coordonneeId: uuid.optional() }).parse(req.body);
    res.status(201).json(await ecrire(req, q => proposerResiliation(q, req.acteur, id, d)));
  });
  r.post('/polices/:id/renonciation', droit('AVENANT', 'CREER'), async (req, res) => {
    const id = uuid.parse(req.params.id);
    await exigerPoliceVisible(req, id);
    const d = z.object({ dateDemande: date.optional(), pieceDocumentId: uuid.optional(), coordonneeId: uuid.optional() }).parse(req.body);
    res.status(201).json(await ecrire(req, q => renoncer(q, req.acteur, id, d)));
  });
  // ---------------------------------------------------------------- Impayés, article 30 (PR-06)
  r.get('/impayes', droit('AVENANT', 'CONSULTER'), async (_req, res) => { res.json(await listerImpayes(getPool())); });
  r.post('/impayes/traitement', droit('AVENANT', 'VALIDER'), async (req, res) => { res.json(await ecrire(req, q => traiterImpayes(q, req.acteur))); });
  r.post('/mises-en-demeure/:id/envoi', droit('AVENANT', 'VALIDER'), async (req, res) => {
    const { dateEnvoi } = z.object({ dateEnvoi: date }).parse(req.body);
    res.json(await ecrire(req, q => validerEnvoi(q, req.acteur, uuid.parse(req.params.id), dateEnvoi)));
  });
  // ---------------------------------------------------------------- Alertes de conformité (COM-RG-084)
  r.get('/conformite/alertes', droit('ALERTES_CONFORMITE', 'CONSULTER'), async (req, res) => {
    const { statut } = z.object({ statut: z.string().optional() }).parse(req.query);
    res.json(await listerAlertes(getPool(), { statut }));
  });
  r.post('/conformite/alertes/:id', droit('ALERTES_CONFORMITE', 'MODIFIER'), async (req, res) => {
    const d = z.object({ statut: z.enum(['EN_EXAMEN', 'CLOSE']), decision: z.string().max(2000).optional() }).parse(req.body);
    await ecrire(req, q => traiterAlerte(q, req.acteur, uuid.parse(req.params.id), d));
    res.status(204).end();
  });
  // ---------------------------------------------------------------- contrats collectifs (§ 8.6 ; PROD-RG-030, 031, 080)
  const college = z.object({ code: z.string().regex(/^[A-Za-z0-9]{1,10}$/), libelle: z.string().min(1).max(120), formuleId: uuid, tarifAdulte: z.number().int().positive(), tarifEnfant: z.number().int().nonnegative() });
  const representant = z.object({ tiersId: uuid, fonction: z.string().min(2).max(80), gereEffectif: z.boolean(), declarant: z.boolean() });
  r.get('/collectifs', droit('CONTRAT_COLLECTIF', 'CONSULTER'), async (req, res) => {
    const f = z.object({ statut: z.string().max(20).optional() }).parse(req.query);
    res.json(await listerCollectifs(getPool(), f));
  });
  r.post('/collectifs', droit('CONTRAT_COLLECTIF', 'CREER'), async (req, res) => {
    const d = z.object({ souscripteurId: uuid, produitId: uuid, bureauId: uuid, titulaireId: uuid, dateEffet: z.string().regex(/^\d{4}-\d{2}-\d{2}$/), natureLien: z.string().min(2).max(60),
      adhesionObligatoire: z.boolean(), designationDeleguee: z.boolean().optional(), clauseBeneficiaire: z.string().max(1000).optional(), colleges: z.array(college).min(1).max(20),
      representants: z.array(representant).min(1).max(20) }).parse(req.body);
    res.status(201).json(await ecrire(req, q => proposerContratCollectif(q, req.acteur, d)));
  });
  // ETA-RG-003 : rapport trimestriel anonyme au souscripteur
  r.get('/collectifs/:id/rapports', droit('CONTRAT_COLLECTIF', 'CONSULTER'), async (req, res) => { res.json(await rapportsDuContrat(getPool(), uuid.parse(req.params.id))); });
  r.post('/collectifs/:id/rapports', droit('CONTRAT_COLLECTIF', 'CREER'), async (req, res) => {
    const { trimestre } = z.object({ trimestre: z.string().regex(/^\d{4}-T[1-4]$/) }).parse(req.body);
    res.status(201).json(await ecrire(req, q => produireRapport(q, req.acteur, uuid.parse(req.params.id), trimestre)));
  });
  r.get('/collectifs/titulaires', droit('CONTRAT_COLLECTIF', 'CONSULTER'), async (_req, res) => {
    res.json((await getPool().query(`SELECT i.id, trim(COALESCE(t.prenoms, '') || ' ' || t.nom) AS nom, t.code_tiers AS code FROM intervenant i JOIN tiers t ON t.id = i.tiers_id
                                      WHERE i.role = 'AGENT_GENERAL' AND i.statut = 'ACTIF' ORDER BY t.nom`)).rows);
  });
  r.get('/collectifs/:id', droit('CONTRAT_COLLECTIF', 'CONSULTER'), async (req, res) => { res.json(await ficheCollectif(getPool(), uuid.parse(req.params.id))); });
  r.post('/collectifs/:id/adherents', droit('CONTRAT_COLLECTIF', 'CREER'), async (req, res) => {
    const d = z.object({ tiersId: uuid, college: z.string().max(10), natureLien: z.string().max(60), ayantsDroit: z.array(z.object({ tiersId: uuid, qualite: z.enum(['CONJOINT', 'ENFANT']) })).max(15).optional() }).parse(req.body);
    res.status(201).json(await ecrire(req, q => ajouterAdherent(q, req.acteur, uuid.parse(req.params.id), d)));
  });
  r.post('/collectifs/:id/import', droit('CONTRAT_COLLECTIF', 'CREER'), async (req, res) => {
    const { contenu } = z.object({ contenu: z.string().min(1).max(2_000_000) }).parse(req.body);
    res.json(await ecrire(req, q => importerListe(q, req.acteur, uuid.parse(req.params.id), contenu)));
  });
  r.post('/collectifs/:id/appels', droit('CONTRAT_COLLECTIF', 'CREER'), async (req, res) => { res.status(201).json(await ecrire(req, q => emettreAppelPrime(q, req.acteur, uuid.parse(req.params.id)))); });
  // Mouvements d'effectif déclarés par le gestionnaire (PROD-RG-032, 034)
  const identite = z.object({ nom: z.string().min(1).max(80), prenoms: z.string().max(120).optional(), dateNaissance: z.string().regex(/^\d{4}-\d{2}-\d{2}$/), telephone: z.string().max(20).optional() });
  const entree = z.object({ tiersId: uuid.optional(), identite: identite.optional(), college: z.string().max(10), natureLien: z.string().max(60), dateEffet: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
    ayantsDroit: z.array(z.object({ tiersId: uuid.optional(), identite: identite.optional(), qualite: z.enum(['CONJOINT', 'ENFANT']) })).max(15).optional() });
  const sortie = z.object({ dateEffet: z.string().regex(/^\d{4}-\d{2}-\d{2}$/), motif: z.string().min(3).max(200) });
  r.post('/collectifs/:id/entrees', droit('CONTRAT_COLLECTIF', 'CREER'), async (req, res) => {
    const d = entree.parse(req.body);
    res.status(201).json(await ecrire(req, q => declarerEntree(q, req.acteur, { utilisateurId: req.acteur.utilisateurId! }, uuid.parse(req.params.id), d)));
  });
  r.post('/collectifs/adhesions/:id/sortie', droit('CONTRAT_COLLECTIF', 'CREER'), async (req, res) => {
    const d = sortie.parse(req.body);
    res.json(await ecrire(req, q => declarerSortie(q, req.acteur, { utilisateurId: req.acteur.utilisateurId! }, uuid.parse(req.params.id), d)));
  });
  r.post('/collectifs/adhesions/:id/college', droit('CONTRAT_COLLECTIF', 'CREER'), async (req, res) => {
    const { college } = z.object({ college: z.string().min(1).max(10) }).parse(req.body);
    res.json(await ecrire(req, q => changerCollege(q, req.acteur, { utilisateurId: req.acteur.utilisateurId! }, uuid.parse(req.params.id), college)));
  });
  r.post('/collectifs/adhesions/:id/notice', droit('CONTRAT_COLLECTIF', 'CREER'), async (req, res) => { res.json({ documentId: await ecrire(req, q => envoyerNotice(q, req.acteur, uuid.parse(req.params.id))) }); });
  // Régularisations, renouvellement, exclusion, abandon (PROD-RG-031, 033, 038, 039)
  r.get('/collectifs/:id/regularisations', droit('CONTRAT_COLLECTIF', 'CONSULTER'), async (req, res) => { res.json(await regularisationsDe(getPool(), uuid.parse(req.params.id))); });
  r.post('/collectifs/:id/regularisations', droit('CONTRAT_COLLECTIF', 'CREER'), async (req, res) => {
    const { mois } = z.object({ mois: z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/) }).parse(req.body);
    res.json(await ecrire(req, q => etablirRegularisation(q, req.acteur, uuid.parse(req.params.id), mois)));
  });
  r.post('/collectifs/regularisations/:id/remboursement', droit('CONTRAT_COLLECTIF', 'CREER'), async (req, res) => { res.json(await ecrire(req, q => ordonnerRemboursementRegularisation(q, req.acteur, uuid.parse(req.params.id)))); });
  r.post('/collectifs/:id/renouvellement', droit('CONTRAT_COLLECTIF', 'CREER'), async (req, res) => { res.status(201).json(await ecrire(req, q => emettreAppelRenouvellement(q, req.acteur, uuid.parse(req.params.id)))); });
  r.post('/collectifs/:id/abandon', droit('CONTRAT_COLLECTIF', 'CREER'), async (req, res) => {
    const { motif } = z.object({ motif: z.string().min(3).max(300) }).parse(req.body);
    res.json(await ecrire(req, q => abandonnerProposition(q, req.acteur, uuid.parse(req.params.id), motif)));
  });
  r.post('/collectifs/adhesions/:id/exclusion', droit('CONTRAT_COLLECTIF', 'CREER'), async (req, res) => {
    const d = z.object({ motif: z.enum(['RUPTURE_LIEN', 'FRAUDE', 'NON_PAIEMENT_PART']), justification: z.string().min(3).max(200), dateEffet: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
      echeancePart: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(), miseEnDemeureLe: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional() }).parse(req.body);
    res.json(await ecrire(req, q => exclureAdherent(q, req.acteur, { utilisateurId: req.acteur.utilisateurId! }, uuid.parse(req.params.id), d)));
  });
  r.post('/collectifs/appels/:id/paiements', droit('CONTRAT_COLLECTIF', 'CREER'), async (req, res) => {
    const d = z.object({ montant: z.number().int().positive(), moyen: z.enum(['BANQUE', 'MONNAIE_ELECTRONIQUE']), banque: z.string().min(1).max(20), reference: z.string().min(2).max(80) }).parse(req.body);
    res.json(await ecrire(req, q => recevoirPaiementAppel(q, req.acteur, uuid.parse(req.params.id), d)));
  });
  return r;
}
