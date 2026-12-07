/** Sinistres (lot 4, CDC chapitre 10) : déclaration assistée, corbeille, dossier, pièces, doublons, décès erroné (back-office). */
import express, { Router } from 'express';
import { z } from 'zod';
import { getPool } from '../db/pool.js';
import { TAILLE_MAX_PIECE } from '../moteurs/documents.js';
import { Refus } from '../modules/auth/service.js';
import {
  confirmerDeclaration, corbeilleSinistres, declarablesPar, declarerDecesErrone, deciderDoublon, deposerPieceSinistre, ficheSinistre, preparerDeclaration, verifierPiece,
} from '../modules/sinistres/declaration.js';
import {
  calculerGarantie, contesterRejet, demanderExpertise, enregistrerConclusions, instructionDuDossier, proposerDecision, rattacherFactureExpertise, reevaluerProvision,
} from '../modules/sinistres/instruction.js';
import {
  abandonnerRecours, accepterPart, demanderAcceptationPart, demanderReouverture, designerTuteur, encaisserRecours, etablirOffre, ordonnerReglements, ouvrirRecours, reconnaitreRecours,
  reglementDuDossier,
} from '../modules/sinistres/reglement.js';
import { droit, ecrire } from './socle.js';

const uuid = z.string().uuid();
export const TYPES = ['ACCIDENT_SOINS', 'INCAPACITE_TEMPORAIRE', 'INCAPACITE_PERMANENTE', 'DECES_ACCIDENTEL', 'FRAIS_FUNERAIRES', 'URGENCE_HORS_RESEAU'] as const;
export const declaration = z.object({
  policeId: uuid, victimeId: uuid, type: z.enum(TYPES), dateEvenement: z.string().regex(/^\d{4}-\d{2}-\d{2}$/), lieu: z.string().min(2).max(200),
  circonstances: z.string().min(5).max(4000), forceMajeure: z.boolean().optional(),
});
export const FORMATS_PIECE = express.raw({ type: ['application/pdf', 'image/jpeg', 'image/png', 'application/octet-stream'], limit: TAILLE_MAX_PIECE });
const code = z.object({ code: z.string().regex(/^\d{6}$/) });

export function routesSinistres(): Router {
  const r = Router();
  r.get('/sinistres', droit('DECISION_SINISTRE', 'CONSULTER'), async (req, res) => {
    const f = z.object({ statut: z.string().max(20).optional(), type: z.enum(TYPES).optional(), miens: z.enum(['1']).optional() }).parse(req.query);
    res.json(await corbeilleSinistres(getPool(), { statut: f.statut, type: f.type, gestionnaireId: f.miens ? req.acteur.utilisateurId! : undefined }));
  });
  r.get('/sinistres/declarables/:tiersId', droit('DECISION_SINISTRE', 'CREER'), async (req, res) => { res.json(await declarablesPar(getPool(), uuid.parse(req.params.tiersId))); });
  r.get('/sinistres/:id', droit('DECISION_SINISTRE', 'CONSULTER'), async (req, res) => { res.json(await ficheSinistre(getPool(), uuid.parse(req.params.id))); });
  // SIN-RG-002 : déclaration assistée par un agent ou le guichet, confirmée par le code du déclarant
  r.post('/sinistres/declarations', droit('DECISION_SINISTRE', 'CREER'), async (req, res) => {
    const d = declaration.extend({ declarantTiersId: uuid }).parse(req.body);
    res.status(201).json(await ecrire(req, q => preparerDeclaration(q, req.acteur, d, { assiste: true })));
  });
  r.post('/sinistres/declarations/:id/confirmation', droit('DECISION_SINISTRE', 'CREER'), async (req, res) => {
    const { code: c } = code.parse(req.body);
    const x = await ecrire(req, q => confirmerDeclaration(q, req.acteur, uuid.parse(req.params.id), c));
    if (x instanceof Refus) throw x.erreur;
    res.status(201).json(x);
  });
  // Pièce déposée (dépôt générique /pieces sur l'objet « sinistre ») puis rattachée à la pièce exigée
  r.post('/sinistres/:id/pieces', droit('DECISION_SINISTRE', 'CREER'), async (req, res) => {
    const d = z.object({ pieceExigeeId: uuid, documentId: uuid }).parse(req.body);
    res.status(201).json(await ecrire(req, q => deposerPieceSinistre(q, req.acteur, uuid.parse(req.params.id), d)));
  });
  r.post('/sinistres/pieces/:id/verification', droit('DECISION_SINISTRE', 'MODIFIER'), async (req, res) => {
    const d = z.object({ conforme: z.boolean(), motif: z.string().max(300).optional() }).parse(req.body);
    res.json(await ecrire(req, q => verifierPiece(q, req.acteur, uuid.parse(req.params.id), d)));
  });
  r.post('/sinistres/:id/doublon', droit('DECISION_SINISTRE', 'MODIFIER'), async (req, res) => {
    const d = z.object({ decision: z.enum(['RATTACHE', 'DISTINCT']), motif: z.string().min(3).max(300) }).parse(req.body);
    await ecrire(req, q => deciderDoublon(q, req.acteur, uuid.parse(req.params.id), d));
    res.status(204).end();
  });
  r.post('/sinistres/:id/deces-errone', droit('DECISION_SINISTRE', 'VALIDER'), async (req, res) => {
    const { motif } = z.object({ motif: z.string().min(3).max(300) }).parse(req.body);
    await ecrire(req, q => declarerDecesErrone(q, req.acteur, uuid.parse(req.params.id), motif));
    res.status(204).end();
  });
  // § 10.4 : instruction, provision, expertise, calcul, décision
  r.get('/sinistres/:id/instruction', droit('DECISION_SINISTRE', 'CONSULTER'), async (req, res) => { res.json(await instructionDuDossier(getPool(), req.acteur, uuid.parse(req.params.id))); });
  r.post('/sinistres/:id/provision', droit('DECISION_SINISTRE', 'MODIFIER'), async (req, res) => {
    const d = z.object({ montant: z.number().int().min(0), motif: z.string().min(3).max(300) }).parse(req.body);
    res.json(await ecrire(req, q => reevaluerProvision(q, req.acteur, uuid.parse(req.params.id), d)));
  });
  r.post('/sinistres/:id/expertises', droit('DECISION_SINISTRE', 'MODIFIER'), async (req, res) => {
    const d = z.object({ expertTiersId: uuid, objet: z.string().min(3).max(300) }).parse(req.body);
    res.status(201).json(await ecrire(req, q => demanderExpertise(q, req.acteur, uuid.parse(req.params.id), d)));
  });
  r.post('/sinistres/expertises/:id/conclusions', droit('DECISION_SINISTRE', 'MODIFIER'), async (req, res) => {
    const { texte } = z.object({ texte: z.string().min(3).max(8000) }).parse(req.body);
    await ecrire(req, q => enregistrerConclusions(q, req.acteur, uuid.parse(req.params.id), texte));
    res.status(204).end();
  });
  r.post('/sinistres/expertises/:id/facture', droit('DECISION_SINISTRE', 'MODIFIER'), async (req, res) => {
    const { ficheImputationId } = z.object({ ficheImputationId: uuid }).parse(req.body);
    await ecrire(req, q => rattacherFactureExpertise(q, req.acteur, uuid.parse(req.params.id), ficheImputationId));
    res.status(204).end();
  });
  r.post('/sinistres/garanties/:id/calcul', droit('DECISION_SINISTRE', 'MODIFIER'), async (req, res) => {
    const d = z.object({ tauxIncapacite: z.number().gt(0).max(1).optional(), joursIncapacite: z.number().int().positive().max(3650).optional(), fraisReels: z.number().int().min(0).optional() }).parse(req.body);
    res.json(await ecrire(req, q => calculerGarantie(q, req.acteur, uuid.parse(req.params.id), d)));
  });
  r.post('/sinistres/:id/decision', droit('DECISION_SINISTRE', 'CREER'), async (req, res) => {
    const d = z.object({ decision: z.enum(['ACCEPTE', 'REJETE']), motif: z.string().min(3).max(1000), clause: z.string().max(300).optional() }).parse(req.body);
    res.status(201).json(await ecrire(req, q => proposerDecision(q, req.acteur, uuid.parse(req.params.id), d)));
  });
  // SIN-RG-025 : réclamation reçue au guichet contre un rejet
  r.post('/sinistres/:id/reclamation', droit('RECLAMATIONS', 'CREER'), async (req, res) => {
    const d = z.object({ description: z.string().min(5).max(2000), canal: z.enum(['APPLICATION', 'SMS', 'WHATSAPP', 'COURRIER']).optional() }).parse(req.body);
    res.status(201).json(await ecrire(req, async q => {
      const t = (await q.query<{ tiers_id: string }>('SELECT d.tiers_id FROM sinistre s JOIN declarant d ON d.id = s.declarant_id WHERE s.id = $1', [uuid.parse(req.params.id)])).rows[0];
      return contesterRejet(q, req.acteur, { tiersId: t?.tiers_id ?? '', sinistreId: uuid.parse(req.params.id), ...d });
    }));
  });
  // § 10.5 : offre, acceptation, paiement, clôture, recours
  r.get('/sinistres/:id/reglement', droit('DECISION_SINISTRE', 'CONSULTER'), async (req, res) => { res.json(await reglementDuDossier(getPool(), uuid.parse(req.params.id))); });
  r.post('/sinistres/:id/offre', droit('DECISION_SINISTRE', 'MODIFIER'), async (req, res) => {
    const d = z.object({ beneficiaires: z.array(z.object({ tiersId: uuid, quotite: z.number().positive().max(100) })).max(20).optional(),
      representants: z.record(uuid, uuid.nullable()).optional(), fraisFunerairesA: uuid.optional() }).parse(req.body);
    res.status(201).json(await ecrire(req, q => etablirOffre(q, req.acteur, uuid.parse(req.params.id), d)));
  });
  r.post('/sinistres/parts/:id/code', droit('DECISION_SINISTRE', 'CREER'), async (req, res) => { res.json(await ecrire(req, q => demanderAcceptationPart(q, req.acteur, uuid.parse(req.params.id)))); });
  r.post('/sinistres/parts/:id/acceptation', droit('DECISION_SINISTRE', 'CREER'), async (req, res) => {
    const { code: c } = code.parse(req.body);
    const x = await ecrire(req, q => accepterPart(q, req.acteur, uuid.parse(req.params.id), c, { assiste: true }));
    if (x instanceof Refus) throw x.erreur;
    res.json(x);
  });
  r.post('/sinistres/parts/:id/tuteur', droit('DECISION_SINISTRE', 'MODIFIER'), async (req, res) => {
    const d = z.object({ tuteurTiersId: uuid, decisionDocumentId: uuid }).parse(req.body);
    await ecrire(req, q => designerTuteur(q, req.acteur, uuid.parse(req.params.id), d));
    res.status(204).end();
  });
  r.post('/sinistres/:id/reglements', droit('DECISION_SINISTRE', 'MODIFIER'), async (req, res) => { res.json(await ecrire(req, q => ordonnerReglements(q, req.acteur, uuid.parse(req.params.id)))); });
  r.post('/sinistres/:id/reouverture', droit('DECISION_SINISTRE', 'MODIFIER'), async (req, res) => {
    const { motif } = z.object({ motif: z.string().min(3).max(300) }).parse(req.body);
    res.status(201).json(await ecrire(req, q => demanderReouverture(q, req.acteur, uuid.parse(req.params.id), motif)));
  });
  r.post('/sinistres/:id/recours', droit('DECISION_SINISTRE', 'MODIFIER'), async (req, res) => {
    const d = z.object({ tiersResponsableId: uuid, motif: z.string().min(3).max(300), montant: z.number().int().positive().optional() }).parse(req.body);
    res.status(201).json(await ecrire(req, q => ouvrirRecours(q, req.acteur, uuid.parse(req.params.id), d)));
  });
  r.post('/sinistres/recours/:id/reconnaissance', droit('DECISION_SINISTRE', 'MODIFIER'), async (req, res) => {
    const d = z.object({ montant: z.number().int().positive(), pieceDocumentId: uuid }).parse(req.body);
    res.json(await ecrire(req, q => reconnaitreRecours(q, req.acteur, uuid.parse(req.params.id), d)));
  });
  r.post('/sinistres/recours/:id/encaissement', droit('PAIEMENT', 'CREER'), async (req, res) => {
    const d = z.object({ montant: z.number().int().positive(), banque: z.string().min(1).max(20), reference: z.string().min(1).max(60), pieceDocumentId: uuid }).parse(req.body);
    res.json(await ecrire(req, q => encaisserRecours(q, req.acteur, uuid.parse(req.params.id), d)));
  });
  r.post('/sinistres/recours/:id/abandon', droit('DECISION_SINISTRE', 'MODIFIER'), async (req, res) => {
    const { motif } = z.object({ motif: z.string().min(3).max(300) }).parse(req.body);
    await ecrire(req, q => abandonnerRecours(q, req.acteur, uuid.parse(req.params.id), motif));
    res.status(204).end();
  });
  return r;
}
