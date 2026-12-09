/**
 * Rapport trimestriel au souscripteur d'un contrat collectif (CDC § 14.1 ; ETA-RG-003).
 *
 * Effectif couvert et mouvements, primes appelées et payées, consommation agrégée par grande famille de soins,
 * rapport sinistres / primes. Anonyme : aucune donnée nominative ni médicale individuelle, et tout agrégat portant sur
 * moins de ETA_AGREGAT_MIN personnes est regroupé (« Autres soins ») ; si l'ensemble reste sous le seuil, seule la
 * consommation totale est donnée. Produit chaque trimestre (traitement planifié) ou à la demande du gestionnaire,
 * conservé sur le contrat et lisible par les représentants habilités dans l'espace entreprise.
 */
import type { Executant } from '../../db/pool.js';
import type { Acteur } from '../../noyau/acteur.js';
import { exiger, nonTrouve } from '../../noyau/erreurs.js';
import { ajouterJours } from '../../noyau/dates.js';
import { journaliser } from '../../moteurs/audit.js';
import { genererDocument } from '../../moteurs/documents.js';
import { entier } from '../../moteurs/parametres.js';

const gnf = (v: number) => `${v.toLocaleString('fr-FR').replace(/\s/g, ' ')} GNF`;
const fr = (d: string) => d.split('-').reverse().join('/');
const FAMILLES: Record<string, string> = {
  CONSULTATION: 'Consultations', ANALYSE: 'Analyses de biologie', IMAGERIE: 'Imagerie', HOSPITALISATION: 'Hospitalisation', MATERNITE: 'Maternité',
  MEDICAMENT: 'Pharmacie', DENTAIRE: 'Soins dentaires', OPTIQUE: 'Optique', TELECONSULTATION: 'Téléconsultation',
};

export function bornesTrimestre(trimestre: string) {
  const m = /^(\d{4})-T([1-4])$/.exec(trimestre);
  exiger(m, 'TRIMESTRE_INVALIDE', 'Trimestre au format AAAA-T1 à AAAA-T4');
  const an = Number(m![1]), t = Number(m![2]);
  const du = `${an}-${String((t - 1) * 3 + 1).padStart(2, '0')}-01`;
  const au = ajouterJours(t === 4 ? `${an + 1}-01-01` : `${an}-${String(t * 3 + 1).padStart(2, '0')}-01`, -1);
  return { du, au };
}

/** Trimestre écoulé à une date (pour le traitement du premier jour de trimestre). */
export function trimestrePrecedent(date: string) {
  const an = Number(date.slice(0, 4)), t = Math.floor((Number(date.slice(5, 7)) - 1) / 3) + 1;
  return t === 1 ? `${an - 1}-T4` : `${an}-T${t - 1}`;
}

export async function calculerRapport(q: Executant, policeId: string, trimestre: string) {
  const { du, au } = bornesTrimestre(trimestre);
  const p = (await q.query<{ numero: string; souscripteur: string; contrat_collectif: boolean }>(
    `SELECT p.numero, t.nom AS souscripteur, p.contrat_collectif FROM police p JOIN tiers t ON t.id = p.souscripteur_id WHERE p.id = $1`, [policeId])).rows[0];
  if (!p) throw nonTrouve('Contrat');
  exiger(p.contrat_collectif, 'CONTRAT_INDIVIDUEL', 'Le rapport trimestriel concerne les contrats collectifs');
  const min = await entier(q, 'ETA_AGREGAT_MIN');
  const effectif = async (d: string) => (await q.query<{ adherents: number; ayants_droit: number }>(
    `SELECT count(*) FILTER (WHERE qualite = 'ADHERENT')::int AS adherents, count(*) FILTER (WHERE qualite <> 'ADHERENT')::int AS ayants_droit FROM police_assure
      WHERE police_id = $1 AND date_entree <= $2 AND (date_sortie IS NULL OR date_sortie > $2)`, [policeId, d])).rows[0]!;
  const debut = await effectif(ajouterJours(du, -1)), fin = await effectif(au);
  const mouvements = Object.fromEntries((await q.query<{ type: string; n: number }>(
    `SELECT m.type, count(*)::int AS n FROM mouvement_effectif m JOIN adhesion a ON a.id = m.adhesion_id WHERE a.police_id = $1 AND m.date_effet BETWEEN $2 AND $3 GROUP BY 1`,
    [policeId, du, au])).rows.map(x => [x.type, x.n]));
  const primes = (await q.query<{ appelees: string; payees: string }>(
    `SELECT COALESCE(sum(montant), 0)::bigint AS appelees, COALESCE(sum(montant_recu), 0)::bigint AS payees FROM appel_prime WHERE police_id = $1 AND statut <> 'ANNULE' AND emis_le BETWEEN $2 AND $3`,
    [policeId, du, au])).rows[0]!;
  // Consommation : part de la Compagnie des actes et médicaments validés, par grande famille, avec le nombre de personnes
  const conso = (await q.query<{ famille: string; montant: string; personnes: number; prestations: number }>(
    `SELECT famille, sum(montant)::bigint AS montant, count(DISTINCT police_assure_id)::int AS personnes, count(*)::int AS prestations FROM (
       SELECT n.famille, a.part_compagnie AS montant, pec.police_assure_id FROM acte a JOIN prise_en_charge pec ON pec.id = a.prise_en_charge_id
         JOIN nomenclature_acte n ON n.code = a.acte_code JOIN police_assure pa ON pa.id = pec.police_assure_id
        WHERE pa.police_id = $1 AND a.statut = 'VALIDE' AND pec.ouverte_le::date BETWEEN $2 AND $3
       UNION ALL
       SELECT 'MEDICAMENT', d.part_compagnie, pec.police_assure_id FROM dispensation d JOIN prise_en_charge pec ON pec.id = d.prise_en_charge_id JOIN police_assure pa ON pa.id = pec.police_assure_id
        WHERE pa.police_id = $1 AND d.statut = 'VALIDE' AND pec.ouverte_le::date BETWEEN $2 AND $3) x GROUP BY 1 ORDER BY 2 DESC`, [policeId, du, au])).rows;
  const total = conso.reduce((s, x) => s + Number(x.montant), 0);
  const personnes = Number((await q.query<{ n: number }>(
    `SELECT count(DISTINCT pec.police_assure_id)::int AS n FROM prise_en_charge pec JOIN police_assure pa ON pa.id = pec.police_assure_id
      WHERE pa.police_id = $1 AND pec.ouverte_le::date BETWEEN $2 AND $3 AND pec.statut = 'CLOTUREE'`, [policeId, du, au])).rows[0]!.n);
  let familles: { famille: string; montant: number; prestations: number }[] = [];
  if (personnes >= min) {
    const autres = { famille: 'Autres soins (regroupés)', montant: 0, prestations: 0 };
    for (const x of conso) {
      if (x.personnes >= min) familles.push({ famille: FAMILLES[x.famille] ?? x.famille, montant: Number(x.montant), prestations: x.prestations });
      else { autres.montant += Number(x.montant); autres.prestations += x.prestations; }
    }
    if (autres.prestations) familles.push(autres);
  } else familles = [];
  const payees = Number(primes.payees);
  return {
    contrat: p.numero, souscripteur: p.souscripteur, trimestre, du, au, seuil: min,
    effectif: { debut, fin, entrees: mouvements.ENTREE ?? 0, sorties: mouvements.SORTIE ?? 0, changementsCollege: mouvements.CHANGEMENT_COLLEGE ?? 0 },
    primes: { appelees: Number(primes.appelees), payees },
    consommation: { total, detaillee: personnes >= min, familles },
    sp: payees ? Math.round(total * 1000 / payees) / 10 : null,
  };
}

export async function produireRapport(q: Executant, acteur: Acteur, policeId: string, trimestre: string) {
  const r = await calculerRapport(q, policeId, trimestre);
  const doc = await genererDocument(q, acteur, { modeleCode: 'RAPPORT_COLLECTIF', typeDocument: 'RAPPORT_COLLECTIF', objet: { type: 'police', id: policeId }, variables: {
    contrat: r.contrat, souscripteur: r.souscripteur, trimestre: r.trimestre.replace('-T', ' – trimestre '), du: fr(r.du), au: fr(r.au), seuil: String(r.seuil),
    adherents_debut: String(r.effectif.debut.adherents), ayants_droit_debut: String(r.effectif.debut.ayants_droit), adherents_fin: String(r.effectif.fin.adherents), ayants_droit_fin: String(r.effectif.fin.ayants_droit),
    entrees: String(r.effectif.entrees), sorties: String(r.effectif.sorties), changements: String(r.effectif.changementsCollege),
    appelees: gnf(r.primes.appelees), payees: gnf(r.primes.payees), consommation: gnf(r.consommation.total), sp: r.sp === null ? '—' : `${r.sp.toLocaleString('fr-FR')} %`,
    familles: r.consommation.detaillee ? r.consommation.familles.map(f => ({ famille: f.famille, prestations: String(f.prestations), montant: gnf(f.montant) }))
      : [{ famille: `Détail non communiqué : moins de ${r.seuil} personnes ont consommé`, prestations: '—', montant: gnf(r.consommation.total) }],
  } });
  await journaliser(q, { ...acteur.trace(), action: 'CREATION', objetType: 'police', objetId: policeId, apres: { rapportTrimestriel: trimestre, document: doc.id } });
  return { ...r, documentId: doc.id };
}

/** Traitement du premier jour de chaque trimestre : rapport du trimestre écoulé pour chaque contrat collectif en vigueur. */
export async function produireRapportsTrimestriels(q: Executant, acteur: Acteur, date: string) {
  const trimestre = trimestrePrecedent(date);
  const polices = (await q.query<{ id: string }>(`SELECT id FROM police WHERE contrat_collectif AND statut IN ('ACTIVE', 'SUSPENDUE') AND supprime_le IS NULL`)).rows;
  for (const p of polices) await produireRapport(q, acteur, p.id, trimestre);
  return { trimestre, rapports: polices.length };
}

export async function rapportsDuContrat(q: Executant, policeId: string) {
  return (await q.query(`SELECT id, cree_le FROM document WHERE objet_type = 'police' AND objet_id = $1 AND type_document = 'RAPPORT_COLLECTIF' AND supprime_le IS NULL ORDER BY cree_le DESC`, [policeId])).rows;
}
