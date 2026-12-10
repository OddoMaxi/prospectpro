/**
 * Souscription en ligne (CDC § 8.11, AS-07) et corbeille de la cellule Canal digital (PR-02).
 *
 * - Parcours public : identification par téléphone vérifié par code ; une session propre au client (jeton signé de
 *   type EN_LIGNE, sans accès au back-office) lui donne accès à ses seuls dossiers en ligne.
 * - Confirmation de paiement par l'opérateur : signée (HMAC-SHA256 du corps avec le secret partagé). En développement
 *   et en recette, un paiement simulé remplace l'interface de l'opérateur.
 */
import { consentementsDe, DROITS, enregistrerDemandeDroit, listerDemandesDroits } from '../modules/conformite/donnees.js';
import { prescriptionsDuClient } from '../modules/sante/ordonnances.js';
import { annulerRdv, creneauxDisponibles, rdvDuClient, reserverRdv, AVERTISSEMENT } from '../modules/sante/teleconsultation.js';
import { annuaire } from '../modules/sante/annuaire.js';
import { definirCodeSecours, recevoirMessage } from '../modules/sante/modeDegrade.js';
import {
  adhesionsDe, changerCollege, confirmerConsentement, confirmerDesignation, contratsRepresentes, declarerEntree, declarerSortie, demanderConsentement, espaceEntreprise, exigerRepresentant, preparerDesignation,
} from '../modules/production/effectif.js';
import { carnetDuClient, carnetsGeres, exporterCarnet, masquer } from '../modules/sante/carnet.js';
import { createHmac, timingSafeEqual } from 'node:crypto';
import express, { Router, type NextFunction, type Request, type Response } from 'express';
import jwt from 'jsonwebtoken';
import { z } from 'zod';
import { getPool } from '../db/pool.js';
import { ErreurMetier } from '../noyau/erreurs.js';
import { Refus, type ContexteAuth } from '../modules/auth/service.js';
import type { Config } from '../config.js';
import { confirmerDeclaration, declarablesPar, deposerPieceSinistre, dossiersDuDeclarant, preparerDeclaration } from '../modules/sinistres/declaration.js';
import { declaration as declarationSinistre, FORMATS_PIECE } from './routes-sinistres.js';
import { contesterRejet } from '../modules/sinistres/instruction.js';
import { accepterPart, demanderAcceptationPart, documentDePart, indemnitesDe } from '../modules/sinistres/reglement.js';
import { deposerPiece, lireDocument, TAILLE_MAX_PIECE } from '../moteurs/documents.js';
import { rapportsDuContrat } from '../modules/production/rapportCollectif.js';
import { accepterRecapitulatif, controlerDossier, presenterRecapitulatif, tarifierDossier, enregistrerDonnees } from '../modules/production/dossiers.js';
import { emettre } from '../modules/production/emission.js';
import {
  canalDigital, confirmerIdentification, confirmerPaiement, controlerPersonnesDuDossier, corbeilleCellule, declarerPersonne, demanderPaiement, dossierDuClient,
  espaceClient, identifier, installerCanalDigital, offre, operateurs, ouvrirDossierEnLigne, rejeterDossierEnLigne,
} from '../modules/production/enLigne.js';
import { soldes } from '../modules/sante/droits.js';
import { cartesDuClient, declarerGroupeSanguin, declarerPerte, demanderCartePhysique, exigerCarteDuClient } from '../modules/sante/cartes.js';
import { droit, ecrire } from './socle.js';

const uuid = z.string().uuid();
const date = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
const DUREE_SESSION = 2 * 3600;
declare module 'express-serve-static-core' { interface Request { clientEnLigne?: string } }

function sessionEnLigne(ctx: ContexteAuth) {
  return (req: Request, _res: Response, next: NextFunction) => {
    const h = req.get('authorization');
    if (!h?.startsWith('Bearer ')) return next(new ErreurMetier('NON_AUTHENTIFIE', 'Identifiez-vous pour poursuivre la souscription', 401));
    try {
      const p = jwt.verify(h.slice(7), ctx.jwtSecret) as { type?: string; tiers?: string };
      if (p.type !== 'EN_LIGNE' || !p.tiers) throw new Error();
      req.clientEnLigne = p.tiers;
      next();
    } catch { next(new ErreurMetier('SESSION_INVALIDE', 'Session expirée : identifiez-vous de nouveau', 401)); }
  };
}

export function routesEnLignePubliques(ctx: ContexteAuth, config: Config): Router {
  const r = Router();
  const P = '/public/en-ligne';
  r.get(`${P}/offre`, async (_req, res) => { res.json({ formules: await offre(getPool()), operateurs: await operateurs(getPool()), canal: await canalDigital(getPool()).then(() => true, () => false) }); });
  r.post(`${P}/identification`, async (req, res) => {
    const d = z.object({ nom: z.string().min(1).max(100), prenoms: z.string().min(1).max(150), dateNaissance: date, telephone: z.string().min(8).max(20), sexe: z.enum(['M', 'F']).optional() }).parse(req.body);
    const x = await ecrire(req, q => identifier(q, req.acteur, d));
    res.status(201).json({ tiersId: x.tiersId });
  });
  r.post(`${P}/verification`, async (req, res) => {
    const d = z.object({ tiersId: uuid, code: z.string().regex(/^\d{6}$/) }).parse(req.body);
    const x = await ecrire(req, q => confirmerIdentification(q, req.acteur, d.tiersId, d.code));
    if (x instanceof Refus) throw x.erreur;
    res.json({ jeton: jwt.sign({ type: 'EN_LIGNE', tiers: x.tiersId }, ctx.jwtSecret, { expiresIn: DUREE_SESSION }), nom: x.nom });
  });

  // Confirmation de l'opérateur de monnaie électronique (rappel signé)
  // SAN-RG-062 : annuaire public des partenaires (QR code au verso de la carte), sans connexion
  r.get('/public/annuaire', async (req, res) => {
    const f = z.object({ ville: z.string().max(80).optional(), quartier: z.string().max(80).optional(), type: z.string().max(40).optional(), specialite: z.string().max(60).optional(),
      option: z.string().max(40).optional(), recherche: z.string().max(80).optional() }).parse(req.query);
    const types = (await getPool().query(`SELECT code, libelle FROM type_prestataire ORDER BY libelle`)).rows;
    res.json({ structures: await annuaire(getPool(), f), types });
  });
  // § 9.13 : passerelle SMS / USSD entrante (mode dégradé, annuaire par SMS), messages signés par la passerelle
  r.post('/public/passerelle/messages', express.raw({ type: '*/*', limit: '16kb' }), async (req, res) => {
    if (!config.SMS_PASSERELLE_SECRET) throw new ErreurMetier('INTERFACE_INACTIVE', 'Passerelle SMS non configurée', 503);
    const corps = Buffer.isBuffer(req.body) ? req.body : Buffer.from('');
    const attendue = createHmac('sha256', config.SMS_PASSERELLE_SECRET).update(corps).digest('hex');
    const recue = String(req.get('x-signature') ?? '');
    if (recue.length !== attendue.length || !timingSafeEqual(Buffer.from(recue), Buffer.from(attendue))) throw new ErreurMetier('SIGNATURE_INVALIDE', 'Signature invalide', 401);
    const d = z.object({ de: z.string().min(6).max(20), texte: z.string().min(1).max(320), canal: z.enum(['SMS', 'USSD']).default('SMS') }).parse(JSON.parse(corps.toString('utf8')));
    res.json(await ecrire(req, q => recevoirMessage(q, d)));
  });
  r.post('/public/paiements/operateur', express.raw({ type: '*/*', limit: '64kb' }), async (req, res) => {
    if (!config.PAIEMENT_OPERATEUR_SECRET) throw new ErreurMetier('INTERFACE_INACTIVE', 'Interface de l\'opérateur non configurée', 503);
    const corps = Buffer.isBuffer(req.body) ? req.body : Buffer.from('');
    const attendue = createHmac('sha256', config.PAIEMENT_OPERATEUR_SECRET).update(corps).digest('hex');
    const recue = String(req.get('x-signature') ?? '');
    if (recue.length !== attendue.length || !timingSafeEqual(Buffer.from(recue), Buffer.from(attendue))) throw new ErreurMetier('SIGNATURE_INVALIDE', 'Signature invalide', 401);
    const d = z.object({ reference: z.string().min(1), operateur: z.string(), montant: z.number().int().positive(), referenceExterne: z.string().min(1).max(80) }).parse(JSON.parse(corps.toString('utf8')));
    res.json(await ecrire(req, q => confirmerPaiement(q, req.acteur, d)));
  });

  const s = Router();
  s.use(sessionEnLigne(ctx));
  s.get(`/moi`, async (req, res) => { res.json(await espaceClient(getPool(), req.clientEnLigne!)); });
  // CONF-RG-006 : consentements et exercice des droits depuis l'espace du client
  s.get('/donnees-personnelles', async (req, res) => {
    res.json({ consentements: await consentementsDe(getPool(), req.clientEnLigne!), demandes: await listerDemandesDroits(getPool(), { tiersId: req.clientEnLigne! }) });
  });
  s.post('/demandes-droits', async (req, res) => {
    const d = z.object({ droit: z.enum(DROITS), precisions: z.string().max(2000).optional() }).parse(req.body);
    res.status(201).json(await ecrire(req, q => enregistrerDemandeDroit(q, req.acteur, { ...d, tiersId: req.clientEnLigne!, canal: 'APPLICATION' })));
  });
  s.post(`/dossiers`, async (req, res) => {
    const d = z.object({ formuleId: uuid, codePrescripteur: z.string().max(20).optional() }).parse(req.body);
    res.status(201).json(await ecrire(req, q => ouvrirDossierEnLigne(q, req.acteur, req.clientEnLigne!, d)));
  });
  s.get(`/dossiers/:id`, async (req, res) => {
    const d = await dossierDuClient(getPool(), req.clientEnLigne!, uuid.parse(req.params.id));
    const ids = [...new Set([d.souscripteur_id, ...d.donnees.assures.map(a => a.tiersId), ...(d.donnees.beneficiaires?.liste ?? []).map(b => b.tiersId)])];
    const personnes = (await getPool().query(`SELECT id, nom, prenoms, date_naissance::text AS date_naissance FROM tiers WHERE id = ANY($1)`, [ids])).rows;
    const f = (await getPool().query(`SELECT f.libelle AS formule, f.composition, p.libelle AS produit, p.documents_exiges FROM formule f JOIN produit p ON p.id = f.produit_id WHERE f.id = $1`, [d.formule_id])).rows[0];
    const code = d.code_prescripteur_id ? (await getPool().query('SELECT code FROM code_prescripteur WHERE id = $1', [d.code_prescripteur_id])).rows[0]?.code : null;
    res.json({ id: d.id, numero: d.numero_dossier, statut: d.statut, etape: d.etape_courante, donnees: d.donnees, primeNette: d.prime_nette, accessoires: d.accessoires, taxes: d.taxes,
      primeTotale: d.prime_totale, accepte: !!d.acceptation_preuve_id, motifRejet: d.motif_rejet, expireLe: d.expire_le, personnes, ...f, codePrescripteur: code,
      anomalies: d.statut === 'BROUILLON' ? await controlerDossier(getPool(), d) : [] });
  });
  s.post(`/dossiers/:id/personnes`, async (req, res) => {
    const d = z.object({ nom: z.string().min(1).max(100), prenoms: z.string().min(1).max(150), dateNaissance: date, sexe: z.enum(['M', 'F']).optional() }).parse(req.body);
    res.status(201).json(await ecrire(req, q => declarerPersonne(q, req.acteur, req.clientEnLigne!, uuid.parse(req.params.id), d)));
  });
  s.put(`/dossiers/:id/donnees`, async (req, res) => {
    const id = uuid.parse(req.params.id);
    const { donnees, etape } = z.object({ donnees: z.unknown(), etape: z.number().int().min(3).max(5) }).parse(req.body);
    await ecrire(req, async q => {
      const d = await dossierDuClient(q, req.clientEnLigne!, id, true);
      if (d.statut !== 'BROUILLON') throw new ErreurMetier('DOSSIER_CLOS', 'Dossier payé ou clos : il n\'est plus modifiable', 409);
      await enregistrerDonnees(q, req.acteur, id, await controlerPersonnesDuDossier(q, req.clientEnLigne!, id, donnees), etape);
    });
    res.status(204).end();
  });
  s.post(`/dossiers/:id/pieces`, express.raw({ type: ['application/pdf', 'image/jpeg', 'image/png', 'application/octet-stream'], limit: TAILLE_MAX_PIECE }), async (req, res) => {
    const id = uuid.parse(req.params.id);
    const m = z.object({ typeDocument: z.string().min(1).max(40) }).parse(req.query);
    const contenu = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
    res.status(201).json(await ecrire(req, async q => {
      await dossierDuClient(q, req.clientEnLigne!, id);
      return deposerPiece(q, req.acteur, { typeDocument: m.typeDocument, objet: { type: 'dossier_souscription', id }, contenu });
    }));
  });
  s.post(`/dossiers/:id/tarif`, async (req, res) => {
    const id = uuid.parse(req.params.id);
    res.json(await ecrire(req, async q => { await dossierDuClient(q, req.clientEnLigne!, id); return tarifierDossier(q, req.acteur, id); }));
  });
  s.post(`/dossiers/:id/recapitulatif`, async (req, res) => {
    const id = uuid.parse(req.params.id);
    res.status(201).json(await ecrire(req, async q => { await dossierDuClient(q, req.clientEnLigne!, id); return presenterRecapitulatif(q, req.acteur, id); }));
  });
  s.get(`/dossiers/:id/documents/:doc`, async (req, res) => {
    const id = uuid.parse(req.params.id), doc = uuid.parse(req.params.doc);
    const l = await ecrire(req, async q => {
      await dossierDuClient(q, req.clientEnLigne!, id);
      const ok = await q.query(`SELECT 1 FROM document WHERE id = $1 AND objet_type = 'dossier_souscription' AND objet_id = $2`, [doc, id]);
      if (!ok.rowCount) throw new ErreurMetier('NON_TROUVE', 'Document introuvable', 404);
      return lireDocument(q, req.acteur, doc);
    });
    res.type(l.type).set('Content-Disposition', `inline; filename="${l.document.type_document}.pdf"`).send(l.contenu);
  });
  s.post(`/dossiers/:id/acceptation`, async (req, res) => {
    const id = uuid.parse(req.params.id);
    const d = z.object({ documentId: uuid, code: z.string().regex(/^\d{6}$/) }).parse(req.body);
    const x = await ecrire(req, async q => { await dossierDuClient(q, req.clientEnLigne!, id); return accepterRecapitulatif(q, req.acteur, id, d.documentId, d.code); });
    if (x instanceof Refus) throw x.erreur;
    res.json({ accepte: true });
  });
  s.post(`/dossiers/:id/paiement`, async (req, res) => {
    const d = z.object({ operateur: z.string(), telephone: z.string().min(8).max(20) }).parse(req.body);
    res.json(await demanderPaiement(getPool(), req.clientEnLigne!, uuid.parse(req.params.id), d));
  });
  // Cartes numériques (AS-02) : perte ou vol, carte physique sur demande (frais éventuels réglés au bureau), groupe sanguin
  s.get('/cartes', async (req, res) => { res.json(await cartesDuClient(getPool(), req.clientEnLigne!)); });
  // SAN-RG-022 : consommation et soldes des personnes de ses polices
  s.get('/consommation', async (req, res) => {
    const personnes = (await getPool().query<{ id: string; nom: string; police: string }>(
      `SELECT pa.id, trim(COALESCE(t.prenoms, '') || ' ' || t.nom) AS nom, p.numero AS police FROM police_assure pa JOIN police p ON p.id = pa.police_id JOIN tiers t ON t.id = pa.tiers_id
        WHERE (p.souscripteur_id = $1 OR pa.tiers_id = $1) AND p.statut IN ('ACTIVE', 'SUSPENDUE', 'ECHUE') AND pa.date_sortie IS NULL ORDER BY p.numero, pa.rang_carte`, [req.clientEnLigne!])).rows;
    res.json(await Promise.all(personnes.map(async p => ({ ...p, ...(await soldes(getPool(), p.id)) }))));
  });
  // § 9.7 étape 5 : ordonnances et bons transmis à l'espace assuré
  s.get('/prescriptions', async (req, res) => { res.json(await prescriptionsDuClient(getPool(), req.clientEnLigne!)); });
  // § 9.12 : téléconsultation — créneaux, réservation (droits vérifiés), annulation, mes rendez-vous
  s.get('/teleconsultation/creneaux', async (req, res) => {
    const f = z.object({ specialite: z.string().max(60).optional(), jour: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional() }).parse(req.query);
    res.json({ creneaux: await creneauxDisponibles(getPool(), f), avertissement: AVERTISSEMENT });
  });
  s.get('/teleconsultation/rendez-vous', async (req, res) => { res.json(await rdvDuClient(getPool(), req.clientEnLigne!)); });
  s.post('/teleconsultation/rendez-vous', async (req, res) => {
    const d = z.object({ creneauId: uuid, carteId: uuid, motif: z.string().max(300).optional() }).parse(req.body);
    const r = await ecrire(req, async q => { await exigerCarteDuClient(q, req.clientEnLigne!, d.carteId); return reserverRdv(q, req.acteur, { ...d, clientTiersId: req.clientEnLigne! }); });
    if (r instanceof Refus) throw r.erreur;
    res.status(201).json(r);
  });
  s.post('/teleconsultation/rendez-vous/:id/annulation', async (req, res) => {
    const d = z.object({ motif: z.string().min(3).max(300) }).parse(req.body);
    await ecrire(req, q => annulerRdv(q, req.acteur, uuid.parse(req.params.id), { motif: d.motif, clientTiersId: req.clientEnLigne! }));
    res.status(204).end();
  });
  // § 8.6 : profil entreprise (représentant habilité) et adhérent d'un contrat collectif
  const identite = z.object({ nom: z.string().min(1).max(80), prenoms: z.string().max(120).optional(), dateNaissance: z.string().regex(/^\d{4}-\d{2}-\d{2}$/), telephone: z.string().max(20).optional() });
  const entree = z.object({ tiersId: uuid.optional(), identite: identite.optional(), college: z.string().max(10), natureLien: z.string().max(60), dateEffet: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
    ayantsDroit: z.array(z.object({ tiersId: uuid.optional(), identite: identite.optional(), qualite: z.enum(['CONJOINT', 'ENFANT']) })).max(15).optional() });
  const sortie = z.object({ dateEffet: z.string().regex(/^\d{4}-\d{2}-\d{2}$/), motif: z.string().min(3).max(200) });
  s.get('/entreprise/contrats', async (req, res) => { res.json(await contratsRepresentes(getPool(), req.clientEnLigne!)); });
  s.get('/entreprise/contrats/:id', async (req, res) => { res.json(await espaceEntreprise(getPool(), req.clientEnLigne!, uuid.parse(req.params.id))); });
  // ETA-RG-003 : rapports trimestriels anonymes du contrat
  s.get('/entreprise/contrats/:id/rapports', async (req, res) => {
    const id = uuid.parse(req.params.id);
    await exigerRepresentant(getPool(), req.clientEnLigne!, id);
    res.json(await rapportsDuContrat(getPool(), id));
  });
  s.get('/entreprise/contrats/:id/rapports/:doc', async (req, res) => {
    const id = uuid.parse(req.params.id), doc = uuid.parse(req.params.doc);
    const l = await ecrire(req, async q => {
      await exigerRepresentant(q, req.clientEnLigne!, id);
      const ok = await q.query(`SELECT 1 FROM document WHERE id = $1 AND objet_type = 'police' AND objet_id = $2 AND type_document = 'RAPPORT_COLLECTIF'`, [doc, id]);
      if (!ok.rowCount) throw new ErreurMetier('NON_TROUVE', 'Rapport introuvable', 404);
      return lireDocument(q, req.acteur, doc);
    });
    res.type(l.type).set('Content-Disposition', 'inline; filename="rapport-trimestriel.pdf"').send(l.contenu);
  });
  s.post('/entreprise/contrats/:id/entrees', async (req, res) => {
    const d = entree.parse(req.body);
    res.status(201).json(await ecrire(req, q => declarerEntree(q, req.acteur, { tiersId: req.clientEnLigne! }, uuid.parse(req.params.id), d)));
  });
  s.post('/entreprise/adhesions/:id/sortie', async (req, res) => {
    const d = sortie.parse(req.body);
    res.json(await ecrire(req, q => declarerSortie(q, req.acteur, { tiersId: req.clientEnLigne! }, uuid.parse(req.params.id), d)));
  });
  s.post('/entreprise/adhesions/:id/college', async (req, res) => {
    const { college } = z.object({ college: z.string().min(1).max(10) }).parse(req.body);
    res.json(await ecrire(req, q => changerCollege(q, req.acteur, { tiersId: req.clientEnLigne! }, uuid.parse(req.params.id), college)));
  });
  s.get('/adhesions', async (req, res) => { res.json(await adhesionsDe(getPool(), req.clientEnLigne!)); });
  s.get('/adhesions/:id/notice', async (req, res) => {
    const id = uuid.parse(req.params.id);
    const a = (await getPool().query<{ notice_document_id: string | null }>('SELECT notice_document_id FROM adhesion WHERE id = $1 AND tiers_id = $2', [id, req.clientEnLigne!])).rows[0];
    if (!a?.notice_document_id) { res.status(404).end(); return; }
    const l = await ecrire(req, q => lireDocument(q, req.acteur, a.notice_document_id!));
    res.type(l.type).set('Content-Disposition', 'inline; filename="notice.pdf"').send(l.contenu);
  });
  s.post('/adhesions/:id/consentement/code', async (req, res) => { res.json(await ecrire(req, q => demanderConsentement(q, req.clientEnLigne!, uuid.parse(req.params.id)))); });
  s.post('/adhesions/:id/consentement', async (req, res) => {
    const { code } = z.object({ code: z.string().regex(/^\d{6}$/) }).parse(req.body);
    const r = await ecrire(req, q => confirmerConsentement(q, req.clientEnLigne!, uuid.parse(req.params.id), code));
    if (r instanceof Refus) throw r.erreur;
    res.json(r);
  });
  s.post('/adhesions/:id/designation', async (req, res) => {
    const { liste } = z.object({ liste: z.array(z.object({ tiersId: uuid, quotite: z.number().positive().max(100) })).min(1).max(10) }).parse(req.body);
    res.json(await ecrire(req, q => preparerDesignation(q, req.clientEnLigne!, uuid.parse(req.params.id), liste)));
  });
  s.post('/adhesions/:id/designation/confirmation', async (req, res) => {
    const { code } = z.object({ code: z.string().regex(/^\d{6}$/) }).parse(req.body);
    const r = await ecrire(req, q => confirmerDesignation(q, req.clientEnLigne!, uuid.parse(req.params.id), code));
    if (r instanceof Refus) throw r.erreur;
    res.json(r);
  });
  // § 10.2 : déclaration de sinistre par le déclarant (compte déclarant créé à la première déclaration), suivi et pièces
  s.get('/sinistres', async (req, res) => { res.json(await dossiersDuDeclarant(getPool(), req.clientEnLigne!)); });
  s.get('/sinistres/declarables', async (req, res) => { res.json(await declarablesPar(getPool(), req.clientEnLigne!)); });
  s.post('/sinistres/declarations', async (req, res) => {
    const d = declarationSinistre.parse(req.body);
    res.status(201).json(await ecrire(req, q => preparerDeclaration(q, req.acteur, { ...d, declarantTiersId: req.clientEnLigne! })));
  });
  s.post('/sinistres/declarations/:id/confirmation', async (req, res) => {
    const { code } = z.object({ code: z.string().regex(/^\d{6}$/) }).parse(req.body);
    const r = await ecrire(req, async q => {
      const x = await q.query('SELECT 1 FROM declaration_en_attente WHERE id = $1 AND declarant_tiers_id = $2', [uuid.parse(req.params.id), req.clientEnLigne!]);
      if (!x.rowCount) throw new ErreurMetier('NON_TROUVE', 'Déclaration introuvable', 404);
      return confirmerDeclaration(q, req.acteur, uuid.parse(req.params.id), code);
    });
    if (r instanceof Refus) throw r.erreur;
    res.status(201).json(r);
  });
  // § 10.5 : parts d'indemnité du bénéficiaire (ou de son représentant légal), acceptation par code
  s.get('/indemnites', async (req, res) => { res.json(await indemnitesDe(getPool(), req.clientEnLigne!)); });
  s.get('/indemnites/:id/offre', async (req, res) => {
    const doc = await documentDePart(getPool(), uuid.parse(req.params.id), req.clientEnLigne!);
    const f = await ecrire(req, q => lireDocument(q, req.acteur, doc));
    res.type(f.type).set('Content-Disposition', 'inline; filename="offre.pdf"').send(f.contenu);
  });
  s.post('/indemnites/:id/code', async (req, res) => { res.json(await ecrire(req, q => demanderAcceptationPart(q, req.acteur, uuid.parse(req.params.id), { tiersId: req.clientEnLigne! }))); });
  s.post('/indemnites/:id/acceptation', async (req, res) => {
    const { code } = z.object({ code: z.string().regex(/^\d{6}$/) }).parse(req.body);
    const r = await ecrire(req, q => accepterPart(q, req.acteur, uuid.parse(req.params.id), code, { tiersId: req.clientEnLigne! }));
    if (r instanceof Refus) throw r.erreur;
    res.json(r);
  });
  s.post('/sinistres/:id/reclamation', async (req, res) => {
    const { description } = z.object({ description: z.string().min(5).max(2000) }).parse(req.body);
    res.status(201).json(await ecrire(req, q => contesterRejet(q, req.acteur, { tiersId: req.clientEnLigne!, sinistreId: uuid.parse(req.params.id), description })));
  });
  s.get('/sinistres/:id/lettre', async (req, res) => {
    const id = uuid.parse(req.params.id);
    const l = (await getPool().query<{ lettre_document_id: string }>(
      `SELECT ds.lettre_document_id FROM decision_sinistre ds JOIN sinistre s ON s.id = ds.sinistre_id JOIN declarant d ON d.id = s.declarant_id
        WHERE s.id = $1 AND d.tiers_id = $2 AND ds.lettre_document_id IS NOT NULL ORDER BY ds.cree_le DESC LIMIT 1`, [id, req.clientEnLigne!])).rows[0];
    if (!l) { res.status(404).end(); return; }
    const f = await ecrire(req, q => lireDocument(q, req.acteur, l.lettre_document_id));
    res.type(f.type).set('Content-Disposition', 'inline; filename="decision.pdf"').send(f.contenu);
  });
  s.post('/sinistres/:id/pieces', FORMATS_PIECE, async (req, res) => {
    const id = uuid.parse(req.params.id);
    const { pieceExigeeId } = z.object({ pieceExigeeId: uuid }).parse(req.query);
    const contenu = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
    res.status(201).json(await ecrire(req, async q => {
      const doc = await deposerPiece(q, req.acteur, { typeDocument: 'PIECE_SINISTRE', objet: { type: 'sinistre', id }, contenu });
      return deposerPieceSinistre(q, req.acteur, id, { pieceExigeeId, documentId: doc.id, declarantTiersId: req.clientEnLigne! });
    }));
  });
  // § 9.10 : carnet de santé de l'assuré (et des mineurs dont il est le représentant), accès, masquage, export
  s.get('/carnets', async (req, res) => { res.json(await carnetsGeres(getPool(), req.clientEnLigne!)); });
  s.get('/carnets/:tiers', async (req, res) => { res.json(await carnetDuClient(getPool(), req.clientEnLigne!, uuid.parse(req.params.tiers))); });
  s.get('/carnets/:tiers/export', async (req, res) => {
    const pdf = await exporterCarnet(getPool(), req.clientEnLigne!, uuid.parse(req.params.tiers));
    res.type('application/pdf').set('Content-Disposition', 'attachment; filename="carnet-de-sante.pdf"').set('Cache-Control', 'no-store').send(pdf);
  });
  s.post('/carnets/entrees/:id/masquage', async (req, res) => {
    const { masque } = z.object({ masque: z.boolean() }).parse(req.body);
    await ecrire(req, q => masquer(q, req.clientEnLigne!, uuid.parse(req.params.id), masque));
    res.status(204).end();
  });
  s.post('/cartes/:id/code-secours', async (req, res) => {
    const { code } = z.object({ code: z.string().regex(/^\d{6}$/) }).parse(req.body);
    await ecrire(req, q => definirCodeSecours(q, req.clientEnLigne!, uuid.parse(req.params.id), code));
    res.status(204).end();
  });
  s.get('/annuaire', async (req, res) => {
    const f = z.object({ ville: z.string().max(80).optional(), quartier: z.string().max(80).optional(), type: z.string().max(40).optional(), specialite: z.string().max(60).optional(), option: z.string().max(40).optional(), recherche: z.string().max(80).optional() }).parse(req.query);
    res.json(await annuaire(getPool(), f));
  });
  s.post('/cartes/:id/perte', async (req, res) => {
    const id = uuid.parse(req.params.id);
    const { motif } = z.object({ motif: z.enum(['PERTE', 'VOL']) }).parse(req.body);
    res.json(await ecrire(req, async q => { await exigerCarteDuClient(q, req.clientEnLigne!, id); return declarerPerte(q, req.acteur, id, motif); }));
  });
  s.post('/cartes/:id/physique', async (req, res) => {
    const id = uuid.parse(req.params.id);
    const d = z.object({ lieu: z.enum(['BUREAU', 'SIEGE', 'LIVRAISON']), bureauId: uuid.optional(), adresse: z.string().max(300).optional() }).parse(req.body);
    res.json(await ecrire(req, async q => { await exigerCarteDuClient(q, req.clientEnLigne!, id); return demanderCartePhysique(q, req.acteur, id, d); }));
  });
  s.post('/cartes/:id/groupe-sanguin', async (req, res) => {
    const id = uuid.parse(req.params.id);
    const d = z.object({ groupe: z.enum(['A+', 'A-', 'B+', 'B-', 'AB+', 'AB-', 'O+', 'O-']).nullable(), consentementImpression: z.boolean() }).parse(req.body);
    await ecrire(req, async q => { await exigerCarteDuClient(q, req.clientEnLigne!, id); await declarerGroupeSanguin(q, req.acteur, id, d); });
    res.status(204).end();
  });
  // Paiement simulé (hors production) : tient lieu de confirmation de l'opérateur pour les essais
  if (config.NODE_ENV !== 'production') {
    s.post(`/dossiers/:id/paiement/simulation`, async (req, res) => {
      const d = z.object({ operateur: z.string(), telephone: z.string().min(8).max(20) }).parse(req.body);
      const p = await demanderPaiement(getPool(), req.clientEnLigne!, uuid.parse(req.params.id), d);
      res.json(await ecrire(req, q => confirmerPaiement(q, req.acteur, { reference: p.reference, operateur: p.operateur, montant: p.montant!, referenceExterne: `SIM-${Date.now()}` })));
    });
  }
  r.use(P, s);
  return r;
}

/** Corbeille de la cellule Canal digital (back-office). */
export function routesCanalDigital(): Router {
  const r = Router();
  r.get('/canal-digital', droit('SOUSCRIPTION_EN_LIGNE', 'CONSULTER'), async (_req, res) => {
    res.json({ canal: await canalDigital(getPool()).catch(() => null), dossiers: await corbeilleCellule(getPool()) });
  });
  r.post('/canal-digital', droit('SOUSCRIPTION_EN_LIGNE', 'VALIDER'), async (req, res) => {
    const d = z.object({ code: z.string().optional(), nom: z.string().min(1).max(120), adresse: z.string().min(1).max(300) }).parse(req.body);
    res.status(201).json(await ecrire(req, q => installerCanalDigital(q, req.acteur, d)));
  });
  r.post('/canal-digital/dossiers/:id/emission', droit('SOUSCRIPTION_EN_LIGNE', 'CREER'), async (req, res) => {
    res.status(201).json(await ecrire(req, q => emettre(q, req.acteur, uuid.parse(req.params.id))));
  });
  r.post('/canal-digital/dossiers/:id/rejet', droit('SOUSCRIPTION_EN_LIGNE', 'CREER'), async (req, res) => {
    const { motif } = z.object({ motif: z.string().min(1).max(300) }).parse(req.body);
    res.json(await ecrire(req, q => rejeterDossierEnLigne(q, req.acteur, uuid.parse(req.params.id), motif)));
  });
  return r;
}
