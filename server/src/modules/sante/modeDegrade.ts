/**
 * Mode dégradé (CDC § 9.13 ; SAN-RG-080, 081 ; CA-SAN-26) et passerelle SMS / USSD entrante.
 *
 * - Coupure d'internet chez un prestataire : depuis son numéro enregistré, « PEC <PIN> <numéro de carte> ». Réponse :
 *   état des droits et soldes ; prise en charge provisoire numérotée ; code à usage unique envoyé à l'assuré.
 * - « CODE <numéro de prise en charge> <code> » confirme avec le code reçu par l'assuré, ou son code personnel de
 *   secours (choisi dans son espace) si la passerelle n'a pas pu le délivrer.
 * - Les actes sont saisis au portail au retour de la connexion, dans les 72 heures (paramètre), avec les contrôles
 *   habituels (prisesEnCharge.ajouterActe).
 * - « ANNUAIRE <commune> » : structures partenaires de la commune (SAN-RG-062).
 * - PIN : 5 essais faux bloquent le mode dégradé de la structure pendant une heure.
 */
import { createHash, randomBytes, randomInt, timingSafeEqual } from 'node:crypto';
import type { Executant } from '../../db/pool.js';
import { Acteur } from '../../noyau/acteur.js';
import { exiger } from '../../noyau/erreurs.js';
import { journaliser } from '../../moteurs/audit.js';
import { notifier } from '../../moteurs/notifications.js';
import { entier } from '../../moteurs/parametres.js';
import { annuaireParSms } from './annuaire.js';
import { destinataire, etat, exigerCarteDuClient, lireCarte } from './cartes.js';
import { soldes } from './droits.js';
import { creerPec } from './prisesEnCharge.js';
import { structureDe } from './prestataires.js';

const OBJET = 'PEC_MODE_DEGRADE';
const empreinte = (valeur: string, sel: string) => `${sel}$${createHash('sha256').update(`${sel}:${valeur}`).digest('hex')}`;
const verifier = (valeur: string, stockee: string | null) => {
  if (!stockee) return false;
  const [sel] = stockee.split('$') as [string];
  const a = Buffer.from(empreinte(valeur, sel)), b = Buffer.from(stockee);
  return a.length === b.length && timingSafeEqual(a, b);
};
const gnf = (n: number) => `${n.toLocaleString('fr-FR').replace(/ /g, ' ')} GNF`;

// ---------------------------------------------------------------- paramétrage

/** L'administrateur de la structure fixe le PIN du mode dégradé (le numéro enregistré l'est par la Compagnie). */
export async function definirPin(q: Executant, acteur: Acteur, pin: string) {
  const s = await structureDe(q, acteur.utilisateurId!);
  exiger(/^\d{4,6}$/.test(pin), 'PIN_INVALIDE', 'PIN de 4 à 6 chiffres');
  await q.query('UPDATE prestataire SET pin_mode_degrade_hash = $2, pin_echecs = 0, pin_bloque_jusqu_au = NULL WHERE id = $1', [s.id, empreinte(pin, randomBytes(8).toString('hex'))]);
  await journaliser(q, { ...acteur.trace(), action: 'PARAMETRAGE', objetType: 'prestataire', objetId: s.id, apres: { pinModeDegrade: 'MODIFIE' } });
}

/** SAN-RG-080 : l'assuré choisit son code personnel de secours dans son espace. */
export async function definirCodeSecours(q: Executant, clientTiersId: string, carteId: string, code: string) {
  await exigerCarteDuClient(q, clientTiersId, carteId);
  exiger(/^\d{6}$/.test(code), 'CODE_INVALIDE', 'Code de secours de 6 chiffres');
  exiger(!/^(\d)\1{5}$/.test(code) && !['123456', '654321'].includes(code), 'CODE_FAIBLE', 'Choisissez un code moins prévisible');
  await q.query('UPDATE carte_assure SET code_secours_hash = $2, code_secours_defini_le = now() WHERE id = $1', [carteId, empreinte(code, randomBytes(8).toString('hex'))]);
}

// ---------------------------------------------------------------- passerelle entrante (SMS, USSD)

interface Structure { id: string; nom: string; tiers_id: string; administrateur_id: string; pin_mode_degrade_hash: string | null; pin_echecs: number; bloque: boolean }

async function structureDuNumero(q: Executant, numero: string) {
  return (await q.query<Structure>(
    `SELECT p.id, t.nom, p.tiers_id, p.administrateur_id, p.pin_mode_degrade_hash, p.pin_echecs, COALESCE(p.pin_bloque_jusqu_au > now(), false) AS bloque
       FROM prestataire p JOIN tiers t ON t.id = p.tiers_id WHERE p.telephone_mode_degrade = $1 AND p.statut = 'AGREE' AND p.supprime_le IS NULL FOR UPDATE OF p`, [numero])).rows[0];
}

async function controlerPin(q: Executant, s: Structure, pin: string) {
  if (s.bloque) return 'Mode dégradé bloqué après plusieurs PIN faux : réessayez dans une heure.';
  if (verifier(pin, s.pin_mode_degrade_hash)) { await q.query('UPDATE prestataire SET pin_echecs = 0 WHERE id = $1', [s.id]); return null; }
  const echecs = s.pin_echecs + 1;
  await q.query(`UPDATE prestataire SET pin_echecs = $2, pin_bloque_jusqu_au = CASE WHEN $2 >= 5 THEN now() + interval '1 hour' END WHERE id = $1`, [s.id, echecs]);
  return echecs >= 5 ? 'PIN faux : mode dégradé bloqué pendant une heure.' : `PIN faux (${5 - echecs} essai(s) restant(s)).`;
}

/** « PEC <PIN> <carte> » : droits, prise en charge provisoire, code envoyé à l'assuré (CA-SAN-26). */
async function ouvrirParSms(q: Executant, s: Structure, pin: string, numeroCarte: string) {
  const refusPin = await controlerPin(q, s, pin);
  if (refusPin) return refusPin;
  const k = (await q.query<{ id: string }>(`SELECT id FROM carte_assure WHERE numero = $1 AND statut = 'ACTIVE' AND supprime_le IS NULL`, [numeroCarte.trim()])).rows[0];
  if (!k) return `Carte ${numeroCarte} inconnue ou révoquée.`;
  const c = await lireCarte(q, k.id);
  const e = await etat(q, c);
  if (!e.valide) return `Prise en charge refusée pour la carte ${c.numero} : ${e.motif}.`;
  const admin = new Acteur(s.administrateur_id);
  const pro = { utilisateurId: s.administrateur_id, prestataireId: s.id, prestataire: s.nom, profession: 'AUTRE', specialite: null };
  const p = await creerPec(q, admin, pro, k.id, { type: 'MODE_DEGRADE', codeVerifie: false, statut: 'PROVISOIRE' });
  const sol = (await soldes(q, c.police_assure_id)).soldes.find(x => x.niveau === 'PERSONNE');
  // Code à usage unique de la prise en charge, envoyé à l'assuré (ou à son représentant)
  const dest = await destinataire(q, c);
  if (dest.telephone) {
    const code = String(randomInt(0, 1_000_000)).padStart(6, '0');
    await q.query(`INSERT INTO code_usage_unique (tiers_id, utilisateur_id, objet, objet_id, empreinte_code, telephone, expire_le) VALUES ($1,$2,$3,$4,$5,$6, now() + interval '30 minutes')`,
      [dest.tiersId, s.administrateur_id, OBJET, p.id, empreinte(code, randomBytes(8).toString('hex')), dest.telephone]);
    await notifier(q, { tiersId: dest.tiersId, code: 'CODE_PRISE_EN_CHARGE', canal: 'SMS', adresse: dest.telephone, objet: { type: 'prise_en_charge', id: p.id },
      variables: { code, assure: c.assure, prestataire: s.nom } }).catch(() => undefined);
  }
  return `Droits ouverts pour ${c.assure} (police ${c.police})${sol?.disponible != null ? `, solde annuel ${gnf(sol.disponible)}` : ''}. Prise en charge provisoire ${p.numero}. `
    + `Code envoyé à l'assuré : répondez CODE ${p.numero} <code> (ou son code de secours).`;
}

/** « CODE <PEC> <code> » : confirmation par le code reçu ou le code de secours de l'assuré. */
async function confirmerParSms(q: Executant, s: Structure, numeroPec: string, code: string) {
  const p = (await q.query<{ id: string; carte_assure_id: string; statut: string; code_assure_verifie: boolean }>(
    `SELECT id, carte_assure_id, statut, code_assure_verifie FROM prise_en_charge WHERE numero = $1 AND prestataire_id = $2 AND type = 'MODE_DEGRADE' FOR UPDATE`, [numeroPec.trim(), s.id])).rows[0];
  if (!p) return `Prise en charge ${numeroPec} inconnue pour votre structure.`;
  if (p.code_assure_verifie) return `Prise en charge ${numeroPec} déjà confirmée.`;
  const otp = (await q.query<{ id: string; empreinte_code: string; tentatives: number }>(
    `SELECT id, empreinte_code, tentatives FROM code_usage_unique WHERE objet = $1 AND objet_id = $2 AND utilise_le IS NULL AND expire_le > now() ORDER BY cree_le DESC LIMIT 1 FOR UPDATE`, [OBJET, p.id])).rows[0];
  let ok = false, secours = false;
  if (otp && otp.tentatives < 3) {
    ok = verifier(code.trim(), otp.empreinte_code);
    await q.query('UPDATE code_usage_unique SET tentatives = tentatives + 1, utilise_le = CASE WHEN $2 THEN now() END WHERE id = $1', [otp.id, ok]);
  }
  if (!ok) {
    const k = (await q.query<{ code_secours_hash: string | null }>('SELECT code_secours_hash FROM carte_assure WHERE id = $1', [p.carte_assure_id])).rows[0]!;
    ok = secours = verifier(code.trim(), k.code_secours_hash);
  }
  if (!ok) return 'Code incorrect.';
  await q.query(`UPDATE prise_en_charge SET statut = 'OUVERTE', code_assure_verifie = true, confirmee_le = now() WHERE id = $1`, [p.id]);
  await journaliser(q, { utilisateurId: s.administrateur_id, action: 'VALIDATION', objetType: 'prise_en_charge', objetId: p.id, apres: { modeDegrade: true, codeDeSecours: secours } });
  const heures = await entier(q, 'SAN_SAISIE_DIFFEREE_HEURES');
  return `Prise en charge ${numeroPec} confirmée${secours ? ' (code de secours)' : ''}. Saisissez les actes sur le portail dans les ${heures} heures au retour de la connexion.`;
}

const AIDE = 'Prospect Pro : PEC <PIN> <numéro de carte> pour ouvrir une prise en charge ; CODE <numéro de prise en charge> <code> pour la confirmer ; ANNUAIRE <commune> pour les structures partenaires.';

/**
 * Message reçu de la passerelle SMS ou USSD : la réponse est renvoyée par SMS à l'émetteur et journalisée. Le PIN et le
 * code ne sont jamais journalisés.
 */
export async function recevoirMessage(q: Executant, d: { de: string; texte: string; canal: 'SMS' | 'USSD' }) {
  const mots = d.texte.trim().split(/\s+/);
  const commande = (mots[0] ?? '').toUpperCase();
  let reponse: string, structure: Structure | undefined;
  if (commande === 'ANNUAIRE' && mots.length >= 2) reponse = await annuaireParSms(q, mots.slice(1).join(' '));
  else if (commande === 'PEC' || commande === 'CODE') {
    structure = await structureDuNumero(q, d.de);
    if (!structure) reponse = 'Numéro non enregistré pour le mode dégradé : contactez la Compagnie.';
    else if (commande === 'PEC' && mots.length === 3) reponse = await ouvrirParSms(q, structure, mots[1]!, mots[2]!);
    else if (commande === 'CODE' && mots.length === 3) reponse = await confirmerParSms(q, structure, mots[1]!, mots[2]!);
    else reponse = AIDE;
  } else reponse = AIDE;
  await journaliser(q, { utilisateurId: structure?.administrateur_id ?? null, action: 'CONSULTATION', objetType: 'passerelle_sms', objetId: structure?.id ?? null,
    apres: { canal: d.canal, de: d.de, commande, reponse: reponse.slice(0, 200) } });
  // Réponse par SMS au titulaire du numéro (structure ou assuré) ; la passerelle la reçoit aussi en retour d'appel
  const tiersId = structure?.tiers_id ?? (await q.query<{ id: string }>('SELECT id FROM tiers WHERE telephone = $1 AND supprime_le IS NULL LIMIT 1', [d.de])).rows[0]?.id;
  if (tiersId) await notifier(q, { tiersId, code: 'REPONSE_PASSERELLE', canal: 'SMS', adresse: d.de, variables: { texte: reponse } }).catch(() => undefined);
  return { reponse };
}
