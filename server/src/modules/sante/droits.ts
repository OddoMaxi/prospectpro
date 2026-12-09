/**
 * Moteur de droits et compteurs (CDC § 9.6 ; SAN-RG-020 à 027, 094 ; CA-SAN-02, 03, 24).
 *
 * - Évaluation, avant l'acte, de chaque ligne demandée (acte de la nomenclature ou médicament) : droits ouverts
 *   (carte, police, période payée), garantie de la formule qui couvre la famille de l'acte, exclusions automatiques
 *   du produit, carence (sauf accident), médicament couvert et quantité maximale, accord préalable requis, nombre
 *   d'actes (par personne et par garantie), plafonds (par garantie, par personne, par famille) ; part de la Compagnie,
 *   ticket modérateur et part non couverte, motifs affichés au prestataire et à l'assuré.
 * - Compteurs en temps réel, sur la période de garantie (année d'assurance) : réservation à l'ouverture de la prise en
 *   charge, consommation à la validation, libération à l'annulation. Consommé + réservé ne dépasse jamais le plafond :
 *   contrainte en base, compteurs verrouillés pendant la réservation.
 * - Une prestation décompte un acte, par personne et par garantie concernée (SAN-RG-027) ; une consultation de contrôle
 *   n'en décompte aucun (SAN-RG-024, décidé par la prise en charge).
 */
import type { Executant } from '../../db/pool.js';
import type { Acteur } from '../../noyau/acteur.js';
import { ErreurMetier, nonTrouve } from '../../noyau/erreurs.js';
import { ajouterJours, aujourdhui } from '../../noyau/dates.js';
import { journaliser } from '../../moteurs/audit.js';
import { motifsActifs } from '../droits/blocages.js';
import { MOTIFS_POLICE } from './cartes.js';

const fr = (d: string) => d.slice(0, 10).split('-').reverse().join('/');
const gnf = (n: number) => `${n.toLocaleString('fr-FR').replace(/ /g, ' ')} GNF`;

export interface LigneDemandee { acteCode?: string; medicamentCode?: string; quantite?: number; montant: number }
export interface LigneEvaluee {
  index: number; code: string; libelle: string; famille: string; quantite: number; montant: number;
  garantieId: string | null; garantie: string | null; couvert: boolean; motif: string | null; accordPrealable: boolean;
  partCompagnie: number; ticketModerateur: number; partNonCouverte: number;
}
interface Garantie { id: string; code: string; libelle: string; type: string; plafond: string | null; nombre_actes: number | null; taux_prise_en_charge: string; carence_jours: number; accord_prealable: boolean; seuil_accord_prealable: string | null; familles_actes: string[] | null }
interface Personne { police_assure_id: string; police_id: string; police_numero: string; collectif: boolean; police_statut: string; formule_id: string; produit_id: string; date_entree: string; date_sortie: string | null; tiers_id: string; principal_id: string; plafond_personne: string; plafond_famille: string | null; actes_annuel: number | null }

export interface Evaluation {
  ouvert: boolean; motif: string | null; policeAssureId: string; periodeId: string | null; date: string;
  lignes: LigneEvaluee[]; totaux: { montant: number; partCompagnie: number; ticketModerateur: number; partNonCouverte: number };
  accordPrealableRequis: boolean; soldes: Solde[];
  /** SAN-RG-093 : personne couverte par plusieurs contrats actifs ; part de chacun, collectif d'abord. */
  cumul: Contribution[] | null;
}
export interface Contribution { policeAssureId: string; police: string; collectif: boolean; partCompagnie: number }
export interface Solde { niveau: 'GARANTIE' | 'PERSONNE' | 'FAMILLE'; garantie: string | null; plafond: number | null; consomme: number; reserve: number; disponible: number | null; actesMax: number | null; actes: number }

async function personne(q: Executant, policeAssureId: string): Promise<Personne> {
  const r = (await q.query<Personne>(
    `SELECT pa.id AS police_assure_id, p.id AS police_id, p.numero AS police_numero, p.contrat_collectif AS collectif, p.statut AS police_statut, f.id AS formule_id, p.produit_id, pa.date_entree::text, pa.date_sortie::text, pa.tiers_id,
            -- Famille : le foyer de l'assuré principal, ou celui de l'adhérent d'un contrat collectif
            COALESCE((SELECT x.id FROM police_assure x WHERE x.adhesion_id = pa.adhesion_id AND x.qualite = 'ADHERENT' LIMIT 1),
                     (SELECT x.id FROM police_assure x WHERE x.police_id = p.id AND x.qualite = 'ASSURE_PRINCIPAL' ORDER BY x.date_entree LIMIT 1)) AS principal_id,
            f.plafond_annuel_personne AS plafond_personne, f.plafond_annuel_famille AS plafond_famille, f.nombre_actes_annuel AS actes_annuel
       FROM police_assure pa JOIN police p ON p.id = pa.police_id LEFT JOIN adhesion ad ON ad.id = pa.adhesion_id LEFT JOIN college co ON co.id = ad.college_id
       JOIN formule f ON f.id = COALESCE(co.formule_id, p.formule_id) WHERE pa.id = $1`, [policeAssureId])).rows[0];
  if (!r) throw nonTrouve('Personne couverte');
  return r;
}

async function periode(q: Executant, policeId: string, date: string) {
  return (await q.query<{ id: string; date_debut: string; date_fin: string }>(
    'SELECT id, date_debut::text, date_fin::text FROM police_periode WHERE police_id = $1 AND date_debut <= $2 AND date_fin >= $2', [policeId, date])).rows[0] ?? null;
}

/** Compteurs de la période (ceux qui n'existent pas encore valent zéro). */
async function compteurs(q: Executant, pers: Personne, periodeId: string, verrou = false) {
  const rows = (await q.query<{ id: string; niveau: string; garantie_id: string | null; police_assure_id: string; montant_consomme: string; montant_reserve: string; actes_consommes: number; actes_reserves: number; plafond: string | null; actes_max: number | null }>(
    `SELECT id, niveau, garantie_id, police_assure_id, montant_consomme, montant_reserve, actes_consommes, actes_reserves, plafond, actes_max FROM compteur_garantie
      WHERE periode_id = $1 AND supprime_le IS NULL AND ((police_assure_id = $2 AND niveau IN ('GARANTIE', 'PERSONNE')) OR (police_assure_id = $3 AND niveau = 'FAMILLE'))${verrou ? ' FOR UPDATE' : ''}`,
    [periodeId, pers.police_assure_id, pers.principal_id])).rows;
  const cle = (niveau: string, garantieId: string | null) => rows.find(r => r.niveau === niveau && r.garantie_id === garantieId);
  const utilise = (niveau: string, garantieId: string | null) => { const r = cle(niveau, garantieId); return { montant: r ? Number(r.montant_consomme) + Number(r.montant_reserve) : 0, actes: r ? r.actes_consommes + r.actes_reserves : 0, r }; };
  return { rows, utilise };
}

function garantieDe(garanties: Garantie[], famille: string): Garantie | null {
  if (famille === 'TELECONSULTATION') return garanties.find(g => g.type === 'TELECONSULTATION') ?? null;
  const soins = garanties.filter(g => g.type === 'FRAIS_SOINS');
  return soins.find(g => g.familles_actes?.includes(famille)) ?? soins.find(g => !g.familles_actes?.length) ?? null;
}

type Demande = { policeAssureId: string; date?: string; accident?: boolean; dejaDecompte?: boolean; lignes: LigneDemandee[] };

/** Évaluations par contrat d'une évaluation en cumul (réservées chacune sur leurs propres compteurs). */
const parContrat = new WeakMap<Evaluation, Evaluation[]>();

const sommeLignes = (lignes: LigneEvaluee[], k: 'montant' | 'partCompagnie' | 'ticketModerateur' | 'partNonCouverte') => lignes.reduce((s, x) => s + x[k], 0);

/**
 * Évaluation des droits avant l'acte (réponse au prestataire), sans rien réserver.
 *
 * SAN-RG-093 : si la personne est couverte par d'autres contrats actifs, le moteur le signale et répartit les frais de
 * soins : le contrat collectif intervient en premier, le contrat individuel ou familial en complément, et le total payé
 * ne dépasse jamais les frais réels (CA-SAN-28). Chaque contrat décompte ses propres plafonds et nombres d'actes.
 */
export async function evaluerDroits(q: Executant, d: Demande): Promise<Evaluation> {
  const date = d.date ?? aujourdhui();
  const carte = await personne(q, d.policeAssureId);
  const autres = (await q.query<{ id: string }>(
    `SELECT pa.id FROM police_assure pa JOIN police p ON p.id = pa.police_id
      WHERE pa.tiers_id = $1 AND pa.id <> $2 AND p.id <> $3 AND p.statut = 'ACTIVE' AND p.supprime_le IS NULL
        AND pa.date_entree <= $4 AND (pa.date_sortie IS NULL OR pa.date_sortie > $4)`, [carte.tiers_id, carte.police_assure_id, carte.police_id, date])).rows;
  const seul = await evaluerContrat(q, { ...d, date }, carte);
  if (!autres.length) return seul;

  // Ordre d'intervention : contrats collectifs d'abord ; à rang égal, celui de la carte présentée
  const contrats = [{ pers: carte, e: seul }];
  for (const a of autres) { const pers = await personne(q, a.id); contrats.push({ pers, e: await evaluerContrat(q, { ...d, date }, pers) }); }
  contrats.sort((x, y) => Number(y.pers.collectif) - Number(x.pers.collectif) || Number(y.pers === carte) - Number(x.pers === carte));
  const avecLignes = contrats.filter(c => c.e.lignes.length);
  if (!avecLignes.length) return { ...seul, cumul: contrats.map(c => contribution(c.pers, 0)) };

  // Répartition ligne par ligne : chaque contrat paie sa part, dans la limite de ce qui reste des frais réels
  const lignes: LigneEvaluee[] = d.lignes.map((_, i) => {
    let paye = 0, base: LigneEvaluee | null = null, accord = false;
    const montant = avecLignes[0]!.e.lignes[i]!.montant;
    for (const c of contrats) {
      const l = c.e.lignes[i];
      if (!l) continue;
      const part = c.e.ouvert && l.couvert ? Math.min(l.partCompagnie, montant - paye) : 0;
      if (part > 0) { base ??= l; accord ||= l.accordPrealable; }
      l.partCompagnie = part; l.couvert = part > 0;
      paye += part;
    }
    const ref = base ?? avecLignes[0]!.e.lignes[i]!;
    const nonCouverte = Math.max(0, Math.min(ref.partNonCouverte, montant - paye));
    const complements = contrats.filter(c => (c.e.lignes[i]?.partCompagnie ?? 0) > 0);
    const motif = complements.length > 1
      ? `Cumul de contrats : ${complements.map(c => `${c.pers.police_numero} ${gnf(c.e.lignes[i]!.partCompagnie)}`).join(', puis ')}`
      : ref.motif;
    return { ...ref, partCompagnie: paye, ticketModerateur: montant - paye - nonCouverte, partNonCouverte: nonCouverte, couvert: paye > 0, accordPrealable: accord, motif };
  });
  for (const c of contrats) {
    c.e.totaux = { montant: sommeLignes(c.e.lignes, 'montant'), partCompagnie: sommeLignes(c.e.lignes, 'partCompagnie'), ticketModerateur: 0, partNonCouverte: 0 };
    c.e.ouvert = c.e.lignes.some(l => l.couvert);
  }
  const ouvert = lignes.some(l => l.couvert);
  const e: Evaluation = {
    ...seul, ouvert, motif: ouvert ? null : (seul.motif ?? lignes[0]?.motif ?? 'Aucune ligne couverte'), lignes,
    totaux: { montant: sommeLignes(lignes, 'montant'), partCompagnie: sommeLignes(lignes, 'partCompagnie'), ticketModerateur: sommeLignes(lignes, 'ticketModerateur'), partNonCouverte: sommeLignes(lignes, 'partNonCouverte') },
    accordPrealableRequis: lignes.some(l => l.accordPrealable),
    cumul: contrats.map(c => contribution(c.pers, c.e.totaux.partCompagnie)),
  };
  parContrat.set(e, contrats.filter(c => c.e.ouvert).map(c => c.e));
  return e;
}

const contribution = (p: Personne, partCompagnie: number): Contribution => ({ policeAssureId: p.police_assure_id, police: p.police_numero, collectif: p.collectif, partCompagnie });

async function evaluerContrat(q: Executant, d: Demande & { date: string }, pers: Personne): Promise<Evaluation> {
  const date = d.date;
  const per = await periode(q, pers.police_id, date);
  const vide = (motif: string): Evaluation => ({ ouvert: false, motif, policeAssureId: pers.police_assure_id, periodeId: per?.id ?? null, date, lignes: [], totaux: { montant: 0, partCompagnie: 0, ticketModerateur: 0, partNonCouverte: 0 }, accordPrealableRequis: false, soldes: [], cumul: null });
  // Droits ouverts à la date de l'acte (CA-SAN-01)
  if (pers.police_statut !== 'ACTIVE') return vide(MOTIFS_POLICE[pers.police_statut] ?? 'Police non active');
  if (pers.date_sortie && pers.date_sortie <= date) return vide('Personne sortie du contrat');
  if (date < pers.date_entree) return vide('Personne pas encore entrée au contrat');
  if (!per) return vide('Aucune période de garantie payée à cette date');
  const blocages = await motifsActifs(q, { tiersId: pers.tiers_id });
  if (blocages.length) return vide(blocages[0]!.libelle_prestataire);

  const garanties = (await q.query<Garantie>(
    `SELECT id, code, libelle, type, plafond, nombre_actes, taux_prise_en_charge, carence_jours, accord_prealable, seuil_accord_prealable, familles_actes
       FROM garantie WHERE formule_id = $1 AND supprime_le IS NULL`, [pers.formule_id])).rows;
  const exclusions = (await q.query<{ libelle: string; actes: string[] }>('SELECT libelle, actes FROM exclusion WHERE produit_id = $1 AND automatique AND supprime_le IS NULL', [pers.produit_id])).rows;
  const c = await compteurs(q, pers, per.id);

  // Nombre d'actes de la personne (toutes prestations confondues, SAN-RG-027) : au plafond, aucune nouvelle prise en charge
  const actesPersonne = c.utilise('PERSONNE', null).actes;
  // Un acte de plus dans une prise en charge déjà décomptée ne compte pas une nouvelle prestation
  const limitePersonne = !d.dejaDecompte && pers.actes_annuel !== null && actesPersonne >= pers.actes_annuel;

  const lignes: LigneEvaluee[] = [];
  for (const [index, l] of d.lignes.entries()) {
    if (!Number.isInteger(l.montant) || l.montant < 0) throw new ErreurMetier('MONTANT_INVALIDE', 'Montant de ligne invalide', 422);
    let code: string, libelle: string, famille: string, quantite = l.quantite ?? 1, couvrable = l.montant, motif: string | null = null;
    if (l.medicamentCode) {
      const m = (await q.query<{ denomination: string; couvert: boolean; quantite_max_ordonnance: number | null }>('SELECT denomination, couvert, quantite_max_ordonnance FROM medicament WHERE code = $1 AND supprime_le IS NULL', [l.medicamentCode])).rows[0];
      if (!m) throw new ErreurMetier('MEDICAMENT_INCONNU', `Médicament ${l.medicamentCode} inconnu`, 422);
      code = l.medicamentCode; libelle = m.denomination; famille = 'MEDICAMENT';
      if (!m.couvert) motif = 'Médicament non couvert : à la charge de l\'assuré';
      else if (m.quantite_max_ordonnance && quantite > m.quantite_max_ordonnance) couvrable = Math.round(l.montant * m.quantite_max_ordonnance / quantite);
    } else {
      const a = (await q.query<{ libelle: string; famille: string; actif: boolean }>('SELECT libelle, famille, actif FROM nomenclature_acte WHERE code = $1', [l.acteCode])).rows[0];
      if (!a) throw new ErreurMetier('ACTE_INCONNU', `Acte ${l.acteCode} absent de la nomenclature`, 422);
      code = l.acteCode!; libelle = a.libelle; famille = a.famille;
      if (!a.actif) motif = 'Acte retiré de la nomenclature';
    }
    const g = garantieDe(garanties, famille);
    if (!motif && !g) motif = 'Acte non couvert par la formule';
    // SAN-RG-025 : exclusions automatiques du produit, motif affiché
    const exclu = exclusions.find(x => x.actes.includes(code));
    if (!motif && exclu) motif = `Exclusion : ${exclu.libelle}`;
    // Carence de la garantie à compter de l'entrée de la personne, sauf accident (CA-SAN-02)
    if (!motif && g && g.carence_jours > 0 && !d.accident) {
      const fin = ajouterJours(pers.date_entree, g.carence_jours);
      if (date < fin) motif = `Garantie « ${g.libelle} » en carence jusqu'au ${fr(ajouterJours(fin, -1))}`;
    }
    // Nombre d'actes (CA-SAN-03, 24) : la personne, puis la garantie
    if (!motif && limitePersonne) motif = `Nombre d'actes annuel atteint (${pers.actes_annuel}) : prise en charge refusée`;
    if (!motif && !d.dejaDecompte && g?.nombre_actes !== null && g?.nombre_actes !== undefined && c.utilise('GARANTIE', g.id).actes >= g.nombre_actes) motif = `Nombre d'actes de la garantie « ${g.libelle} » atteint (${g.nombre_actes})`;
    const accordPrealable = !motif && !!g?.accord_prealable && (g.seuil_accord_prealable === null || l.montant > Number(g.seuil_accord_prealable));
    const part = motif ? 0 : Math.round(couvrable * Number(g!.taux_prise_en_charge));
    lignes.push({ index, code, libelle, famille, quantite, montant: l.montant, garantieId: g?.id ?? null, garantie: g?.libelle ?? null, couvert: !motif, motif, accordPrealable,
      partCompagnie: part, ticketModerateur: motif ? 0 : couvrable - part, partNonCouverte: motif ? l.montant : l.montant - couvrable });
  }

  // Plafonds (SAN-RG-020, 021) : la part de la Compagnie est limitée au disponible ; le reste est à la charge de l'assuré
  const dispo = (plafond: string | number | null, utilise: number) => (plafond === null ? Infinity : Math.max(0, Number(plafond) - utilise));
  let personneDispo = dispo(pers.plafond_personne, c.utilise('PERSONNE', null).montant);
  let familleDispo = pers.plafond_famille === null ? Infinity : dispo(pers.plafond_famille, c.utilise('FAMILLE', null).montant);
  const garantieDispo = new Map<string, number>();
  for (const l of lignes.filter(x => x.couvert)) {
    const g = garanties.find(x => x.id === l.garantieId)!;
    if (!garantieDispo.has(g.id)) garantieDispo.set(g.id, dispo(g.plafond, c.utilise('GARANTIE', g.id).montant));
    const possible = Math.min(l.partCompagnie, garantieDispo.get(g.id)!, personneDispo, familleDispo);
    if (possible < l.partCompagnie) {
      l.partNonCouverte += l.partCompagnie - possible;
      l.motif = possible === 0 ? 'Plafond atteint : à la charge de l\'assuré' : `Plafond atteint : ${gnf(l.partCompagnie - possible)} à la charge de l'assuré`;
      l.partCompagnie = possible;
      if (possible === 0) l.couvert = false;
    }
    garantieDispo.set(g.id, garantieDispo.get(g.id)! - possible); personneDispo -= possible; familleDispo -= possible;
  }
  const somme = (k: 'montant' | 'partCompagnie' | 'ticketModerateur' | 'partNonCouverte') => lignes.reduce((s, x) => s + x[k], 0);
  const ouvert = lignes.some(x => x.couvert);
  return {
    ouvert, motif: ouvert ? null : lignes[0]?.motif ?? 'Aucune ligne couverte', policeAssureId: pers.police_assure_id, periodeId: per.id, date, lignes,
    totaux: { montant: somme('montant'), partCompagnie: somme('partCompagnie'), ticketModerateur: somme('ticketModerateur'), partNonCouverte: somme('partNonCouverte') },
    accordPrealableRequis: lignes.some(x => x.accordPrealable), soldes: await soldesDe(q, pers, per.id, garanties), cumul: null,
  };
}

async function soldesDe(q: Executant, pers: Personne, periodeId: string, garanties: Garantie[]): Promise<Solde[]> {
  const c = await compteurs(q, pers, periodeId);
  const solde = (niveau: Solde['niveau'], garantie: Garantie | null, plafond: string | number | null, actesMax: number | null): Solde => {
    const r = c.rows.find(x => x.niveau === niveau && x.garantie_id === (garantie?.id ?? null));
    const consomme = r ? Number(r.montant_consomme) : 0, reserve = r ? Number(r.montant_reserve) : 0;
    return { niveau, garantie: garantie?.libelle ?? null, plafond: plafond === null ? null : Number(plafond), consomme, reserve,
      disponible: plafond === null ? null : Math.max(0, Number(plafond) - consomme - reserve), actesMax, actes: r ? r.actes_consommes + r.actes_reserves : 0 };
  };
  return [
    solde('PERSONNE', null, pers.plafond_personne, pers.actes_annuel),
    ...(pers.plafond_famille === null ? [] : [solde('FAMILLE', null, pers.plafond_famille, null)]),
    ...garanties.filter(g => ['FRAIS_SOINS', 'TELECONSULTATION'].includes(g.type)).map(g => solde('GARANTIE', g, g.plafond, g.nombre_actes)),
  ];
}

/** SAN-RG-022 : soldes d'une personne à une date (espace assuré, portail du prestataire). */
export async function soldes(q: Executant, policeAssureId: string, date = aujourdhui()) {
  const pers = await personne(q, policeAssureId);
  const per = await periode(q, pers.police_id, date);
  if (!per) return { periode: null, soldes: [] as Solde[] };
  const garanties = (await q.query<Garantie>('SELECT id, code, libelle, type, plafond, nombre_actes, taux_prise_en_charge, carence_jours, accord_prealable, seuil_accord_prealable, familles_actes FROM garantie WHERE formule_id = $1 AND supprime_le IS NULL', [pers.formule_id])).rows;
  return { periode: per, soldes: await soldesDe(q, pers, per.id, garanties) };
}

// ---------------------------------------------------------------- compteurs (SAN-RG-020)

/** Réservation sur les compteurs d'un contrat ; en cumul, celles des contrats complémentaires suivent, dans l'ordre d'intervention. */
export interface Reservation { periodeId: string; mouvements: { compteurId: string; montant: number; actes: number }[]; police?: string; complements?: Reservation[] }

const reserveDe = (r: Reservation) => r.mouvements[0]?.montant ?? 0;

/** Montant réel réparti entre les contrats dans l'ordre d'intervention (le premier absorbe en premier). */
function ventiler(r: Reservation, montantReel?: number): [Reservation, number | undefined][] {
  const toutes = [r, ...(r.complements ?? [])];
  if (montantReel === undefined || !r.complements?.length) return toutes.map(x => [x, montantReel]);
  let reste = montantReel;
  return toutes.map(x => { const m = Math.max(0, Math.min(reserveDe(x), reste)); reste -= m; return [x, m]; });
}

/** Compteur de la période, créé au besoin avec son plafond, verrouillé. */
async function compteur(q: Executant, d: { policeAssureId: string; periodeId: string; niveau: 'GARANTIE' | 'PERSONNE' | 'FAMILLE'; garantieId: string | null; plafond: number | null; actesMax: number | null }) {
  await q.query(
    `INSERT INTO compteur_garantie (police_assure_id, garantie_id, periode_id, niveau, montant_consomme, montant_reserve, actes_consommes, actes_reserves, plafond, actes_max)
     VALUES ($1,$2,$3,$4,0,0,0,0,$5,$6) ON CONFLICT (police_assure_id, COALESCE(garantie_id, '00000000-0000-0000-0000-000000000000'), periode_id, niveau) DO NOTHING`,
    [d.policeAssureId, d.garantieId, d.periodeId, d.niveau, d.plafond, d.actesMax]);
  return (await q.query<{ id: string }>(
    `SELECT id FROM compteur_garantie WHERE police_assure_id = $1 AND garantie_id IS NOT DISTINCT FROM $2 AND periode_id = $3 AND niveau = $4 FOR UPDATE`,
    [d.policeAssureId, d.garantieId, d.periodeId, d.niveau])).rows[0]!.id;
}

/**
 * Réservation à l'ouverture de la prise en charge : parts de la Compagnie des lignes couvertes, un acte par personne
 * et par garantie (sauf consultation de contrôle). La contrainte en base garantit le plafond même en cas de concurrence.
 */
export async function reserver(q: Executant, acteur: Acteur, e: Evaluation, options: { decompterActe?: boolean } = {}): Promise<Reservation> {
  if (!e.ouvert) throw new ErreurMetier('DROITS_FERMES', e.motif ?? 'Droits non ouverts', 422);
  const sous = parContrat.get(e);
  if (sous) {
    // SAN-RG-093 : chaque contrat qui paie réserve sa part sur ses propres compteurs
    const faites: Reservation[] = [];
    for (const x of sous) faites.push(await reserver(q, acteur, x, options));
    const [premiere, ...suivantes] = faites;
    return { ...premiere!, ...(suivantes.length ? { complements: suivantes } : {}) };
  }
  if (!e.periodeId) throw new ErreurMetier('DROITS_FERMES', e.motif ?? 'Droits non ouverts', 422);
  const pers = await personne(q, e.policeAssureId);
  const decompte = options.decompterActe !== false ? 1 : 0;
  const couvertes = e.lignes.filter(l => l.couvert);
  const total = couvertes.reduce((s, l) => s + l.partCompagnie, 0);
  const parGarantie = new Map<string, number>();
  for (const l of couvertes) parGarantie.set(l.garantieId!, (parGarantie.get(l.garantieId!) ?? 0) + l.partCompagnie);
  const mouvements: Reservation['mouvements'] = [];
  mouvements.push({ compteurId: await compteur(q, { policeAssureId: pers.police_assure_id, periodeId: e.periodeId, niveau: 'PERSONNE', garantieId: null, plafond: Number(pers.plafond_personne), actesMax: pers.actes_annuel }), montant: total, actes: decompte });
  if (pers.plafond_famille !== null) mouvements.push({ compteurId: await compteur(q, { policeAssureId: pers.principal_id, periodeId: e.periodeId, niveau: 'FAMILLE', garantieId: null, plafond: Number(pers.plafond_famille), actesMax: null }), montant: total, actes: 0 });
  for (const [garantieId, montant] of parGarantie) {
    const g = (await q.query<{ plafond: string | null; nombre_actes: number | null }>('SELECT plafond, nombre_actes FROM garantie WHERE id = $1', [garantieId])).rows[0]!;
    mouvements.push({ compteurId: await compteur(q, { policeAssureId: pers.police_assure_id, periodeId: e.periodeId, niveau: 'GARANTIE', garantieId, plafond: g.plafond === null ? null : Number(g.plafond), actesMax: g.nombre_actes }), montant, actes: decompte });
  }
  try {
    for (const m of mouvements) await q.query('UPDATE compteur_garantie SET montant_reserve = montant_reserve + $2, actes_reserves = actes_reserves + $3 WHERE id = $1', [m.compteurId, m.montant, m.actes]);
  } catch (x) {
    if ((x as { code?: string }).code === '23514') throw new ErreurMetier('PLAFOND_ATTEINT', 'Plafond ou nombre d\'actes atteint entre-temps : réévaluer les droits', 409);
    throw x;
  }
  await journaliser(q, { ...acteur.trace(), action: 'MODIFICATION', objetType: 'compteur_garantie', objetId: mouvements[0]!.compteurId, apres: { reservation: total, actes: decompte } });
  return { periodeId: e.periodeId, mouvements, police: pers.police_numero };
}

/** Consommation à la validation de la prestation : réservé → consommé (montant réel au plus égal au réservé). */
export async function consommer(q: Executant, r: Reservation, montantReel?: number) {
  for (const [x, m] of ventiler(r, montantReel)) {
    const total = reserveDe(x);
    const ratio = m === undefined || total === 0 ? 1 : Math.min(1, m / total);
    for (const mv of x.mouvements) {
      const conso = Math.round(mv.montant * ratio);
      await q.query(`UPDATE compteur_garantie SET montant_reserve = montant_reserve - $2, montant_consomme = montant_consomme + $3, actes_reserves = actes_reserves - $4, actes_consommes = actes_consommes + $4 WHERE id = $1`,
        [mv.compteurId, mv.montant, conso, mv.actes]);
    }
  }
}

/** Libération à l'annulation de la prise en charge. */
export async function liberer(q: Executant, r: Reservation) {
  for (const [x] of ventiler(r)) {
    for (const mv of x.mouvements) await q.query('UPDATE compteur_garantie SET montant_reserve = montant_reserve - $2, actes_reserves = actes_reserves - $3 WHERE id = $1', [mv.compteurId, mv.montant, mv.actes]);
  }
}

/** Facture rejetée après validation de la prestation : le consommé est rendu aux compteurs (même calcul que consommer). */
export async function restituer(q: Executant, r: Reservation, montantReel?: number) {
  for (const [x, m] of ventiler(r, montantReel)) {
    const total = reserveDe(x);
    const ratio = m === undefined || total === 0 ? 1 : Math.min(1, m / total);
    for (const mv of x.mouvements) {
      await q.query('UPDATE compteur_garantie SET montant_consomme = montant_consomme - $2, actes_consommes = actes_consommes - $3 WHERE id = $1',
        [mv.compteurId, Math.round(mv.montant * ratio), mv.actes]);
    }
  }
}

// ---------------------------------------------------------------- Sinistres (SIN-RG-020 ; CA-SIN-01)

export interface ControleSinistre { code: 'POLICE_ACTIVE' | 'VICTIME_COUVERTE' | 'GARANTIE_SOUSCRITE' | 'CONSENTEMENT_DECES' | 'CARENCE'; libelle: string; ok: boolean; detail?: string }

/**
 * Droits d'une victime à la date d'un sinistre, pour le module Sinistres (ARC-RG-010, sans recalcul propre) : police
 * active à la date (période payée, pas de suspension en cours à cette date), victime couverte, garanties souscrites,
 * consentement à la garantie décès (art. 193) et carence (hors frais de soins, dont l'accident lève la carence).
 */
export async function droitsSinistre(q: Executant, d: { policeId: string; tiersId: string; date: string; typesGarantie: string[] }) {
  const controles: ControleSinistre[] = [];
  const p = (await q.query<{ statut: string }>('SELECT statut FROM police WHERE id = $1', [d.policeId])).rows[0];
  if (!p) throw nonTrouve('Police');
  const per = await periode(q, d.policeId, d.date);
  const suspension = (await q.query<{ suspension_le: string }>(
    `SELECT suspension_le::text FROM mise_en_demeure WHERE police_id = $1 AND supprime_le IS NULL AND suspension_le <= $2
        AND ((statut = 'EN_COURS' AND suspension_le <= current_date) OR (statut = 'LEVEE' AND levee_effet_le::date > $2)) ORDER BY suspension_le DESC LIMIT 1`,
    [d.policeId, d.date])).rows[0];
  const active = !!per && !['ANNULEE', 'PROPOSITION'].includes(p.statut) && !suspension;
  controles.push({ code: 'POLICE_ACTIVE', libelle: 'Police active à la date', ok: active,
    detail: !per ? 'Aucune période de garantie payée à cette date' : suspension ? `Police suspendue depuis le ${fr(suspension.suspension_le)} (non-paiement)` : !active ? `Police ${p.statut.toLowerCase()}` : undefined });
  const pa = (await q.query<{ id: string; date_entree: string; date_sortie: string | null; qualite: string }>(
    `SELECT id, date_entree::text, date_sortie::text, qualite FROM police_assure WHERE police_id = $1 AND tiers_id = $2 AND date_entree <= $3 AND (date_sortie IS NULL OR date_sortie > $3) ORDER BY date_entree DESC LIMIT 1`,
    [d.policeId, d.tiersId, d.date])).rows[0];
  controles.push({ code: 'VICTIME_COUVERTE', libelle: 'Victime couverte à la date', ok: !!pa, detail: pa ? undefined : 'La victime n\'est pas couverte par la police à cette date' });
  let garanties: { id: string; type: string; libelle: string; carence_jours: number }[] = [];
  if (pa) {
    const pers = await personne(q, pa.id);
    garanties = (await q.query<{ id: string; type: string; libelle: string; carence_jours: number }>(
      'SELECT id, type, libelle, carence_jours FROM garantie WHERE formule_id = $1 AND type = ANY($2) AND supprime_le IS NULL', [pers.formule_id, d.typesGarantie])).rows;
    controles.push({ code: 'GARANTIE_SOUSCRITE', libelle: 'Garantie souscrite', ok: garanties.length > 0, detail: garanties.length ? garanties.map(g => g.libelle).join(', ') : 'Aucune garantie de la formule ne répond à ce sinistre' });
    if (d.typesGarantie.includes('DECES') && pa.qualite === 'ADHERENT') {
      const c = await q.query(`SELECT 1 FROM consentement_assure WHERE police_assure_id = $1 AND type = 'GARANTIE_DECES' AND supprime_le IS NULL`, [pa.id]);
      controles.push({ code: 'CONSENTEMENT_DECES', libelle: 'Consentement de l\'adhérent à la garantie décès (art. 193)', ok: !!c.rowCount, detail: c.rowCount ? undefined : 'Consentement non donné : garantie décès non accordée' });
    }
    const enCarence = garanties.filter(g => g.type !== 'FRAIS_SOINS' && g.carence_jours > 0 && d.date < ajouterJours(pers.date_entree, g.carence_jours));
    controles.push({ code: 'CARENCE', libelle: 'Hors carence', ok: !enCarence.length, detail: enCarence.length ? enCarence.map(g => `${g.libelle} en carence jusqu'au ${fr(ajouterJours(pers.date_entree, g.carence_jours - 1))}`).join(' ; ') : undefined });
  }
  return { controles, garanties, policeAssureId: pa?.id ?? null, dateEntree: pa?.date_entree ?? null };
}
