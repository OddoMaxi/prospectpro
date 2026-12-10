/**
 * Niveau de vigilance (CDC § 12 ; CONF-RG-001, 002 ; DD 11.1 dossier_vigilance).
 *
 * Évalué à l'acceptation du récapitulatif, sur le produit, la prime, le mode de paiement et le profil du tiers :
 * - SIMPLIFIÉE : micro-assurance (prime annuelle jusqu'au seuil CONF_VIGILANCE_SIMPLIFIEE_PRIME), pièce d'identité
 *   et téléphone vérifié ;
 * - RENFORCÉE : prime au-delà de CONF_VIGILANCE_SEUIL_PRIME, personne politiquement exposée (fiche ou déclaration du
 *   client), ou correspondance avec une liste de sanctions ; le dossier est à valider par le responsable conformité
 *   et l'émission attend sa validation ;
 * - STANDARD sinon.
 * Les déclarations du client (PPE, origine des fonds) sont validées par le code d'acceptation (CONF-RG-002) : la preuve
 * d'acceptation est rattachée au dossier de vigilance.
 */
import type { Executant } from '../../db/pool.js';
import type { Acteur } from '../../noyau/acteur.js';
import { ErreurMetier, exiger, nonTrouve } from '../../noyau/erreurs.js';
import { journaliser } from '../../moteurs/audit.js';
import { entier } from '../../moteurs/parametres.js';
import { leverAlerte } from './alertes.js';

export type Niveau = 'SIMPLIFIEE' | 'STANDARD' | 'RENFORCEE';

export async function evaluerVigilance(q: Executant, acteur: Acteur, dossierId: string) {
  const d = (await q.query<{ souscripteur_id: string; prime_totale: string; canal: string; acceptation_preuve_id: string | null; donnees: { declarationsConformite?: { pep?: boolean; origineFonds?: string } };
    pep: boolean | null; telephone_verifie: boolean; numero_piece: string | null; numero_dossier: string; produit: string; nom: string }>(
    `SELECT d.souscripteur_id, d.prime_totale, d.canal::text AS canal, d.acceptation_preuve_id, d.donnees, t.pep, t.telephone_verifie, t.numero_piece, d.numero_dossier,
            p.libelle AS produit, trim(t.nom || ' ' || COALESCE(t.prenoms, '')) AS nom
       FROM dossier_souscription d JOIN tiers t ON t.id = d.souscripteur_id JOIN produit p ON p.id = d.produit_id WHERE d.id = $1`, [dossierId])).rows[0];
  if (!d) throw nonTrouve('Dossier de souscription');
  const prime = Number(d.prime_totale ?? 0);
  const declarations = d.donnees.declarationsConformite ?? {};
  const pep = !!d.pep || !!declarations.pep;
  const criblage = (await q.query(`SELECT 1 FROM criblage WHERE tiers_id = $1 AND statut <> 'FAUX_POSITIF' AND supprime_le IS NULL`, [d.souscripteur_id])).rowCount! > 0;
  const seuil = await entier(q, 'CONF_VIGILANCE_SEUIL_PRIME');
  const micro = await entier(q, 'CONF_VIGILANCE_SIMPLIFIEE_PRIME');
  const motifs: string[] = [];
  if (prime > seuil) motifs.push(`Prime de ${prime.toLocaleString('fr-FR')} GNF au-delà du seuil`);
  if (pep) motifs.push('Personne politiquement exposée');
  if (criblage) motifs.push('Correspondance avec une liste de sanctions');
  let niveau: Niveau;
  if (motifs.length) niveau = 'RENFORCEE';
  else if (prime <= micro && d.telephone_verifie && d.numero_piece) { niveau = 'SIMPLIFIEE'; motifs.push('Micro-assurance : pièce d\'identité et téléphone vérifié'); }
  else { niveau = 'STANDARD'; motifs.push('Vigilance standard'); }
  const criteres = { prime, seuil, micro, pep, criblage, canal: d.canal, paiement: d.canal === 'EN_LIGNE' ? 'Monnaie électronique' : 'Compte de production de l\'agent', produit: d.produit };
  // Le client déclare lui-même être PPE : la fiche est mise à jour (CONF-RG-002)
  if (declarations.pep && !d.pep) await q.query('UPDATE tiers SET pep = true WHERE id = $1', [d.souscripteur_id]);
  const statut = niveau === 'RENFORCEE' ? 'A_VALIDER' : 'VALIDE';
  const r = await q.query<{ id: string }>(
    `INSERT INTO dossier_vigilance (tiers_id, dossier_souscription_id, niveau, motif, origine_fonds, declaration_preuve_id, statut, criteres)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8)
     ON CONFLICT (dossier_souscription_id) WHERE supprime_le IS NULL
     DO UPDATE SET niveau = EXCLUDED.niveau, motif = EXCLUDED.motif, origine_fonds = EXCLUDED.origine_fonds, declaration_preuve_id = EXCLUDED.declaration_preuve_id,
                   statut = CASE WHEN dossier_vigilance.statut = 'VALIDE' AND EXCLUDED.niveau = dossier_vigilance.niveau THEN 'VALIDE' ELSE EXCLUDED.statut END,
                   criteres = EXCLUDED.criteres, valide_par = NULL, valide_le = NULL
     RETURNING id`,
    [d.souscripteur_id, dossierId, niveau, motifs.join(' ; ').slice(0, 200), declarations.origineFonds ?? null, d.acceptation_preuve_id, statut, JSON.stringify(criteres)]);
  const id = r.rows[0]!.id;
  await journaliser(q, { ...acteur.trace(), action: 'CREATION', objetType: 'dossier_vigilance', objetId: id, apres: { niveau, motifs, statut } });
  if (niveau === 'RENFORCEE') {
    await leverAlerte(q, acteur, {
      type: 'VIGILANCE_RENFORCEE', objet: { type: 'dossier_vigilance', id }, gravite: criblage ? 'FORTE' : 'MOYENNE',
      description: `Dossier ${d.numero_dossier} (${d.nom}) : vigilance renforcée à valider – ${motifs.join(' ; ')}`, donnees: criteres,
    });
  }
  return { id, niveau, statut, motifs };
}

/** Émission : un dossier de vigilance renforcée doit avoir été validé par le responsable conformité. */
export async function exigerVigilanceValidee(q: Executant, dossierId: string) {
  const v = (await q.query<{ niveau: Niveau; statut: string }>('SELECT niveau, statut FROM dossier_vigilance WHERE dossier_souscription_id = $1 AND supprime_le IS NULL', [dossierId])).rows[0];
  if (!v || v.statut === 'VALIDE') return;
  if (v.statut === 'REFUSE') throw new ErreurMetier('VIGILANCE_REFUSEE', 'Souscription refusée par la Conformité au titre de la vigilance', 422);
  throw new ErreurMetier('VIGILANCE_A_VALIDER', 'Vigilance renforcée : l\'émission attend la validation du responsable conformité (CONF-RG-001)', 422);
}

/** Décision du responsable conformité sur un dossier de vigilance renforcée. */
export async function deciderVigilance(q: Executant, acteur: Acteur, id: string, d: { decision: 'VALIDE' | 'REFUSE'; motif?: string }) {
  exiger(['VALIDE', 'REFUSE'].includes(d.decision), 'DECISION_INVALIDE', 'Décision : validé ou refusé');
  if (d.decision === 'REFUSE') exiger(d.motif?.trim(), 'MOTIF_REQUIS', 'Un refus est motivé');
  const v = (await q.query<{ statut: string }>('SELECT statut FROM dossier_vigilance WHERE id = $1 AND supprime_le IS NULL FOR UPDATE', [id])).rows[0];
  if (!v) throw nonTrouve('Dossier de vigilance');
  exiger(v.statut === 'A_VALIDER', 'DEJA_DECIDE', 'Dossier de vigilance déjà examiné', 409);
  await q.query('UPDATE dossier_vigilance SET statut = $2, valide_par = $3, valide_le = now(), decision_motif = $4 WHERE id = $1', [id, d.decision, acteur.utilisateurId, d.motif?.trim() || null]);
  await q.query(`UPDATE alerte_conformite SET statut = 'CLOSE', decision = $2, traite_par = $3 WHERE type = 'VIGILANCE_RENFORCEE' AND objet_id = $1 AND statut <> 'CLOSE'`,
    [id, d.decision === 'VALIDE' ? `Vigilance renforcée validée${d.motif?.trim() ? ` : ${d.motif.trim()}` : ''}` : `Souscription refusée : ${d.motif!.trim()}`, acteur.utilisateurId]);
  await journaliser(q, { ...acteur.trace(), action: 'VALIDATION', objetType: 'dossier_vigilance', objetId: id, apres: d });
}

export async function listerVigilance(q: Executant, f: { statut?: string; niveau?: string } = {}) {
  return (await q.query(
    `SELECT v.id, v.niveau, v.statut, v.motif, v.origine_fonds, v.criteres, v.decision_motif, v.cree_le, v.valide_le, u.identifiant AS valide_par,
            t.id AS tiers_id, t.code_tiers, trim(t.nom || ' ' || COALESCE(t.prenoms, '')) AS tiers, t.pep, d.numero_dossier, d.statut::text AS statut_dossier, d.prime_totale
       FROM dossier_vigilance v JOIN tiers t ON t.id = v.tiers_id LEFT JOIN dossier_souscription d ON d.id = v.dossier_souscription_id LEFT JOIN utilisateur u ON u.id = v.valide_par
      WHERE v.supprime_le IS NULL AND ($1::text IS NULL OR v.statut = $1) AND ($2::text IS NULL OR v.niveau = $2)
      ORDER BY (v.statut <> 'A_VALIDER'), v.cree_le DESC LIMIT 300`, [f.statut ?? null, f.niveau ?? null])).rows;
}
