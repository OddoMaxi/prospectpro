/**
 * Annuaire des partenaires (CDC § 9.11 ; SAN-RG-060 à 063 ; CA-SAN-22, 23).
 *
 * - Toutes les structures agréées : nom, type, adresse, ville, quartier, localisation, téléphone, horaires, options, et
 *   les professionnels agréés qui y exercent (spécialité, téléconsultation). Alimenté en direct par les agréments : une
 *   structure ou un professionnel suspendu en disparaît immédiatement.
 * - Uniquement des données professionnelles publiques ; aucune donnée d'assuré.
 * - Consulté dans l'espace assuré, en version publique sans connexion (QR code au verso de la carte) et par SMS.
 */
import type { Executant } from '../../db/pool.js';

export interface FiltreAnnuaire { ville?: string; quartier?: string; type?: string; specialite?: string; option?: string; recherche?: string }

export async function annuaire(q: Executant, f: FiltreAnnuaire = {}) {
  const structures = (await q.query<{ id: string; nom: string; type: string; type_libelle: string; adresse: string | null; ville: string | null; quartier: string | null; telephone: string | null;
    latitude: string | null; longitude: string | null; horaires: Record<string, string> | null; options: string[] }>(
    `SELECT p.id, t.nom, p.type, tp.libelle AS type_libelle, t.adresse, p.ville, p.quartier, t.telephone, p.latitude, p.longitude, p.horaires,
            COALESCE((SELECT array_agg(o.option ORDER BY o.option) FROM prestataire_option o WHERE o.prestataire_id = p.id AND o.actif), '{}') AS options
       FROM prestataire p JOIN tiers t ON t.id = p.tiers_id JOIN type_prestataire tp ON tp.code = p.type
      WHERE p.statut = 'AGREE' AND p.supprime_le IS NULL
        AND ($1::text IS NULL OR lower(p.ville) = lower($1)) AND ($2::text IS NULL OR lower(p.quartier) = lower($2)) AND ($3::text IS NULL OR p.type = $3)
        AND ($4::text IS NULL OR EXISTS (SELECT 1 FROM prestataire_option o WHERE o.prestataire_id = p.id AND o.option = $4 AND o.actif))
        AND ($5::text IS NULL OR t.nom ILIKE '%' || $5 || '%' OR p.quartier ILIKE '%' || $5 || '%' OR p.ville ILIKE '%' || $5 || '%')
      ORDER BY p.ville NULLS LAST, t.nom LIMIT 300`,
    [f.ville?.trim() || null, f.quartier?.trim() || null, f.type || null, f.option || null, f.recherche?.trim() || null])).rows;
  if (!structures.length) return [];
  const pros = (await q.query<{ prestataire_id: string; nom: string; profession: string; specialite: string | null; teleconsultation: boolean }>(
    `SELECT e.prestataire_id, trim(COALESCE(t.prenoms, '') || ' ' || t.nom) AS nom, ps.profession, ps.specialite, ps.teleconsultation
       FROM exercice_professionnel e JOIN professionnel_sante ps ON ps.id = e.professionnel_id JOIN tiers t ON t.id = ps.tiers_id
      WHERE e.prestataire_id = ANY($1) AND e.actif AND ps.statut = 'ACTIF' AND ps.agree_le IS NOT NULL ORDER BY t.nom`, [structures.map(s => s.id)])).rows;
  const r = structures.map(s => {
    const liste = pros.filter(p => p.prestataire_id === s.id).map(p => ({ nom: p.nom, profession: p.profession, specialite: p.specialite,
      teleconsultation: p.teleconsultation && s.options.includes('TELECONSULTATION') }));
    return { id: s.id, nom: s.nom, type: s.type, typeLibelle: s.type_libelle, adresse: s.adresse, ville: s.ville, quartier: s.quartier, telephone: s.telephone,
      latitude: s.latitude === null ? null : Number(s.latitude), longitude: s.longitude === null ? null : Number(s.longitude), horaires: s.horaires, options: s.options, professionnels: liste };
  });
  return f.specialite ? r.filter(s => s.professionnels.some(p => (p.specialite ?? '').toLowerCase().includes(f.specialite!.toLowerCase()))) : r;
}

/** SAN-RG-062 : réponse SMS (courte) à la demande « ANNUAIRE <commune> ». */
export async function annuaireParSms(q: Executant, commune: string) {
  const l = (await annuaire(q, { ville: commune })).length ? await annuaire(q, { ville: commune }) : await annuaire(q, { recherche: commune });
  if (!l.length) return `Aucune structure partenaire trouvée pour « ${commune} ».`;
  return l.slice(0, 5).map(s => `${s.nom} (${s.typeLibelle}${s.quartier ? `, ${s.quartier}` : ''})${s.telephone ? ` ${s.telephone}` : ''}`).join(' ; ')
    + (l.length > 5 ? ` ; et ${l.length - 5} autre(s) dans l'annuaire en ligne.` : '');
}
