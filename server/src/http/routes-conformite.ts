/** Conformité et protection des données (CDC chapitre 12 ; CONF-RG-001 à 008 ; CA-CONF-01 à 04). */
import { Router } from 'express';
import { z } from 'zod';
import { getPool } from '../db/pool.js';
import { Refus } from '../modules/auth/service.js';
import { deciderVigilance, listerVigilance } from '../modules/conformite/vigilance.js';
import { deciderCriblage, importerListe, listerCriblages, listesImportees } from '../modules/conformite/sanctions.js';
import { creerDeclaration, lireDeclaration, listerDeclarations, transmettreDeclaration } from '../modules/conformite/declarations.js';
import {
  archivesIsolees, consentementsDe, declarerViolation, DROITS, enregistrerDemandeDroit, enregistrerTraitement, listerDemandesDroits, listerViolations,
  notifierViolation, obligationsConservation, purgerDonnees, registreTraitements, retirerConsentement, traiterDemandeDroit, validerTransfert,
} from '../modules/conformite/donnees.js';
import { droit, ecrire } from './socle.js';

const uuid = z.uuid();
const date = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
const sansRefus = <T>(x: T | Refus): T => { if (x instanceof Refus) throw x.erreur; return x; };

export function routesConformite() {
  const r = Router();
  // ---------------------------------------------------------------- vigilance (CONF-RG-001, 002)
  r.get('/conformite/vigilance', droit('VIGILANCE', 'CONSULTER'), async (req, res) => {
    res.json(await listerVigilance(getPool(), z.object({ statut: z.string().max(20).optional(), niveau: z.string().max(20).optional() }).parse(req.query)));
  });
  r.post('/conformite/vigilance/:id/decision', droit('VIGILANCE', 'VALIDER'), async (req, res) => {
    const d = z.object({ decision: z.enum(['VALIDE', 'REFUSE']), motif: z.string().max(2000).optional() }).parse(req.body);
    await ecrire(req, q => deciderVigilance(q, req.acteur, uuid.parse(req.params.id), d));
    res.status(204).end();
  });
  // ---------------------------------------------------------------- listes de sanctions et criblage (CONF-RG-003)
  r.get('/conformite/listes', droit('CRIBLAGE', 'CONSULTER'), async (_req, res) => { res.json(await listesImportees(getPool())); });
  r.post('/conformite/listes', droit('CRIBLAGE', 'PARAMETRER'), async (req, res) => {
    const d = z.object({ source: z.string().min(2).max(60), contenu: z.string().min(1).max(900_000) }).parse(req.body);
    res.status(201).json(await ecrire(req, q => importerListe(q, req.acteur, d)));
  });
  r.get('/conformite/criblages', droit('CRIBLAGE', 'CONSULTER'), async (req, res) => {
    res.json(await listerCriblages(getPool(), z.object({ statut: z.string().max(20).optional() }).parse(req.query)));
  });
  r.post('/conformite/criblages/:id/decision', droit('CRIBLAGE', 'VALIDER'), async (req, res) => {
    const d = z.object({ decision: z.enum(['FAUX_POSITIF', 'CONFIRME']), motif: z.string().min(3).max(2000) }).parse(req.body);
    res.json(await ecrire(req, q => deciderCriblage(q, req.acteur, uuid.parse(req.params.id), d)));
  });
  // ---------------------------------------------------------------- déclarations de soupçon (CONF-RG-005, CA-CONF-02) : droit contrôlé et refus journalisé dans le module
  r.get('/conformite/declarations', async (req, res) => { res.json(sansRefus(await ecrire(req, q => listerDeclarations(q, req.acteur)))); });
  r.get('/conformite/declarations/:id', async (req, res) => { res.json(sansRefus(await ecrire(req, q => lireDeclaration(q, req.acteur, uuid.parse(req.params.id))))); });
  r.post('/conformite/declarations', async (req, res) => {
    const d = z.object({ tiersId: uuid, contenu: z.string().min(10).max(20_000) }).parse(req.body);
    res.status(201).json(sansRefus(await ecrire(req, q => creerDeclaration(q, req.acteur, d))));
  });
  r.post('/conformite/declarations/:id/transmission', async (req, res) => {
    const d = z.object({ date }).parse(req.body);
    res.json(sansRefus(await ecrire(req, q => transmettreDeclaration(q, req.acteur, uuid.parse(req.params.id), d.date))));
  });
  // ---------------------------------------------------------------- droits des personnes et consentements (CONF-RG-006, CA-CONF-04)
  r.get('/conformite/demandes-droits', droit('DONNEES_PERSONNELLES', 'CONSULTER'), async (req, res) => {
    res.json(await listerDemandesDroits(getPool(), z.object({ statut: z.string().max(20).optional(), tiersId: uuid.optional() }).parse(req.query)));
  });
  r.post('/conformite/demandes-droits', droit('DONNEES_PERSONNELLES', 'CREER'), async (req, res) => {
    const d = z.object({ tiersId: uuid, droit: z.enum(DROITS), precisions: z.string().max(2000).optional(), canal: z.enum(['APPLICATION', 'COURRIER', 'SMS', 'COURRIEL']).optional() }).parse(req.body);
    res.status(201).json(await ecrire(req, q => enregistrerDemandeDroit(q, req.acteur, d)));
  });
  r.get('/conformite/demandes-droits/:id/obligations', droit('DONNEES_PERSONNELLES', 'CONSULTER'), async (req, res) => {
    const t = (await getPool().query<{ tiers_id: string }>('SELECT tiers_id FROM demande_droit WHERE id = $1', [uuid.parse(req.params.id)])).rows[0];
    res.json(t ? await obligationsConservation(getPool(), t.tiers_id) : null);
  });
  r.post('/conformite/demandes-droits/:id/traitement', droit('DONNEES_PERSONNELLES', 'VALIDER'), async (req, res) => {
    const d = z.object({ reponse: z.string().max(4000).optional(), refus: z.boolean().optional() }).parse(req.body);
    res.json(await ecrire(req, q => traiterDemandeDroit(q, req.acteur, uuid.parse(req.params.id), d)));
  });
  r.get('/conformite/consentements/:tiersId', droit('DONNEES_PERSONNELLES', 'CONSULTER'), async (req, res) => { res.json(await consentementsDe(getPool(), uuid.parse(req.params.tiersId))); });
  r.post('/conformite/consentements/:tiersId/retrait', droit('DONNEES_PERSONNELLES', 'MODIFIER'), async (req, res) => {
    const d = z.object({ type: z.enum(['DONNEES_PERSONNELLES', 'DONNEES_SANTE']) }).parse(req.body);
    await ecrire(req, q => retirerConsentement(q, req.acteur, uuid.parse(req.params.tiersId), d.type));
    res.status(204).end();
  });
  // ---------------------------------------------------------------- registre, violations, conservation (CONF-RG-007, 008)
  const traitement = z.object({ traitement: z.string().min(2).max(200), finalite: z.string().min(2).max(2000), categoriesDonnees: z.string().min(2).max(2000),
    destinataires: z.string().min(2).max(2000), transfertHorsGuinee: z.boolean(), dureeConservation: z.string().min(1).max(60) });
  r.get('/conformite/registre', droit('DONNEES_PERSONNELLES', 'CONSULTER'), async (_req, res) => { res.json(await registreTraitements(getPool())); });
  r.post('/conformite/registre', droit('DONNEES_PERSONNELLES', 'CREER'), async (req, res) => {
    res.status(201).json(await ecrire(req, q => enregistrerTraitement(q, req.acteur, traitement.parse(req.body))));
  });
  r.put('/conformite/registre/:id', droit('DONNEES_PERSONNELLES', 'MODIFIER'), async (req, res) => {
    res.json(await ecrire(req, q => enregistrerTraitement(q, req.acteur, { ...traitement.parse(req.body), id: uuid.parse(req.params.id) })));
  });
  r.post('/conformite/registre/:id/transfert', droit('DONNEES_PERSONNELLES', 'VALIDER'), async (req, res) => {
    await ecrire(req, q => validerTransfert(q, req.acteur, uuid.parse(req.params.id)));
    res.status(204).end();
  });
  r.get('/conformite/violations', droit('DONNEES_PERSONNELLES', 'CONSULTER'), async (_req, res) => { res.json(await listerViolations(getPool())); });
  r.post('/conformite/violations', droit('DONNEES_PERSONNELLES', 'CREER'), async (req, res) => {
    const d = z.object({ detecteeLe: z.string().min(10).max(30), description: z.string().min(3).max(4000), personnesConcernees: z.number().int().nonnegative().optional(), mesures: z.string().max(4000).optional() }).parse(req.body);
    res.status(201).json(await ecrire(req, q => declarerViolation(q, req.acteur, d)));
  });
  r.post('/conformite/violations/:id/notification', droit('DONNEES_PERSONNELLES', 'MODIFIER'), async (req, res) => {
    const d = z.object({ notifieeLe: z.string().min(10).max(30), mesures: z.string().max(4000).optional() }).parse(req.body);
    await ecrire(req, q => notifierViolation(q, req.acteur, uuid.parse(req.params.id), d));
    res.status(204).end();
  });
  r.get('/conformite/archives', droit('DONNEES_PERSONNELLES', 'CONSULTER'), async (_req, res) => { res.json(await archivesIsolees(getPool())); });
  r.post('/conformite/purge', droit('DONNEES_PERSONNELLES', 'PARAMETRER'), async (req, res) => { res.json(await ecrire(req, q => purgerDonnees(q, req.acteur))); });
  return r;
}
