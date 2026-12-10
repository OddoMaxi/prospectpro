/**
 * Registre des déclarations de soupçon (CDC § 12 ; CONF-RG-005 ; CA-CONF-02 ; DD 11.5).
 *
 * - Visible du seul responsable conformité et de son suppléant (droit DECLARATIONS_SOUPCON, attribué au seul profil
 *   Conformité) ; jamais porté à la connaissance du client ni du réseau commercial : aucune notification, aucune
 *   mention sur la fiche du tiers, l'alerte ou les messages d'erreur.
 * - Toute tentative d'accès sans le droit est refusée et journalisée (CA-CONF-02) : le refus est enregistré au journal
 *   d'audit dans la transaction, qui est validée avant que l'erreur soit renvoyée.
 * - Contenu chiffré (domaine « conformite ») ; registre en ajout seul : seule la date de transmission à la cellule de
 *   renseignement financier peut être portée, une fois.
 */
import type { Executant } from '../../db/pool.js';
import type { Acteur } from '../../noyau/acteur.js';
import { exiger, interdit, nonTrouve } from '../../noyau/erreurs.js';
import { aujourdhui, dateValide } from '../../noyau/dates.js';
import { journaliser } from '../../moteurs/audit.js';
import { Refus } from '../auth/service.js';
import { controlerDroit } from '../habilitations/droits.js';
import { chiffreur } from '../sante/carnet.js';

const CONTEXTE = (id: string) => ({ table: 'declaration_soupcon', colonne: 'contenu', id });
const FONCTION = 'DECLARATIONS_SOUPCON';

/** Contrôle d'accès : un refus est journalisé (REJET) puis renvoyé, pour que la transaction l'enregistre. */
async function acces(q: Executant, acteur: Acteur, action: 'CONSULTER' | 'CREER' | 'MODIFIER', objetId: string | null) {
  const ok = await controlerDroit(q, acteur.utilisateurId!, FONCTION, action).then(() => true, () => false);
  if (ok) return null;
  await journaliser(q, { ...acteur.trace(), action: 'REJET', objetType: 'declaration_soupcon', objetId, apres: { tentative: action, motif: 'Accès réservé au responsable conformité et à son suppléant' } });
  return new Refus(interdit('Accès refusé : registre réservé à la Conformité. La tentative est journalisée.'));
}

export async function creerDeclaration(q: Executant, acteur: Acteur, d: { tiersId: string; contenu: string }) {
  const refus = await acces(q, acteur, 'CREER', null);
  if (refus) return refus;
  exiger(d.contenu?.trim().length >= 10, 'CONTENU_REQUIS', 'Exposé des faits obligatoire');
  const t = await q.query('SELECT 1 FROM tiers WHERE id = $1', [d.tiersId]);
  if (!t.rowCount) throw nonTrouve('Tiers');
  const id = crypto.randomUUID();
  const annee = aujourdhui().slice(0, 4);
  const rang = (await q.query<{ n: number }>(`SELECT count(*)::int + 1 AS n FROM declaration_soupcon WHERE reference LIKE $1`, [`DS-${annee}-%`])).rows[0]!.n;
  const reference = `DS-${annee}-${String(rang).padStart(4, '0')}`;
  const contenu = await chiffreur().chiffrer(q, 'conformite', d.contenu.trim(), CONTEXTE(id));
  await q.query('INSERT INTO declaration_soupcon (id, tiers_id, contenu, auteur_id, reference) VALUES ($1,$2,$3,$4,$5)', [id, d.tiersId, contenu, acteur.utilisateurId, reference]);
  // Journal : ni le contenu ni le nom du tiers
  await journaliser(q, { ...acteur.trace(), action: 'CREATION', objetType: 'declaration_soupcon', objetId: id, apres: { reference } });
  return { id, reference };
}

export async function listerDeclarations(q: Executant, acteur: Acteur) {
  const refus = await acces(q, acteur, 'CONSULTER', null);
  if (refus) return refus;
  await journaliser(q, { ...acteur.trace(), action: 'CONSULTATION', objetType: 'declaration_soupcon', apres: { liste: true } });
  return (await q.query(
    `SELECT d.id, d.reference, d.cree_le, d.transmise_le, t.code_tiers, trim(t.nom || ' ' || COALESCE(t.prenoms, '')) AS tiers, u.identifiant AS auteur
       FROM declaration_soupcon d JOIN tiers t ON t.id = d.tiers_id LEFT JOIN utilisateur u ON u.id = d.auteur_id ORDER BY d.cree_le DESC`)).rows;
}

export async function lireDeclaration(q: Executant, acteur: Acteur, id: string) {
  const refus = await acces(q, acteur, 'CONSULTER', id);
  if (refus) return refus;
  const d = (await q.query<{ id: string; reference: string; contenu: Buffer; cree_le: string; transmise_le: string | null; tiers_id: string; code_tiers: string; tiers: string; auteur: string }>(
    `SELECT d.id, d.reference, d.contenu, d.cree_le, d.transmise_le, d.tiers_id, t.code_tiers, trim(t.nom || ' ' || COALESCE(t.prenoms, '')) AS tiers, u.identifiant AS auteur
       FROM declaration_soupcon d JOIN tiers t ON t.id = d.tiers_id LEFT JOIN utilisateur u ON u.id = d.auteur_id WHERE d.id = $1`, [id])).rows[0];
  if (!d) throw nonTrouve('Déclaration');
  await journaliser(q, { ...acteur.trace(), action: 'CONSULTATION', objetType: 'declaration_soupcon', objetId: id });
  return { ...d, contenu: await chiffreur().dechiffrer(q, 'conformite', d.contenu, CONTEXTE(id)) };
}

/** Transmission à la cellule de renseignement financier : date portée une seule fois. */
export async function transmettreDeclaration(q: Executant, acteur: Acteur, id: string, date: string) {
  const refus = await acces(q, acteur, 'MODIFIER', id);
  if (refus) return refus;
  exiger(dateValide(date) && date <= aujourdhui(), 'DATE_INVALIDE', 'Date de transmission invalide');
  const r = await q.query('UPDATE declaration_soupcon SET transmise_le = $2 WHERE id = $1 AND transmise_le IS NULL', [id, date]);
  exiger(r.rowCount, 'DEJA_TRANSMISE', 'Déclaration introuvable ou déjà transmise', 409);
  await journaliser(q, { ...acteur.trace(), action: 'MODIFICATION', objetType: 'declaration_soupcon', objetId: id, apres: { transmise_le: date } });
  return { transmiseLe: date };
}
