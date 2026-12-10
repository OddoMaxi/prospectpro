/** Comptabilité (CDC chapitre 11, sous-lot 2.1) : exercices, journaux, schémas, pièces, balances, grand livre, lettrage, contre-passation. */
import { enregistrerGrille, enregistrerSection, listerPlans, parametrerCompte, proposerReimputation, reventilerBrouillard, ventilationPiece } from '../modules/comptabilite/analytique.js';
import { Router } from 'express';
import { z } from 'zod';
import { getPool } from '../db/pool.js';
import { aujourdhui } from '../noyau/dates.js';
import { creerExercice, listerExercices } from '../modules/comptabilite/exercices.js';
import { listerSchemas, proposerSchema, REGLES } from '../modules/comptabilite/schemas.js';
import { delettrer, lettrerManuellement, proposerExtourne, verifierScellement } from '../modules/comptabilite/moteur.js';
import { balanceAuxiliaire, balanceGenerale, grandLivre, lirePiece, rechercherPieces } from '../modules/comptabilite/etats.js';
import { EDITIONS, edition, editionPdf, editionXlsx, fichierEcritures, importerEcritures } from '../modules/comptabilite/editions.js';
import { detailRubrique, ETATS_BCRG, etatXlsx, listerCorrespondance, listerEtatsProduits, lireEtatProduit, modifierCorrespondance, produireEtat } from '../modules/comptabilite/etatsBcrg.js';
import { journaliser } from '../moteurs/audit.js';
import { droit, ecrire } from './socle.js';

const uuid = z.string().uuid();
const date = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
const debutAnnee = () => `${aujourdhui().slice(0, 4)}-01-01`;

export function routesComptabilite(): Router {
  const r = Router();
  const consulter = droit('JOURNAUX_TIERS', 'CONSULTER');
  const parametrer = droit('PLAN_COMPTES', 'PARAMETRER');

  r.get('/comptabilite/exercices', consulter, async (_req, res) => { res.json(await listerExercices(getPool())); });
  r.post('/comptabilite/exercices', parametrer, async (req, res) => {
    const d = z.object({ code: z.string(), dateDebut: date, dateFin: date }).parse(req.body);
    res.status(201).json({ id: await ecrire(req, q => creerExercice(q, req.acteur, d)) });
  });
  r.get('/comptabilite/journaux', consulter, async (_req, res) => {
    res.json((await getPool().query(
      `SELECT j.code, j.libelle, j.type, j.mode, j.ferme, c.numero AS compte_tresorerie,
              (SELECT count(*)::int FROM ecriture e WHERE e.journal_id = j.id) AS pieces,
              (EXISTS (SELECT 1 FROM schema_comptable s WHERE s.journal_id = j.id AND s.actif AND s.supprime_le IS NULL)
                OR EXISTS (SELECT 1 FROM banque_operateur b WHERE b.journal_id = j.id AND b.supprime_le IS NULL) OR j.code IN ('CAI', 'TRE', 'AN')) AS systeme
         FROM journal j LEFT JOIN compte c ON c.id = j.compte_tresorerie_id WHERE j.supprime_le IS NULL ORDER BY j.code`)).rows);
  });
  r.get('/comptabilite/branches', consulter, async (_req, res) => {
    res.json((await getPool().query(
      `SELECT b.code, b.libelle, p.numero AS primes, a.numero AS annulations, s.numero AS sinistres FROM branche_comptable b
         JOIN compte p ON p.id = b.compte_primes_id JOIN compte a ON a.id = b.compte_annulations_id JOIN compte s ON s.id = b.compte_sinistres_id
        WHERE b.supprime_le IS NULL ORDER BY b.code`)).rows);
  });
  r.get('/comptabilite/schemas', consulter, async (req, res) => {
    const { date: d } = z.object({ date: date.optional() }).parse(req.query);
    res.json({ schemas: await listerSchemas(getPool(), d), regles: REGLES });
  });
  r.post('/comptabilite/schemas/propositions', parametrer, async (req, res) => {
    const { motif, schema } = z.object({ motif: z.string().min(1), schema: z.unknown() }).parse(req.body);
    res.status(201).json(await ecrire(req, q => proposerSchema(q, req.acteur, schema, motif)));
  });

  r.get('/comptabilite/pieces', consulter, async (req, res) => {
    const f = z.object({ journal: z.string().optional(), du: date.optional(), au: date.optional(), reference: z.string().max(60).optional() }).parse(req.query);
    res.json(await rechercherPieces(getPool(), { ...f, du: f.du ?? debutAnnee(), au: f.au ?? aujourdhui() }));
  });
  r.get('/comptabilite/pieces/:id', consulter, async (req, res) => { res.json(await lirePiece(getPool(), uuid.parse(req.params.id))); });
  r.post('/comptabilite/pieces/:id/extourne', droit('JOURNAUX_TIERS', 'CREER'), async (req, res) => {
    const d = z.object({ motif: z.string().min(1), date: date.optional() }).parse(req.body);
    res.status(201).json(await ecrire(req, q => proposerExtourne(q, req.acteur, uuid.parse(req.params.id), d.motif, d.date)));
  });

  r.get('/comptabilite/balance', consulter, async (req, res) => {
    const f = z.object({ du: date.optional(), au: date.optional() }).parse(req.query);
    res.json(await balanceGenerale(getPool(), f.du ?? debutAnnee(), f.au ?? aujourdhui()));
  });
  r.get('/comptabilite/balance-auxiliaire', consulter, async (req, res) => {
    const f = z.object({ collectif: z.string(), au: date.optional() }).parse(req.query);
    res.json(await balanceAuxiliaire(getPool(), f.collectif, f.au ?? aujourdhui()));
  });
  r.get('/comptabilite/grand-livre', consulter, async (req, res) => {
    const f = z.object({ compte: z.string().optional(), auxiliaire: z.string().optional(), du: date.optional(), au: date.optional() }).parse(req.query);
    res.json(await grandLivre(getPool(), { ...f, du: f.du ?? debutAnnee(), au: f.au ?? aujourdhui() }));
  });
  r.post('/comptabilite/lettrages', droit('JOURNAUX_TIERS', 'CREER'), async (req, res) => {
    const { lignes } = z.object({ lignes: z.array(uuid).min(2) }).parse(req.body);
    res.status(201).json({ code: await ecrire(req, q => lettrerManuellement(q, req.acteur, lignes)) });
  });
  r.delete('/comptabilite/lettrages/:code', droit('JOURNAUX_TIERS', 'CREER'), async (req, res) => {
    await ecrire(req, q => delettrer(q, req.acteur, String(req.params.code)));
    res.status(204).end();
  });
  // ---------------------------------------------------------------- analytique (§ 11.6 ; FIN-RG-080 à 083)
  r.get('/analytique/plans', droit('ANALYTIQUE', 'CONSULTER'), async (_req, res) => { res.json(await listerPlans(getPool())); });
  r.post('/analytique/sections', droit('ANALYTIQUE', 'PARAMETRER'), async (req, res) => {
    const d = z.object({ id: z.uuid().optional(), planId: z.uuid(), code: z.string().max(20), libelle: z.string().min(1).max(120), type: z.enum(['DETAIL', 'TOTAL']).optional(), parentId: z.uuid().nullable().optional(), enSommeil: z.boolean().optional() }).parse(req.body);
    res.json(await ecrire(req, q => enregistrerSection(q, req.acteur, d)));
  });
  r.post('/analytique/grilles', droit('ANALYTIQUE', 'PARAMETRER'), async (req, res) => {
    const d = z.object({ code: z.string().max(20), libelle: z.string().max(120), planId: z.uuid(), repartition: z.array(z.object({ sectionId: z.uuid(), pourcentage: z.number() })).min(1) }).parse(req.body);
    res.json(await ecrire(req, q => enregistrerGrille(q, req.acteur, d)));
  });
  r.put('/analytique/comptes/:numero', droit('ANALYTIQUE', 'PARAMETRER'), async (req, res) => {
    const d = z.object({ analytiqueObligatoire: z.boolean(), sectionDefautId: z.uuid().nullable().optional(), grilleDefautId: z.uuid().nullable().optional() }).parse(req.body);
    await ecrire(req, q => parametrerCompte(q, req.acteur, String(req.params.numero), d));
    res.status(204).end();
  });
  r.get('/analytique/comptes', droit('ANALYTIQUE', 'CONSULTER'), async (_req, res) => {
    res.json((await getPool().query(`SELECT c.numero, c.libelle, c.analytique_obligatoire, s.code AS section_defaut, s.id AS section_defaut_id, g.code AS grille_defaut, g.id AS grille_defaut_id
      FROM compte c LEFT JOIN section s ON s.id = c.section_defaut_id LEFT JOIN grille_ventilation g ON g.id = c.grille_defaut_id WHERE c.imputable AND c.classe IN ('6', '7') ORDER BY c.numero`)).rows);
  });
  r.get('/analytique/pieces/:numero', droit('ANALYTIQUE', 'CONSULTER'), async (req, res) => {
    const e = (await getPool().query<{ id: string; statut: string; libelle: string; date: string }>(
      `SELECT id, statut, libelle, date_comptable::text AS date FROM ecriture WHERE numero_piece = $1 AND supprime_le IS NULL`, [String(req.params.numero).trim().toUpperCase()])).rows[0];
    if (!e) { res.status(404).json({ code: 'NON_TROUVE', message: 'Pièce introuvable' }); return; }
    res.json({ ...e, lignes: await ventilationPiece(getPool(), e.id) });
  });
  r.get('/analytique/ecritures/:id', droit('ANALYTIQUE', 'CONSULTER'), async (req, res) => { res.json(await ventilationPiece(getPool(), z.uuid().parse(req.params.id))); });
  const ventilation = z.array(z.object({ sectionId: z.uuid(), montant: z.number().int().positive() })).min(1);
  r.put('/analytique/lignes/:id', droit('ANALYTIQUE', 'CREER'), async (req, res) => {
    const d = z.object({ ventilation }).parse(req.body);
    await ecrire(req, q => reventilerBrouillard(q, req.acteur, z.uuid().parse(req.params.id), d.ventilation));
    res.status(204).end();
  });
  r.post('/analytique/reimputations', droit('ANALYTIQUE', 'CREER'), async (req, res) => {
    const d = z.object({ ligneId: z.uuid(), ventilation, motif: z.string().min(3).max(300) }).parse(req.body);
    res.status(201).json(await ecrire(req, q => proposerReimputation(q, req.acteur, d)));
  });
  // § 11.20, FIN-RG-120 : éditions reproductibles, provisoires tant que la période n'est pas clôturée, en PDF et Excel
  r.get('/comptabilite/editions', consulter, (_req, res) => { res.json(Object.entries(EDITIONS).map(([code, titre]) => ({ code, titre }))); });
  r.get('/comptabilite/editions/:code', consulter, async (req, res) => {
    const f = z.object({ du: date.optional(), au: date.optional(), journal: z.string().max(10).optional(), compte: z.string().max(20).optional(), collectif: z.string().max(20).optional(),
      auxiliaire: z.string().max(30).optional(), lettrees: z.enum(['oui', 'non']).optional(), comparatif: z.enum(['oui', 'non']).optional(), plan: z.string().max(20).optional(), section: z.string().max(20).optional(), format: z.enum(['json', 'pdf', 'xlsx']).default('json') }).parse(req.query);
    const e = await edition(getPool(), String(req.params.code), { ...f, lettrees: f.lettrees === undefined ? undefined : f.lettrees === 'oui', comparatif: f.comparatif === 'oui' });
    if (f.format === 'json') { res.json(e); return; }
    await journaliser(getPool(), { ...req.acteur.trace(), action: 'CONSULTATION', objetType: 'edition', objetId: null, apres: { edition: e.code, format: f.format, filtres: f } });
    const nom = `${e.code}-${(f.au ?? aujourdhui())}${e.provisoire ? '-provisoire' : ''}`;
    if (f.format === 'pdf') res.type('application/pdf').attachment(`${nom}.pdf`).send(await editionPdf(getPool(), e));
    else res.type('application/vnd.openxmlformats-officedocument.spreadsheetml.sheet').attachment(`${nom}.xlsx`).send(editionXlsx(e));
  });
  // FIN-RG-133 : fichier des écritures de l'exercice (commissaires aux comptes, autorités)
  r.get('/comptabilite/exercices/:code/fichier-ecritures', consulter, async (req, res) => {
    const f = await fichierEcritures(getPool(), z.string().regex(/^\d{4}$/).parse(req.params.code));
    await journaliser(getPool(), { ...req.acteur.trace(), action: 'CONSULTATION', objetType: 'fichier_ecritures', objetId: null, apres: { exercice: req.params.code, lignes: f.lignes } });
    res.type('text/plain; charset=utf-8').attachment(f.nom).send(f.contenu);
  });
  // FIN-RG-132 : import d'écritures contrôlé, au brouillard
  r.post('/comptabilite/import-ecritures', droit('ECRITURE_MANUELLE', 'CREER'), async (req, res) => {
    const { texte } = z.object({ texte: z.string().min(1).max(900_000) }).parse(req.body);
    res.status(201).json(await ecrire(req, q => importerEcritures(q, req.acteur, texte)));
  });
  // § 14.1 : états BCRG produits sur période clôturée, versionnés, détaillables jusqu'aux comptes (ETA-RG-001, 002)
  const etats = droit('ETATS_REGLEMENTAIRES', 'CONSULTER');
  r.get('/etats-bcrg', etats, async (_req, res) => {
    res.json({ catalogue: Object.entries(ETATS_BCRG).map(([code, e]) => ({ code, ...e, actif: code !== 'REASSUREURS' })), produits: await listerEtatsProduits(getPool()) });
  });
  r.post('/etats-bcrg', droit('ETATS_REGLEMENTAIRES', 'CREER'), async (req, res) => {
    const d = z.object({ etat: z.string().max(30), arrete: date }).parse(req.body);
    res.status(201).json(await ecrire(req, q => produireEtat(q, req.acteur, d.etat, d.arrete)));
  });
  r.get('/etats-bcrg/:id', etats, async (req, res) => {
    const { format } = z.object({ format: z.enum(['json', 'xlsx']).default('json') }).parse(req.query);
    const e = await lireEtatProduit(getPool(), uuid.parse(req.params.id));
    if (format === 'json') { res.json(e); return; }
    await journaliser(getPool(), { ...req.acteur.trace(), action: 'CONSULTATION', objetType: 'etat_produit', objetId: e.id, apres: { format } });
    res.type('application/vnd.openxmlformats-officedocument.spreadsheetml.sheet').attachment(`${e.code}-${e.arrete}-v${e.version}.xlsx`).send(etatXlsx(e));
  });
  r.get('/etats-bcrg/:id/rubriques/:code', etats, async (req, res) => { res.json(await detailRubrique(getPool(), uuid.parse(req.params.id), String(req.params.code))); });
  // FIN-RG-004 : table de correspondance paramétrable par le chef comptable
  r.get('/correspondance-etats', etats, async (_req, res) => { res.json(await listerCorrespondance(getPool())); });
  r.put('/correspondance-etats/:id', droit('ETATS_REGLEMENTAIRES', 'PARAMETRER'), async (req, res) => {
    const d = z.object({ comptes: z.string().min(1).max(200), rubrique: z.string().min(1).max(60).optional() }).parse(req.body);
    await ecrire(req, q => modifierCorrespondance(q, req.acteur, uuid.parse(req.params.id), d));
    res.status(204).end();
  });
  r.get('/comptabilite/scellement/verification', consulter, async (_req, res) => { res.json(await verifierScellement(getPool())); });
  return r;
}
