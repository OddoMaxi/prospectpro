/**
 * Alertes automatiques de la Conformité (CDC § 12 ; CONF-RG-004 ; CA-CONF-03 ; § 7.5 plafonds des espèces).
 *
 * - Plafonds des approvisionnements en espèces, par opération et cumulés sur le mois (règle LBC_ESPECES : bloquant ou
 *   alerte selon le paramétrage, alerte par défaut).
 * - Fractionnement : dans la journée, N approvisionnements en espèces « juste sous » le plafond (dans la marge
 *   paramétrée) sur un même compte de production : alerte FORTE (CA-CONF-03).
 * - Restitutions de compte de production rapprochées, changements fréquents de coordonnées de paiement, sinistre
 *   déclaré peu après la date d'effet de la police.
 * Les consommations de santé anormales sont surveillées par le module santé (SAN-RG-024, 092 ; alertes de fraude).
 */
import type { Executant } from '../../db/pool.js';
import type { Acteur } from '../../noyau/acteur.js';
import { ErreurMetier } from '../../noyau/erreurs.js';
import { entier, modeRegle, valeurParametre } from '../../moteurs/parametres.js';
import { leverAlerte } from './alertes.js';

const gnf = (n: number) => `${n.toLocaleString('fr-FR').replace(/ | /g, ' ')} GNF`;

/** Avant l'enregistrement d'un approvisionnement en espèces : plafond par opération et cumul du mois. */
export async function controlerPlafondsEspeces(q: Executant, acteur: Acteur, compteId: string, montant: number) {
  const parOperation = await entier(q, 'CONF_ESPECES_PLAFOND_OPERATION');
  const parMois = await entier(q, 'CONF_ESPECES_PLAFOND_MOIS');
  const cumul = Number((await q.query<{ s: string }>(
    `SELECT COALESCE(sum(montant), 0) AS s FROM approvisionnement_compte WHERE compte_production_id = $1 AND moyen = 'ESPECES_SIEGE' AND statut <> 'REJETE'
        AND date_trunc('month', cree_le AT TIME ZONE 'Africa/Conakry') = date_trunc('month', now() AT TIME ZONE 'Africa/Conakry')`, [compteId])).rows[0]!.s);
  const depassements: string[] = [];
  if (montant > parOperation) depassements.push(`opération de ${gnf(montant)} au-delà du plafond de ${gnf(parOperation)}`);
  if (cumul + montant > parMois) depassements.push(`cumul du mois porté à ${gnf(cumul + montant)} au-delà du plafond de ${gnf(parMois)}`);
  if (!depassements.length) return null;
  const mode = await modeRegle(q, 'LBC_ESPECES');
  if (mode === 'DESACTIVE') return null;
  if (mode === 'BLOQUANT') throw new ErreurMetier('PLAFOND_ESPECES', `Approvisionnement en espèces refusé : ${depassements.join(' ; ')}`, 422);
  return leverAlerte(q, acteur, {
    type: 'PLAFOND_ESPECES', objet: { type: 'compte_production_agent', id: compteId }, gravite: 'MOYENNE',
    description: `Espèces : ${depassements.join(' ; ')}`, donnees: { montant, cumulMois: cumul + montant, parOperation, parMois },
  });
}

/** Après l'enregistrement : approvisionnements fractionnés juste sous le plafond dans la journée (CA-CONF-03). */
export async function controlerFractionnement(q: Executant, acteur: Acteur, compteId: string) {
  const plafond = await entier(q, 'CONF_ESPECES_PLAFOND_OPERATION');
  const marge = Number(await valeurParametre(q, 'CONF_FRACTIONNEMENT_MARGE'));
  const nombre = await entier(q, 'CONF_FRACTIONNEMENT_NOMBRE');
  const r = (await q.query<{ n: number; total: string; recus: string[] }>(
    `SELECT count(*)::int AS n, COALESCE(sum(montant), 0) AS total, array_agg(numero_recu ORDER BY cree_le) AS recus FROM approvisionnement_compte
      WHERE compte_production_id = $1 AND moyen = 'ESPECES_SIEGE' AND statut <> 'REJETE' AND montant >= $2 AND montant <= $3
        AND (cree_le AT TIME ZONE 'Africa/Conakry')::date = (now() AT TIME ZONE 'Africa/Conakry')::date`,
    [compteId, Math.ceil(plafond * (1 - marge)), plafond])).rows[0]!;
  if (r.n < nombre) return null;
  return leverAlerte(q, acteur, {
    type: 'FRACTIONNEMENT_ESPECES', objet: { type: 'compte_production_agent', id: compteId }, gravite: 'FORTE',
    description: `${r.n} approvisionnements en espèces juste sous le plafond de ${gnf(plafond)} dans la journée (total ${gnf(Number(r.total))})`,
    donnees: { nombre: r.n, total: Number(r.total), plafond, recus: r.recus },
  });
}

/** Restitutions demandées à plusieurs reprises sur une courte période par le même agent. */
export async function controlerRestitutions(q: Executant, acteur: Acteur, compteId: string) {
  const nombre = await entier(q, 'CONF_RESTITUTIONS_NOMBRE');
  const jours = await entier(q, 'CONF_RESTITUTIONS_JOURS');
  const n = (await q.query<{ n: number }>(
    `SELECT count(*)::int AS n FROM demande_restitution WHERE compte_production_id = $1 AND date_heure_demande >= now() - make_interval(days => $2)`, [compteId, jours])).rows[0]!.n;
  if (n < nombre) return null;
  return leverAlerte(q, acteur, {
    type: 'RESTITUTIONS_RAPPROCHEES', objet: { type: 'compte_production_agent', id: compteId }, gravite: 'MOYENNE',
    description: `${n} demandes de restitution du compte de production en ${jours} jours`, donnees: { nombre: n, jours },
  });
}

/** Coordonnées de paiement proposées à plusieurs reprises pour un même tiers. */
export async function controlerCoordonnees(q: Executant, acteur: Acteur, tiersId: string) {
  const nombre = await entier(q, 'CONF_COORDONNEES_NOMBRE');
  const jours = await entier(q, 'CONF_COORDONNEES_JOURS');
  const n = (await q.query<{ n: number }>(
    `SELECT count(*)::int AS n FROM coordonnee_paiement WHERE tiers_id = $1 AND cree_le >= now() - make_interval(days => $2)`, [tiersId, jours])).rows[0]!.n;
  if (n < nombre) return null;
  return leverAlerte(q, acteur, {
    type: 'COORDONNEES_FREQUENTES', objet: { type: 'tiers', id: tiersId }, gravite: 'MOYENNE',
    description: `${n} coordonnées de paiement proposées en ${jours} jours pour ce tiers`, donnees: { nombre: n, jours },
  });
}

/** Sinistre survenu ou déclaré peu après la date d'effet de la police. */
export async function controlerSinistrePrecoce(q: Executant, acteur: Acteur, sinistreId: string) {
  const jours = await entier(q, 'CONF_SINISTRE_PRECOCE_JOURS');
  const s = (await q.query<{ numero: string; ecart: number; type: string }>(
    `SELECT s.numero, (s.date_evenement - p.date_premiere_effet)::int AS ecart, s.type::text AS type FROM sinistre s JOIN police p ON p.id = s.police_id WHERE s.id = $1`, [sinistreId])).rows[0];
  if (!s || s.ecart > jours) return null;
  return leverAlerte(q, acteur, {
    type: 'SINISTRE_PRECOCE', objet: { type: 'sinistre', id: sinistreId }, gravite: s.ecart <= jours / 2 ? 'FORTE' : 'MOYENNE',
    description: `Sinistre ${s.numero} (${s.type.toLowerCase()}) survenu ${s.ecart} jour(s) après la première prise d'effet de la garantie (seuil ${jours})`,
    donnees: { ecart: s.ecart, seuil: jours },
  });
}
