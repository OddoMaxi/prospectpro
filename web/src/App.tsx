/** Routes du back-office ; toute page hors connexion exige une session ouverte. */
import { PageSmsDeTest } from './pages/SmsDeTest';
import { PageCollectifs, PageFicheCollectif } from './pages/production/Collectifs';
import { PageAnnuaire } from './enligne/Annuaire';
import { PageCorbeilleSinistres, PageDeclarationSinistre, PageFicheSinistre } from './pages/sinistres/Sinistres';
import { Navigate, Route, Routes, useLocation } from 'react-router-dom';
import { Coquille } from './noyau/Coquille';
import { Chargement, Message, Page } from './noyau/composants';
import { useSession } from './noyau/session';
import { Connexion } from './pages/Connexion';
import { PageAccueil } from './pages/Accueil';
import { PageValidations } from './pages/Validations';
import { PageCompagnie } from './pages/administration/Compagnie';
import { PageOrganigramme } from './pages/administration/Organigramme';
import { PageUtilisateurs } from './pages/administration/Utilisateurs';
import { PageProfils } from './pages/administration/Profils';
import { PageDelegations } from './pages/administration/Delegations';
import { PageParametres } from './pages/administration/Parametres';
import { PageAudit } from './pages/administration/Audit';
import { PageExploitation } from './pages/administration/Exploitation';
import { PageNouveauTiers, PageTiers } from './pages/referentiels/Tiers';
import { PageFicheTiers } from './pages/referentiels/FicheTiers';
import { PageBureaux, PageModeles, PageNomenclatures, PagePlanComptes } from './pages/referentiels/Divers';
import { PageCatalogue } from './pages/production/Catalogue';
import { PageReclamations } from './pages/production/Reclamations';
import { PageFichePolice, PagePolices, PageRenouvellements } from './pages/production/Polices';
import { PageIntervenants } from './pages/commercial/Intervenants';
import { PageComptesProduction } from './pages/commercial/ComptesProduction';
import { PageFacturesCommissions } from './pages/commercial/FacturesCommissions';
import { PageApprovisionnements, PageJourneeComptable, PagePaiements } from './pages/finances/Tresorerie';
import { PageFichesImputation } from './pages/comptabilite/Saisie';
import { PageEditions, PageInterrogation, PageSchemas } from './pages/comptabilite/Etats';
import { PageClotures, PageDeclarations } from './pages/comptabilite/Cloture';
import { PageEtatsBcrg } from './pages/comptabilite/EtatsBcrg';
import { PageAnalytique } from './pages/comptabilite/Analytique';
import { PageTableauxDeBord } from './pages/pilotage/TableauxDeBord';
import { PageFacturesAchat } from './pages/comptabilite/Achats';
import { PageRapprochement } from './pages/finances/Rapprochement';
import { SouscriptionEnLigne } from './enligne/SouscriptionEnLigne';
import { PageCanalDigital } from './pages/commercial/CanalDigital';
import { PageAlertesConformite, PageImpayes } from './pages/production/Impayes';
import { PageCriblage, PageDeclarations as PageDeclarationsSoupcon, PageDonneesPersonnelles, PageVigilance } from './pages/conformite/Conformite';
import { PageFichePrestataire, PageNomenclaturesSante, PagePrestataires, PageProfessionnels } from './pages/sante/Prestataires';
import { PortailPrestataire } from './prestataire/Portail';
import { PageCartes } from './pages/sante/Cartes';
import { PageAccords } from './pages/sante/Accords';
import { PageControleFactures } from './pages/sante/Factures';
import { PageFicheImmobilisation, PageImmobilisations } from './pages/comptabilite/Immobilisations';
import { ApplicationAgent, ROLES_RESEAU } from './agent/Agent';
import { PageCartesPro, PageMouvementsPortefeuille, PagePrescripteurs, PageVerificationCarte } from './pages/commercial/Reseau';

function Protege({ droit, children }: { droit?: string; children: JSX.Element }) {
  const { peut } = useSession();
  if (droit && !peut(droit)) return <Page titre="Accès refusé"><Message type="erreur">Cette fonction ne fait pas partie de vos droits.</Message></Page>;
  return children;
}

export function App() {
  const { moi, pret } = useSession();
  const lieu = useLocation();
  if (!pret) return <div className="contenu"><Chargement /></div>;
  return (
    <Routes>
      <Route path="/connexion" element={<Connexion />} />
      <Route path="/verification/carte/:jeton" element={<PageVerificationCarte />} />
      <Route path="/souscrire" element={<SouscriptionEnLigne />} />
      <Route path="/annuaire" element={<PageAnnuaire />} />
      <Route path="/sms-de-test" element={<PageSmsDeTest />} />
      <Route path="/agent/*" element={moi ? <ApplicationAgent /> : <Navigate to="/connexion" replace state={{ depuis: lieu.pathname }} />} />
      <Route path="/prestataire/*" element={moi ? <PortailPrestataire /> : <Navigate to="/connexion" replace state={{ depuis: lieu.pathname }} />} />
      <Route element={moi ? <Coquille /> : <Navigate to="/connexion" replace state={{ depuis: lieu.pathname }} />}>
        {/* Les intervenants du réseau commercial arrivent sur l'application agent */}
        <Route index element={moi && ROLES_RESEAU.includes(moi.type_compte) ? <Navigate to="/agent" replace /> : moi && ['ADMIN_PRESTATAIRE', 'PROFESSIONNEL_SANTE'].includes(moi.type_compte) ? <Navigate to="/prestataire" replace /> : <PageAccueil />} />
        <Route path="validations" element={<PageValidations />} />
        <Route path="administration/compagnie" element={<Protege droit="SOCIETE:CONSULTER"><PageCompagnie /></Protege>} />
        <Route path="administration/organigramme" element={<Protege droit="ORGANISATION:CONSULTER"><PageOrganigramme /></Protege>} />
        <Route path="administration/utilisateurs" element={<Protege droit="UTILISATEURS:CONSULTER"><PageUtilisateurs /></Protege>} />
        <Route path="administration/profils" element={<Protege droit="UTILISATEURS:CONSULTER"><PageProfils /></Protege>} />
        <Route path="administration/delegations" element={<Protege droit="DELEGATIONS:CONSULTER"><PageDelegations /></Protege>} />
        <Route path="administration/parametres" element={<Protege droit="PARAMETRES:CONSULTER"><PageParametres /></Protege>} />
        <Route path="administration/audit" element={<Protege droit="AUDIT:CONSULTER"><PageAudit /></Protege>} />
        <Route path="administration/exploitation" element={<Protege droit="AUDIT:CONSULTER"><PageExploitation /></Protege>} />
        <Route path="referentiels/tiers" element={<Protege droit="TIERS:CONSULTER"><PageTiers /></Protege>} />
        <Route path="referentiels/tiers/nouveau" element={<Protege droit="TIERS:CREER"><PageNouveauTiers /></Protege>} />
        <Route path="referentiels/tiers/:id" element={<Protege droit="TIERS:CONSULTER"><PageFicheTiers /></Protege>} />
        <Route path="referentiels/nomenclatures" element={<Protege droit="NOMENCLATURES:CONSULTER"><PageNomenclatures /></Protege>} />
        <Route path="referentiels/modeles" element={<Protege droit="MODELES:CONSULTER"><PageModeles /></Protege>} />
        <Route path="commercial/bureaux" element={<Protege droit="BUREAUX:CONSULTER"><PageBureaux /></Protege>} />
        <Route path="production/catalogue" element={<Protege droit="CATALOGUE:CONSULTER"><PageCatalogue /></Protege>} />
        <Route path="production/reclamations" element={<Protege droit="RECLAMATIONS:CONSULTER"><PageReclamations /></Protege>} />
        <Route path="comptabilite/plan" element={<Protege droit="PLAN_COMPTES:CONSULTER"><PagePlanComptes /></Protege>} />
        <Route path="commercial/intervenants" element={<Protege droit="AGREMENT:CONSULTER"><PageIntervenants /></Protege>} />
        <Route path="commercial/prescripteurs" element={<Protege droit="AGREMENT:CONSULTER"><PagePrescripteurs /></Protege>} />
        <Route path="commercial/cartes" element={<Protege droit="CARTE_PRO:CONSULTER"><PageCartesPro /></Protege>} />
        <Route path="sante/prestataires" element={<Protege droit="PRESTATAIRES:CONSULTER"><PagePrestataires /></Protege>} />
        <Route path="sante/prestataires/:id" element={<Protege droit="PRESTATAIRES:CONSULTER"><PageFichePrestataire /></Protege>} />
        <Route path="sante/professionnels" element={<Protege droit="PRESTATAIRES:CONSULTER"><PageProfessionnels /></Protege>} />
        <Route path="sante/factures" element={<Protege droit="FACTURE_PRESTATAIRE:CONSULTER"><PageControleFactures /></Protege>} />
        <Route path="sante/accords" element={<Protege droit="ACCORD_PREALABLE:CONSULTER"><PageAccords /></Protege>} />
        <Route path="sante/cartes" element={<Protege droit="CARTES_ASSURE:CONSULTER"><PageCartes /></Protege>} />
        <Route path="sante/nomenclatures" element={<Protege droit="NOMENCLATURES:CONSULTER"><PageNomenclaturesSante /></Protege>} />
        <Route path="sinistres" element={<Protege droit="DECISION_SINISTRE:CONSULTER"><PageCorbeilleSinistres /></Protege>} />
        <Route path="sinistres/declaration" element={<Protege droit="DECISION_SINISTRE:CREER"><PageDeclarationSinistre /></Protege>} />
        <Route path="sinistres/:id" element={<Protege droit="DECISION_SINISTRE:CONSULTER"><PageFicheSinistre /></Protege>} />
        <Route path="production/impayes" element={<Protege droit="AVENANT:CONSULTER"><PageImpayes /></Protege>} />
        <Route path="conformite/alertes" element={<Protege droit="ALERTES_CONFORMITE:CONSULTER"><PageAlertesConformite /></Protege>} />
        <Route path="conformite/vigilance" element={<Protege droit="VIGILANCE:CONSULTER"><PageVigilance /></Protege>} />
        <Route path="conformite/sanctions" element={<Protege droit="CRIBLAGE:CONSULTER"><PageCriblage /></Protege>} />
        <Route path="conformite/declarations" element={<Protege droit="DECLARATIONS_SOUPCON:CONSULTER"><PageDeclarationsSoupcon /></Protege>} />
        <Route path="conformite/donnees-personnelles" element={<Protege droit="DONNEES_PERSONNELLES:CONSULTER"><PageDonneesPersonnelles /></Protege>} />
        <Route path="commercial/canal-digital" element={<Protege droit="SOUSCRIPTION_EN_LIGNE:CONSULTER"><PageCanalDigital /></Protege>} />
        <Route path="commercial/mouvements" element={<Protege droit="MOUVEMENT_PORTEFEUILLE:CONSULTER"><PageMouvementsPortefeuille /></Protege>} />
        <Route path="commercial/factures" element={<Protege droit="FACTURE_COMMISSION:CONSULTER"><PageFacturesCommissions /></Protege>} />
        <Route path="commercial/comptes-production" element={<Protege droit="COMPTE_PRODUCTION:CONSULTER"><PageComptesProduction /></Protege>} />
        <Route path="production/collectifs" element={<Protege droit="CONTRAT_COLLECTIF:CONSULTER"><PageCollectifs /></Protege>} />
        <Route path="production/collectifs/:id" element={<Protege droit="CONTRAT_COLLECTIF:CONSULTER"><PageFicheCollectif /></Protege>} />
        <Route path="production/polices" element={<Protege droit="SOUSCRIPTION:CONSULTER"><PagePolices /></Protege>} />
        <Route path="production/polices/:id" element={<Protege droit="SOUSCRIPTION:CONSULTER"><PageFichePolice /></Protege>} />
        <Route path="production/renouvellements" element={<Protege droit="SOUSCRIPTION:CONSULTER"><PageRenouvellements /></Protege>} />
        <Route path="finances/approvisionnements" element={<Protege droit="COMPTE_PRODUCTION:CREER"><PageApprovisionnements /></Protege>} />
        <Route path="finances/journee" element={<Protege droit="PAIEMENT:CONSULTER"><PageJourneeComptable /></Protege>} />
        <Route path="finances/rapprochement" element={<Protege droit="PAIEMENT:CONSULTER"><PageRapprochement /></Protege>} />
        <Route path="finances/paiements" element={<Protege droit="PAIEMENT:CONSULTER"><PagePaiements /></Protege>} />
        <Route path="comptabilite/analytique" element={<Protege droit="ANALYTIQUE:CONSULTER"><PageAnalytique /></Protege>} />
        <Route path="comptabilite/schemas" element={<Protege droit="JOURNAUX_TIERS:CONSULTER"><PageSchemas /></Protege>} />
        <Route path="comptabilite/fiches" element={<Protege droit="ECRITURE_MANUELLE:CONSULTER"><PageFichesImputation /></Protege>} />
        <Route path="comptabilite/interrogation" element={<Protege droit="JOURNAUX_TIERS:CONSULTER"><PageInterrogation /></Protege>} />
        <Route path="comptabilite/achats" element={<Protege droit="FACTURE_ACHAT:CONSULTER"><PageFacturesAchat /></Protege>} />
        <Route path="comptabilite/immobilisations" element={<Protege droit="IMMOBILISATION:CONSULTER"><PageImmobilisations /></Protege>} />
        <Route path="comptabilite/immobilisations/:id" element={<Protege droit="IMMOBILISATION:CONSULTER"><PageFicheImmobilisation /></Protege>} />
        <Route path="comptabilite/declarations" element={<Protege droit="DECLARATION_TAXE:CONSULTER"><PageDeclarations /></Protege>} />
        <Route path="comptabilite/clotures" element={<Protege droit="ECRITURE_MANUELLE:CONSULTER"><PageClotures /></Protege>} />
        <Route path="pilotage" element={<PageTableauxDeBord />} />
        <Route path="pilotage/:code" element={<PageTableauxDeBord />} />
        <Route path="comptabilite/etats-bcrg" element={<Protege droit="ETATS_REGLEMENTAIRES:CONSULTER"><PageEtatsBcrg /></Protege>} />
        <Route path="comptabilite/editions" element={<Protege droit="JOURNAUX_TIERS:CONSULTER"><PageEditions /></Protege>} />
        <Route path="*" element={<Page titre="Page introuvable"><Message>Cette adresse ne correspond à aucun écran.</Message></Page>} />
      </Route>
    </Routes>
  );
}
