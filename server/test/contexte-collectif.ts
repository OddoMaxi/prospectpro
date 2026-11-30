/** Contexte des contrats collectifs : produit d'entreprise (formules Cadres et Employés) et contrat émis. */
import { getPool, transaction } from '../src/db/pool.js';
import { aujourdhui } from '../src/noyau/dates.js';
import { Acteur } from '../src/noyau/acteur.js';
import { formuleEnVigueur, proposerCatalogue } from '../src/modules/catalogue/service.js';
import { creerTiers } from '../src/modules/referentiels/tiers.js';
import { emettreAppelPrime, importerListe, proposerContratCollectif, recevoirPaiementAppel } from '../src/modules/production/collectif.js';
import { personne, valider, type Contexte } from './contexte-production.js';

export interface ProduitCollectif { produitId: string; cadre: string; employe: string }

export async function produitCollectif(c: Contexte, code = '40'): Promise<ProduitCollectif> {
  const T = aujourdhui();
  const comite = new Acteur((await getPool().query(`SELECT id FROM utilisateur WHERE identifiant = 'comite'`)).rows[0].id);
  const modele = async (m: string) => (await getPool().query(`SELECT id FROM modele_document WHERE code = $1`, [m])).rows[0].id;
  const taxe = (await getPool().query(`SELECT id FROM code_taxe WHERE code = 'TPA'`)).rows[0].id;
  const soins = (plafond: number) => ({ code: 'SOINS', libelle: 'Frais de soins', type: 'FRAIS_SOINS', tauxPriseEnCharge: 0.8, carenceJours: 0, beneficiaires: 'VICTIME', modeCalcul: 'COUT_REEL', plafond });
  const deces = { code: 'DECES', libelle: 'Décès accidentel', type: 'DECES', tauxPriseEnCharge: 1, carenceJours: 0, beneficiaires: 'AYANTS_DROIT', modeCalcul: 'FORFAIT', capital: 10_000_000, ageMinDeces: 12 };
  const tarifs = [{ qualite: 'ADULTE', ageMin: 18, ageMax: 65, primeNette: 1 }];
  const d = await transaction(c.gest.utilisateurId, async q => proposerCatalogue(q, c.gest, { type: 'CREER_PRODUIT', dateEffet: T, produit: {
    code, libelle: 'Santé entreprise', brancheBcrg: 'MALADIE', typeCouverture: 'FAMILLE', typeContrat: 'COLLECTIF', ageMin: 18, ageMax: 65,
    modeleCgId: await modele('CONDITIONS_GENERALES'), modeleCpId: await modele('BULLETIN_ADHESION'), taxes: [taxe],
    formules: [{ code: 'CADRE', libelle: 'Cadres', composition: { conjointsMax: 1, enfantsMax: 6, personnesMax: 8 }, accessoires: 50_000, ticketModerateur: 0.2, plafondAnnuelPersonne: 10_000_000, garanties: [soins(8_000_000), deces], tarifs },
      { code: 'EMPLOYE', libelle: 'Employés', composition: { conjointsMax: 1, enfantsMax: 6, personnesMax: 8 }, accessoires: 50_000, ticketModerateur: 0.2, plafondAnnuelPersonne: 3_000_000, garanties: [soins(2_000_000), deces], tarifs }],
  } }, 'Produit collectif'));
  await valider(comite, d.id);
  return { produitId: d.objet_id, cadre: (await formuleEnVigueur(getPool(), d.objet_id, 'CADRE', T)).id, employe: (await formuleEnVigueur(getPool(), d.objet_id, 'EMPLOYE', T)).id };
}

let n = 0;
/** Contrat collectif proposé (et émis si `emettre`) : souscripteur, représentant habilité, liste importée. */
export async function contratCollectif(c: Contexte, gest: Acteur, p: ProduitCollectif, liste: string[], o: { emettre?: boolean; designationDeleguee?: boolean } = {}) {
  n += 1;
  const souscripteur = await transaction(c.admin.utilisateurId, q => creerTiers(q, c.admin, { nature: 'MORALE', nom: `ENTREPRISE ${['ALPHA', 'BETA', 'GAMMA', 'DELTA', 'EPSILON'][n % 5]} ${n}`, telephone: `+2246215${String(n).padStart(5, '0')}` }));
  const representant = await personne(c.admin, ['KOUROUMA', 'FOFANA', 'TRAORE', 'KANTE', 'SAMPIL', 'GUILAVOGUI', 'LOUA', 'HABA'][n % 8]!, `197${n % 10}-0${(n % 9) + 1}-1${n % 10}`, true);
  const prop = await transaction(gest.utilisateurId, q => proposerContratCollectif(q, gest, {
    souscripteurId: souscripteur, produitId: p.produitId, bureauId: c.bureau, titulaireId: c.agent, dateEffet: aujourdhui(), natureLien: 'Salariés', adhesionObligatoire: true,
    designationDeleguee: o.designationDeleguee,
    colleges: [{ code: 'CAD', libelle: 'Cadres', formuleId: p.cadre, tarifAdulte: 1_200_000, tarifEnfant: 400_000 }, { code: 'EMP', libelle: 'Employés', formuleId: p.employe, tarifAdulte: 600_000, tarifEnfant: 200_000 }],
    representants: [{ tiersId: representant, fonction: 'Directeur des ressources humaines', gereEffectif: true, declarant: true }],
  }));
  const r = await transaction(gest.utilisateurId, q => importerListe(q, gest, prop.policeId, liste.join('\n')));
  if (r.erreurs.length) throw new Error(`Import : ${JSON.stringify(r.erreurs)}`);
  let numero = prop.numero;
  if (o.emettre !== false) {
    const ap = await transaction(gest.utilisateurId, q => emettreAppelPrime(q, gest, prop.policeId));
    const e = await transaction(c.tresorier.utilisateurId, q => recevoirPaiementAppel(q, c.tresorier, ap.appelId, { montant: ap.montant, moyen: 'BANQUE', banque: 'OM', reference: `VIR-${n}-${Date.now()}` }));
    numero = (e as { numero: string }).numero;
  }
  return { policeId: prop.policeId, numero, souscripteur, representant };
}

const NOMS = [['SYLLA', 'Ibrahima', 'Aminata'], ['BANGOURA', 'Moussa', 'Hawa'], ['CONTE', 'Lamine', 'Djenab'], ['SOUMAORO', 'Karim', 'Nene'], ['DOUMBOUYA', 'Sekou', 'Mabinty'], ['KOIVOGUI', 'Paul', 'Marie']];
const AUTRES = ['BALDE', 'DIABY', 'MAGASSOUBA', 'ONIVOGUI', 'TOURE', 'KEITA'];
let m = 0;
/** Liste distincte à chaque appel (la détection des doublons de tiers refuse les personnes trop proches). */
export function listeDistincte(prefixeTel: string) {
  const [nom, adherent, conjoint] = NOMS[m % NOMS.length]!, autre = AUTRES[m % AUTRES.length]!;
  const an = 1975 + m;
  m += 1;
  return { nom, autre, telAdherent: `${prefixeTel}01`, telAutre: `${prefixeTel}02`, liste: [`${nom};${adherent};${an}-02-03;${prefixeTel}01;CAD;Salariés;ADHERENT`, `${nom};${conjoint};${an + 3}-04-05;;CAD;Salariés;CONJOINT;1`,
    `${autre};Thierno;${an + 10}-06-07;${prefixeTel}02;EMP;Salariés;ADHERENT`] };
}

