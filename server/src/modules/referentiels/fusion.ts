/**
 * Fusion de doublons (CDC § 5.3 et § 11.8 ; REF-RG-002 ; CA-FIN-12).
 *
 * - La fusion se fait uniquement dans le référentiel unique, sur proposition motivée, validée (délégation FUSION_TIERS).
 * - Effet comptable : le solde de chaque compte auxiliaire de la fiche fusionnée est transféré au compte auxiliaire de
 *   la fiche conservée sous le même collectif, par une écriture de transfert tracée (EVT-28, journal AUT) ; les écritures
 *   d'origine restent intactes. Les auxiliaires de la fiche fusionnée passent EN_SOMMEIL.
 * - La fiche fusionnée passe EN_SOMMEIL, rattachée à la fiche conservée (fusionne_dans_id) ; ses coordonnées de paiement
 *   et ses rôles restent consultables, aucune nouvelle opération ne la vise.
 * - Refusée si la fiche à fusionner porte un contrat ou un sinistre en cours, est un intervenant du réseau ou détient
 *   un compte d'accès : ces cas se traitent d'abord dans leur module.
 */
import type { Executant } from '../../db/pool.js';
import type { Acteur } from '../../noyau/acteur.js';
import { exiger, nonTrouve } from '../../noyau/erreurs.js';
import { journaliser } from '../../moteurs/audit.js';
import { genererDocument } from '../../moteurs/documents.js';
import { enregistrerOperation, soumettre } from '../../moteurs/validation.js';
import { comptabiliser, type CompteResolu } from '../comptabilite/moteur.js';
import { ouvrirCompteAuxiliaire } from '../comptabilite/plan.js';

export const OPERATION_FUSION = 'FUSION_TIERS';
const nom = (t: { nom: string; prenoms: string | null; code_tiers: string }) => `${t.code_tiers} ${t.nom}${t.prenoms ? ` ${t.prenoms}` : ''}`;

async function fiche(q: Executant, id: string) {
  const t = (await q.query<{ id: string; code_tiers: string; nom: string; prenoms: string | null; nature: string; statut: string; fusionne_dans_id: string | null }>(
    'SELECT id, code_tiers, nom, prenoms, nature, statut, fusionne_dans_id FROM tiers WHERE id = $1 AND supprime_le IS NULL', [id])).rows[0];
  if (!t) throw nonTrouve('Fiche tiers');
  return t;
}

async function controler(q: Executant, absorbeId: string, conserveId: string) {
  exiger(absorbeId !== conserveId, 'MEME_FICHE', 'Choisir deux fiches distinctes');
  const a = await fiche(q, absorbeId), c = await fiche(q, conserveId);
  exiger(a.nature === c.nature, 'NATURES_DIFFERENTES', 'Une personne physique et une personne morale ne se fusionnent pas');
  exiger(!a.fusionne_dans_id && !c.fusionne_dans_id && c.statut === 'ACTIF', 'FICHE_INACTIVE', 'Fiche déjà fusionnée ou fiche conservée inactive');
  const r = (await q.query<{ contrats: number; sinistres: number; intervenant: number; utilisateur: number }>(
    `SELECT (SELECT count(*)::int FROM police p WHERE p.statut IN ('ACTIVE', 'SUSPENDUE', 'PROPOSITION') AND (p.souscripteur_id = $1 OR EXISTS (SELECT 1 FROM police_assure pa WHERE pa.police_id = p.id AND pa.tiers_id = $1))) AS contrats,
            (SELECT count(*)::int FROM sinistre WHERE victime_id = $1 AND statut NOT IN ('CLOS', 'REJETE')) AS sinistres,
            (SELECT count(*)::int FROM intervenant WHERE tiers_id = $1) AS intervenant,
            (SELECT count(*)::int FROM utilisateur WHERE tiers_id = $1) AS utilisateur`, [absorbeId])).rows[0]!;
  exiger(!r.contrats && !r.sinistres, 'DOSSIERS_EN_COURS', 'La fiche à fusionner porte un contrat ou un sinistre en cours : à traiter d\'abord dans la production ou les sinistres');
  exiger(!r.intervenant && !r.utilisateur, 'FICHE_RESEAU', 'La fiche à fusionner est un intervenant du réseau ou détient un compte d\'accès');
  return { a, c };
}

/** Soldes des auxiliaires de la fiche (écritures validées). */
async function soldesAuxiliaires(q: Executant, tiersId: string) {
  return (await q.query<{ id: string; code: string; collectif: string; solde: string }>(
    `SELECT a.id, a.code, c.numero AS collectif, COALESCE(sum(l.debit - l.credit) FILTER (WHERE e.statut = 'VALIDEE'), 0)::bigint AS solde
       FROM compte_auxiliaire a JOIN compte c ON c.id = a.collectif_id LEFT JOIN ligne_ecriture l ON l.compte_auxiliaire_id = a.id LEFT JOIN ecriture e ON e.id = l.ecriture_id
      WHERE a.tiers_id = $1 GROUP BY a.id, a.code, c.numero ORDER BY a.code`, [tiersId])).rows.map(x => ({ ...x, solde: Number(x.solde) }));
}

export async function proposerFusion(q: Executant, acteur: Acteur, d: { absorbeId: string; conserveId: string; motif: string }) {
  exiger(d.motif?.trim().length >= 5, 'MOTIF_REQUIS', 'Motif de la fusion obligatoire (pièces comparées)');
  const { a, c } = await controler(q, d.absorbeId, d.conserveId);
  const soldes = await soldesAuxiliaires(q, a.id);
  const demande = await soumettre(q, acteur, {
    typeOperation: OPERATION_FUSION, objetType: 'tiers', objetId: a.id,
    donnees: { absorbeId: a.id, conserveId: c.id, absorbe: nom(a), conserve: nom(c), motif: d.motif.trim(), soldes: soldes.filter(s => s.solde).map(s => ({ auxiliaire: s.code, collectif: s.collectif, solde: s.solde })) },
  });
  await journaliser(q, { ...acteur.trace(), action: 'CREATION', objetType: 'fusion_tiers', objetId: a.id, apres: { conserve: c.id, motif: d.motif, demande: demande.id } });
  return { demandeValidation: demande.id, soldes };
}

enregistrerOperation(OPERATION_FUSION, {
  administrative: false,
  async appliquer(q, demande, acteur) {
    const x = demande.donnees as { absorbeId: string; conserveId: string; motif: string };
    const { a, c } = await controler(q, x.absorbeId, x.conserveId);
    const soldes = (await soldesAuxiliaires(q, a.id)).filter(s => s.solde !== 0);
    const transferts: { de: string; vers: string; collectif: string; montant: number }[] = [];
    const debit: CompteResolu[] = [], credit: CompteResolu[] = [];
    for (const s of soldes) {
      const cible = await ouvrirCompteAuxiliaire(q, acteur, c.id, s.collectif);
      const collectifId = (await q.query<{ id: string }>('SELECT id FROM compte WHERE numero = $1', [s.collectif])).rows[0]!.id;
      const libelle = `Fusion ${a.code_tiers} → ${c.code_tiers}`;
      // Solde débiteur : crédité sur la fiche fusionnée, débité sur la fiche conservée (et inversement)
      const vers = { compteId: collectifId, auxiliaireId: cible.id, montant: Math.abs(s.solde), libelle };
      const de = { compteId: collectifId, auxiliaireId: s.id, montant: Math.abs(s.solde), libelle };
      if (s.solde > 0) { debit.push(vers); credit.push(de); } else { debit.push(de); credit.push(vers); }
      transferts.push({ de: s.code, vers: cible.code, collectif: s.collectif, montant: s.solde });
    }
    const pv = await genererDocument(q, acteur, {
      modeleCode: 'FUSION_TIERS', typeDocument: 'FUSION_TIERS', objet: { type: 'tiers', id: a.id },
      variables: { absorbe: nom(a), conserve: nom(c), motif: x.motif, transferts: transferts.length ? transferts.map(t => ({ ...t, montant: t.montant.toLocaleString('fr-FR').replace(/ | /g, ' ') })) : [{ de: '—', vers: '—', collectif: '—', montant: 'aucun solde' }] },
    });
    let piece: string | null = null;
    if (soldes.length) {
      const [e] = await comptabiliser(q, acteur, { codeEvt: 'EVT-28', reference: `FUS ${a.code_tiers}`, pieceDocumentId: pv.id, libelle: { absorbe: a.code_tiers, conserve: c.code_tiers }, comptes: { DEBIT: debit, CREDIT: credit } });
      piece = e!.numero;
    }
    await q.query(`UPDATE compte_auxiliaire SET statut = 'EN_SOMMEIL' WHERE tiers_id = $1`, [a.id]);
    await q.query(`UPDATE tiers SET statut = 'EN_SOMMEIL', fusionne_dans_id = $2 WHERE id = $1`, [a.id, c.id]);
    await journaliser(q, { ...acteur.trace(), action: 'VALIDATION', objetType: 'fusion_tiers', objetId: a.id, apres: { conserve: c.id, transferts, piece } });
  },
  async rejeter(q, demande, acteur) {
    await journaliser(q, { ...acteur.trace(), action: 'REJET', objetType: 'fusion_tiers', objetId: demande.objet_id });
  },
});
