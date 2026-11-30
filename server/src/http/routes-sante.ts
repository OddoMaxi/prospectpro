/**
 * Santé (lot 3) : prestataires agréés, professionnels, nomenclatures, tarifs conventionnés (back-office) et portail
 * de l'administrateur du prestataire (professionnels de sa structure, journal).
 */
import express, { Router } from 'express';
import { z } from 'zod';
import { getPool } from '../db/pool.js';
import { deposerPiece, lireDocument, TAILLE_MAX_PIECE } from '../moteurs/documents.js';
import {
  activerProfessionnel, ajouterProfessionnel, ajouterTarif, changerStatutPrestataire, changerStatutProfessionnel, creerPrestataire, definirOption, fichePrestataire,
  habiliterTeleconsultation, journalStructure, listerPrestataires, listerProfessionnels, modifierPrestataire, OPTIONS, professionnelsDe, proposerAgrementPrestataire,
  structureDe, typesPrestataire,
} from '../modules/sante/prestataires.js';
import { enregistrerActe, enregistrerMedicament, FAMILLES_ACTE, importer, listerActes, listerMedicaments } from '../modules/sante/nomenclatures.js';
import { lireCarte, cartesDePolice, confirmerRemise, declarerGroupeSanguin, declarerPerte, demanderCartePhysique, demanderRemise, fileProduction, imprimerCarte, verifierCarte } from '../modules/sante/cartes.js';
import { Refus } from '../modules/auth/service.js';
import { evaluerDroits, soldes } from '../modules/sante/droits.js';
import {
  ajouterActe, annuler, cloturer, completerAccord, confirmerUrgence, corbeilleAccords, deciderAccord, demanderCode, demanderProlongation, ficheDetaillee, fichePourStructure,
  ouvrir, ouvrirHospitalisation, ouvrirUrgence, pecsDeLaPolice, pecsDeLaStructure, rattacherSinistre, retirerActe, sortir, verifier,
} from '../modules/sante/prisesEnCharge.js';
import {
  contesterLigne, deciderContestation, echeancesProches, examinerLigne, facturesDeMaStructure, ficheFacture, ficheFactureDeMaStructure, lignesAExaminer, listerFactures,
  ordonnerPaiementFacture, soumettreFacture,
} from '../modules/sante/factures.js';
import { carnetPourCompagnie, deposerResultat, ecrire as ecrireCarnet, lireCarnet } from '../modules/sante/carnet.js';
import {
  annulerRdv, cloturerTeleconsultation, demarrer as demarrerTeleconsultation, lancerAppel, marquerRembourse, monAgenda, publierCreneaux, rendreIndisponible, terminerAppel,
} from '../modules/sante/teleconsultation.js';
import { definirPin } from '../modules/sante/modeDegrade.js';
import { dispenser, prescrire, prescrireExamens, prescriptionsDeLaPec, retirerDispensation } from '../modules/sante/ordonnances.js';
import { droit, ecrire } from './socle.js';

const uuid = z.string().uuid();
const date = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
const PROFESSIONS = ['MEDECIN', 'CHIRURGIEN_DENTISTE', 'SAGE_FEMME', 'BIOLOGISTE', 'RADIOLOGUE', 'PHARMACIEN', 'OPTICIEN', 'KINESITHERAPEUTE', 'AUTRE'] as const;

export function routesSante(): Router {
  const r = Router();
  // ---------------------------------------------------------------- nomenclatures (§ 5.6)
  r.get('/sante/actes', droit('NOMENCLATURES', 'CONSULTER'), async (req, res) => {
    const f = z.object({ recherche: z.string().max(60).optional(), famille: z.string().optional(), actifs: z.coerce.boolean().optional() }).parse(req.query);
    res.json({ actes: await listerActes(getPool(), f), familles: FAMILLES_ACTE });
  });
  r.post('/sante/actes', droit('NOMENCLATURES', 'CREER'), async (req, res) => {
    const d = z.object({ code: z.string(), libelle: z.string().min(1).max(300), famille: z.string(), specialite: z.string().max(60).nullable().optional(), garantieType: z.string().optional(), actif: z.boolean().optional() }).parse(req.body);
    res.status(201).json({ code: await ecrire(req, q => enregistrerActe(q, req.acteur, d)) });
  });
  r.get('/sante/medicaments', droit('NOMENCLATURES', 'CONSULTER'), async (req, res) => {
    const f = z.object({ recherche: z.string().max(60).optional(), couverts: z.coerce.boolean().optional() }).parse(req.query);
    res.json(await listerMedicaments(getPool(), f));
  });
  r.post('/sante/medicaments', droit('NOMENCLATURES', 'CREER'), async (req, res) => {
    const d = z.object({ code: z.string(), denomination: z.string().min(1).max(200), dci: z.string().min(1).max(200), generique: z.boolean(), couvert: z.boolean(), quantiteMaxOrdonnance: z.number().int().positive().nullable().optional() }).parse(req.body);
    res.status(201).json({ id: await ecrire(req, q => enregistrerMedicament(q, req.acteur, d)) });
  });
  r.post('/sante/nomenclatures/import', droit('NOMENCLATURES', 'CREER'), async (req, res) => {
    const d = z.object({ nature: z.enum(['ACTES', 'MEDICAMENTS']), contenu: z.string().min(1).max(2_000_000) }).parse(req.body);
    res.json(await ecrire(req, q => importer(q, req.acteur, d.nature, d.contenu)));
  });

  // ---------------------------------------------------------------- prestataires (SAN-RG-001 à 003, 010, 060)
  r.get('/sante/types-prestataire', droit('PRESTATAIRES', 'CONSULTER'), async (_req, res) => { res.json({ types: await typesPrestataire(getPool()), options: OPTIONS }); });
  r.get('/sante/prestataires', droit('PRESTATAIRES', 'CONSULTER'), async (req, res) => {
    const f = z.object({ statut: z.string().optional(), type: z.string().optional(), recherche: z.string().max(60).optional() }).parse(req.query);
    res.json(await listerPrestataires(getPool(), f));
  });
  r.post('/sante/prestataires', droit('PRESTATAIRES', 'CREER'), async (req, res) => {
    const d = z.object({ tiersId: uuid, type: z.string(), latitude: z.number().optional(), longitude: z.number().optional(), horaires: z.record(z.string(), z.string()).optional(), telephoneModeDegrade: z.string().max(20).optional() }).parse(req.body);
    res.status(201).json(await ecrire(req, q => creerPrestataire(q, req.acteur, d)));
  });
  r.get('/sante/prestataires/:id', droit('PRESTATAIRES', 'CONSULTER'), async (req, res) => { res.json(await fichePrestataire(getPool(), uuid.parse(req.params.id))); });
  r.patch('/sante/prestataires/:id', droit('PRESTATAIRES', 'MODIFIER'), async (req, res) => {
    const d = z.object({ conventionDocumentId: uuid.optional(), latitude: z.number().nullable().optional(), longitude: z.number().nullable().optional(), horaires: z.record(z.string(), z.string()).nullable().optional(), telephoneModeDegrade: z.string().max(20).nullable().optional(), ville: z.string().max(80).nullable().optional(), quartier: z.string().max(80).nullable().optional() }).parse(req.body);
    await ecrire(req, q => modifierPrestataire(q, req.acteur, uuid.parse(req.params.id), d));
    res.status(204).end();
  });
  r.post('/sante/prestataires/:id/options', droit('PRESTATAIRES', 'MODIFIER'), async (req, res) => {
    const d = z.object({ option: z.enum(OPTIONS), actif: z.boolean(), calendrier: z.unknown().optional() }).parse(req.body);
    await ecrire(req, q => definirOption(q, req.acteur, uuid.parse(req.params.id), d));
    res.status(204).end();
  });
  r.post('/sante/prestataires/:id/tarifs', droit('PRESTATAIRES', 'CREER'), async (req, res) => {
    const b = z.object({ acteCode: z.string().optional(), medicamentCode: z.string().optional(), forfaitCode: z.string().optional(), tarif: z.number().int().positive(), dateEffet: date }).parse(req.body);
    const objet = b.acteCode ? { acteCode: b.acteCode } : b.medicamentCode ? { medicamentCode: b.medicamentCode } : { forfaitCode: b.forfaitCode ?? '' };
    res.status(201).json({ id: await ecrire(req, q => ajouterTarif(q, req.acteur, uuid.parse(req.params.id), { ...objet, tarif: b.tarif, dateEffet: b.dateEffet })) });
  });
  r.post('/sante/prestataires/:id/agrement', droit('PRESTATAIRES', 'CREER'), async (req, res) => {
    const d = z.object({ tiersId: uuid, identifiant: z.string().min(3).max(60), motDePasse: z.string().min(8) }).parse(req.body);
    res.status(201).json(await ecrire(req, q => proposerAgrementPrestataire(q, req.acteur, uuid.parse(req.params.id), d)));
  });
  r.post('/sante/prestataires/:id/statut', droit('PRESTATAIRES', 'MODIFIER'), async (req, res) => {
    const d = z.object({ statut: z.enum(['SUSPENDU', 'FIN_CONVENTION']), motif: z.string().min(1).max(500) }).parse(req.body);
    res.json(await ecrire(req, q => changerStatutPrestataire(q, req.acteur, uuid.parse(req.params.id), d.statut, d.motif)));
  });
  r.get('/sante/professionnels', droit('PRESTATAIRES', 'CONSULTER'), async (req, res) => {
    const f = z.object({ statut: z.enum(['A_AGREER', 'AGREES', 'INACTIFS']).optional() }).parse(req.query);
    res.json(await listerProfessionnels(getPool(), f));
  });
  r.post('/sante/professionnels/:id/statut', droit('PRESTATAIRES', 'MODIFIER'), async (req, res) => {
    const d = z.object({ actif: z.boolean(), motif: z.string().min(1).max(500) }).parse(req.body);
    await ecrire(req, q => changerStatutProfessionnel(q, req.acteur, uuid.parse(req.params.id), d.actif, d.motif));
    res.status(204).end();
  });
  r.post('/sante/professionnels/:id/teleconsultation', droit('PRESTATAIRES', 'MODIFIER'), async (req, res) => {
    const { habilite } = z.object({ habilite: z.boolean() }).parse(req.body);
    await ecrire(req, q => habiliterTeleconsultation(q, req.acteur, uuid.parse(req.params.id), habilite));
    res.status(204).end();
  });
  r.get('/sante/prestataires/:id/journal', droit('PRESTATAIRES', 'CONSULTER'), async (req, res) => { res.json(await journalStructure(getPool(), uuid.parse(req.params.id))); });

  // ---------------------------------------------------------------- cartes d'assuré (SAN-RG-011 à 019)
  const paiement = z.discriminatedUnion('type', [z.object({ type: z.literal('COMPTE_PRODUCTION') }),
    z.object({ type: z.literal('PAIEMENT_DIRECT'), moyen: z.enum(['ESPECES_SIEGE', 'BANQUE', 'MONNAIE_ELECTRONIQUE']), banque: z.string().optional() })]);
  r.get('/sante/cartes/production', droit('CARTES_ASSURE', 'CONSULTER'), async (_req, res) => { res.json(await fileProduction(getPool())); });
  r.get('/polices/:id/cartes', droit('SOUSCRIPTION', 'CONSULTER'), async (req, res) => { res.json(await cartesDePolice(getPool(), uuid.parse(req.params.id))); });
  r.get('/sante/cartes/verification', droit('CARTES_ASSURE', 'CONSULTER'), async (req, res) => {
    const d = z.object({ jeton: z.string().max(100).optional(), numero: z.string().max(30).optional() }).refine(x => x.jeton || x.numero).parse(req.query);
    res.json(await verifierCarte(getPool(), d));
  });
  r.post('/sante/cartes/:id/physique', droit('CARTES_ASSURE', 'CREER'), async (req, res) => {
    const d = z.object({ lieu: z.enum(['BUREAU', 'SIEGE', 'LIVRAISON']), bureauId: uuid.optional(), adresse: z.string().max(300).optional(), office: z.boolean().optional(), paiement: paiement.optional() }).parse(req.body);
    res.json(await ecrire(req, q => demanderCartePhysique(q, req.acteur, uuid.parse(req.params.id), d)));
  });
  r.post('/sante/cartes/:id/impression', droit('CARTES_ASSURE', 'MODIFIER'), async (req, res) => { res.json(await ecrire(req, q => imprimerCarte(q, req.acteur, uuid.parse(req.params.id)))); });
  r.post('/sante/cartes/:id/remise', droit('CARTES_ASSURE', 'MODIFIER'), async (req, res) => { res.json(await ecrire(req, q => demanderRemise(q, req.acteur, uuid.parse(req.params.id)))); });
  r.post('/sante/cartes/:id/remise/confirmation', droit('CARTES_ASSURE', 'MODIFIER'), async (req, res) => {
    const { code } = z.object({ code: z.string().regex(/^\d{6}$/) }).parse(req.body);
    const x = await ecrire(req, q => confirmerRemise(q, req.acteur, uuid.parse(req.params.id), code));
    if (x instanceof Refus) throw x.erreur;
    res.json(x);
  });
  r.post('/sante/cartes/:id/perte', droit('CARTES_ASSURE', 'CREER'), async (req, res) => {
    const { motif } = z.object({ motif: z.enum(['PERTE', 'VOL']) }).parse(req.body);
    res.json(await ecrire(req, q => declarerPerte(q, req.acteur, uuid.parse(req.params.id), motif)));
  });
  r.post('/sante/cartes/:id/groupe-sanguin', droit('CARTES_ASSURE', 'MODIFIER'), async (req, res) => {
    const d = z.object({ groupe: z.enum(['A+', 'A-', 'B+', 'B-', 'AB+', 'AB-', 'O+', 'O-']).nullable(), consentementImpression: z.boolean() }).parse(req.body);
    await ecrire(req, q => declarerGroupeSanguin(q, req.acteur, uuid.parse(req.params.id), d));
    res.status(204).end();
  });
  r.get('/portail/cartes/verification', droit('SOINS', 'CONSULTER'), async (req, res) => {
    const d = z.object({ jeton: z.string().max(100).optional(), numero: z.string().max(30).optional() }).refine(x => x.jeton || x.numero).parse(req.query);
    res.json(await ecrire(req, q => verifier(q, req.acteur, d)));
  });

  // ---------------------------------------------------------------- moteur de droits (SAN-RG-020 à 027)
  const ligne = z.object({ acteCode: z.string().optional(), medicamentCode: z.string().optional(), quantite: z.number().int().positive().optional(), montant: z.number().int().nonnegative() }).refine(l => !!l.acteCode !== !!l.medicamentCode, 'Un acte ou un médicament');
  r.get('/polices/:id/soldes', droit('SOUSCRIPTION', 'CONSULTER'), async (req, res) => {
    const id = uuid.parse(req.params.id);
    const personnes = (await getPool().query<{ id: string; nom: string; qualite: string; rang_carte: string }>(
      `SELECT pa.id, trim(COALESCE(t.prenoms, '') || ' ' || t.nom) AS nom, pa.qualite, pa.rang_carte FROM police_assure pa JOIN tiers t ON t.id = pa.tiers_id WHERE pa.police_id = $1 AND pa.date_sortie IS NULL ORDER BY pa.rang_carte`, [id])).rows;
    res.json(await Promise.all(personnes.map(async p => ({ ...p, ...(await soldes(getPool(), p.id)) }))));
  });
  r.post('/sante/droits/simulation', droit('PRESTATAIRES', 'CONSULTER'), async (req, res) => {
    const d = z.object({ policeAssureId: uuid, date: date.optional(), accident: z.boolean().optional(), lignes: z.array(ligne).min(1).max(50) }).parse(req.body);
    res.json(await evaluerDroits(getPool(), d));
  });

  // ---------------------------------------------------------------- portail : administrateur du prestataire (§ 9.4.1)
  r.get('/portail/structure', droit('MA_STRUCTURE', 'CONSULTER'), async (req, res) => {
    const s = await structureDe(getPool(), req.acteur.utilisateurId!);
    const types = await typesPrestataire(getPool());
    res.json({ id: s.id, code: s.code, nom: s.nom, type: s.type, typeLibelle: types.find(t => t.code === s.type)?.libelle, professions: s.professions, professionnels: await professionnelsDe(getPool(), s.id) });
  });
  r.post('/portail/pieces', express.raw({ type: ['application/pdf', 'image/jpeg', 'image/png', 'application/octet-stream'], limit: TAILLE_MAX_PIECE }), droit('MA_STRUCTURE', 'CREER'), async (req, res) => {
    const { typeDocument } = z.object({ typeDocument: z.enum(['DIPLOME', 'PIECE_IDENTITE']) }).parse(req.query);
    const contenu = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
    res.status(201).json(await ecrire(req, async q => {
      const s = await structureDe(q, req.acteur.utilisateurId!);
      return deposerPiece(q, req.acteur, { typeDocument, objet: { type: 'prestataire', id: s.id }, contenu });
    }));
  });
  r.post('/portail/professionnels', droit('MA_STRUCTURE', 'CREER'), async (req, res) => {
    const d = z.object({
      nom: z.string().min(1).max(100), prenoms: z.string().min(1).max(150), telephone: z.string().min(8).max(20), courriel: z.string().email().optional(),
      typePiece: z.string().min(1).max(40), numeroPiece: z.string().min(1).max(60), profession: z.enum(PROFESSIONS), specialite: z.string().max(60).optional(),
      numeroOrdre: z.string().min(1).max(40), diplomeDocumentId: uuid, pieceDocumentId: uuid, identifiant: z.string().min(3).max(60), motDePasse: z.string().min(8),
    }).parse(req.body);
    res.status(201).json(await ecrire(req, q => ajouterProfessionnel(q, req.acteur, d)));
  });
  r.post('/portail/professionnels/:exercice/activation', droit('MA_STRUCTURE', 'MODIFIER'), async (req, res) => {
    const d = z.object({ actif: z.boolean(), motif: z.string().min(1).max(300) }).parse(req.body);
    await ecrire(req, q => activerProfessionnel(q, req.acteur, uuid.parse(req.params.exercice), d.actif, d.motif));
    res.status(204).end();
  });
  r.get('/portail/journal', droit('MA_STRUCTURE', 'CONSULTER'), async (req, res) => {
    const s = await structureDe(getPool(), req.acteur.utilisateurId!);
    res.json(await journalStructure(getPool(), s.id));
  });
  // ---------------------------------------------------------------- prises en charge (§ 9.7 ; SAN-RG-090 à 092)
  const sansRefus = <T>(x: T | Refus): T => { if (x instanceof Refus) throw x.erreur; return x; };
  const accident = z.object({ circonstances: z.string().min(3).max(2000), sinistreId: uuid.optional() }).optional();
  const code = z.string().regex(/^\d{6}$/);
  const motif = z.object({ motif: z.string().min(3).max(300) });
  // SAN-RG-018 : photo affichée depuis le serveur (dossier de souscription), jamais lue sur la carte
  r.get('/portail/cartes/:id/photo', droit('SOINS', 'CONSULTER'), async (req, res) => {
    const c = await lireCarte(getPool(), uuid.parse(req.params.id));
    const v = await verifierCarte(getPool(), { numero: c.numero });
    if (!v.photoDocumentId) { res.status(404).end(); return; }
    const l = await ecrire(req, q => lireDocument(q, req.acteur, v.photoDocumentId!));
    res.type(l.type).set('Cache-Control', 'no-store').send(l.contenu);
  });
  r.get('/portail/actes', droit('SOINS', 'CONSULTER'), async (req, res) => {
    const f = z.object({ recherche: z.string().max(60).optional() }).parse(req.query);
    res.json(await listerActes(getPool(), { ...f, actifs: true }));
  });
  r.post('/portail/cartes/:id/code', droit('SOINS', 'CREER'), async (req, res) => { res.json(await ecrire(req, q => demanderCode(q, req.acteur, uuid.parse(req.params.id)))); });
  r.post('/portail/prises-en-charge', droit('SOINS', 'CREER'), async (req, res) => {
    const d = z.object({ carteId: uuid, code, accident }).parse(req.body);
    res.status(201).json(sansRefus(await ecrire(req, q => ouvrir(q, req.acteur, d))));
  });
  r.post('/portail/prises-en-charge/urgence', droit('SOINS', 'CREER'), async (req, res) => {
    const d = z.object({ carteId: uuid, motif: z.string().min(3).max(2000), photoComparee: z.boolean(), accident }).parse(req.body);
    res.status(201).json(await ecrire(req, q => ouvrirUrgence(q, req.acteur, d)));
  });
  r.post('/portail/prises-en-charge/hospitalisation', droit('SOINS', 'CREER'), async (req, res) => {
    const d = z.object({ carteId: uuid, code, dateEntree: date, dureePrevueJours: z.number().int().positive().max(365), devis: z.number().int().positive(), acteCode: z.string().max(20).optional(),
      motif: z.string().min(3).max(300), pieces: z.array(uuid).max(20).optional(), accident }).parse(req.body);
    res.status(201).json(sansRefus(await ecrire(req, q => ouvrirHospitalisation(q, req.acteur, d))));
  });
  r.get('/portail/prises-en-charge', droit('SOINS', 'CONSULTER'), async (req, res) => {
    const { tous } = z.object({ tous: z.coerce.boolean().optional() }).parse(req.query);
    res.json(await pecsDeLaStructure(getPool(), req.acteur, { enCours: !tous }));
  });
  r.get('/portail/prises-en-charge/:id', droit('SOINS', 'CONSULTER'), async (req, res) => { res.json(await fichePourStructure(getPool(), req.acteur, uuid.parse(req.params.id))); });
  r.post('/portail/prises-en-charge/:id/actes', droit('SOINS', 'CREER'), async (req, res) => {
    const d = z.object({ acteCode: z.string().min(1).max(20), montant: z.number().int().nonnegative().optional(), urgent: z.boolean().optional(), bonId: uuid.optional(),
      accordPrealable: z.object({ motif: z.string().min(3).max(300), pieces: z.array(uuid).max(20).optional() }).optional() }).parse(req.body);
    res.status(201).json(sansRefus(await ecrire(req, q => ajouterActe(q, req.acteur, uuid.parse(req.params.id), d))));
  });
  r.post('/portail/prises-en-charge/:id/actes/:acte/retrait', droit('SOINS', 'CREER'), async (req, res) => {
    const d = motif.parse(req.body);
    await ecrire(req, q => retirerActe(q, req.acteur, uuid.parse(req.params.id), uuid.parse(req.params.acte), d.motif));
    res.status(204).end();
  });
  r.post('/portail/prises-en-charge/:id/confirmation', droit('SOINS', 'CREER'), async (req, res) => {
    const d = z.object({ code }).parse(req.body);
    res.json(sansRefus(await ecrire(req, q => confirmerUrgence(q, req.acteur, uuid.parse(req.params.id), d.code))));
  });
  r.post('/portail/prises-en-charge/:id/sinistre', droit('SOINS', 'CREER'), async (req, res) => {
    const d = z.object({ sinistreId: uuid }).parse(req.body);
    await ecrire(req, q => rattacherSinistre(q, req.acteur, uuid.parse(req.params.id), d.sinistreId));
    res.status(204).end();
  });
  r.post('/portail/prises-en-charge/:id/prolongation', droit('SOINS', 'CREER'), async (req, res) => {
    const d = z.object({ jours: z.number().int().positive().max(180), montant: z.number().int().nonnegative(), motif: z.string().min(3).max(300) }).parse(req.body);
    res.status(201).json(await ecrire(req, q => demanderProlongation(q, req.acteur, uuid.parse(req.params.id), d)));
  });
  r.post('/portail/prises-en-charge/:id/sortie', droit('SOINS', 'CREER'), async (req, res) => {
    const d = z.object({ dateSortie: date, montantFacture: z.number().int().nonnegative() }).parse(req.body);
    res.json(await ecrire(req, q => sortir(q, req.acteur, uuid.parse(req.params.id), d)));
  });
  r.post('/portail/prises-en-charge/:id/cloture', droit('SOINS', 'CREER'), async (req, res) => { res.json(await ecrire(req, q => cloturer(q, req.acteur, uuid.parse(req.params.id)))); });
  r.post('/portail/prises-en-charge/:id/annulation', droit('SOINS', 'CREER'), async (req, res) => {
    const d = motif.parse(req.body);
    await ecrire(req, q => annuler(q, req.acteur, uuid.parse(req.params.id), d.motif));
    res.status(204).end();
  });
  // Ordonnances, bons d'examens, dispensations (§ 9.7 étape 5, 9.8, 9.8.1)
  r.post('/portail/prises-en-charge/:id/ordonnances', droit('SOINS', 'CREER'), async (req, res) => {
    const d = z.object({ lignes: z.array(z.object({ medicamentCode: z.string().min(1).max(20), posologie: z.string().min(2).max(300), quantite: z.number().int().positive().max(100) })).min(1).max(20),
      dureeTraitementJours: z.number().int().positive().max(365).optional() }).parse(req.body);
    res.status(201).json(await ecrire(req, q => prescrire(q, req.acteur, uuid.parse(req.params.id), d)));
  });
  r.post('/portail/prises-en-charge/:id/bons', droit('SOINS', 'CREER'), async (req, res) => {
    const d = z.object({ type: z.enum(['ANALYSE', 'IMAGERIE', 'AUTRE']), actes: z.array(z.string().min(1).max(20)).min(1).max(30) }).parse(req.body);
    res.status(201).json(await ecrire(req, q => prescrireExamens(q, req.acteur, uuid.parse(req.params.id), d)));
  });
  r.get('/portail/prises-en-charge/:id/prescriptions', droit('SOINS', 'CONSULTER'), async (req, res) => { res.json(await prescriptionsDeLaPec(getPool(), req.acteur, uuid.parse(req.params.id))); });
  r.post('/portail/prises-en-charge/:id/dispensations', droit('SOINS', 'CREER'), async (req, res) => {
    const d = z.object({ ligneOrdonnanceId: uuid, quantite: z.number().int().positive().max(100), medicamentDelivreCode: z.string().max(20).optional(), montant: z.number().int().nonnegative().optional() }).parse(req.body);
    res.status(201).json(sansRefus(await ecrire(req, q => dispenser(q, req.acteur, uuid.parse(req.params.id), d))));
  });
  r.post('/portail/prises-en-charge/:id/dispensations/:d/retrait', droit('SOINS', 'CREER'), async (req, res) => {
    const d = motif.parse(req.body);
    await ecrire(req, q => retirerDispensation(q, req.acteur, uuid.parse(req.params.id), uuid.parse(req.params.d), d.motif));
    res.status(204).end();
  });
  r.get('/portail/medicaments', droit('SOINS', 'CONSULTER'), async (req, res) => {
    const f = z.object({ recherche: z.string().max(60).optional() }).parse(req.query);
    res.json(await listerMedicaments(getPool(), f));
  });
  // Factures du prestataire (PS-08 ; SAN-RG-041 à 044) : l'administrateur de la structure vérifie, conteste, soumet
  r.get('/portail/factures', droit('MA_STRUCTURE', 'CONSULTER'), async (req, res) => { res.json(await facturesDeMaStructure(getPool(), req.acteur)); });
  r.get('/portail/factures/:id', droit('MA_STRUCTURE', 'CONSULTER'), async (req, res) => { res.json(await ficheFactureDeMaStructure(getPool(), req.acteur, uuid.parse(req.params.id))); });
  r.get('/portail/factures/:id/document', droit('MA_STRUCTURE', 'CONSULTER'), async (req, res) => {
    const f = await ficheFactureDeMaStructure(getPool(), req.acteur, uuid.parse(req.params.id));
    if (!f.document_id) { res.status(404).end(); return; }
    const l = await ecrire(req, q => lireDocument(q, req.acteur, f.document_id!));
    res.type(l.type).set('Content-Disposition', `inline; filename="${f.numero}.pdf"`).send(l.contenu);
  });
  r.post('/portail/factures/:id/soumission', droit('MA_STRUCTURE', 'CREER'), async (req, res) => { res.json(await ecrire(req, q => soumettreFacture(q, req.acteur, uuid.parse(req.params.id)))); });
  r.post('/portail/factures/:id/lignes/:ligne/contestation', droit('MA_STRUCTURE', 'CREER'), async (req, res) => {
    const d = z.object({ motif: z.string().min(3).max(2000) }).parse(req.body);
    res.status(201).json(await ecrire(req, q => contesterLigne(q, req.acteur, uuid.parse(req.params.id), uuid.parse(req.params.ligne), d.motif)));
  });
  // Carnet de santé (§ 9.10) : accès journalisé, vue selon la profession, accès d'urgence motivé
  r.post('/portail/prises-en-charge/:id/carnet', droit('SOINS', 'CONSULTER'), async (req, res) => {
    const d = z.object({ urgence: z.string().max(300).optional() }).parse(req.body ?? {});
    res.json(await ecrire(req, q => lireCarnet(q, req.acteur, uuid.parse(req.params.id), d)));
  });
  r.post('/portail/prises-en-charge/:id/carnet/entrees', droit('SOINS', 'CREER'), async (req, res) => {
    const d = z.object({ type: z.enum(['CONSULTATION', 'DIAGNOSTIC', 'ANTECEDENT', 'ALLERGIE', 'TRAITEMENT', 'NOTE']), texte: z.string().max(4000), code: z.string().max(10).optional(), categorie: z.string().max(40).optional() }).parse(req.body);
    res.status(201).json(await ecrire(req, q => ecrireCarnet(q, req.acteur, uuid.parse(req.params.id), d)));
  });
  r.post('/portail/prises-en-charge/:id/resultats', droit('SOINS', 'CREER'), async (req, res) => {
    const d = z.object({ bonId: uuid.optional(), examen: z.string().min(2).max(200), texte: z.string().min(2).max(4000) }).parse(req.body);
    res.status(201).json(await ecrire(req, q => deposerResultat(q, req.acteur, uuid.parse(req.params.id), d)));
  });
  r.get('/portail/diagnostics', droit('SOINS', 'CONSULTER'), async (req, res) => {
    const { recherche } = z.object({ recherche: z.string().max(60).optional() }).parse(req.query);
    res.json((await getPool().query(`SELECT code, libelle, categorie_sensible FROM diagnostic WHERE supprime_le IS NULL AND ($1::text IS NULL OR code ILIKE $1 || '%' OR libelle ILIKE '%' || $1 || '%') ORDER BY code LIMIT 50`, [recherche ?? null])).rows);
  });
  // Téléconsultation (§ 9.12) : agenda du médecin, consultation, appel, clôture
  r.get('/portail/agenda', droit('SOINS', 'CONSULTER'), async (req, res) => {
    const { depuis } = z.object({ depuis: date.optional() }).parse(req.query);
    res.json(await monAgenda(getPool(), req.acteur, depuis));
  });
  r.post('/portail/agenda/creneaux', droit('SOINS', 'CREER'), async (req, res) => {
    const d = z.object({ debut: z.string().datetime({ offset: true }), fin: z.string().datetime({ offset: true }), dureeMinutes: z.number().int() }).parse(req.body);
    res.status(201).json(await ecrire(req, q => publierCreneaux(q, req.acteur, d)));
  });
  r.post('/portail/agenda/creneaux/:id/indisponibilite', droit('SOINS', 'CREER'), async (req, res) => {
    const d = motif.parse(req.body);
    await ecrire(req, q => rendreIndisponible(q, req.acteur, uuid.parse(req.params.id), d.motif));
    res.status(204).end();
  });
  r.post('/portail/rendez-vous/:id/demarrage', droit('SOINS', 'CREER'), async (req, res) => {
    const d = z.object({ code, photoComparee: z.boolean(), consentement: z.boolean() }).parse(req.body);
    res.json(sansRefus(await ecrire(req, q => demarrerTeleconsultation(q, req.acteur, uuid.parse(req.params.id), d))));
  });
  r.post('/portail/rendez-vous/:id/appel', droit('SOINS', 'CREER'), async (req, res) => { res.json(await ecrire(req, q => lancerAppel(q, req.acteur, uuid.parse(req.params.id)))); });
  r.post('/portail/rendez-vous/:id/appel/fin', droit('SOINS', 'CREER'), async (req, res) => { res.json(await ecrire(req, q => terminerAppel(q, req.acteur, uuid.parse(req.params.id)))); });
  r.post('/portail/rendez-vous/:id/cloture', droit('SOINS', 'CREER'), async (req, res) => {
    const d = z.object({ code: code.optional(), orientation: z.string().max(300).optional() }).parse(req.body);
    res.json(sansRefus(await ecrire(req, q => cloturerTeleconsultation(q, req.acteur, uuid.parse(req.params.id), d))));
  });
  r.post('/portail/rendez-vous/:id/annulation', droit('SOINS', 'CREER'), async (req, res) => {
    const d = motif.parse(req.body);
    await ecrire(req, q => annulerRdv(q, req.acteur, uuid.parse(req.params.id), { motif: d.motif, parLeMedecin: true }));
    res.status(204).end();
  });
  r.post('/portail/rendez-vous/:id/remboursement-tm', droit('SOINS', 'CREER'), async (req, res) => {
    await ecrire(req, q => marquerRembourse(q, req.acteur, uuid.parse(req.params.id)));
    res.status(204).end();
  });
  // Mode dégradé (§ 9.13) : l'administrateur fixe le PIN de la structure
  r.post('/portail/mode-degrade/pin', droit('MA_STRUCTURE', 'MODIFIER'), async (req, res) => {
    const { pin } = z.object({ pin: z.string().regex(/^\d{4,6}$/) }).parse(req.body);
    await ecrire(req, q => definirPin(q, req.acteur, pin));
    res.status(204).end();
  });
  r.post('/portail/accords/:id/complement', droit('SOINS', 'CREER'), async (req, res) => {
    const d = z.object({ precisions: z.string().min(3).max(2000), pieces: z.array(uuid).max(20).optional() }).parse(req.body);
    await ecrire(req, q => completerAccord(q, req.acteur, uuid.parse(req.params.id), d));
    res.status(204).end();
  });
  // Médecin-conseil : accords préalables, urgences à confirmer, accidents à qualifier
  r.get('/sante/accords', droit('ACCORD_PREALABLE', 'CONSULTER'), async (_req, res) => { res.json(await corbeilleAccords(getPool())); });
  r.get('/sante/prises-en-charge/:id', droit('ACCORD_PREALABLE', 'CONSULTER'), async (req, res) => { res.json(await ficheDetaillee(getPool(), uuid.parse(req.params.id))); });
  r.post('/sante/accords/:id/decision', droit('ACCORD_PREALABLE', 'VALIDER'), async (req, res) => {
    const d = z.object({ decision: z.enum(['ACCORDE', 'REFUSE', 'COMPLEMENT_DEMANDE']), motivation: z.string().min(3).max(2000) }).parse(req.body);
    res.json(await ecrire(req, q => deciderAccord(q, req.acteur, uuid.parse(req.params.id), d)));
  });
  // Contrôle des factures (SA-02, SA-05)
  r.get('/sante/factures', droit('FACTURE_PRESTATAIRE', 'CONSULTER'), async (req, res) => {
    const f = z.object({ statut: z.string().max(20).optional() }).parse(req.query);
    res.json({ factures: await listerFactures(getPool(), f), lignes: await lignesAExaminer(getPool()), echeances: await echeancesProches(getPool()) });
  });
  r.get('/sante/factures/:id', droit('FACTURE_PRESTATAIRE', 'CONSULTER'), async (req, res) => { res.json(await ficheFacture(getPool(), uuid.parse(req.params.id))); });
  r.post('/sante/factures/lignes/:id/examen', droit('FACTURE_PRESTATAIRE', 'MODIFIER'), async (req, res) => {
    const d = z.object({ decision: z.enum(['CONFORME', 'REJETEE']), motif: z.string().min(3).max(300) }).parse(req.body);
    await ecrire(req, q => examinerLigne(q, req.acteur, uuid.parse(req.params.id), d));
    res.status(204).end();
  });
  r.post('/sante/factures/contestations/:id/decision', droit('FACTURE_PRESTATAIRE', 'MODIFIER'), async (req, res) => {
    const d = z.object({ decision: z.enum(['ACCEPTEE', 'REJETEE']), motif: z.string().min(3).max(2000) }).parse(req.body);
    await ecrire(req, q => deciderContestation(q, req.acteur, uuid.parse(req.params.id), d));
    res.status(204).end();
  });
  r.post('/sante/factures/:id/paiement', droit('FACTURE_PRESTATAIRE', 'CREER'), async (req, res) => { res.json(await ecrire(req, q => ordonnerPaiementFacture(q, req.acteur, uuid.parse(req.params.id)))); });
  // CA-SAN-04 : médecin-conseil seulement ; toute autre tentative est refusée et journalisée
  r.post('/sante/carnets/:tiersId', async (req, res) => {
    const { motif } = z.object({ motif: z.string().max(300) }).parse(req.body ?? {});
    res.json(sansRefus(await ecrire(req, q => carnetPourCompagnie(q, req.acteur, uuid.parse(req.params.tiersId), motif))));
  });
  r.get('/polices/:id/prises-en-charge', droit('SOUSCRIPTION', 'CONSULTER'), async (req, res) => { res.json(await pecsDeLaPolice(getPool(), uuid.parse(req.params.id))); });

  return r;
}
