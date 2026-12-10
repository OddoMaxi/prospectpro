/**
 * Jeu d'essai du lot 2 sur la base de DÉVELOPPEMENT : npm run jeu-essai -- --confirmer
 *
 * Recrée la base de développement (DATABASE_URL), l'installe avec les paramètres à jour, puis crée un jeu de données
 * pour essayer les écrans : utilisateurs de chaque département, catalogue, agent général agréé, bureau et compte de
 * production approvisionné, polices émises, approvisionnement à confirmer, facture de commissions, fiche d'imputation.
 * Refuse de s'exécuter en production ou sur une base dont le nom ne contient ni « dev » ni « recette ».
 */
import 'dotenv/config';
import { resolve } from 'node:path';

const url = process.env.DATABASE_URL ?? '';
if (process.env.NODE_ENV === 'production' || !/dev|recette/.test(url.split('/').pop() ?? '')) throw new Error(`Refusé : base « ${url.split('/').pop()} » (seule une base de développement ou de recette est autorisée)`);
if (!process.argv.includes('--confirmer')) throw new Error('La base de développement sera VIDÉE : relancer avec --confirmer');
process.env.BASE_JEU_ESSAI = url;
process.env.STOCKAGE_JEU_ESSAI = resolve(process.env.STOCKAGE_DIR ?? './stockage');

// Base recréée de zéro : aucun écart possible avec les migrations du dépôt
const pg = (await import('pg')).default;
const nom = url.split('/').pop()!;
const admin = new pg.Client({ connectionString: url.replace(/\/[^/]*$/, '/postgres') });
await admin.connect();
await admin.query(`DROP DATABASE IF EXISTS "${nom}" WITH (FORCE)`);
await admin.query(`CREATE DATABASE "${nom}"`);
await admin.end();
const { migrer } = await import('../src/db/migrer.js');
await migrer(url, 'up');
const { getPool, transaction } = await import('../src/db/pool.js');
const { aujourdhui, ajouterJours } = await import('../src/noyau/dates.js');
const { ouvrir, fermer, utilisateur, pieceFictive, MDP } = await import('../test/outils.js');
const { preparer, emettrePolice, fixerEcheance, valider } = await import('../test/contexte-production.js');
const { compteProductionDuBureau, declarerApprovisionnement } = await import('../src/modules/commercial/comptesProduction.js');
const { creerBanqueOperateur } = await import('../src/modules/finances/tresorerie.js');
const { creerCodeTaxe } = await import('../src/modules/comptabilite/plan.js');
const { etablirFactures, demanderEmission, confirmerEmission } = await import('../src/modules/commercial/factures.js');
const { creerFicheImputation } = await import('../src/modules/finances/saisie.js');
const { sms } = await import('../test/outils.js');
const { Acteur } = await import('../src/noyau/acteur.js');

await ouvrir();
// Carnet de santé chiffré avec la clé du serveur de développement (sinon illisible par l'API)
{
  const { configurerCarnet } = await import('../src/modules/sante/carnet.js');
  const { GardienLocal, MoteurChiffrement } = await import('../src/moteurs/chiffrement.js');
  if (!process.env.CLE_MAITRESSE_LOCALE) throw new Error('CLE_MAITRESSE_LOCALE absente du .env');
  configurerCarnet(new MoteurChiffrement(new GardienLocal(Buffer.from(process.env.CLE_MAITRESSE_LOCALE, 'hex'))));
}
console.log('Base vidée et réinstallée…');
const c = await preparer();
// Profil privilégié de l'agent général : attribution validée par la Direction générale
for (const { id } of (await getPool().query(`SELECT id FROM demande_validation WHERE type_operation = 'ATTRIBUTION_PROFIL_PRIVILEGIE' AND statut = 'EN_ATTENTE'`)).rows) await valider(c.dg, id);
const comptable = await utilisateur(c.admin, 'comptable', [{ code: 'COMPTABLE' }], c.dg);
const chef = await utilisateur(c.admin, 'chef.comptable', [{ code: 'COMPTABLE' }], c.dg);
await transaction(c.admin.utilisateurId, q => creerBanqueOperateur(q, c.admin, { code: 'BICI', nom: 'BICIGUI', type: 'BANQUE', compteNumero: '5621', responsableId: c.tresorier.utilisateurId! }));
await transaction(c.admin.utilisateurId, q => creerCodeTaxe(q, c.admin, { code: 'RAS', libelle: 'Retenue à la source sur commissions', type: 'RETENUE_SOURCE', taux: 0.10, assiette: 'COMMISSION', compteNumero: '4371', exigibilite: 'ENCAISSEMENT', dateEffet: '2020-01-01' }));

console.log('Polices…');
const polices = [];
for (const nom of ['CAMARA', 'KEITA', 'DIALLO', 'CISSE']) polices.push(await emettrePolice(c, nom));
const echue = await emettrePolice(c, 'BAH');
await fixerEcheance(echue.policeId, ajouterJours(aujourdhui(), 12)); // à renouveler sous 30 jours

console.log('Vie du contrat : correction à valider, police souscrite en ligne (renonciation possible)…');
const { proposerCorrection } = await import('../src/modules/production/vieContrat.js');
const camara = (await getPool().query(`SELECT id FROM police_assure WHERE police_id = $1 AND qualite = 'ASSURE_PRINCIPAL'`, [polices[0]!.policeId])).rows[0].id;
await transaction(c.agentU.utilisateurId, q => proposerCorrection(q, c.agentU, polices[0]!.policeId, { policeAssureId: camara, dateNaissance: '1983-02-02', dateEffet: ajouterJours(aujourdhui(), 1), motif: 'Acte de naissance produit par le client' }));
const enLigne = await emettrePolice(c, 'TOURE');
await getPool().query(`UPDATE police SET canal = 'EN_LIGNE' WHERE id = $1`, [enLigne.policeId]);

console.log('Approvisionnement bancaire déclaré, à confirmer par la Trésorerie…');
const cp = await compteProductionDuBureau(getPool(), c.bureau);
await transaction(c.agentU.utilisateurId, q => declarerApprovisionnement(q, c.agentU, { compteId: cp.id, moyen: 'BANQUE', banque: 'BICI', montant: 15_000_000, referenceExterne: 'VIR-88231' }));

console.log('Facture de commissions du mois, émise par l\'agent…');
const agentTiers = (await getPool().query('SELECT tiers_id FROM intervenant WHERE id = $1', [c.agent])).rows[0].tiers_id;
await getPool().query('UPDATE tiers SET telephone_verifie = true WHERE id = $1', [agentTiers]);
const [f] = await transaction(null, q => etablirFactures(q, Acteur.systeme(), aujourdhui().slice(0, 7)));
if (f) {
  const factureId = (await getPool().query('SELECT id FROM facture_commission WHERE numero = $1', [f.numero])).rows[0].id as string;
  await transaction(c.agentU.utilisateurId, q => demanderEmission(q, c.agentU, factureId));
  const tel = (await getPool().query('SELECT telephone FROM tiers WHERE id = $1', [agentTiers])).rows[0].telephone;
  const code = sms.dernier(tel)!.texte.match(/code (\d{6})/)![1]!;
  await transaction(c.agentU.utilisateurId, q => confirmerEmission(q, c.agentU, factureId, code));
}

console.log('Junior rattaché à l\'agent, avec un dossier soumis…');
const { creerIntervenant, validerControlesJunior } = await import('../src/modules/commercial/intervenants.js');
const { creerUtilisateur } = await import('../src/modules/habilitations/service.js');
const { personne, telephone } = await import('../test/contexte-production.js');
const { ouvrirDossier, enregistrerDonnees, tarifierDossier, presenterRecapitulatif, accepterRecapitulatif, soumettreDossier } = await import('../src/modules/production/dossiers.js');
const jt = await personne(c.admin, 'BARRY', '1999-03-03');
const junior = await transaction(c.resp1.utilisateurId, q => creerIntervenant(q, c.resp1, { tiersId: jt, role: 'JUNIOR', rattachementId: c.agent }));
await transaction(c.agentU.utilisateurId, q => validerControlesJunior(q, c.agentU, junior));
const uj = await transaction(c.admin.utilisateurId, async q => creerUtilisateur(q, c.admin, { identifiant: 'junior.barry', tiersId: jt, typeCompte: 'JUNIOR', motDePasse: MDP, telephone: await telephone(jt) }));
const juniorU = new Acteur(uj);
const sj = await personne(c.admin, 'SYLLA', '1990-07-07', true);
const dj = await transaction(uj, q => ouvrirDossier(q, juniorU, { souscripteurId: sj, formuleId: c.formuleId, bureauId: c.bureau }));
await transaction(uj, q => enregistrerDonnees(q, juniorU, dj.id, { dateEffet: aujourdhui(), assures: [{ tiersId: sj, qualite: 'ASSURE_PRINCIPAL' }], consentementsDeces: [], pieces: [] }, 5));
await transaction(uj, q => tarifierDossier(q, juniorU, dj.id));
const rj = await transaction(uj, q => presenterRecapitulatif(q, juniorU, dj.id));
await transaction(uj, async q => accepterRecapitulatif(q, juniorU, dj.id, rj.documentId, sms.dernier(await telephone(sj))!.texte.match(/code (\d{6})/)![1]!));
await transaction(uj, q => soumettreDossier(q, juniorU, dj.id));

console.log('Prescripteur avec son code, prospect, carte de l\'agent…');
const { enregistrerTraite, proposerAgrement } = await import('../src/modules/commercial/intervenants.js');
const { attribuerCode } = await import('../src/modules/commercial/prescripteurs.js');
const { enregistrerProspect } = await import('../src/modules/commercial/prospects.js');
const { listerCartes, validerCarte, produireCarte, demanderRemise, confirmerRemise } = await import('../src/modules/commercial/cartes.js');
const conformite = new Acteur((await getPool().query(`SELECT id FROM utilisateur WHERE identifiant = 'conformite'`)).rows[0].id);
const tp = await personne(c.admin, 'DIABATE', '1992-04-04', true);
const prescripteur = await transaction(c.resp1.utilisateurId, q => creerIntervenant(q, c.resp1, { tiersId: tp, role: 'PRESCRIPTEUR' }));
await transaction(c.resp1.utilisateurId, async q => enregistrerTraite(q, c.resp1, prescripteur, await pieceFictive()));
const ap = await transaction(c.resp1.utilisateurId, q => proposerAgrement(q, c.resp1, prescripteur));
await valider(c.resp2, ap.id); await valider(conformite, ap.id);
await transaction(c.resp1.utilisateurId, q => attribuerCode(q, c.resp1, prescripteur, 'Karamoko'));
await transaction(c.admin.utilisateurId, async q => creerUtilisateur(q, c.admin, { identifiant: 'prescripteur.diabate', tiersId: tp, typeCompte: 'PRESCRIPTEUR', motDePasse: MDP, telephone: await telephone(tp) }));
const pr = await personne(c.admin, 'KOUYATE', '1991-09-09', true);
await transaction(c.agentU.utilisateurId, q => enregistrerProspect(q, c.agentU, c.agent, pr));
const carte = (await listerCartes(getPool(), { intervenantId: c.agent }))[0];
if (carte) {
  await transaction(c.resp1.utilisateurId, q => validerCarte(q, c.resp1, carte.id));
  await transaction(c.resp1.utilisateurId, q => produireCarte(q, c.resp1, carte.id, 'http://localhost:5173/verification/carte'));
  await transaction(c.resp1.utilisateurId, q => demanderRemise(q, c.resp1, carte.id));
  await transaction(c.resp1.utilisateurId, async q => confirmerRemise(q, c.resp1, carte.id, sms.dernier(await telephone(agentTiers))!.texte.match(/code (\d{6})/)![1]!));
}

console.log('Fiche d\'imputation au brouillard…');
await transaction(comptable.utilisateurId, async q => creerFicheImputation(q, comptable, {
  journal: 'OD', reference: 'REG-2026-01', libelle: 'Frais d\'expertise payés en caisse', pieceDocumentId: await pieceFictive('piece_comptable'),
  lignes: [{ compte: '6026', libelle: 'Frais d\'expertise', debit: 250_000, credit: 0 }, { compte: '571', libelle: 'Caisse du siège', debit: 0, credit: 250_000 }],
}));

console.log('Achats : serveurs immobilisés et mis en service, facture de fournitures à valider…');
const { saisirFactureAchat } = await import('../src/modules/finances/achats.js');
const { completerBien } = await import('../src/modules/finances/immobilisations.js');
await transaction(c.admin.utilisateurId, q => creerCodeTaxe(q, c.admin, { code: 'TVA', libelle: 'Taxe sur les achats (non récupérable)', type: 'DEDUCTIBLE', taux: 0.18, assiette: 'HT', compteNumero: '4351', exigibilite: 'EMISSION', dateEffet: '2020-01-01' }));
const fournisseur = await personne(c.admin, 'INFOTECH GUINEE', '1980-01-01');
const annee = aujourdhui().slice(0, 4);
const serveurs = await transaction(comptable.utilisateurId, async q => saisirFactureAchat(q, comptable, { fournisseurTiersId: fournisseur, numeroFacture: 'IT-2026-118', dateFacture: `${annee}-09-20`,
  pieceDocumentId: await pieceFictive('piece_comptable'), modeleReglement: '30JFM', lignes: [{ modele: 'INFORMATIQUE', libelle: 'Serveurs', montantHT: 9_000_000, codeTaxe: 'TVA' }] }));
await valider(chef, serveurs.demandeValidation);
await valider(c.daf, serveurs.demandeValidation);
const srv = (await getPool().query('SELECT id FROM immobilisation WHERE fiche_imputation_id = $1', [serveurs.ficheId])).rows[0].id;
await transaction(comptable.utilisateurId, q => completerBien(q, comptable, srv, { dateMiseEnService: `${annee}-10-01`, localisation: { lieu: 'Salle serveurs, siège' } }));
await transaction(comptable.utilisateurId, async q => saisirFactureAchat(q, comptable, { fournisseurTiersId: fournisseur, numeroFacture: 'IT-2026-131', dateFacture: aujourdhui(),
  pieceDocumentId: await pieceFictive('piece_comptable'), modeleReglement: '30J', lignes: [{ modele: 'FOURNITURES', libelle: 'Papier et toner', montantHT: 1_500_000, codeTaxe: 'TVA' }] }));

console.log('Relevé BICIGUI importé : deux opérations rapprochées, des frais à comptabiliser…');
const { importerReleve, lireReleve } = await import('../src/modules/finances/rapprochement.js');
const { creerFicheImputation: fiche } = await import('../src/modules/finances/saisie.js');
const jour = (n: number) => ajouterJours(aujourdhui(), -n);
for (const [montant, reference, n] of [[25_000_000, 'VIR-DOT-2026', 5], [-1_770_000, 'CHQ-0007', 3], [-400_000, 'LOYER-NOV', 2]] as const) {
  const f = await transaction(comptable.utilisateurId, async q => fiche(q, comptable, { journal: 'OD', date: jour(n), reference, libelle: `Mouvement ${reference}`, pieceDocumentId: await pieceFictive('piece_comptable'),
    lignes: montant > 0 ? [{ compte: '5621', libelle: reference, debit: montant, credit: 0 }, { compte: '471', libelle: reference, debit: 0, credit: montant }]
      : [{ compte: '6321', libelle: reference, debit: -montant, credit: 0 }, { compte: '5621', libelle: reference, debit: 0, credit: -montant }] }));
  await valider(chef, f.demandeValidation);
  await valider(c.daf, f.demandeValidation);
}
const fmt = (d: string) => d.split('-').reverse().join('/');
await transaction(c.tresorier.utilisateurId, q => importerReleve(q, c.tresorier, 'BICI', lireReleve([
  `${fmt(jour(4))};Virement reçu;25000000;VIR-DOT-2026`, `${fmt(jour(2))};Chèque 0007;-1770000;`, `${fmt(jour(1))};Frais de tenue de compte;-25000;FR-NOV`].join('\n'))));

console.log('Canal digital : bureau 90, cellule, un dossier payé en ligne à émettre…');
const ligne = await import('../src/modules/production/enLigne.js');
const dossiersMod = await import('../src/modules/production/dossiers.js');
await utilisateur(c.admin, 'canal.digital', [{ code: 'CANAL_DIGITAL' }], c.dg);
await transaction(c.resp1.utilisateurId, q => ligne.installerCanalDigital(q, c.resp1, { code: '90', nom: 'Canal digital', adresse: 'Siège, Kaloum' }));
{
  const client = new Acteur(null);
  const tel = '+224661234567';
  const codeSms = () => sms.dernier(tel)!.texte.match(/(\d{6})/)![1]!;
  const id = await transaction(null, q => ligne.identifier(q, client, { nom: 'SYLLA', prenoms: 'Mariama', dateNaissance: '1992-08-14', telephone: tel, sexe: 'F' }));
  await transaction(null, q => ligne.confirmerIdentification(q, client, id.tiersId, codeSms()));
  const d = await transaction(null, q => ligne.ouvrirDossierEnLigne(q, client, id.tiersId, { formuleId: c.formuleId, codePrescripteur: 'KARAMOKO' }));
  await transaction(null, q => dossiersMod.tarifierDossier(q, client, d.id));
  const r = await transaction(null, q => dossiersMod.presenterRecapitulatif(q, client, d.id));
  await transaction(null, q => dossiersMod.accepterRecapitulatif(q, client, d.id, r.documentId, codeSms()));
  const p = await ligne.demanderPaiement(getPool(), id.tiersId, d.id, { operateur: 'OM', telephone: tel });
  await transaction(null, q => ligne.confirmerPaiement(q, client, { reference: p.reference, operateur: 'OM', montant: p.montant!, referenceExterne: 'OM-778812' }));
}

console.log('Impayé : prime supplémentaire d\'un avenant de correction, mise en demeure à valider…');
{
  const { proposerCorrection } = await import('../src/modules/production/vieContrat.js');
  const { traiterImpayes } = await import('../src/modules/production/nonPaiement.js');
  // Deuxième tranche de tarif (46-65 ans) pour qu'une correction de date de naissance change la prime
  await getPool().query(`UPDATE tarif SET age_max = 45 WHERE formule_id = $1 AND qualite = 'ASSURE_PRINCIPAL'`, [c.formuleId]);
  await getPool().query(`INSERT INTO tarif (formule_id, qualite, age_min, age_max, prime_nette, date_effet) SELECT formule_id, qualite, 46, 65, 6290000, date_effet FROM tarif WHERE formule_id = $1 AND qualite = 'ASSURE_PRINCIPAL'`, [c.formuleId]);
  const keita = (await getPool().query(`SELECT id FROM police_assure WHERE police_id = $1 AND qualite = 'ASSURE_PRINCIPAL'`, [polices[1]!.policeId])).rows[0].id;
  const prop = await transaction(c.agentU.utilisateurId, q => proposerCorrection(q, c.agentU, polices[1]!.policeId, { policeAssureId: keita, dateNaissance: '1970-03-03', motif: 'Erreur sur l\'année de naissance' }));
  await valider(c.gest, prop.demandeValidation);
  await transaction(null, q => traiterImpayes(q, new Acteur(null), ajouterJours(aujourdhui(), 10)));
}

console.log('Santé : nomenclatures, clinique agréée avec son administrateur et un médecin, pharmacie en agrément…');
{
  const { creerTiers } = await import('../src/modules/referentiels/tiers.js');
  const { proposerCoordonnee } = await import('../src/modules/referentiels/coordonnees.js');
  const { GardienLocal, MoteurChiffrement } = await import('../src/moteurs/chiffrement.js');
  const { randomBytes } = await import('node:crypto');
  const { importer } = await import('../src/modules/sante/nomenclatures.js');
  const sante = await import('../src/modules/sante/prestataires.js');
  const gestS = await utilisateur(c.admin, 'gest.sante', [{ code: 'GEST_SANTE' }], c.dg);
  const mc = await utilisateur(c.admin, 'medecin.conseil', [{ code: 'MEDECIN_CONSEIL' }], c.dg);
  await transaction(gestS.utilisateurId, q => importer(q, gestS, 'ACTES', ['C01;Consultation de médecine générale;CONSULTATION', 'C02;Consultation de spécialiste;CONSULTATION;Pédiatrie',
    'B01;Numération formule sanguine;ANALYSE', 'B02;Goutte épaisse (paludisme);ANALYSE', 'R01;Radiographie thoracique;IMAGERIE', 'E01;Échographie abdominale;IMAGERIE',
    'H01;Journée d\'hospitalisation;HOSPITALISATION', 'T01;Téléconsultation;TELECONSULTATION'].join('\n')));
  await transaction(gestS.utilisateurId, q => importer(q, gestS, 'MEDICAMENTS', ['AMOX500;Amoxicilline 500 mg gélules;amoxicilline;oui;oui;3', 'PARA500;Paracétamol 500 mg comprimés;paracétamol;oui;oui;4',
    'ARTE80;Artéméther-luméfantrine 80/480;artéméther-luméfantrine;oui;oui;2'].join('\n')));
  const chiffre = new MoteurChiffrement(new GardienLocal(randomBytes(32)));
  const structure = async (nom: string, type: string, tarifs: [string, number][], admin?: { identifiant: string; nom: string; tel: string }) => {
    const tiersId = await transaction(gestS.utilisateurId, q => creerTiers(q, gestS, { nature: 'MORALE', nom, telephone: `+2246${String(Math.floor(Math.random() * 1e8)).padStart(8, '0')}`, adresse: 'Kaloum, Conakry' }));
    const p = await transaction(gestS.utilisateurId, q => sante.creerPrestataire(q, gestS, { tiersId, type, latitude: 9.5092, longitude: -13.7122 }));
    for (const [acte, tarif] of tarifs) await transaction(gestS.utilisateurId, q => sante.ajouterTarif(q, gestS, p.id, { acteCode: acte, tarif, dateEffet: '2020-01-01' }));
    if (type === 'PHARMACIE') for (const [m, t] of [['AMOX500', 6_000], ['PARA500', 1_500], ['ARTE80', 18_000]] as const) await transaction(gestS.utilisateurId, q => sante.ajouterTarif(q, gestS, p.id, { medicamentCode: m, tarif: t, dateEffet: '2020-01-01' }));
    if (!admin) return p;
    await transaction(gestS.utilisateurId, async q => sante.modifierPrestataire(q, gestS, p.id, { conventionDocumentId: await pieceFictive('prestataire') }));
    const co = await transaction(gestS.utilisateurId, q => proposerCoordonnee(q, gestS, chiffre, { tiersId, type: 'BANQUE', etablissement: 'Ecobank', numero: 'GN0012345678901234', intitule: nom }));
    await valider(comptable, co.demandeValidation);
    const resp = await transaction(gestS.utilisateurId, q => creerTiers(q, gestS, { nature: 'PHYSIQUE', nom: admin.nom, prenoms: 'Responsable', telephone: admin.tel }));
    const a = await transaction(gestS.utilisateurId, q => sante.proposerAgrementPrestataire(q, gestS, p.id, { tiersId: resp, identifiant: admin.identifiant, motDePasse: MDP }));
    await valider(mc, a.demandeValidation);
    await valider(c.daf, a.demandeValidation);
    return { ...p, admin: new Acteur(a.administrateurId) };
  };
  const clinique = await structure('CLINIQUE PASTEUR', 'CLINIQUE', [['C01', 150_000], ['C02', 250_000], ['H01', 600_000]], { identifiant: 'admin.clinique', nom: 'BARRY', tel: '+224628001122' }) as { id: string; admin: InstanceType<typeof Acteur> };
  const m = await transaction(clinique.admin.utilisateurId, async q => sante.ajouterProfessionnel(q, clinique.admin, {
    nom: 'CAMARA', prenoms: 'Fatoumata', telephone: '+224628334455', typePiece: 'CNI', numeroPiece: 'CNI-77812', profession: 'MEDECIN', specialite: 'Médecine générale',
    numeroOrdre: 'ONMG-2011-0457', diplomeDocumentId: await pieceFictive('prestataire'), pieceDocumentId: await pieceFictive('prestataire'), identifiant: 'dr.camara', motDePasse: MDP }));
  await valider(mc, m.demandeAgrement!);
  // Pharmacie agréée et son pharmacien (sous-lot 3.5)
  const officine = await structure('PHARMACIE CAMAYENNE', 'PHARMACIE', [], { identifiant: 'admin.pharmacie', nom: 'SOW', tel: '+224628556677' }) as { id: string; admin: InstanceType<typeof Acteur> };
  const ph = await transaction(officine.admin.utilisateurId, async q => sante.ajouterProfessionnel(q, officine.admin, {
    nom: 'DIALLO', prenoms: 'Mariama', telephone: '+224628778899', typePiece: 'CNI', numeroPiece: 'CNI-88120', profession: 'PHARMACIEN',
    numeroOrdre: 'ONPG-2015-0112', diplomeDocumentId: await pieceFictive('prestataire'), pieceDocumentId: await pieceFictive('prestataire'), identifiant: 'ph.diallo', motDePasse: MDP }));
  await valider(mc, ph.demandeAgrement!);
  await structure('PHARMACIE DU NIGER', 'PHARMACIE', [['C01', 1]].slice(0, 0) as [string, number][]);
}

console.log('Cartes : une carte physique demandée, une imprimée à remettre…');
{
  const cartes = await import('../src/modules/sante/cartes.js');
  const idCarte = async (policeId: string) => (await getPool().query(`SELECT c.id FROM carte_assure c JOIN police_assure pa ON pa.id = c.police_assure_id WHERE pa.police_id = $1 AND c.statut = 'ACTIVE' ORDER BY pa.rang_carte LIMIT 1`, [policeId])).rows[0].id as string;
  const a = await idCarte(polices[2]!.policeId), b = await idCarte(polices[3]!.policeId);
  await transaction(c.agentU.utilisateurId, q => cartes.demanderCartePhysique(q, c.agentU, a, { lieu: 'BUREAU', bureauId: c.bureau }));
  await transaction(c.agentU.utilisateurId, q => cartes.demanderCartePhysique(q, c.agentU, b, { lieu: 'SIEGE', office: true }));
  await transaction(c.gest.utilisateurId, q => cartes.imprimerCarte(q, c.gest, b));
}

console.log('Prises en charge et facturation : une clôturée avec ordonnance et bon d\'analyses, sa facture mensuelle, une téléconsultation réservée, un accident à qualifier et une urgence à confirmer par le médecin-conseil…');
{
  const pec = await import('../src/modules/sante/prisesEnCharge.js');
  const { Refus } = await import('../src/modules/auth/service.js');
  const dr = new Acteur((await getPool().query(`SELECT id FROM utilisateur WHERE identifiant = 'dr.camara'`)).rows[0].id);
  // Entrée au contrat il y a 60 jours : carence de 30 jours acquise
  const carte = async (policeId: string) => {
    await getPool().query(`UPDATE police_assure SET date_entree = current_date - 60 WHERE police_id = $1`, [policeId]);
    return (await getPool().query(`SELECT c.id, t.telephone FROM carte_assure c JOIN police_assure pa ON pa.id = c.police_assure_id JOIN tiers t ON t.id = pa.tiers_id
      WHERE pa.police_id = $1 AND c.statut = 'ACTIVE' ORDER BY pa.rang_carte LIMIT 1`, [policeId])).rows[0] as { id: string; telephone: string };
  };
  const ouvrirAvecCode = async (k: { id: string; telephone: string }, accident?: { circonstances: string }) => {
    await transaction(dr.utilisateurId, q => pec.demanderCode(q, dr, k.id));
    const code = sms.dernier(k.telephone)!.texte.match(/code (\d{6})/)![1]!;
    const p = await transaction(dr.utilisateurId, q => pec.ouvrir(q, dr, { carteId: k.id, code, accident }));
    if (p instanceof Refus) throw p.erreur;
    return p;
  };
  const k1 = await carte(polices[0]!.policeId), k2 = await carte(polices[1]!.policeId);
  const p1 = await ouvrirAvecCode(k1);
  await transaction(dr.utilisateurId, q => pec.ajouterActe(q, dr, p1.id, { acteCode: 'C01' }));
  await transaction(dr.utilisateurId, q => pec.ajouterActe(q, dr, p1.id, { acteCode: 'B02', montant: 45_000 }));
  // Carnet : codification CIM-10 (extrait), diagnostic et allergie inscrits par le médecin
  await getPool().query(`INSERT INTO diagnostic (code, libelle, categorie_sensible) VALUES ('B54', 'Paludisme, sans précision', false), ('J03.9', 'Amygdalite aiguë, sans précision', false),
    ('I10', 'Hypertension essentielle (primitive)', false), ('E11.9', 'Diabète de type 2, sans complication', false), ('B24', 'Maladie due au VIH, sans précision', true), ('F32.9', 'Épisode dépressif, sans précision', true)`);
  const carnet = await import('../src/modules/sante/carnet.js');
  await transaction(dr.utilisateurId, q => carnet.ecrire(q, dr, p1.id, { type: 'DIAGNOSTIC', code: 'B54', texte: 'Fièvre à 39 °C depuis 48 heures, goutte épaisse positive' }));
  await transaction(dr.utilisateurId, q => carnet.ecrire(q, dr, p1.id, { type: 'ALLERGIE', texte: 'Allergie à la pénicilline (urticaire)' }));
  const ord = await import('../src/modules/sante/ordonnances.js');
  await transaction(dr.utilisateurId, q => ord.prescrire(q, dr, p1.id, { lignes: [{ medicamentCode: 'ARTE80', posologie: '4 comprimés matin et soir pendant 3 jours', quantite: 1 },
    { medicamentCode: 'PARA500', posologie: '1 comprimé toutes les 6 heures si fièvre', quantite: 2 }] }));
  await transaction(dr.utilisateurId, q => ord.prescrireExamens(q, dr, p1.id, { type: 'ANALYSE', actes: ['B01'] }));
  await transaction(dr.utilisateurId, q => pec.cloturer(q, dr, p1.id));
  const p2 = await ouvrirAvecCode(k2, { circonstances: 'Chute à moto, plaie à l\'avant-bras' });
  await transaction(dr.utilisateurId, q => pec.ajouterActe(q, dr, p2.id, { acteCode: 'C01' }));
  const k3 = await carte(polices[2]!.policeId);
  const u = await transaction(dr.utilisateurId, q => pec.ouvrirUrgence(q, dr, { carteId: k3.id, motif: 'Assuré inconscient admis aux urgences', photoComparee: true }));
  await transaction(dr.utilisateurId, q => pec.ajouterActe(q, dr, u.id, { acteCode: 'C01', urgent: true }));
  // Téléconsultation : la clinique a l'option, dr.camara est habilitée, créneaux demain, un rendez-vous pris en ligne
  const tele = await import('../src/modules/sante/teleconsultation.js');
  const pres = await import('../src/modules/sante/prestataires.js');
  const gestS = new Acteur((await getPool().query(`SELECT id FROM utilisateur WHERE identifiant = 'gest.sante'`)).rows[0].id);
  const ex = (await getPool().query(`SELECT professionnel_id, prestataire_id FROM exercice_professionnel WHERE utilisateur_id = $1`, [dr.utilisateurId])).rows[0];
  await transaction(gestS.utilisateurId, q => pres.definirOption(q, gestS, ex.prestataire_id, { option: 'TELECONSULTATION', actif: true }));
  await transaction(gestS.utilisateurId, q => pres.habiliterTeleconsultation(q, gestS, ex.professionnel_id, true));
  await transaction(gestS.utilisateurId, q => pres.ajouterTarif(q, gestS, ex.prestataire_id, { acteCode: 'T01', tarif: 75_000, dateEffet: '2020-01-01' }));
  // Garantie téléconsultation ajoutée à la formule du jeu d'essai (le produit de test n'en a pas)
  await getPool().query(`INSERT INTO garantie SELECT (jsonb_populate_record(NULL::garantie, to_jsonb(g) || jsonb_build_object('id', gen_random_uuid(), 'code', 'TELE',
    'libelle', 'Téléconsultation', 'type', 'TELECONSULTATION', 'carence_jours', 0, 'plafond', 500000, 'nombre_actes', 6, 'familles_actes', NULL))).* FROM garantie g WHERE g.formule_id = $1 AND g.type = 'FRAIS_SOINS' LIMIT 1`, [c.formuleId]);
  const demain = new Date(Date.now() + 86_400_000).toISOString().slice(0, 10);
  await transaction(dr.utilisateurId, q => tele.publierCreneaux(q, dr, { debut: `${demain}T09:00:00Z`, fin: `${demain}T12:00:00Z`, dureeMinutes: 20 }));
  const cr = (await tele.creneauxDisponibles(getPool()))[1]!;
  const kKeita = (await getPool().query(`SELECT c.id, p.souscripteur_id FROM carte_assure c JOIN police_assure pa ON pa.id = c.police_assure_id JOIN police p ON p.id = pa.police_id WHERE p.id = $1 AND c.statut = 'ACTIVE' LIMIT 1`, [polices[1]!.policeId])).rows[0];
  await transaction(null, q => tele.reserverRdv(q, new Acteur(null), { creneauId: cr.id, carteId: kKeita.id, motif: 'Toux depuis une semaine', clientTiersId: kKeita.souscripteur_id }));
  // Annuaire et mode dégradé : localisation des structures, numéro et PIN de la clinique (PIN 4821)
  const officineId = (await getPool().query(`SELECT p.id FROM prestataire p JOIN tiers t ON t.id = p.tiers_id WHERE t.nom = 'PHARMACIE CAMAYENNE'`)).rows[0].id;
  await transaction(gestS.utilisateurId, q => pres.modifierPrestataire(q, gestS, ex.prestataire_id, { ville: 'Conakry', quartier: 'Kaloum', telephoneModeDegrade: '+224628001199' }));
  await transaction(gestS.utilisateurId, q => pres.modifierPrestataire(q, gestS, officineId, { ville: 'Conakry', quartier: 'Camayenne', latitude: 9.5336, longitude: -13.6801 }));
  const adminClinique = new Acteur((await getPool().query(`SELECT id FROM utilisateur WHERE identifiant = 'admin.clinique'`)).rows[0].id);
  const degrade = await import('../src/modules/sante/modeDegrade.js');
  await transaction(adminClinique.utilisateurId, q => degrade.definirPin(q, adminClinique, '4821'));
  // Facture mensuelle de la clinique (préparée le 1er du mois ; ici pour le mois en cours)
  const fac = await import('../src/modules/sante/factures.js');
  await transaction(null, q => fac.etablirFacturesMensuelles(q, new Acteur(null), aujourdhui().slice(0, 7)));
}

console.log('Contrats collectifs : produit d\'entreprise, un contrat émis (virement intégral), un autre en attente de paiement…');
{
  const { proposerCatalogue, formuleEnVigueur } = await import('../src/modules/catalogue/service.js');
  const { creerTiers } = await import('../src/modules/referentiels/tiers.js');
  const col = await import('../src/modules/production/collectif.js');
  const comite = new Acteur((await getPool().query(`SELECT id FROM utilisateur WHERE identifiant = 'comite'`)).rows[0].id);
  const modele = async (code: string) => (await getPool().query(`SELECT id FROM modele_document WHERE code = $1`, [code])).rows[0].id;
  const taxe = (await getPool().query(`SELECT id FROM code_taxe WHERE code = 'TPA'`)).rows[0].id;
  const soins = (plafond: number) => ({ code: 'SOINS', libelle: 'Frais de soins', type: 'FRAIS_SOINS', tauxPriseEnCharge: 0.8, carenceJours: 0, beneficiaires: 'VICTIME', modeCalcul: 'COUT_REEL', plafond });
  const deces = { code: 'DECES', libelle: 'Décès accidentel', type: 'DECES', tauxPriseEnCharge: 1, carenceJours: 0, beneficiaires: 'AYANTS_DROIT', modeCalcul: 'FORFAIT', capital: 20_000_000, ageMinDeces: 12 };
  const tarifs = [{ qualite: 'ADULTE', ageMin: 18, ageMax: 65, primeNette: 1 }];
  const dp = await transaction(c.gest.utilisateurId, async q => proposerCatalogue(q, c.gest, { type: 'CREER_PRODUIT', dateEffet: aujourdhui(), produit: {
    code: '40', libelle: 'Santé entreprise', brancheBcrg: 'MALADIE', typeCouverture: 'FAMILLE', typeContrat: 'COLLECTIF', ageMin: 18, ageMax: 65,
    modeleCgId: await modele('CONDITIONS_GENERALES'), modeleCpId: await modele('BULLETIN_ADHESION'), taxes: [taxe],
    formules: [{ code: 'CADRE', libelle: 'Cadres', composition: { conjointsMax: 1, enfantsMax: 6, personnesMax: 8 }, accessoires: 50_000, ticketModerateur: 0.2, plafondAnnuelPersonne: 10_000_000, garanties: [soins(8_000_000), deces], tarifs },
      { code: 'EMPLOYE', libelle: 'Employés', composition: { conjointsMax: 1, enfantsMax: 6, personnesMax: 8 }, accessoires: 50_000, ticketModerateur: 0.2, plafondAnnuelPersonne: 3_000_000, garanties: [soins(2_000_000), deces], tarifs }],
  } }, 'Produit collectif'));
  await valider(comite, dp.id);
  const cadre = (await formuleEnVigueur(getPool(), dp.objet_id, 'CADRE', aujourdhui())).id, employe = (await formuleEnVigueur(getPool(), dp.objet_id, 'EMPLOYE', aujourdhui())).id;
  const contrat = async (nom: string, tel: string, liste: string[]) => {
    const s = await transaction(c.admin.utilisateurId, q => creerTiers(q, c.admin, { nature: 'MORALE', nom, telephone: tel, adresse: 'Conakry' }));
    const rep = await transaction(c.admin.utilisateurId, q => creerTiers(q, c.admin, { nature: 'PHYSIQUE', nom: `DRH ${nom.split(' ').pop()}`, prenoms: 'Responsable', telephone: tel.replace(/.$/, '9'), date_naissance: '1978-01-01' }));
    const p = await transaction(c.gest.utilisateurId, q => col.proposerContratCollectif(q, c.gest, { souscripteurId: s, produitId: dp.objet_id, bureauId: c.bureau, titulaireId: c.agent, dateEffet: aujourdhui(),
      natureLien: 'Salariés', adhesionObligatoire: true, colleges: [{ code: 'CAD', libelle: 'Cadres', formuleId: cadre, tarifAdulte: 1_200_000, tarifEnfant: 400_000 }, { code: 'EMP', libelle: 'Employés', formuleId: employe, tarifAdulte: 600_000, tarifEnfant: 200_000 }],
      representants: [{ tiersId: rep, fonction: 'Directeur des ressources humaines', gereEffectif: true, declarant: true }] }));
    await transaction(c.gest.utilisateurId, q => col.importerListe(q, c.gest, p.policeId, liste.join('\n')));
    const ap = await transaction(c.gest.utilisateurId, q => col.emettreAppelPrime(q, c.gest, p.policeId));
    return { ...p, ap };
  };
  const a = await contrat('SOCIETE MINIERE DE BOKE', '+224621500100', ['CAMARA;Sekou;1980-01-01;+224622200001;CAD;Salariés;ADHERENT', 'CAMARA;Awa;2016-01-01;;CAD;Salariés;ENFANT;1',
    'BAH;Oumar;1993-01-01;+224622200002;EMP;Salariés;ADHERENT', 'SOUMAH;Mariama;1991-05-05;+224622200003;EMP;Salariés;ADHERENT']);
  await transaction(c.tresorier.utilisateurId, q => col.recevoirPaiementAppel(q, c.tresorier, a.ap.appelId, { montant: a.ap.montant, moyen: 'BANQUE', banque: 'OM', reference: 'VIR-SMB-001' }));
  const b = await contrat('TRANSPORTS DU KALOUM', '+224621500200', ['KEITA;Lansana;1985-02-02;+224622300001;EMP;Salariés;ADHERENT', 'KEITA;Fanta;1987-03-03;;EMP;Salariés;CONJOINT;1']);
  await transaction(c.tresorier.utilisateurId, q => col.recevoirPaiementAppel(q, c.tresorier, b.ap.appelId, { montant: 1_000_000, moyen: 'BANQUE', banque: 'OM', reference: 'VIR-TK-001' }));
}

console.log('Sinistres : gestionnaire, accident de travail déclaré par le DRH de la SOCIETE MINIERE DE BOKE (assisté par l\'agent), pièces manquantes…');
{
  const decl = await import('../src/modules/sinistres/declaration.js');
  await utilisateur(c.admin, 'gest.sinistres', [{ code: 'GEST_SINISTRES' }], c.dg);
  // Second gestionnaire : valide les décisions instruites par le premier (SIN-RG-024)
  await utilisateur(c.admin, 'chef.sinistres', [{ code: 'GEST_SINISTRES' }], c.dg);
  const x = (await getPool().query(`SELECT p.id AS police_id, r.tiers_id AS rep, (SELECT ad.tiers_id FROM adhesion ad JOIN tiers t ON t.id = ad.tiers_id WHERE ad.police_id = p.id AND t.nom = 'BAH') AS victime, tr.telephone
    FROM police p JOIN tiers s ON s.id = p.souscripteur_id JOIN representant_collectif r ON r.police_id = p.id JOIN tiers tr ON tr.id = r.tiers_id WHERE s.nom = 'SOCIETE MINIERE DE BOKE'`)).rows[0];
  await getPool().query('UPDATE tiers SET telephone_verifie = true WHERE id = $1', [x.rep]);
  const d = await transaction(c.agentU.utilisateurId, q => decl.preparerDeclaration(q, c.agentU, { declarantTiersId: x.rep, policeId: x.police_id, victimeId: x.victime, type: 'ACCIDENT_SOINS',
    dateEvenement: aujourdhui(), lieu: 'Carrière de Sangarédi', circonstances: 'Chute d\'un engin lors du chargement ; fracture du poignet, soigné au centre de santé de la mine.' }, { assiste: true }));
  const code = sms.dernier(x.telephone)!.texte.match(/code (\d{6})/)![1]!;
  await transaction(c.agentU.utilisateurId, q => decl.confirmerDeclaration(q, c.agentU, d.declarationId, code));
}

// Comptes utilisables sans activation ni second facteur en développement (voir SECOND_FACTEUR_DISPENSE)
await getPool().query(`UPDATE utilisateur SET statut = 'ACTIF' WHERE statut <> 'ACTIF'`);
const comptes = (await getPool().query(`SELECT identifiant FROM utilisateur ORDER BY identifiant`)).rows.map(r => r.identifiant);
console.log(`\nJeu d'essai prêt. Mot de passe de tous les comptes : ${MDP}\nComptes : ${comptes.join(', ')}`);
console.log(`Pour se connecter sans second facteur : SECOND_FACTEUR_DISPENSE=${comptes.join(',')} dans .env, puis redémarrer le serveur.`);
void valider; void chef;
await fermer();
