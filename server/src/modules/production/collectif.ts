/**
 * Contrats collectifs : souscription et émission (CDC § 8.6 ; PROD-RG-030, 031, 035, 036, 080 ; ARC-RG-001 ;
 * CA-PROD-08, 20).
 *
 * - Souscripteur personne morale (entreprise, association, groupement) et représentants habilités (gestion de
 *   l'effectif, déclaration des sinistres).
 * - Conditions particulières : collèges (formule du produit collectif, tarif annuel par adulte et par enfant), adhésion
 *   obligatoire ou facultative, nature du lien (art. 219), clause bénéficiaire collective, désignation déléguée.
 * - Liste initiale saisie ou importée : adhérents et ayants droit, nature du lien exigée, âges, foyers.
 * - Appel de prime : total par collège, accessoires et taxes du produit ; payé par virement. Un paiement partiel reste
 *   en encaissements en attente (EVT-23) et n'ouvre aucun droit (CA-PROD-08).
 * - Au paiement intégral : police de type 2 numérotée, période, quittance soldée, écritures EVT-19, commissions, cartes.
 */
import type { Executant } from '../../db/pool.js';
import type { Acteur } from '../../noyau/acteur.js';
import { ErreurMetier, exiger, nonTrouve } from '../../noyau/erreurs.js';
import { age, ajouterAnnees, ajouterJours, aujourdhui, dateValide } from '../../noyau/dates.js';
import { journaliser } from '../../moteurs/audit.js';
import { attribuer, prochaineValeur } from '../../moteurs/numerotation.js';
import { notifier } from '../../moteurs/notifications.js';
import { entier } from '../../moteurs/parametres.js';
import { publier } from '../../moteurs/evenements.js';
import { genererDocument } from '../../moteurs/documents.js';
import { exigerFicheComplete } from '../referentiels/societe.js';
import { attribuerRole } from '../referentiels/roles.js';
import { declarerMembre } from '../referentiels/foyer.js';
import { creerTiers } from '../referentiels/tiers.js';
import { comptabiliser } from '../comptabilite/moteur.js';
import { taxesSur } from '../catalogue/service.js';
import { tresorerieDe, type Moyen } from '../finances/tresorerie.js';
import { creerCartes } from '../sante/cartes.js';
import { calculerCommissions } from './emission.js';
import { envoyerNotice } from './effectif.js';
import { reglerRegularisation } from './regularisation.js';
import { compteCommissions as compteCommissionsDe } from './avenants.js';

const gnf = (n: number) => `${n.toLocaleString('fr-FR').replace(/ /g, ' ')} GNF`;
const fr = (d: string) => d.slice(0, 10).split('-').reverse().join('/');

export interface College { code: string; libelle: string; formuleId: string; tarifAdulte: number; tarifEnfant: number }
export interface Representant { tiersId: string; fonction: string; gereEffectif: boolean; declarant: boolean }

interface PoliceCollective {
  id: string; numero: string; statut: string; souscripteur_id: string; souscripteur: string; telephone: string | null; produit_id: string; formule_id: string; bureau_emetteur_id: string;
  nature_lien_collectif: string; date_effet_proposee: string | null; titulaire_propose_id: string | null; contrat_collectif: boolean;
}
async function lirePolice(q: Executant, id: string, verrou = false): Promise<PoliceCollective> {
  const p = (await q.query<PoliceCollective>(
    `SELECT p.id, p.numero, p.statut, p.souscripteur_id, t.nom AS souscripteur, t.telephone, p.produit_id, p.formule_id, p.bureau_emetteur_id, p.nature_lien_collectif,
            p.date_effet_proposee::text, p.titulaire_propose_id, p.contrat_collectif
       FROM police p JOIN tiers t ON t.id = p.souscripteur_id WHERE p.id = $1${verrou ? ' FOR UPDATE OF p' : ''}`, [id])).rows[0];
  if (!p || !p.contrat_collectif) throw nonTrouve('Contrat collectif');
  return p;
}
const enProposition = (p: PoliceCollective) => exiger(p.statut === 'PROPOSITION', 'CONTRAT_EMIS', 'Contrat déjà émis : passez par les mouvements d\'effectif');

// ---------------------------------------------------------------- conditions particulières (PROD-RG-030, 036, 080)

/**
 * Proposition de contrat collectif : souscripteur personne morale, produit collectif, collèges et tarifs, représentants
 * habilités. Numéro provisoire jusqu'à l'émission (le numéro de police de type 2 n'est attribué qu'au paiement).
 */
export async function proposerContratCollectif(q: Executant, acteur: Acteur, d: {
  souscripteurId: string; produitId: string; bureauId: string; titulaireId: string; dateEffet: string; natureLien: string; adhesionObligatoire: boolean;
  designationDeleguee?: boolean; clauseBeneficiaire?: string; colleges: College[]; representants: Representant[];
}) {
  const s = (await q.query<{ nature: string }>('SELECT nature FROM tiers WHERE id = $1 AND supprime_le IS NULL', [d.souscripteurId])).rows[0];
  exiger(s, 'SOUSCRIPTEUR_INCONNU', 'Souscripteur introuvable');
  exiger(s.nature === 'MORALE', 'PERSONNE_MORALE_REQUISE', 'Un contrat collectif est souscrit par une personne morale (entreprise, association, groupement)');
  const pr = (await q.query<{ type_contrat: string; date_fin_commercialisation: string | null }>('SELECT type_contrat, date_fin_commercialisation::text FROM produit WHERE id = $1', [d.produitId])).rows[0];
  exiger(pr?.type_contrat === 'COLLECTIF', 'PRODUIT_NON_COLLECTIF', 'Choisissez un produit de type collectif');
  exiger(!pr!.date_fin_commercialisation || pr!.date_fin_commercialisation > d.dateEffet, 'PRODUIT_FERME', 'Produit retiré de la commercialisation');
  exiger(dateValide(d.dateEffet) && d.dateEffet >= aujourdhui(), 'DATE_EFFET_INVALIDE', 'Date d\'effet à venir');
  exiger(d.natureLien?.trim(), 'NATURE_LIEN_REQUISE', 'Nature du lien entre les adhérents et le souscripteur obligatoire (art. 219)');
  exiger(d.colleges.length > 0, 'COLLEGE_REQUIS', 'Au moins un collège');
  exiger(new Set(d.colleges.map(c => c.code)).size === d.colleges.length, 'COLLEGE_DOUBLE', 'Codes de collège en double');
  for (const c of d.colleges) {
    const f = await q.query('SELECT 1 FROM formule WHERE id = $1 AND produit_id = $2 AND supprime_le IS NULL', [c.formuleId, d.produitId]);
    exiger(f.rowCount, 'FORMULE_INVALIDE', `Formule du collège ${c.code} hors du produit`);
    exiger(Number.isInteger(c.tarifAdulte) && c.tarifAdulte > 0 && Number.isInteger(c.tarifEnfant) && c.tarifEnfant >= 0, 'TARIF_INVALIDE', `Tarifs du collège ${c.code}`);
  }
  exiger(d.representants.some(r => r.gereEffectif), 'REPRESENTANT_REQUIS', 'Au moins un représentant habilité à gérer l\'effectif');
  const t = await q.query('SELECT 1 FROM intervenant WHERE id = $1 AND statut = \'ACTIF\'', [d.titulaireId]);
  exiger(t.rowCount, 'INTERVENANT_INACTIF', 'Intervenant titulaire inactif');
  const id = crypto.randomUUID();
  const annee = aujourdhui().slice(0, 4);
  const { valeur } = await prochaineValeur(q, 'POLICE_PROPOSITION', annee, 9_999_999);
  const numero = `PROP${annee}${String(valeur).padStart(7, '0')}`;
  await q.query(
    `INSERT INTO police (id, numero, type_souscripteur, souscripteur_id, produit_id, formule_id, bureau_emetteur_id, bureau_gestion_id, annee_premiere_emission, canal, date_premiere_effet,
       statut, ne_pas_renouveler, mode_emission, contrat_collectif, nature_lien_collectif, adhesion_obligatoire, designation_deleguee, clause_collective, date_effet_proposee, titulaire_propose_id)
     VALUES ($1,$2,'2',$3,$4,$5,$6,$6,$7,'COLLECTIF',$8,'PROPOSITION',false,'APPEL_PRIME',true,$9,$10,$11,$12,$8,$13)`,
    [id, numero, d.souscripteurId, d.produitId, d.colleges[0]!.formuleId, d.bureauId, Number(d.dateEffet.slice(0, 4)), d.dateEffet, d.natureLien.trim(), d.adhesionObligatoire,
      !!d.designationDeleguee, d.clauseBeneficiaire?.trim() || 'Le ou les conjoints de l\'adhérent par parts égales, à défaut ses enfants nés ou à naître par parts égales, à défaut ses héritiers', d.titulaireId]);
  for (const c of d.colleges) {
    await q.query('INSERT INTO college (police_id, code, libelle, formule_id, tarif_adulte, tarif_enfant) VALUES ($1,$2,$3,$4,$5,$6)', [id, c.code.toUpperCase(), c.libelle, c.formuleId, c.tarifAdulte, c.tarifEnfant]);
  }
  for (const r of d.representants) {
    exiger(r.gereEffectif || r.declarant, 'ROLE_REQUIS', 'Un représentant gère l\'effectif ou déclare les sinistres');
    await q.query('INSERT INTO representant_collectif (police_id, tiers_id, fonction, gere_effectif, declarant, date_debut) VALUES ($1,$2,$3,$4,$5,$6)',
      [id, r.tiersId, r.fonction.trim(), r.gereEffectif, r.declarant, d.dateEffet]);
  }
  await journaliser(q, { ...acteur.trace(), action: 'CREATION', objetType: 'police', objetId: id, apres: { numero, collectif: true, colleges: d.colleges.map(c => c.code), representants: d.representants.length } });
  return { policeId: id, numero };
}

// ---------------------------------------------------------------- liste des adhérents (PROD-RG-080 ; REF-RG-007 à 009)

export interface Adherent { tiersId: string; college: string; natureLien: string; ayantsDroit?: { tiersId: string; qualite: 'CONJOINT' | 'ENFANT' }[] }

/** Adhérent et ses ayants droit ; la nature du lien doit être celle du contrat (CA-PROD-20). */
export async function ajouterAdherent(q: Executant, acteur: Acteur, policeId: string, a: Adherent, dateEntree?: string) {
  const p = await lirePolice(q, policeId, true);
  // Contrat émis : les entrées passent par les mouvements d'effectif, avec leur date d'effet
  if (dateEntree === undefined) enProposition(p);
  const date = dateEntree ?? p.date_effet_proposee!;
  exiger(a.natureLien?.trim().toLowerCase() === p.nature_lien_collectif.toLowerCase(), 'LIEN_DIFFERENT',
    `Adhésion refusée : le contrat couvre les « ${p.nature_lien_collectif} » (lien de même nature, art. 219)`);
  const college = (await q.query<{ id: string; formule_id: string }>('SELECT id, formule_id FROM college WHERE police_id = $1 AND code = $2 AND supprime_le IS NULL', [policeId, a.college.toUpperCase()])).rows[0];
  exiger(college, 'COLLEGE_INCONNU', `Collège ${a.college} inconnu`);
  const pr = (await q.query<{ age_min: number; age_max: number }>('SELECT age_min, age_max FROM produit WHERE id = $1', [p.produit_id])).rows[0]!;
  const personnes = [a.tiersId, ...(a.ayantsDroit ?? []).map(x => x.tiersId)];
  const naissances = new Map((await q.query<{ id: string; date_naissance: string | null; nature: string }>('SELECT id, date_naissance::text, nature FROM tiers WHERE id = ANY($1)', [personnes])).rows.map(r => [r.id, r]));
  const t = naissances.get(a.tiersId);
  exiger(t?.nature === 'PHYSIQUE' && t.date_naissance, 'ADHERENT_INVALIDE', 'L\'adhérent est une personne physique avec sa date de naissance');
  const ageAdherent = age(t!.date_naissance!, date);
  exiger(ageAdherent >= pr.age_min && ageAdherent <= pr.age_max, 'AGE_HORS_LIMITES', `Adhérent de ${ageAdherent} ans hors des âges du produit (${pr.age_min} à ${pr.age_max})`);
  const deja = await q.query(`SELECT 1 FROM adhesion WHERE police_id = $1 AND tiers_id = $2 AND date_sortie IS NULL AND supprime_le IS NULL`, [policeId, a.tiersId]);
  exiger(!deja.rowCount, 'DEJA_ADHERENT', 'Déjà adhérent de ce contrat', 409);
  const numeroAdherent = await attribuer(q, acteur, { type: 'ADHERENT', numeroPolice: policeId.slice(0, 15) });
  const ad = await q.query<{ id: string }>('INSERT INTO adhesion (numero_adherent, police_id, tiers_id, college_id, date_entree, nature_lien) VALUES ($1,$2,$3,$4,$5,$6) RETURNING id',
    [numeroAdherent, policeId, a.tiersId, college.id, date, a.natureLien.trim()]);
  await q.query(`INSERT INTO police_assure (police_id, tiers_id, qualite, adhesion_id, rang_carte, date_entree) VALUES ($1,$2,'ADHERENT',$3,'00',$4)`, [policeId, a.tiersId, ad.rows[0]!.id, date]);
  for (const [i, m] of (a.ayantsDroit ?? []).entries()) {
    exiger(naissances.get(m.tiersId)?.date_naissance, 'AYANT_DROIT_INVALIDE', 'Date de naissance de l\'ayant droit obligatoire');
    const lien = await q.query(`SELECT 1 FROM lien_foyer WHERE assure_principal_id = $1 AND membre_id = $2 AND date_fin IS NULL AND supprime_le IS NULL`, [a.tiersId, m.tiersId]);
    if (!lien.rowCount) await declarerMembre(q, acteur, { assurePrincipalId: a.tiersId, membreId: m.tiersId, lien: m.qualite, dateDebut: date });
    await q.query(`INSERT INTO police_assure (police_id, tiers_id, qualite, adhesion_id, rang_carte, date_entree) VALUES ($1,$2,$3,$4,$5,$6)`,
      [policeId, m.tiersId, m.qualite, ad.rows[0]!.id, String(i + 1).padStart(2, '0'), date]);
  }
  await journaliser(q, { ...acteur.trace(), action: 'CREATION', objetType: 'adhesion', objetId: ad.rows[0]!.id, apres: { numeroAdherent, college: a.college, ayantsDroit: a.ayantsDroit?.length ?? 0 } });
  return { adhesionId: ad.rows[0]!.id, numeroAdherent };
}

/**
 * Import du fichier modèle, une ligne par personne : nom;prénoms;date de naissance (AAAA-MM-JJ);téléphone;collège;
 * nature du lien;qualité (ADHERENT, CONJOINT, ENFANT);ligne de l'adhérent pour un ayant droit. Erreurs rapportées par ligne.
 */
export async function importerListe(q: Executant, acteur: Acteur, policeId: string, contenu: string) {
  enProposition(await lirePolice(q, policeId));
  const lignes = contenu.split(/\r?\n/).map(l => l.trim()).filter(Boolean);
  if (/^nom;/i.test(lignes[0] ?? '')) lignes.shift();
  const erreurs: { ligne: number; message: string }[] = [];
  const tiersDeLigne = new Map<number, string>();
  const adherents = new Map<number, Adherent>();
  for (const [i, l] of lignes.entries()) {
    const [nom, prenoms, naissance, telephone, college, lien, qualite = 'ADHERENT', ref] = l.split(';').map(x => x.trim());
    const n = i + 1;
    try {
      exiger(nom && naissance && dateValide(naissance), 'LIGNE_INVALIDE', 'Nom et date de naissance (AAAA-MM-JJ) obligatoires');
      const tiersId = await q.query('SAVEPOINT ligne').then(() => creerTiers(q, acteur, { nature: 'PHYSIQUE', nom: nom!.toUpperCase(), prenoms: prenoms || undefined, date_naissance: naissance, telephone: telephone || undefined }));
      await q.query('RELEASE SAVEPOINT ligne');
      tiersDeLigne.set(n, tiersId);
      if (qualite.toUpperCase() === 'ADHERENT') adherents.set(n, { tiersId, college: college ?? '', natureLien: lien ?? '', ayantsDroit: [] });
      else {
        const parent = adherents.get(Number(ref));
        exiger(parent, 'ADHERENT_INCONNU', `Ayant droit rattaché à la ligne ${ref} qui n'est pas un adhérent`);
        exiger(['CONJOINT', 'ENFANT'].includes(qualite.toUpperCase()), 'QUALITE_INVALIDE', 'Qualité ADHERENT, CONJOINT ou ENFANT');
        parent!.ayantsDroit!.push({ tiersId, qualite: qualite.toUpperCase() as 'CONJOINT' | 'ENFANT' });
      }
    } catch (e) {
      await q.query('ROLLBACK TO SAVEPOINT ligne').catch(() => undefined);
      erreurs.push({ ligne: n, message: (e as Error).message });
    }
  }
  let importes = 0;
  for (const [n, a] of adherents) {
    try {
      await q.query('SAVEPOINT adherent');
      await ajouterAdherent(q, acteur, policeId, a);
      await q.query('RELEASE SAVEPOINT adherent');
      importes += 1 + (a.ayantsDroit?.length ?? 0);
    } catch (e) {
      await q.query('ROLLBACK TO SAVEPOINT adherent');
      erreurs.push({ ligne: n, message: (e as Error).message });
    }
  }
  return { importes, erreurs };
}

// ---------------------------------------------------------------- appel de prime (PROD-RG-031)

/** Montant de l'effectif à une date : tarif annuel par adulte (adhérent, conjoint) et par enfant, par collège. */
async function decompte(q: Executant, policeId: string) {
  const r = (await q.query<{ code: string; libelle: string; adultes: number; enfants: number; tarif_adulte: string; tarif_enfant: string }>(
    `SELECT co.code, co.libelle, co.tarif_adulte, co.tarif_enfant,
            count(*) FILTER (WHERE pa.qualite IN ('ADHERENT', 'CONJOINT'))::int AS adultes, count(*) FILTER (WHERE pa.qualite = 'ENFANT')::int AS enfants
       FROM college co LEFT JOIN adhesion ad ON ad.college_id = co.id AND ad.date_sortie IS NULL AND ad.supprime_le IS NULL
       LEFT JOIN police_assure pa ON pa.adhesion_id = ad.id AND pa.date_sortie IS NULL
      WHERE co.police_id = $1 AND co.supprime_le IS NULL GROUP BY co.id ORDER BY co.code`, [policeId])).rows;
  return r.map(c => ({ code: c.code, libelle: c.libelle, adultes: c.adultes, enfants: c.enfants, montant: c.adultes * Number(c.tarif_adulte) + c.enfants * Number(c.tarif_enfant) }));
}

interface DetailAppel { primeNette: number; accessoires: number; taxes: { code?: string; libelle: string; montant: number; compteId: string; codeTaxeId: string }[]; total: number }

/** Appel de prime sur l'effectif à jour : total par collège, accessoires et taxes du produit ; document, SMS, événement. */
async function creerAppel(q: Executant, acteur: Acteur, p: PoliceCollective, d: { type: 'EMISSION' | 'RENOUVELLEMENT'; dateEffet: string; echeance: string; reference: string }) {
  const colleges = await decompte(q, p.id);
  const primeNette = colleges.reduce((s, c) => s + c.montant, 0);
  exiger(primeNette > 0, 'EFFECTIF_VIDE', 'Aucun adhérent : importez ou saisissez la liste initiale');
  const accessoires = Number((await q.query<{ accessoires: string }>('SELECT accessoires FROM formule WHERE id = $1', [p.formule_id])).rows[0]!.accessoires);
  const taxes = await taxesSur(q, p.produit_id, primeNette, accessoires, d.dateEffet);
  const total = primeNette + accessoires + taxes.reduce((s, t) => s + t.montant, 0);
  const id = crypto.randomUUID();
  const numero = await attribuer(q, acteur, { type: 'APPEL_PRIME', annee: Number(aujourdhui().slice(0, 4)) }, { type: 'appel_prime', id });
  const detail: DetailAppel = { primeNette, accessoires, taxes: taxes.map(t => ({ code: t.code, libelle: t.libelle, montant: t.montant, compteId: t.compteId, codeTaxeId: t.codeTaxeId })), total };
  const doc = await genererDocument(q, acteur, { modeleCode: 'APPEL_PRIME', typeDocument: 'APPEL_PRIME', objet: { type: 'police', id: p.id }, variables: {
    numero, souscripteur: p.souscripteur, proposition: d.reference, date_effet: fr(d.dateEffet), echeance: fr(d.echeance),
    colleges: colleges.map(c => ({ libelle: `${c.code} – ${c.libelle}`, adultes: String(c.adultes), enfants: String(c.enfants), montant: gnf(c.montant) })),
    prime_nette: gnf(primeNette), accessoires: gnf(accessoires), taxes: gnf(total - primeNette - accessoires), total: gnf(total),
  } });
  await q.query(`INSERT INTO appel_prime (id, numero, police_id, type, montant, detail_colleges, echeance, montant_recu, statut, document_id, detail) VALUES ($1,$2,$3,$4,$5,$6,$7,0,'EMIS',$8,$9)`,
    [id, numero, p.id, d.type, total, JSON.stringify(colleges), d.echeance, doc.id, JSON.stringify(detail)]);
  if (p.telephone) await notifier(q, { tiersId: p.souscripteur_id, code: 'APPEL_PRIME_EMIS', canal: 'SMS', adresse: p.telephone, objet: { type: 'appel_prime', id },
    variables: { numero, montant: gnf(total), echeance: fr(d.echeance) } }).catch(() => undefined);
  await publier(q, acteur, { type: 'APPEL_PRIME_EMIS', objet: { type: 'appel_prime', id }, charge: { police: p.id, montant: total, type: d.type }, cleIdempotence: `appel:${id}:emis` });
  await journaliser(q, { ...acteur.trace(), action: 'CREATION', objetType: 'appel_prime', objetId: id, apres: { numero, type: d.type, montant: total, colleges } });
  return { appelId: id, numero, montant: total, colleges, documentId: doc.id };
}

/** Appel de prime de la liste initiale ; un nouvel appel annule le précédent tant qu'aucun virement n'est reçu. */
export async function emettreAppelPrime(q: Executant, acteur: Acteur, policeId: string) {
  const p = await lirePolice(q, policeId, true);
  enProposition(p);
  await exigerFicheComplete(q);
  const encours = (await q.query<{ id: string; montant_recu: string }>(`SELECT id, montant_recu FROM appel_prime WHERE police_id = $1 AND statut IN ('EMIS', 'PARTIELLEMENT_PAYE') FOR UPDATE`, [policeId])).rows;
  exiger(encours.every(a => Number(a.montant_recu) === 0), 'PAIEMENT_RECU', 'Un paiement a déjà été reçu sur l\'appel en cours : il ne peut plus être remplacé');
  for (const a of encours) await q.query(`UPDATE appel_prime SET statut = 'ANNULE' WHERE id = $1`, [a.id]);
  const echeance = p.date_effet_proposee! > aujourdhui() ? p.date_effet_proposee! : aujourdhui();
  return creerAppel(q, acteur, p, { type: 'EMISSION', dateEffet: p.date_effet_proposee!, echeance, reference: p.numero });
}

/**
 * PROD-RG-039 : appel de renouvellement sur l'effectif à jour, émis à J-45 (paramètre) ; payable avant l'échéance (ce qui
 * ouvre la prime de renouvellement anticipé de l'intermédiaire). Sans paiement, la police devient échue à l'échéance.
 */
export async function emettreAppelRenouvellement(q: Executant, acteur: Acteur, policeId: string) {
  const p = await lirePolice(q, policeId, true);
  exiger(['ACTIVE', 'ECHUE'].includes(p.statut), 'STATUT_INVALIDE', 'Contrat non renouvelable');
  const fin = (await q.query<{ f: string }>('SELECT max(date_fin)::text AS f FROM police_periode WHERE police_id = $1', [policeId])).rows[0]!.f;
  const deja = await q.query(`SELECT 1 FROM appel_prime WHERE police_id = $1 AND type = 'RENOUVELLEMENT' AND statut <> 'ANNULE' AND echeance > $2`, [policeId, fin]);
  exiger(!deja.rowCount, 'APPEL_EXISTANT', 'Appel de renouvellement déjà émis pour cette échéance', 409);
  const debut = ajouterJours(fin, 1);
  return creerAppel(q, acteur, p, { type: 'RENOUVELLEMENT', dateEffet: debut, echeance: debut, reference: p.numero });
}

/** Traitement planifié : appels de renouvellement des contrats collectifs arrivant à échéance dans 45 jours (paramètre). */
export async function appelsRenouvellement(q: Executant, acteur: Acteur) {
  const jours = await entier(q, 'PROD_APPEL_RENOUVELLEMENT_COLLECTIF_JOURS');
  const l = (await q.query<{ id: string }>(
    `SELECT p.id FROM police p WHERE p.contrat_collectif AND p.statut = 'ACTIVE' AND NOT p.ne_pas_renouveler
        AND (SELECT max(pp.date_fin) FROM police_periode pp WHERE pp.police_id = p.id) <= current_date + $1::int
        AND NOT EXISTS (SELECT 1 FROM appel_prime a WHERE a.police_id = p.id AND a.type = 'RENOUVELLEMENT' AND a.statut <> 'ANNULE'
                         AND a.echeance > (SELECT max(pp.date_fin) FROM police_periode pp WHERE pp.police_id = p.id))`, [jours])).rows;
  for (const x of l) await emettreAppelRenouvellement(q, acteur, x.id);
  return { appels: l.length };
}

/**
 * Virement reçu sur un appel de prime (Trésorerie) : porté en encaissements en attente (EVT-23) ; au paiement intégral,
 * l'appel est perçu selon son type : émission du contrat, renouvellement, règlement de la régularisation. Un paiement
 * partiel n'ouvre aucun droit (CA-PROD-08).
 */
export async function recevoirPaiementAppel(q: Executant, acteur: Acteur, appelId: string, d: { montant: number; moyen: Moyen; banque: string; reference: string }) {
  const a = (await q.query<{ id: string; numero: string; police_id: string; type: string; montant: string; montant_recu: string; statut: string; document_id: string }>(
    'SELECT id, numero, police_id, type, montant, montant_recu, statut, document_id FROM appel_prime WHERE id = $1 FOR UPDATE', [appelId])).rows[0];
  if (!a) throw nonTrouve('Appel de prime');
  exiger(['EMIS', 'PARTIELLEMENT_PAYE', 'A_TERME_LEGAL', 'EN_MISE_EN_DEMEURE'].includes(a.statut), 'APPEL_CLOS', 'Appel de prime soldé ou annulé');
  exiger(Number.isInteger(d.montant) && d.montant > 0, 'MONTANT_INVALIDE', 'Montant invalide');
  const reste = Number(a.montant) - Number(a.montant_recu);
  exiger(d.montant <= reste, 'MONTANT_EXCEDENTAIRE', `Le virement dépasse le reste dû (${gnf(reste)}) : enregistrez le seul montant dû et remboursez l'excédent`);
  exiger(d.reference?.trim(), 'REFERENCE_REQUISE', 'Référence du virement obligatoire');
  const p = await lirePolice(q, a.police_id, true);
  const t = await tresorerieDe(q, d.moyen === 'MONNAIE_ELECTRONIQUE' ? 'MONNAIE_ELECTRONIQUE' : 'BANQUE', d.banque);
  const [e] = await comptabiliser(q, acteur, { codeEvt: 'EVT-23', reference: d.reference.trim().slice(0, 60), pieceDocumentId: a.document_id, journalTresorerie: t.journal,
    libelle: { reference: `${a.numero} ${d.reference.trim()}` }, montants: { MONTANT: d.montant }, comptes: { TRESORERIE: { compteId: t.compteId } } });
  await q.query(`INSERT INTO encaissement_attente (origine, payeur_tiers_id, montant, moyen, reference_externe, statut, ecriture_id, appel_prime_id) VALUES ('APPEL_PRIME',$1,$2,$3,$4,'EN_ATTENTE',$5,$6)`,
    [p.souscripteur_id, d.montant, d.moyen, d.reference.trim(), e!.id, appelId]);
  const recu = Number(a.montant_recu) + d.montant;
  const complet = recu === Number(a.montant);
  await q.query('UPDATE appel_prime SET montant_recu = $2, statut = $3 WHERE id = $1', [appelId, recu, complet ? 'PAYE' : a.type === 'REGULARISATION' ? a.statut : 'PARTIELLEMENT_PAYE']);
  await journaliser(q, { ...acteur.trace(), action: 'MODIFICATION', objetType: 'appel_prime', objetId: appelId, apres: { recu, complet } });
  if (!complet) return { complet: false, reste: Number(a.montant) - recu };
  if (a.type === 'REGULARISATION') return { complet: true, ...(await reglerRegularisation(q, acteur, appelId)) };
  if (a.type === 'RENOUVELLEMENT') return { complet: true, ...(await renouvelerCollectif(q, acteur, a.police_id, appelId)) };
  return { complet: true, ...(await emettreCollectif(q, acteur, a.police_id, appelId)) };
}

// ---------------------------------------------------------------- émission (EVT-19)

/**
 * Garanties de chaque personne sans garantie souscrite, selon la formule de son collège ; décès accordé seulement avec
 * le consentement écrit de l'adhérent (PROD-RG-035) ; rôle d'assuré.
 */
export async function souscrireGaranties(q: Executant, acteur: Acteur, policeId: string, dateEffet: string, adhesionId?: string) {
  const personnes = (await q.query<{ id: string; tiers_id: string; formule_id: string; consenti: boolean }>(
    `SELECT pa.id, pa.tiers_id, co.formule_id, EXISTS (SELECT 1 FROM consentement_assure c WHERE c.police_assure_id = pa.id AND c.type = 'GARANTIE_DECES') AS consenti
       FROM police_assure pa JOIN adhesion ad ON ad.id = pa.adhesion_id JOIN college co ON co.id = ad.college_id
      WHERE pa.police_id = $1 AND ($2::uuid IS NULL OR ad.id = $2) AND NOT EXISTS (SELECT 1 FROM garantie_souscrite gs WHERE gs.police_assure_id = pa.id)`, [policeId, adhesionId ?? null])).rows;
  for (const pa of personnes) {
    const garanties = (await q.query<{ id: string; type: string; capital: string | null }>('SELECT id, type, capital FROM garantie WHERE formule_id = $1 AND supprime_le IS NULL', [pa.formule_id])).rows;
    for (const g of garanties) {
      const refus = g.type === 'DECES' && !pa.consenti ? 'Consentement écrit de l\'adhérent à la garantie décès non recueilli (art. 193)' : null;
      await q.query('INSERT INTO garantie_souscrite (police_assure_id, garantie_id, accordee, motif_refus, capital) VALUES ($1,$2,$3,$4,$5)', [pa.id, g.id, !refus, refus, g.type === 'DECES' ? g.capital : null]);
    }
    const role = await q.query(`SELECT 1 FROM tiers_role WHERE tiers_id = $1 AND role = 'ASSURE' AND date_fin IS NULL`, [pa.tiers_id]);
    if (!role.rowCount) await attribuerRole(q, acteur, { tiersId: pa.tiers_id, role: 'ASSURE', dateDebut: dateEffet });
  }
  return personnes;
}

/** Compte client du souscripteur (rôle SOUSCRIPTEUR, auxiliaire ouvert au besoin). */
export async function compteClientCollectif(q: Executant, acteur: Acteur, souscripteurId: string, dateEffet: string) {
  const roleClient = (await q.query<{ compte_auxiliaire_id: string | null }>(`SELECT compte_auxiliaire_id FROM tiers_role WHERE tiers_id = $1 AND role = 'SOUSCRIPTEUR' AND date_fin IS NULL`, [souscripteurId])).rows[0];
  const auxClient = roleClient?.compte_auxiliaire_id ?? (await attribuerRole(q, acteur, { tiersId: souscripteurId, role: 'SOUSCRIPTEUR', dateDebut: dateEffet })).compteAuxiliaire!.id;
  return { compteId: (await q.query<{ collectif_id: string }>('SELECT collectif_id FROM compte_auxiliaire WHERE id = $1', [auxClient])).rows[0]!.collectif_id, auxiliaireId: auxClient };
}

/**
 * Perception d'un appel payé intégralement (émission ou renouvellement) : quittance soldée, écritures EVT-19
 * (constatation, affectation des virements en attente, commissions acquises à l'encaissement), période de garantie.
 */
async function percevoir(q: Executant, acteur: Acteur, d: { p: PoliceCollective; numeroPolice: string; appelId: string; type: 'EMISSION' | 'RENOUVELLEMENT'; debut: string; fin: string; rang: number }) {
  const ap = (await q.query<{ numero: string; detail: DetailAppel }>('SELECT numero, detail FROM appel_prime WHERE id = $1', [d.appelId])).rows[0]!;
  const x = ap.detail;
  const produit = (await q.query<{ branche_bcrg: string }>('SELECT branche_bcrg FROM produit WHERE id = $1', [d.p.produit_id])).rows[0]!;
  const codeBureau = (await q.query<{ code: string }>('SELECT code FROM bureau WHERE id = $1', [d.p.bureau_emetteur_id])).rows[0]!.code;
  const client = await compteClientCollectif(q, acteur, d.p.souscripteur_id, d.debut);
  const representants = (await q.query<{ tiers_id: string }>('SELECT tiers_id FROM representant_collectif WHERE police_id = $1 AND date_fin IS NULL', [d.p.id])).rows.map(r => r.tiers_id);
  const titulaire = d.type === 'EMISSION' ? d.p.titulaire_propose_id! : (await q.query<{ intervenant_id: string }>(`SELECT intervenant_id FROM police_intervenant WHERE police_id = $1 AND qualite = 'TITULAIRE' AND date_fin IS NULL ORDER BY date_debut DESC LIMIT 1`, [d.p.id])).rows[0]!.intervenant_id;
  const commissions = await calculerCommissions(q, { produitId: d.p.produit_id, dateEffet: d.debut, assiette: x.primeNette, titulaireId: titulaire, assuresEtSouscripteur: [d.p.souscripteur_id, ...representants] });
  if (d.type === 'EMISSION') for (const c of commissions) {
    await q.query('INSERT INTO police_intervenant (police_id, intervenant_id, qualite, cle_repartition, date_debut) VALUES ($1,$2,$3,$4,$5)', [d.p.id, c.intervenantId, c.qualite, c.cle, d.debut]);
  }
  const totalCommission = commissions.reduce((s, c) => s + c.montant, 0);
  const annee = Number(aujourdhui().slice(0, 4));
  const quittanceId = crypto.randomUUID();
  const numeroQuittance = await attribuer(q, acteur, { type: 'QUITTANCE', codeBureau, annee }, { type: 'quittance', id: quittanceId });
  const docQuittance = await genererDocument(q, acteur, { modeleCode: 'QUITTANCE', typeDocument: 'QUITTANCE', objet: { type: 'police', id: d.p.id }, variables: {
    quittance: numeroQuittance, police: d.numeroPolice, souscripteur: d.p.souscripteur, date_effet: fr(d.debut), date_fin: fr(d.fin), mode_paiement: `virement sur l'appel de prime ${ap.numero}`,
    lignes: [{ libelle: 'Prime nette', montant: gnf(x.primeNette) }, { libelle: 'Accessoires', montant: gnf(x.accessoires) }, ...x.taxes.map(t => ({ libelle: t.libelle, montant: gnf(t.montant) })),
      { libelle: 'Prime totale', montant: gnf(x.total) }] } });
  const branche = (await q.query<{ compte_primes_id: string }>('SELECT compte_primes_id FROM branche_comptable WHERE code = $1', [produit.branche_bcrg])).rows[0];
  if (!branche) throw new ErreurMetier('BRANCHE_INCONNUE', `Branche ${produit.branche_bcrg} sans comptes paramétrés`, 422);
  const attente = (await q.query<{ compte_id: string }>(`SELECT id AS compte_id FROM compte WHERE numero = rpad('471', 8, '0')`)).rows[0]!;
  const ecritures = await comptabiliser(q, acteur, {
    codeEvt: 'EVT-19', reference: numeroQuittance, pieceDocumentId: docQuittance.id, libelle: { police: d.numeroPolice, appel: ap.numero },
    montants: { PRIME_NETTE: x.primeNette, ACCESSOIRES: x.accessoires, PRIME_TOTALE: x.total, ENCAISSE: x.total, COMMISSION: totalCommission },
    comptes: {
      CLIENT: client, PRIMES_BRANCHE: { compteId: branche.compte_primes_id }, TRESORERIE: { compteId: attente.compte_id },
      TAXES: x.taxes.map(t => ({ compteId: t.compteId, montant: t.montant, codeTaxeId: t.codeTaxeId })),
      COMMISSIONS_A_PAYER: await Promise.all(commissions.filter(c => c.montant > 0).map(async c => ({ ...(await compteCommissionsDe(q, c.intervenantId)), montant: c.montant }))),
    },
  });
  const emi = ecritures.find(e => e.journal === 'EMI')!, enc = ecritures.find(e => e.journal === 'ENC')!, com = ecritures.find(e => e.journal === 'COM');
  await q.query(
    `INSERT INTO quittance (id, numero, police_id, type, periode_debut, periode_fin, prime_nette, accessoires, taxes, prime_totale, mode_paiement, statut, ecriture_constatation_id, ecriture_perception_id)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,'VIREMENT','SOLDEE',$11,$12)`,
    [quittanceId, numeroQuittance, d.p.id, d.type, d.debut, d.fin, x.primeNette, x.accessoires, x.total - x.primeNette - x.accessoires, x.total, emi.id, enc.id]);
  await q.query(`INSERT INTO police_periode (police_id, rang, date_debut, date_fin, prime_nette, prime_totale, quittance_id, remise_en_vigueur) VALUES ($1,$2,$3,$4,$5,$6,$7,false)`,
    [d.p.id, d.rang, d.debut, d.fin, x.primeNette, x.total, quittanceId]);
  const delai = await entier(q, 'COM_DELAI_PAIEMENT_FACTURE_JOURS');
  for (const c of commissions.filter(y => y.montant > 0)) {
    await q.query(`INSERT INTO commission (police_id, quittance_id, intervenant_id, type, assiette, taux, montant, statut, ecriture_id, echeance_legale) VALUES ($1,$2,$3,'COMMISSION',$4,$5,$6,'DUE',$7,$8)`,
      [d.p.id, quittanceId, c.intervenantId, x.primeNette, c.taux, c.montant, com!.id, ajouterJours(aujourdhui(), delai)]);
  }
  await q.query(`UPDATE appel_prime SET quittance_id = $2 WHERE id = $1`, [d.appelId, quittanceId]);
  await q.query(`UPDATE encaissement_attente SET statut = 'AFFECTE', affecte_a = $2 WHERE appel_prime_id = $1 AND statut = 'EN_ATTENTE'`, [d.appelId, d.p.id]);
  return { quittance: numeroQuittance, appel: ap.numero, total: x.total };
}

async function emettreCollectif(q: Executant, acteur: Acteur, policeId: string, appelId: string) {
  const p = await lirePolice(q, policeId, true);
  enProposition(p);
  const dateEffet = p.date_effet_proposee! > aujourdhui() ? p.date_effet_proposee! : aujourdhui();
  const dateFin = ajouterJours(ajouterAnnees(dateEffet, 1), -1);
  const produit = (await q.query<{ code: string }>('SELECT code FROM produit WHERE id = $1', [p.produit_id])).rows[0]!;
  const codeBureau = (await q.query<{ code: string }>('SELECT code FROM bureau WHERE id = $1', [p.bureau_emetteur_id])).rows[0]!.code;
  const annee = Number(aujourdhui().slice(0, 4));
  const numero = await attribuer(q, acteur, { type: 'POLICE', nature: 'MORALE', codeBureau, codeProduit: produit.code, annee }, { type: 'police', id: policeId });
  await q.query(`UPDATE police SET numero = $2, statut = 'ACTIVE', annee_premiere_emission = $3, date_premiere_effet = $4 WHERE id = $1`, [policeId, numero, annee, dateEffet]);
  // Les entrées de la liste initiale prennent effet à la date d'émission si elle suit la date proposée
  await q.query('UPDATE police_assure SET date_entree = GREATEST(date_entree, $2) WHERE police_id = $1', [policeId, dateEffet]);
  await q.query('UPDATE adhesion SET date_entree = GREATEST(date_entree, $2) WHERE police_id = $1', [policeId, dateEffet]);
  const personnes = await souscrireGaranties(q, acteur, policeId, dateEffet);
  const r = await percevoir(q, acteur, { p, numeroPolice: numero, appelId, type: 'EMISSION', debut: dateEffet, fin: dateFin, rang: 1 });
  const colleges = (await q.query<{ code: string; libelle: string; formule: string; tarif_adulte: string; tarif_enfant: string }>(
    'SELECT co.code, co.libelle, f.libelle AS formule, co.tarif_adulte, co.tarif_enfant FROM college co JOIN formule f ON f.id = co.formule_id WHERE co.police_id = $1 ORDER BY co.code', [policeId])).rows;
  const pol = (await q.query<{ adhesion_obligatoire: boolean; clause_collective: string; nature_lien_collectif: string; designation_deleguee: boolean }>(
    'SELECT adhesion_obligatoire, clause_collective, nature_lien_collectif, designation_deleguee FROM police WHERE id = $1', [policeId])).rows[0]!;
  await genererDocument(q, acteur, { modeleCode: 'CONDITIONS_PARTICULIERES_COLLECTIF', typeDocument: 'CONDITIONS_PARTICULIERES', objet: { type: 'police', id: policeId }, variables: {
    police: numero, souscripteur: p.souscripteur, date_effet: fr(dateEffet), date_fin: fr(dateFin), nature_lien: pol.nature_lien_collectif,
    adhesion: pol.adhesion_obligatoire ? 'obligatoire' : 'facultative', clause: pol.clause_collective, designation: pol.designation_deleguee ? 'autorisée' : 'non autorisée',
    colleges: colleges.map(c => ({ code: c.code, libelle: c.libelle, formule: c.formule, adulte: gnf(Number(c.tarif_adulte)), enfant: gnf(Number(c.tarif_enfant)) })),
    effectif: String(personnes.length), prime_totale: gnf(r.total) } });
  await journaliser(q, { ...acteur.trace(), action: 'CREATION', objetType: 'police', objetId: policeId, apres: { numero, collectif: true, quittance: r.quittance, primeTotale: r.total, effectif: personnes.length } });
  // SAN-RG-011 : une carte numérique par personne couverte (numéro police – adhérent – rang)
  const cartes = await creerCartes(q, acteur, policeId);
  // PROD-RG-035 : notice d'information et demande de consentement à chaque adhérent
  for (const ad of (await q.query<{ id: string }>('SELECT id FROM adhesion WHERE police_id = $1 AND date_sortie IS NULL', [policeId])).rows) await envoyerNotice(q, acteur, ad.id);
  await publier(q, acteur, { type: 'PAIEMENT_COLLECTIF_RECU', objet: { type: 'police', id: policeId }, charge: { numero, appel: r.appel, montant: r.total }, cleIdempotence: `police:${policeId}:emise` });
  if (p.telephone) await notifier(q, { tiersId: p.souscripteur_id, code: 'POLICE_EMISE', canal: 'SMS', adresse: p.telephone, objet: { type: 'police', id: policeId },
    variables: { police: numero, date_effet: fr(dateEffet), prime: gnf(r.total) } }).catch(() => undefined);
  return { policeId, numero, quittance: r.quittance, cartes: cartes.length };
}

/** Renouvellement payé : nouvelle période de garantie sur l'effectif à jour ; les cartes reprennent d'elles-mêmes. */
async function renouvelerCollectif(q: Executant, acteur: Acteur, policeId: string, appelId: string) {
  const p = await lirePolice(q, policeId, true);
  exiger(['ACTIVE', 'ECHUE'].includes(p.statut), 'STATUT_INVALIDE', 'Contrat non renouvelable');
  const der = (await q.query<{ rang: number; fin: string }>('SELECT rang, date_fin::text AS fin FROM police_periode WHERE police_id = $1 ORDER BY rang DESC LIMIT 1', [policeId])).rows[0]!;
  const debut = ajouterJours(der.fin, 1), fin = ajouterJours(ajouterAnnees(debut, 1), -1);
  const r = await percevoir(q, acteur, { p, numeroPolice: p.numero, appelId, type: 'RENOUVELLEMENT', debut, fin, rang: der.rang + 1 });
  await q.query(`UPDATE police SET statut = 'ACTIVE' WHERE id = $1`, [policeId]);
  await publier(q, acteur, { type: 'POLICE_RENOUVELEE', objet: { type: 'police', id: policeId }, charge: { numero: p.numero, debut, fin, montant: r.total }, cleIdempotence: `police:${policeId}:renouvelee:${debut}` });
  await journaliser(q, { ...acteur.trace(), action: 'MODIFICATION', objetType: 'police', objetId: policeId, apres: { renouvellement: debut, quittance: r.quittance } });
  return { policeId, numero: p.numero, quittance: r.quittance, periode: { debut, fin } };
}

// ---------------------------------------------------------------- consultation

export async function ficheCollectif(q: Executant, policeId: string) {
  const p = await lirePolice(q, policeId);
  const police = (await q.query(`SELECT p.*, t.nom AS souscripteur, pr.libelle AS produit, b.nom AS bureau FROM police p JOIN tiers t ON t.id = p.souscripteur_id JOIN produit pr ON pr.id = p.produit_id
                                  JOIN bureau b ON b.id = p.bureau_emetteur_id WHERE p.id = $1`, [policeId])).rows[0];
  const colleges = (await q.query(`SELECT co.id, co.code, co.libelle, f.libelle AS formule, co.tarif_adulte, co.tarif_enfant FROM college co JOIN formule f ON f.id = co.formule_id WHERE co.police_id = $1 ORDER BY co.code`, [policeId])).rows;
  const representants = (await q.query(`SELECT r.id, trim(COALESCE(t.prenoms, '') || ' ' || t.nom) AS nom, t.telephone, r.fonction, r.gere_effectif, r.declarant FROM representant_collectif r JOIN tiers t ON t.id = r.tiers_id
                                         WHERE r.police_id = $1 AND r.date_fin IS NULL ORDER BY t.nom`, [policeId])).rows;
  const adherents = (await q.query(
    `SELECT ad.id, ad.numero_adherent, trim(COALESCE(t.prenoms, '') || ' ' || t.nom) AS nom, t.date_naissance, co.code AS college, ad.date_entree, ad.date_sortie, ad.nature_lien,
            (SELECT count(*)::int FROM police_assure x WHERE x.adhesion_id = ad.id AND x.qualite <> 'ADHERENT' AND x.date_sortie IS NULL) AS ayants_droit
       FROM adhesion ad JOIN tiers t ON t.id = ad.tiers_id JOIN college co ON co.id = ad.college_id WHERE ad.police_id = $1 AND ad.supprime_le IS NULL ORDER BY ad.numero_adherent`, [policeId])).rows;
  const appels = (await q.query(`SELECT id, numero, type, montant, montant_recu, statut, echeance, emis_le, document_id FROM appel_prime WHERE police_id = $1 ORDER BY emis_le DESC, numero DESC`, [policeId])).rows;
  return { ...police, statut: p.statut, colleges, representants, adherents, appels, decompte: await decompte(q, policeId) };
}

export async function listerCollectifs(q: Executant, f: { statut?: string } = {}) {
  return (await q.query(
    `SELECT p.id, p.numero, p.statut, t.nom AS souscripteur, pr.libelle AS produit, p.date_effet_proposee, p.date_premiere_effet,
            (SELECT count(*)::int FROM adhesion ad WHERE ad.police_id = p.id AND ad.date_sortie IS NULL) AS adherents,
            (SELECT a.statut FROM appel_prime a WHERE a.police_id = p.id ORDER BY a.emis_le DESC, a.numero DESC LIMIT 1) AS dernier_appel
       FROM police p JOIN tiers t ON t.id = p.souscripteur_id JOIN produit pr ON pr.id = p.produit_id
      WHERE p.contrat_collectif AND ($1::text IS NULL OR p.statut = $1) ORDER BY p.cree_le DESC LIMIT 200`, [f.statut ?? null])).rows;
}
