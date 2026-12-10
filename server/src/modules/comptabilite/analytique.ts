/**
 * Comptabilité analytique (CDC § 11.6 ; FIN-RG-080 à 083 ; CA-FIN-16 ; DD 10.12 à 10.15).
 *
 * - Cinq plans (FIN-RG-080) : Produit, Branche BCRG, Bureau direct, Département et service, Prestataire. Sections
 *   hiérarchisées (détail ou total) et une section d'attente par plan. Les sections des objets métier (un produit, un
 *   bureau…) sont créées à la première écriture qui les vise ; le comptable les range ensuite sous des sections totales.
 * - Un compte général à analytique obligatoire (charges et produits par défaut) est ventilé sur chaque plan : la somme
 *   des ventilations d'un plan égale le montant de la ligne. Montants signés : débit positif, crédit négatif.
 * - Ventilation d'une ligne, plan par plan (FIN-RG-082) : saisie explicite (fiche d'imputation, modifiable jusqu'à la
 *   validation) ; sinon contexte de l'événement (police → produit, branche et bureau ; sinistre ; prestataire ; bureau ;
 *   service), au besoin bien par bien ; sinon section ou grille par défaut du compte (FIN-RG-081) ; sinon section d'attente.
 * - Grille : pourcentages d'un même plan, total égal à 100 % (CA-FIN-16) ; le reste d'arrondi va à la plus grande part.
 * - Réimputation (FIN-RG-083) : nouvelle ventilation d'un plan pour une ligne validée, proposée puis validée ; l'ancienne
 *   ventilation est conservée (retirée), l'écriture générale n'est jamais touchée.
 */
import type { Executant } from '../../db/pool.js';
import type { Acteur } from '../../noyau/acteur.js';
import { ErreurMetier, exiger, nonTrouve } from '../../noyau/erreurs.js';
import { journaliser } from '../../moteurs/audit.js';
import { enregistrerOperation, soumettre } from '../../moteurs/validation.js';
import { normaliserNumero } from './plan.js';

export type Source = 'PRODUIT' | 'BRANCHE' | 'BUREAU' | 'SERVICE' | 'PRESTATAIRE';
export interface ContexteAnalytique { policeId?: string | null; sinistreId?: string | null; produitId?: string | null; bureauId?: string | null; prestataireId?: string | null; serviceId?: string | null }
/** Part d'une ligne rattachée à un contexte propre (ex. dotation : bien par bien). */
export interface PartContexte { contexte: ContexteAnalytique; montant: number }
/** Ventilation saisie : sections (de un ou plusieurs plans) et montants positifs ; par plan, total = montant de la ligne. */
export interface VentilationSaisie { sectionId: string; montant: number }
export interface LigneAVentiler { id: string; compteId: string; debit: number; credit: number; contexte?: ContexteAnalytique | null; parts?: PartContexte[]; saisie?: VentilationSaisie[] }

export const OPERATION_REIMPUTATION = 'REIMPUTATION_ANALYTIQUE';

interface Plan { id: string; code: string; libelle: string; source: Source | null; attente_id: string }

async function plans(q: Executant): Promise<Plan[]> {
  return (await q.query<Plan>(
    `SELECT p.id, p.code, p.libelle, p.source, s.id AS attente_id FROM plan_analytique p JOIN section s ON s.plan_id = p.id AND s.attente AND s.supprime_le IS NULL
      WHERE p.supprime_le IS NULL ORDER BY p.rang, p.code`)).rows;
}

/** Répartit un total selon des poids ; le reste d'arrondi va à la plus grande part (FIN-RG-077). */
export function repartir(total: number, poids: number[]): number[] {
  const somme = poids.reduce((s, p) => s + p, 0);
  const parts = poids.map(p => Math.round(total * p / somme));
  const ecart = total - parts.reduce((s, p) => s + p, 0);
  if (ecart) { const i = parts.indexOf(Math.max(...parts)); parts[i]! += ecart; }
  return parts;
}

/** Section d'un objet métier dans un plan : créée à la première utilisation. */
async function sectionObjet(q: Executant, plan: Plan, objetType: string, objetId: string, code: string, libelle: string): Promise<string> {
  const x = await q.query<{ id: string }>(`SELECT id FROM section WHERE plan_id = $1 AND objet_type = $2 AND objet_id = $3 AND supprime_le IS NULL`, [plan.id, objetType, objetId]);
  if (x.rows[0]) return x.rows[0].id;
  // Code libre : celui de l'objet, suffixé en cas de collision avec une section saisie
  let c = code.slice(0, 20), i = 1;
  while ((await q.query('SELECT 1 FROM section WHERE plan_id = $1 AND code = $2', [plan.id, c])).rowCount) c = `${code.slice(0, 16)}-${++i}`;
  return (await q.query<{ id: string }>(
    `INSERT INTO section (plan_id, code, libelle, attente, type, objet_type, objet_id) VALUES ($1,$2,$3,false,'DETAIL',$4,$5)
     ON CONFLICT (plan_id, objet_type, objet_id) WHERE objet_id IS NOT NULL AND supprime_le IS NULL DO UPDATE SET libelle = EXCLUDED.libelle RETURNING id`,
    [plan.id, c, libelle.slice(0, 120), objetType, objetId])).rows[0]!.id;
}

/** Sections d'un contexte, par source de plan. */
async function resoudre(q: Executant, liste: Plan[], ctx: ContexteAnalytique): Promise<Partial<Record<Source, string>>> {
  const c = { ...ctx };
  if (c.sinistreId && !c.policeId) c.policeId = (await q.query<{ police_id: string }>('SELECT police_id FROM sinistre WHERE id = $1', [c.sinistreId])).rows[0]?.police_id ?? null;
  if (c.policeId) {
    const p = (await q.query<{ produit_id: string; bureau_gestion_id: string }>('SELECT produit_id, bureau_gestion_id FROM police WHERE id = $1', [c.policeId])).rows[0];
    c.produitId ??= p?.produit_id; c.bureauId ??= p?.bureau_gestion_id;
  }
  const objets: Partial<Record<Source, { type: string; id: string; code: string; libelle: string }>> = {};
  if (c.produitId) {
    const p = (await q.query<{ code: string; libelle: string; branche: string; branche_libelle: string | null }>(
      `SELECT p.code, p.libelle, p.branche_bcrg AS branche, b.libelle AS branche_libelle FROM produit p LEFT JOIN branche_comptable b ON b.code = p.branche_bcrg WHERE p.id = $1`, [c.produitId])).rows[0];
    if (p) {
      objets.PRODUIT = { type: 'produit', id: c.produitId, code: p.code, libelle: p.libelle };
      objets.BRANCHE = { type: 'branche', id: p.branche, code: p.branche, libelle: p.branche_libelle ?? p.branche };
    }
  }
  if (c.bureauId) {
    const b = (await q.query<{ code: string; nom: string }>('SELECT code, nom FROM bureau WHERE id = $1', [c.bureauId])).rows[0];
    if (b) objets.BUREAU = { type: 'bureau', id: c.bureauId, code: b.code, libelle: b.nom };
  }
  if (c.serviceId) {
    const s = (await q.query<{ code: string; libelle: string }>('SELECT code, libelle FROM service WHERE id = $1', [c.serviceId])).rows[0];
    if (s) objets.SERVICE = { type: 'service', id: c.serviceId, code: s.code, libelle: s.libelle };
  }
  if (c.prestataireId) {
    const s = (await q.query<{ code: string; nom: string }>('SELECT p.code, t.nom FROM prestataire p JOIN tiers t ON t.id = p.tiers_id WHERE p.id = $1', [c.prestataireId])).rows[0];
    if (s) objets.PRESTATAIRE = { type: 'prestataire', id: c.prestataireId, code: s.code, libelle: s.nom };
  }
  const res: Partial<Record<Source, string>> = {};
  for (const plan of liste) {
    const o = plan.source ? objets[plan.source] : undefined;
    if (o) res[plan.source!] = await sectionObjet(q, plan, o.type, o.id, o.code, o.libelle);
  }
  return res;
}

interface CompteAnalytique { id: string; section_defaut_id: string | null; section_plan: string | null; grille: { sectionId: string; pourcentage: number }[] | null; grille_plan: string | null }

/** Contrôle d'une ventilation saisie : sections de détail actives, montants entiers positifs, total de chaque plan concerné. */
export async function controlerSaisie(q: Executant, saisie: VentilationSaisie[], total: number) {
  const ids = [...new Set(saisie.map(s => s.sectionId))];
  const sections = new Map((await q.query<{ id: string; plan_id: string; type: string; en_sommeil: boolean; code: string }>(
    'SELECT id, plan_id, type, en_sommeil, code FROM section WHERE id = ANY($1) AND supprime_le IS NULL', [ids])).rows.map(s => [s.id, s]));
  const parPlan = new Map<string, number>();
  for (const s of saisie) {
    const x = sections.get(s.sectionId);
    if (!x) throw nonTrouve('Section analytique');
    exiger(x.type === 'DETAIL' && !x.en_sommeil, 'SECTION_INVALIDE', `Section ${x.code} : une ventilation vise une section de détail active`);
    exiger(Number.isInteger(s.montant) && s.montant > 0, 'MONTANT_INVALIDE', 'Montants analytiques en francs entiers, positifs');
    parPlan.set(x.plan_id, (parPlan.get(x.plan_id) ?? 0) + s.montant);
  }
  for (const [, m] of parPlan) exiger(m === total, 'VENTILATION_INCOMPLETE', `Ventilation analytique de ${m.toLocaleString('fr-FR')} pour une ligne de ${total.toLocaleString('fr-FR')} : le total doit être égal au montant de la ligne`);
  return new Map([...sections].map(([id, s]) => [id, s.plan_id]));
}

/** Ventile les lignes des comptes à analytique obligatoire (FIN-RG-082). */
export async function ventiler(q: Executant, lignes: LigneAVentiler[], contexte?: ContexteAnalytique | null) {
  if (!lignes.length) return;
  const comptes = new Map((await q.query<CompteAnalytique>(
    `SELECT c.id, c.section_defaut_id, s.plan_id AS section_plan, g.repartition AS grille, g.plan_id AS grille_plan FROM compte c
       LEFT JOIN section s ON s.id = c.section_defaut_id LEFT JOIN grille_ventilation g ON g.id = c.grille_defaut_id
      WHERE c.id = ANY($1) AND c.analytique_obligatoire`, [[...new Set(lignes.map(l => l.compteId))]])).rows.map(c => [c.id, c]));
  const concernees = lignes.filter(l => comptes.has(l.compteId) && (l.debit || l.credit));
  if (!concernees.length) return;
  const liste = await plans(q);
  const cache = new Map<string, Partial<Record<Source, string>>>();
  const sectionsDe = async (ctx: ContexteAnalytique | null | undefined) => {
    if (!ctx) return {};
    const k = JSON.stringify(ctx);
    if (!cache.has(k)) cache.set(k, await resoudre(q, liste, ctx));
    return cache.get(k)!;
  };
  for (const l of concernees) {
    const compte = comptes.get(l.compteId)!;
    const total = Math.abs(l.debit - l.credit), signe = l.debit >= l.credit ? 1 : -1;
    const planDeSaisie = l.saisie?.length ? await controlerSaisie(q, l.saisie, total) : new Map<string, string>();
    for (const plan of liste) {
      const parts = new Map<string, { montant: number; origine: string }>();
      const ajouter = (sectionId: string, montant: number, origine: string) => {
        if (!montant) return;
        const x = parts.get(sectionId) ?? { montant: 0, origine };
        x.montant += montant; parts.set(sectionId, x);
      };
      /** Montant sans section issue du contexte : défaut du compte (section ou grille du plan), sinon attente. */
      const parDefaut = (montant: number) => {
        if (compte.section_defaut_id && compte.section_plan === plan.id) return ajouter(compte.section_defaut_id, montant, 'DEFAUT');
        if (compte.grille && compte.grille_plan === plan.id) {
          const r = repartir(montant, compte.grille.map(g => g.pourcentage));
          compte.grille.forEach((g, i) => ajouter(g.sectionId, r[i]!, 'DEFAUT'));
          return;
        }
        ajouter(plan.attente_id, montant, 'ATTENTE');
      };
      const saisies = (l.saisie ?? []).filter(s => planDeSaisie.get(s.sectionId) === plan.id);
      if (saisies.length) for (const s of saisies) ajouter(s.sectionId, s.montant, 'SAISIE');
      else if (l.parts?.length) {
        const montants = repartir(total, l.parts.map(p => p.montant));
        for (const [i, p] of l.parts.entries()) {
          const s = plan.source ? (await sectionsDe(p.contexte))[plan.source] : undefined;
          if (s) ajouter(s, montants[i]!, 'AUTOMATIQUE'); else parDefaut(montants[i]!);
        }
      } else {
        const s = plan.source ? (await sectionsDe(l.contexte ?? contexte))[plan.source] : undefined;
        if (s) ajouter(s, total, 'AUTOMATIQUE'); else parDefaut(total);
      }
      for (const [sectionId, x] of parts) {
        await q.query('INSERT INTO ligne_analytique (ligne_ecriture_id, section_id, plan_id, montant, origine) VALUES ($1,$2,$3,$4,$5)', [l.id, sectionId, plan.id, signe * x.montant, x.origine]);
      }
    }
  }
}

/** Extourne : ventilation inverse, ligne à ligne (même sections que la pièce d'origine). */
export async function extournerVentilation(q: Executant, correspondances: { origine: string; extourne: string }[]) {
  for (const c of correspondances) {
    await q.query(`INSERT INTO ligne_analytique (ligne_ecriture_id, section_id, plan_id, montant, origine)
                   SELECT $2, section_id, plan_id, -montant, origine FROM ligne_analytique WHERE ligne_ecriture_id = $1 AND supprime_le IS NULL`, [c.origine, c.extourne]);
  }
}

/** FIN-RG-082 : jusqu'à sa validation, la ventilation d'une ligne saisie se modifie. */
export async function reventilerBrouillard(q: Executant, acteur: Acteur, ligneId: string, saisie: VentilationSaisie[]) {
  const l = (await q.query<{ statut: string; compte_id: string; debit: string; credit: string }>(
    'SELECT e.statut, l.compte_id, l.debit, l.credit FROM ligne_ecriture l JOIN ecriture e ON e.id = l.ecriture_id WHERE l.id = $1', [ligneId])).rows[0];
  if (!l) throw nonTrouve('Ligne d\'écriture');
  exiger(l.statut === 'BROUILLARD', 'PIECE_VALIDEE', 'Pièce validée : la ventilation se corrige par une réimputation analytique validée (FIN-RG-083)');
  const plansSaisis = await controlerSaisie(q, saisie, Math.abs(Number(l.debit) - Number(l.credit)));
  await q.query('UPDATE ligne_analytique SET supprime_le = now() WHERE ligne_ecriture_id = $1 AND plan_id = ANY($2) AND supprime_le IS NULL', [ligneId, [...new Set(plansSaisis.values())]]);
  const signe = Number(l.debit) >= Number(l.credit) ? 1 : -1;
  for (const s of saisie) await q.query(`INSERT INTO ligne_analytique (ligne_ecriture_id, section_id, plan_id, montant, origine) VALUES ($1,$2,$3,$4,'SAISIE')`, [ligneId, s.sectionId, plansSaisis.get(s.sectionId), signe * s.montant]);
  await journaliser(q, { ...acteur.trace(), action: 'MODIFICATION', objetType: 'ligne_analytique', objetId: ligneId, apres: { saisie } });
}

// ---------------------------------------------------------------- réimputation (FIN-RG-083)

export async function proposerReimputation(q: Executant, acteur: Acteur, d: { ligneId: string; ventilation: VentilationSaisie[]; motif: string }) {
  exiger(d.motif?.trim().length >= 3, 'MOTIF_REQUIS', 'Motif de la réimputation obligatoire');
  exiger(d.ventilation?.length, 'VENTILATION_REQUISE', 'Nouvelle ventilation obligatoire');
  const l = (await q.query<{ statut: string; debit: string; credit: string; analytique: boolean; numero_piece: string }>(
    `SELECT e.statut, l.debit, l.credit, c.analytique_obligatoire AS analytique, e.numero_piece FROM ligne_ecriture l JOIN ecriture e ON e.id = l.ecriture_id JOIN compte c ON c.id = l.compte_id WHERE l.id = $1`, [d.ligneId])).rows[0];
  if (!l) throw nonTrouve('Ligne d\'écriture');
  exiger(l.statut === 'VALIDEE', 'PIECE_NON_VALIDEE', 'Une ligne au brouillard se reventile directement');
  exiger(l.analytique, 'COMPTE_SANS_ANALYTIQUE', 'Ce compte n\'est pas suivi en analytique');
  const plansSaisis = await controlerSaisie(q, d.ventilation, Math.abs(Number(l.debit) - Number(l.credit)));
  const planIds = [...new Set(plansSaisis.values())];
  exiger(planIds.length === 1, 'UN_SEUL_PLAN', 'Une réimputation porte sur un seul plan analytique');
  const id = crypto.randomUUID();
  const demande = await soumettre(q, acteur, { typeOperation: OPERATION_REIMPUTATION, objetType: 'reimputation_analytique', objetId: id,
    donnees: { piece: l.numero_piece, motif: d.motif.trim(), ventilation: d.ventilation } });
  await q.query(`INSERT INTO reimputation_analytique (id, ligne_ecriture_id, plan_id, ventilation, motif, demande_validation_id) VALUES ($1,$2,$3,$4,$5,$6)`,
    [id, d.ligneId, planIds[0], JSON.stringify(d.ventilation), d.motif.trim(), demande.id]);
  await journaliser(q, { ...acteur.trace(), action: 'CREATION', objetType: 'reimputation_analytique', objetId: id, apres: d });
  return { id, demandeValidation: demande.id };
}

enregistrerOperation(OPERATION_REIMPUTATION, {
  administrative: false,
  async appliquer(q, demande, acteur) {
    const r = (await q.query<{ ligne_ecriture_id: string; plan_id: string; ventilation: VentilationSaisie[]; statut: string }>(
      'SELECT ligne_ecriture_id, plan_id, ventilation, statut FROM reimputation_analytique WHERE id = $1 FOR UPDATE', [demande.objet_id])).rows[0]!;
    exiger(r.statut === 'PROPOSEE', 'DEJA_TRAITEE', 'Réimputation déjà traitée', 409);
    const l = (await q.query<{ debit: string; credit: string }>('SELECT debit, credit FROM ligne_ecriture WHERE id = $1', [r.ligne_ecriture_id])).rows[0]!;
    const signe = Number(l.debit) >= Number(l.credit) ? 1 : -1;
    await q.query('UPDATE ligne_analytique SET supprime_le = now() WHERE ligne_ecriture_id = $1 AND plan_id = $2 AND supprime_le IS NULL', [r.ligne_ecriture_id, r.plan_id]);
    for (const s of r.ventilation) {
      await q.query(`INSERT INTO ligne_analytique (ligne_ecriture_id, section_id, plan_id, montant, origine, reimputation_id) VALUES ($1,$2,$3,$4,'REIMPUTATION',$5)`,
        [r.ligne_ecriture_id, s.sectionId, r.plan_id, signe * s.montant, demande.objet_id]);
    }
    await q.query(`UPDATE reimputation_analytique SET statut = 'APPLIQUEE' WHERE id = $1`, [demande.objet_id]);
    await journaliser(q, { ...acteur.trace(), action: 'VALIDATION', objetType: 'reimputation_analytique', objetId: demande.objet_id });
  },
  async rejeter(q, demande, acteur) {
    await q.query(`UPDATE reimputation_analytique SET statut = 'REJETEE' WHERE id = $1`, [demande.objet_id]);
    await journaliser(q, { ...acteur.trace(), action: 'REJET', objetType: 'reimputation_analytique', objetId: demande.objet_id });
  },
});

// ---------------------------------------------------------------- paramétrage (FIN-RG-080, 081)

export async function listerPlans(q: Executant) {
  const p = await plans(q);
  const sections = (await q.query<{ id: string; plan_id: string; code: string; libelle: string; type: string; parent_id: string | null; attente: boolean; en_sommeil: boolean; objet_type: string | null }>(
    `SELECT id, plan_id, code, libelle, type, parent_id, attente, en_sommeil, objet_type FROM section WHERE supprime_le IS NULL ORDER BY code`)).rows;
  const grilles = (await q.query(`SELECT id, code, libelle, plan_id, repartition FROM grille_ventilation WHERE supprime_le IS NULL ORDER BY code`)).rows;
  return p.map(x => ({ ...x, sections: sections.filter(s => s.plan_id === x.id), grilles: grilles.filter(g => g.plan_id === x.id) }));
}

export async function enregistrerSection(q: Executant, acteur: Acteur, d: { id?: string; planId: string; code: string; libelle: string; type?: 'DETAIL' | 'TOTAL'; parentId?: string | null; enSommeil?: boolean }) {
  exiger(/^[A-Z0-9_-]{1,20}$/.test(d.code ?? ''), 'CODE_INVALIDE', 'Code de section : 1 à 20 caractères (majuscules, chiffres, - et _)');
  exiger(d.libelle?.trim(), 'LIBELLE_REQUIS', 'Libellé obligatoire');
  if (d.parentId) {
    const p = (await q.query<{ plan_id: string; type: string }>('SELECT plan_id, type FROM section WHERE id = $1', [d.parentId])).rows[0];
    exiger(p && p.plan_id === d.planId && p.type === 'TOTAL', 'PARENT_INVALIDE', 'Une section se range sous une section totale du même plan');
    exiger(d.parentId !== d.id, 'PARENT_INVALIDE', 'Une section ne se range pas sous elle-même');
  }
  if (d.id) {
    const avant = (await q.query<{ type: string; attente: boolean }>('SELECT type, attente FROM section WHERE id = $1 AND plan_id = $2', [d.id, d.planId])).rows[0];
    if (!avant) throw nonTrouve('Section');
    if (d.type && d.type !== avant.type) {
      const n = (await q.query(`SELECT 1 FROM ligne_analytique WHERE section_id = $1 LIMIT 1`, [d.id])).rowCount;
      exiger(!n || d.type === 'DETAIL', 'SECTION_MOUVEMENTEE', 'Une section mouvementée reste une section de détail');
    }
    exiger(!(avant.attente && d.enSommeil), 'SECTION_ATTENTE', 'La section d\'attente ne se met pas en sommeil');
    await q.query('UPDATE section SET code = $2, libelle = $3, type = COALESCE($4, type), parent_id = $5, en_sommeil = COALESCE($6, en_sommeil) WHERE id = $1',
      [d.id, d.code, d.libelle.trim(), d.type ?? null, d.parentId ?? null, d.enSommeil ?? null]);
  } else {
    d.id = (await q.query<{ id: string }>(`INSERT INTO section (plan_id, code, libelle, attente, type, parent_id) VALUES ($1,$2,$3,false,$4,$5) RETURNING id`,
      [d.planId, d.code, d.libelle.trim(), d.type ?? 'DETAIL', d.parentId ?? null])
      .catch(e => { if (e.code === '23505') throw new ErreurMetier('CODE_EXISTANT', `La section ${d.code} existe déjà dans ce plan`, 409); throw e; })).rows[0]!.id;
  }
  await journaliser(q, { ...acteur.trace(), action: 'PARAMETRAGE', objetType: 'section', objetId: d.id, apres: d });
  return { id: d.id };
}

/** FIN-RG-081, CA-FIN-16 : grille d'un plan, pourcentages de sections de détail, total exactement 100 %. */
export async function enregistrerGrille(q: Executant, acteur: Acteur, d: { code: string; libelle: string; planId: string; repartition: { sectionId: string; pourcentage: number }[] }) {
  exiger(/^[A-Z0-9_-]{1,20}$/.test(d.code ?? ''), 'CODE_INVALIDE', 'Code de grille : 1 à 20 caractères (majuscules, chiffres, - et _)');
  exiger(d.repartition?.length >= 1, 'REPARTITION_REQUISE', 'Au moins une section');
  for (const r of d.repartition) exiger(r.pourcentage > 0 && Math.round(r.pourcentage * 100) === r.pourcentage * 100, 'POURCENTAGE_INVALIDE', 'Pourcentages positifs, au centième');
  const total = Math.round(d.repartition.reduce((s, r) => s + r.pourcentage * 100, 0));
  exiger(total === 10_000, 'GRILLE_INCOMPLETE', `Grille de ventilation à ${total / 100} % : le total doit être égal à 100 % (FIN-RG-081)`);
  const s = (await q.query<{ id: string; plan_id: string; type: string }>('SELECT id, plan_id, type FROM section WHERE id = ANY($1) AND supprime_le IS NULL', [d.repartition.map(r => r.sectionId)])).rows;
  exiger(s.length === new Set(d.repartition.map(r => r.sectionId)).size && s.length === d.repartition.length, 'SECTION_INVALIDE', 'Sections inconnues ou répétées');
  exiger(s.every(x => x.plan_id === d.planId && x.type === 'DETAIL'), 'SECTION_INVALIDE', 'Une grille répartit entre des sections de détail de son plan');
  const r = await q.query<{ id: string }>(
    `INSERT INTO grille_ventilation (code, libelle, plan_id, repartition) VALUES ($1,$2,$3,$4)
     ON CONFLICT (code) DO UPDATE SET libelle = EXCLUDED.libelle, plan_id = EXCLUDED.plan_id, repartition = EXCLUDED.repartition RETURNING id`,
    [d.code, d.libelle?.trim() || d.code, d.planId, JSON.stringify(d.repartition)]);
  await journaliser(q, { ...acteur.trace(), action: 'PARAMETRAGE', objetType: 'grille_ventilation', objetId: r.rows[0]!.id, apres: d });
  return { id: r.rows[0]!.id };
}

/** FIN-RG-081 : analytique obligatoire, section ou grille par défaut d'un compte général. */
export async function parametrerCompte(q: Executant, acteur: Acteur, numero: string, d: { analytiqueObligatoire: boolean; sectionDefautId?: string | null; grilleDefautId?: string | null }) {
  exiger(!(d.sectionDefautId && d.grilleDefautId), 'DEFAUT_UNIQUE', 'Une section ou une grille par défaut, pas les deux');
  const c = (await q.query<{ id: string; imputable: boolean; classe: string }>('SELECT id, imputable, classe FROM compte WHERE numero = $1', [normaliserNumero(numero)])).rows[0];
  if (!c) throw nonTrouve(`Compte ${numero}`);
  exiger(c.imputable || !d.analytiqueObligatoire, 'COMPTE_NON_IMPUTABLE', 'Un compte de regroupement ne porte pas d\'analytique');
  if (d.sectionDefautId) {
    const s = (await q.query<{ type: string }>('SELECT type FROM section WHERE id = $1 AND NOT en_sommeil AND supprime_le IS NULL', [d.sectionDefautId])).rows[0];
    exiger(s?.type === 'DETAIL', 'SECTION_INVALIDE', 'La section par défaut est une section de détail active');
  }
  await q.query('UPDATE compte SET analytique_obligatoire = $2, section_defaut_id = $3, grille_defaut_id = $4 WHERE id = $1',
    [c.id, d.analytiqueObligatoire, d.analytiqueObligatoire ? d.sectionDefautId ?? null : null, d.analytiqueObligatoire ? d.grilleDefautId ?? null : null]);
  await journaliser(q, { ...acteur.trace(), action: 'PARAMETRAGE', objetType: 'compte', objetId: c.id, apres: { numero, ...d } });
}

/** Ventilation d'une pièce (consultation, interrogation). */
export async function ventilationPiece(q: Executant, ecritureId: string) {
  return (await q.query(
    `SELECT l.id AS ligne_id, c.numero AS compte, l.libelle, l.debit, l.credit, p.code AS plan, s.code AS section, s.libelle AS section_libelle, la.montant, la.origine
       FROM ligne_ecriture l JOIN compte c ON c.id = l.compte_id JOIN ligne_analytique la ON la.ligne_ecriture_id = l.id AND la.supprime_le IS NULL
       JOIN section s ON s.id = la.section_id JOIN plan_analytique p ON p.id = la.plan_id
      WHERE l.ecriture_id = $1 ORDER BY l.id, p.rang, s.code`, [ecritureId])).rows;
}
