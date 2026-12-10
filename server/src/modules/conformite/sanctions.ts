/**
 * Listes de sanctions et criblage des tiers (CDC § 12 ; CONF-RG-003 ; CA-CONF-01 ; DD 11.2, 11.3).
 *
 * - Les listes sont importées par source (fichier CSV : nom ; date de naissance ; référence ; identifiants), en attendant
 *   l'intégration d'un fournisseur de listes. Un nouvel import d'une source remplace le précédent.
 * - Criblage à la création et à chaque modification de l'identité d'un tiers, puis de tous les tiers à chaque import.
 * - Score sur 100 : ressemblance des noms (ordre des mots indifférent), renforcée par la date de naissance, certaine
 *   sur un identifiant identique. Au-delà du seuil (CONF_CRIBLAGE_SEUIL) : correspondance potentielle A_EXAMINER,
 *   opérations financières du tiers suspendues, alerte FORTE à la Conformité.
 * - La Conformité décide : faux positif (suspension levée s'il ne reste aucune correspondance) ou confirmé (suspension
 *   maintenue). Le motif renvoyé au réseau ne mentionne jamais les sanctions.
 */
import type { Executant } from '../../db/pool.js';
import type { Acteur } from '../../noyau/acteur.js';
import { ErreurMetier, exiger, nonTrouve } from '../../noyau/erreurs.js';
import { journaliser } from '../../moteurs/audit.js';
import { entier } from '../../moteurs/parametres.js';
import { normaliser, ressemblance } from '../referentiels/tiers.js';
import { leverAlerte } from './alertes.js';

interface Entree { id: string; source: string; nom: string; nom_normalise: string; date_naissance: string | null; identifiants: string[] }
interface TiersCrible { id: string; nom: string; prenoms: string | null; date_naissance: string | null; numero_piece: string | null; nif: string | null; rccm: string | null }

const mots = (s: string) => s.split(' ').filter(m => m.length >= 3);

/** Score de 0 à 100 d'un tiers face à une entrée de liste. */
export function scoreCriblage(t: TiersCrible, e: Entree): number {
  const ids = [t.numero_piece, t.nif, t.rccm].filter(Boolean).map(x => normaliser(x).replace(/ /g, ''));
  if (ids.length && e.identifiants.some(i => ids.includes(normaliser(i).replace(/ /g, '')))) return 100;
  const sim = ressemblance(`${t.nom} ${t.prenoms ?? ''}`, e.nom);
  if (t.date_naissance && e.date_naissance) return Math.round(t.date_naissance === e.date_naissance ? Math.min(100, 30 + 70 * sim + 5) : 100 * sim - 20);
  return Math.round(100 * sim);
}

async function entreesActives(q: Executant, sources?: string[]): Promise<Entree[]> {
  return (await q.query<Entree>(
    `SELECT id, source, nom, nom_normalise, date_naissance::text, COALESCE((SELECT array_agg(v) FROM jsonb_array_elements_text(identifiants) v), '{}') AS identifiants
       FROM liste_sanctions WHERE supprime_le IS NULL AND ($1::text[] IS NULL OR source = ANY($1))`, [sources ?? null])).rows;
}

/** Index des entrées par mot du nom : seules les entrées partageant un mot avec le tiers sont comparées. */
function indexer(entrees: Entree[]) {
  const ix = new Map<string, Entree[]>();
  for (const e of entrees) for (const m of new Set(mots(e.nom_normalise))) ix.set(m, [...(ix.get(m) ?? []), e]);
  return (t: TiersCrible) => {
    const c = new Set<Entree>();
    for (const m of mots(normaliser(`${t.nom} ${t.prenoms ?? ''}`))) for (const e of ix.get(m) ?? []) c.add(e);
    // Un identifiant identique suffit, même si les noms diffèrent
    if (t.numero_piece || t.nif || t.rccm) for (const e of entrees) if (e.identifiants.length) c.add(e);
    return [...c];
  };
}

const TIERS_CRIBLES = `SELECT id, nom, prenoms, date_naissance::text, numero_piece, nif, rccm FROM tiers WHERE supprime_le IS NULL AND efface_le IS NULL`;

/** Compare des tiers aux entrées ; enregistre les correspondances au-delà du seuil. Renvoie le nombre de nouvelles. */
async function comparer(q: Executant, acteur: Acteur, tiers: TiersCrible[], entrees: Entree[]) {
  const seuil = await entier(q, 'CONF_CRIBLAGE_SEUIL');
  const candidats = indexer(entrees);
  let nouvelles = 0;
  for (const t of tiers) {
    const trouves = candidats(t).map(e => ({ e, score: scoreCriblage(t, e) })).filter(x => x.score >= seuil).sort((a, b) => b.score - a.score);
    if (!trouves.length) continue;
    let ajout = false;
    for (const { e, score } of trouves) {
      const r = await q.query(`INSERT INTO criblage (tiers_id, liste_sanctions_id, score, statut) VALUES ($1,$2,$3,'A_EXAMINER') ON CONFLICT (tiers_id, liste_sanctions_id) WHERE supprime_le IS NULL DO NOTHING`, [t.id, e.id, score]);
      if (r.rowCount) { ajout = true; nouvelles++; }
    }
    if (!ajout) continue;
    await q.query('UPDATE tiers SET operations_suspendues = true WHERE id = $1', [t.id]);
    const m = trouves[0]!;
    await leverAlerte(q, acteur, {
      type: 'LISTE_SANCTIONS', objet: { type: 'tiers', id: t.id }, gravite: 'FORTE',
      description: `Correspondance potentielle avec la liste ${m.e.source} (« ${m.e.nom} », score ${m.score}) : opérations financières suspendues jusqu'à décision`,
      donnees: { correspondances: trouves.map(x => ({ source: x.e.source, nom: x.e.nom, score: x.score })) },
    });
    await journaliser(q, { ...acteur.trace(), action: 'MODIFICATION', objetType: 'tiers', objetId: t.id, apres: { operations_suspendues: true, motif: 'CRIBLAGE' } });
  }
  return nouvelles;
}

/** Criblage d'un tiers (création, modification de son identité). */
export async function criblerTiers(q: Executant, acteur: Acteur, tiersId: string) {
  const t = (await q.query<TiersCrible>(`${TIERS_CRIBLES} AND id = $1`, [tiersId])).rows;
  return comparer(q, acteur, t, await entreesActives(q));
}

/** Lecture d'un fichier CSV (séparateur ; ou ,) : nom ; date de naissance (AAAA-MM-JJ ou JJ/MM/AAAA) ; référence ; identifiants séparés par |. */
export function lireListe(texte: string) {
  const lignes = texte.replace(/^﻿/, '').split(/\r?\n/).map(l => l.trim()).filter(Boolean);
  const sep = (lignes[0] ?? '').includes(';') ? ';' : ',';
  const entete = /^nom\b/i.test(lignes[0] ?? '') ? 1 : 0;
  const anomalies: string[] = [];
  const entrees = lignes.slice(entete).map((l, i) => {
    const [nom = '', naissance = '', reference = '', ids = ''] = l.split(sep).map(x => x.trim().replace(/^"|"$/g, ''));
    let date: string | null = null;
    if (naissance) {
      const m = naissance.match(/^(\d{2})\/(\d{2})\/(\d{4})$/);
      date = m ? `${m[3]}-${m[2]}-${m[1]}` : /^\d{4}-\d{2}-\d{2}$/.test(naissance) ? naissance : null;
      if (!date) anomalies.push(`Ligne ${i + 1 + entete} : date de naissance « ${naissance} » illisible`);
    }
    if (!normaliser(nom)) anomalies.push(`Ligne ${i + 1 + entete} : nom absent`);
    return { nom, dateNaissance: date, reference: reference || null, identifiants: ids ? ids.split('|').map(x => x.trim()).filter(Boolean) : [] };
  });
  return { entrees, anomalies };
}

/** Import d'une liste (remplace la précédente de la même source), puis criblage de tous les tiers contre elle. */
export async function importerListe(q: Executant, acteur: Acteur, d: { source: string; contenu: string }) {
  const source = d.source?.trim().toUpperCase();
  exiger(source && /^[A-Z0-9_ -]{2,60}$/.test(source), 'SOURCE_INVALIDE', 'Nom de la liste source invalide');
  const { entrees, anomalies } = lireListe(d.contenu ?? '');
  if (anomalies.length) throw new ErreurMetier('LISTE_INVALIDE', `Liste rejetée : ${anomalies.length} anomalie(s)`, 422, { anomalies: anomalies.slice(0, 50) });
  exiger(entrees.length, 'LISTE_VIDE', 'Aucune entrée dans le fichier');
  const retirees = (await q.query(`UPDATE liste_sanctions SET supprime_le = now() WHERE source = $1 AND supprime_le IS NULL`, [source])).rowCount ?? 0;
  for (const e of entrees) {
    await q.query(`INSERT INTO liste_sanctions (source, nom, nom_normalise, date_naissance, reference, identifiants, importe_le) VALUES ($1,$2,$3,$4,$5,$6,now())`,
      [source, e.nom.slice(0, 200), normaliser(e.nom).slice(0, 200), e.dateNaissance, e.reference, JSON.stringify(e.identifiants)]);
  }
  await journaliser(q, { ...acteur.trace(), action: 'PARAMETRAGE', objetType: 'liste_sanctions', apres: { source, entrees: entrees.length, retirees } });
  const tiers = (await q.query<TiersCrible>(TIERS_CRIBLES)).rows;
  const correspondances = await comparer(q, acteur, tiers, await entreesActives(q, [source]));
  return { source, entrees: entrees.length, retirees, tiersCribles: tiers.length, correspondances };
}

/** Décision tracée de la Conformité sur une correspondance potentielle. */
export async function deciderCriblage(q: Executant, acteur: Acteur, id: string, d: { decision: 'FAUX_POSITIF' | 'CONFIRME'; motif: string }) {
  exiger(['FAUX_POSITIF', 'CONFIRME'].includes(d.decision), 'DECISION_INVALIDE', 'Décision : faux positif ou confirmé');
  exiger(d.motif?.trim().length >= 3, 'MOTIF_REQUIS', 'Décision motivée obligatoire');
  const c = (await q.query<{ tiers_id: string; statut: string }>('SELECT tiers_id, statut FROM criblage WHERE id = $1 AND supprime_le IS NULL FOR UPDATE', [id])).rows[0];
  if (!c) throw nonTrouve('Correspondance');
  exiger(c.statut === 'A_EXAMINER', 'DEJA_DECIDE', 'Correspondance déjà examinée', 409);
  await q.query('UPDATE criblage SET statut = $2, decide_par = $3, decision_motif = $4 WHERE id = $1', [id, d.decision, acteur.utilisateurId, d.motif.trim()]);
  const restantes = (await q.query<{ n: number }>(`SELECT count(*)::int AS n FROM criblage WHERE tiers_id = $1 AND statut <> 'FAUX_POSITIF' AND supprime_le IS NULL`, [c.tiers_id])).rows[0]!.n;
  const suspendu = restantes > 0;
  await q.query('UPDATE tiers SET operations_suspendues = $2 WHERE id = $1', [c.tiers_id, suspendu]);
  await journaliser(q, { ...acteur.trace(), action: 'VALIDATION', objetType: 'criblage', objetId: id, apres: { ...d, operationsSuspendues: suspendu } });
  // L'alerte du tiers est close quand plus aucune correspondance n'est à examiner
  const aExaminer = (await q.query<{ n: number }>(`SELECT count(*)::int AS n FROM criblage WHERE tiers_id = $1 AND statut = 'A_EXAMINER' AND supprime_le IS NULL`, [c.tiers_id])).rows[0]!.n;
  if (!aExaminer) {
    await q.query(`UPDATE alerte_conformite SET statut = 'CLOSE', decision = $2, traite_par = $3 WHERE type = 'LISTE_SANCTIONS' AND objet_id = $1 AND statut <> 'CLOSE'`,
      [c.tiers_id, suspendu ? `Correspondance confirmée : opérations maintenues suspendues (${d.motif.trim()})` : `Faux positif : suspension levée (${d.motif.trim()})`, acteur.utilisateurId]);
  }
  return { operationsSuspendues: suspendu };
}

/** CA-CONF-01 : aucune opération financière (encaissement, approvisionnement, paiement, restitution, émission) pour un tiers suspendu. */
export async function exigerOperationsAutorisees(q: Executant, tiersIds: (string | null | undefined)[]) {
  const ids = tiersIds.filter((x): x is string => !!x);
  if (!ids.length) return;
  const r = await q.query('SELECT 1 FROM tiers WHERE id = ANY($1) AND operations_suspendues', [ids]);
  if (r.rowCount) throw new ErreurMetier('OPERATIONS_SUSPENDUES', 'Opérations financières suspendues pour ce tiers dans l\'attente d\'une décision de la Conformité', 423);
}

export async function listerCriblages(q: Executant, f: { statut?: string } = {}) {
  return (await q.query(
    `SELECT c.id, c.score, c.statut, c.decision_motif, c.cree_le, c.modifie_le, l.source, l.nom AS nom_liste, l.date_naissance::text AS naissance_liste, l.reference,
            t.id AS tiers_id, t.code_tiers, trim(t.nom || ' ' || COALESCE(t.prenoms, '')) AS tiers, t.date_naissance::text AS naissance_tiers, t.operations_suspendues, u.identifiant AS decide_par
       FROM criblage c JOIN liste_sanctions l ON l.id = c.liste_sanctions_id JOIN tiers t ON t.id = c.tiers_id LEFT JOIN utilisateur u ON u.id = c.decide_par
      WHERE c.supprime_le IS NULL AND ($1::text IS NULL OR c.statut = $1)
      ORDER BY (c.statut <> 'A_EXAMINER'), c.score DESC, c.cree_le DESC LIMIT 300`, [f.statut ?? null])).rows;
}

export async function listesImportees(q: Executant) {
  return (await q.query(`SELECT source, count(*)::int AS entrees, max(importe_le) AS importe_le FROM liste_sanctions WHERE supprime_le IS NULL GROUP BY source ORDER BY source`)).rows;
}
