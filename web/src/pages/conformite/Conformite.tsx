/**
 * Conformité (CDC chapitre 12) : dossiers de vigilance (CONF-RG-001, 002), listes de sanctions et criblage (CONF-RG-003),
 * registre des déclarations de soupçon à accès restreint (CONF-RG-005), protection des données (CONF-RG-006 à 008).
 */
import { useState } from 'react';
import { api, date, dateHeure, montant, ouvrirFichier } from '../../noyau/api';
import { Carte, Champ, ChoixTiers, Chargement, Message, MessageErreur, Modale, Onglets, Page, Statut, useAvis } from '../../noyau/composants';
import { useAction, useDonnees } from '../../noyau/donnees';
import { useSession } from '../../noyau/session';

const aujourdhui = () => new Date().toISOString().slice(0, 10);

/** Saisie d'une décision motivée (modale commune). */
function Decision({ titre, texte, options, motifObligatoire, fermer, envoyer }: {
  titre: string; texte: string; options: { code: string; libelle: string }[]; motifObligatoire: (code: string) => boolean;
  fermer: () => void; envoyer: (code: string, motif: string) => Promise<unknown>;
}) {
  const [code, setCode] = useState(options[0]!.code);
  const [motif, setMotif] = useState('');
  const action = useAction();
  return (
    <Modale titre={titre} fermer={fermer}>
      <p>{texte}</p>
      <div className="formulaire">
        <Champ libelle="Décision"><select value={code} onChange={e => setCode(e.target.value)}>{options.map(o => <option key={o.code} value={o.code}>{o.libelle}</option>)}</select></Champ>
        <Champ libelle="Motif" large><textarea value={motif} onChange={e => setMotif(e.target.value)} placeholder="Vérifications faites, pièces consultées, mesures" /></Champ>
      </div>
      <MessageErreur erreur={action.erreur} />
      <div className="boutons"><button className="bouton" disabled={action.enCours || (motifObligatoire(code) && motif.trim().length < 3)}
        onClick={() => void action.executer(() => envoyer(code, motif.trim()))}>Enregistrer la décision</button></div>
    </Modale>
  );
}

// ---------------------------------------------------------------- vigilance

interface Vigilance { id: string; niveau: string; statut: string; motif: string; origine_fonds: string | null; criteres: Record<string, unknown>; decision_motif: string | null; cree_le: string; valide_le: string | null; valide_par: string | null; tiers: string; code_tiers: string; pep: boolean | null; numero_dossier: string | null; statut_dossier: string | null; prime_totale: number | null }
const NIVEAUX: Record<string, [string, string]> = { SIMPLIFIEE: ['Simplifiée', 'gris'], STANDARD: ['Standard', 'bleu'], RENFORCEE: ['Renforcée', 'rouge'] };
const STATUTS_VIG: Record<string, [string, string]> = { A_VALIDER: ['À valider', 'orange'], VALIDE: ['Validé', 'vert'], REFUSE: ['Refusé', 'rouge'] };

export function PageVigilance() {
  const { peut } = useSession();
  const [filtre, setFiltre] = useState('A_VALIDER');
  const l = useDonnees<Vigilance[]>(`/conformite/vigilance${filtre ? `?statut=${filtre}` : ''}`);
  const [choisi, setChoisi] = useState<Vigilance | null>(null);
  const { avis, Avis } = useAvis();
  return (
    <Page fil={['Conformité', 'Vigilance']} titre="Dossiers de vigilance">
      <div className="filtres"><select value={filtre} onChange={e => setFiltre(e.target.value)}><option value="A_VALIDER">À valider</option><option value="VALIDE">Validés</option><option value="REFUSE">Refusés</option><option value="">Tous</option></select></div>
      <Carte titre="Dossiers">
        {l.chargement ? <Chargement /> : !l.donnees?.length ? <div className="vide">Aucun dossier.</div> :
          <table className="tableau"><thead><tr><th>Date</th><th>Client</th><th>Dossier</th><th className="droite">Prime</th><th>Niveau</th><th>Motifs</th><th>Origine des fonds</th><th>Statut</th><th /></tr></thead>
            <tbody>{l.donnees.map(v => <tr key={v.id}><td>{dateHeure(v.cree_le)}</td><td>{v.tiers}<br /><small className="doux">{v.code_tiers}{v.pep ? ' · PPE' : ''}</small></td>
              <td>{v.numero_dossier ?? '—'}</td><td className="droite">{v.prime_totale === null ? '—' : montant(v.prime_totale)}</td>
              <td><Statut couleur={NIVEAUX[v.niveau]?.[1]}>{NIVEAUX[v.niveau]?.[0] ?? v.niveau}</Statut></td><td>{v.motif}</td><td>{v.origine_fonds ?? '—'}</td>
              <td><Statut couleur={STATUTS_VIG[v.statut]?.[1]}>{STATUTS_VIG[v.statut]?.[0]}</Statut>{v.valide_par && <><br /><small className="doux">{v.valide_par} – {v.decision_motif}</small></>}</td>
              <td>{v.statut === 'A_VALIDER' && peut('VIGILANCE:VALIDER') && <button className="lien" onClick={() => setChoisi(v)}>Décider</button>}</td></tr>)}</tbody></table>}
      </Carte>
      <Message>Vigilance simplifiée pour la micro-assurance (pièce d'identité et téléphone vérifié), renforcée au-delà du seuil de prime, pour une personne politiquement exposée ou en cas de correspondance avec une liste de sanctions. Les déclarations du client (PPE, origine des fonds) sont validées par le code d'acceptation du récapitulatif ; l'émission d'un dossier renforcé attend la décision du responsable conformité.</Message>
      {choisi && <Decision titre="Vigilance renforcée" texte={`${choisi.tiers} – ${choisi.motif}`} fermer={() => setChoisi(null)}
        options={[{ code: 'VALIDE', libelle: 'Valider : la souscription peut être émise' }, { code: 'REFUSE', libelle: 'Refuser la souscription' }]} motifObligatoire={c => c === 'REFUSE'}
        envoyer={(decision, motif) => api('POST', `/conformite/vigilance/${choisi.id}/decision`, { decision, motif: motif || undefined }).then(() => { setChoisi(null); avis('Décision enregistrée.'); void l.recharger(); })} />}
      <Avis />
    </Page>
  );
}

// ---------------------------------------------------------------- sanctions

interface Correspondance { id: string; score: number; statut: string; decision_motif: string | null; cree_le: string; source: string; nom_liste: string; naissance_liste: string | null; reference: string | null; tiers_id: string; code_tiers: string; tiers: string; naissance_tiers: string | null; operations_suspendues: boolean; decide_par: string | null }
const STATUTS_CRIB: Record<string, [string, string]> = { A_EXAMINER: ['À examiner', 'rouge'], FAUX_POSITIF: ['Faux positif', 'gris'], CONFIRME: ['Confirmé', 'violet'] };

export function PageCriblage() {
  const { peut } = useSession();
  const [filtre, setFiltre] = useState('A_EXAMINER');
  const l = useDonnees<Correspondance[]>(`/conformite/criblages${filtre ? `?statut=${filtre}` : ''}`);
  const listes = useDonnees<{ source: string; entrees: number; importe_le: string }[]>('/conformite/listes');
  const [choisie, setChoisie] = useState<Correspondance | null>(null);
  const [importer, setImporter] = useState(false);
  const { avis, Avis } = useAvis();
  return (
    <Page fil={['Conformité', 'Sanctions']} titre="Listes de sanctions et criblage"
      actions={peut('CRIBLAGE:PARAMETRER') && <button className="bouton" onClick={() => setImporter(true)}>Importer une liste</button>}>
      <Carte titre="Listes importées">
        {listes.chargement ? <Chargement /> : !listes.donnees?.length ? <div className="vide">Aucune liste importée : le criblage n'est pas actif.</div> :
          <table className="tableau"><thead><tr><th>Source</th><th className="droite">Entrées</th><th>Dernier import</th></tr></thead>
            <tbody>{listes.donnees.map(x => <tr key={x.source}><td>{x.source}</td><td className="droite">{x.entrees}</td><td>{dateHeure(x.importe_le)}</td></tr>)}</tbody></table>}
      </Carte>
      <div className="filtres"><select value={filtre} onChange={e => setFiltre(e.target.value)}><option value="A_EXAMINER">À examiner</option><option value="CONFIRME">Confirmées</option><option value="FAUX_POSITIF">Faux positifs</option><option value="">Toutes</option></select></div>
      <Carte titre="Correspondances potentielles">
        {l.chargement ? <Chargement /> : !l.donnees?.length ? <div className="vide">Aucune correspondance.</div> :
          <table className="tableau"><thead><tr><th>Date</th><th>Tiers</th><th>Entrée de liste</th><th className="droite">Score</th><th>Opérations</th><th>Statut</th><th /></tr></thead>
            <tbody>{l.donnees.map(k => <tr key={k.id}><td>{dateHeure(k.cree_le)}</td><td>{k.tiers}<br /><small className="doux">{k.code_tiers} · né(e) le {date(k.naissance_tiers)}</small></td>
              <td>{k.nom_liste}<br /><small className="doux">{k.source}{k.reference ? ` ${k.reference}` : ''} · né(e) le {date(k.naissance_liste)}</small></td>
              <td className="droite">{Number(k.score)}</td><td>{k.operations_suspendues ? <Statut couleur="rouge">Suspendues</Statut> : <Statut couleur="vert">Autorisées</Statut>}</td>
              <td><Statut couleur={STATUTS_CRIB[k.statut]?.[1]}>{STATUTS_CRIB[k.statut]?.[0]}</Statut>{k.decide_par && <><br /><small className="doux">{k.decide_par} – {k.decision_motif}</small></>}</td>
              <td>{k.statut === 'A_EXAMINER' && peut('CRIBLAGE:VALIDER') && <button className="lien" onClick={() => setChoisie(k)}>Décider</button>}</td></tr>)}</tbody></table>}
      </Carte>
      <Message>Les tiers sont criblés à leur création, à chaque modification de leur identité et à chaque import de liste. Une correspondance potentielle suspend les opérations financières du tiers (encaissements, approvisionnements, émissions, paiements, restitutions) jusqu'à la décision de la Conformité ; le réseau voit seulement que les opérations sont suspendues.</Message>
      {choisie && <Decision titre="Correspondance potentielle" texte={`${choisie.tiers} / ${choisie.nom_liste} (${choisie.source}), score ${Number(choisie.score)}`} fermer={() => setChoisie(null)}
        options={[{ code: 'FAUX_POSITIF', libelle: 'Faux positif : lever la suspension' }, { code: 'CONFIRME', libelle: 'Correspondance confirmée : maintenir la suspension' }]} motifObligatoire={() => true}
        envoyer={(decision, motif) => api('POST', `/conformite/criblages/${choisie.id}/decision`, { decision, motif }).then(() => { setChoisie(null); avis('Décision enregistrée.'); void l.recharger(); })} />}
      {importer && <ImportListe fermer={() => setImporter(false)} apres={m => { setImporter(false); avis(m); void listes.recharger(); void l.recharger(); }} />}
      <Avis />
    </Page>
  );
}

function ImportListe({ fermer, apres }: { fermer: () => void; apres: (m: string) => void }) {
  const [source, setSource] = useState('');
  const [contenu, setContenu] = useState('');
  const action = useAction();
  return (
    <Modale titre="Importer une liste de sanctions" fermer={fermer}>
      <div className="formulaire">
        <Champ libelle="Source" aide="Par exemple ONU, UE, NATIONALE. Un nouvel import remplace la liste de la même source."><input value={source} onChange={e => setSource(e.target.value.toUpperCase())} /></Champ>
        <Champ libelle="Fichier CSV" aide="Colonnes : nom ; date de naissance ; référence ; identifiants séparés par |" large>
          <input type="file" accept=".csv,.txt" onChange={e => { const f = e.target.files?.[0]; if (f) void f.text().then(setContenu); }} /></Champ>
      </div>
      <MessageErreur erreur={action.erreur} />
      <div className="boutons"><button className="bouton" disabled={!source.trim() || !contenu || action.enCours}
        onClick={() => void action.executer(() => api<{ entrees: number; tiersCribles: number; correspondances: number }>('POST', '/conformite/listes', { source, contenu }))
          .then(r => r && apres(`${r.entrees} entrée(s) importée(s) ; ${r.tiersCribles} tiers criblés ; ${r.correspondances} correspondance(s) potentielle(s).`))}>Importer et cribler</button></div>
    </Modale>
  );
}

// ---------------------------------------------------------------- déclarations de soupçon

interface Declaration { id: string; reference: string; cree_le: string; transmise_le: string | null; code_tiers: string; tiers: string; auteur: string }

export function PageDeclarations() {
  const l = useDonnees<Declaration[]>('/conformite/declarations');
  const [nouvelle, setNouvelle] = useState(false);
  const [lue, setLue] = useState<(Declaration & { contenu: string }) | null>(null);
  const action = useAction();
  const { avis, Avis } = useAvis();
  return (
    <Page fil={['Conformité', 'Déclarations']} titre="Registre des déclarations de soupçon" actions={<button className="bouton" onClick={() => setNouvelle(true)}>Nouvelle déclaration</button>}>
      <Message>Registre réservé au responsable conformité et à son suppléant. Il n'est jamais porté à la connaissance du client ni du réseau commercial. Chaque consultation est journalisée, comme toute tentative d'accès refusée.</Message>
      <MessageErreur erreur={l.erreur ?? action.erreur} />
      <Carte titre="Déclarations">
        {l.chargement ? <Chargement /> : !l.donnees?.length ? <div className="vide">Aucune déclaration.</div> :
          <table className="tableau"><thead><tr><th>Référence</th><th>Date</th><th>Tiers</th><th>Auteur</th><th>Transmise à la CRF</th><th /></tr></thead>
            <tbody>{l.donnees.map(d => <tr key={d.id}><td>{d.reference}</td><td>{dateHeure(d.cree_le)}</td><td>{d.tiers}<br /><small className="doux">{d.code_tiers}</small></td><td>{d.auteur}</td>
              <td>{d.transmise_le ? date(d.transmise_le) : <button className="lien" onClick={() => void action.executer(() => api('POST', `/conformite/declarations/${d.id}/transmission`, { date: aujourdhui() })).then(r => { if (r !== undefined) { avis('Transmission enregistrée.'); void l.recharger(); } })}>Transmise ce jour</button>}</td>
              <td><button className="lien" onClick={() => void action.executer(() => api<Declaration & { contenu: string }>('GET', `/conformite/declarations/${d.id}`)).then(x => x && setLue(x))}>Lire</button></td></tr>)}</tbody></table>}
      </Carte>
      {lue && <Modale titre={`Déclaration ${lue.reference}`} fermer={() => setLue(null)}><p><strong>{lue.tiers}</strong> ({lue.code_tiers})</p><p style={{ whiteSpace: 'pre-wrap' }}>{lue.contenu}</p></Modale>}
      {nouvelle && <NouvelleDeclaration fermer={() => setNouvelle(false)} apres={() => { setNouvelle(false); avis('Déclaration enregistrée.'); void l.recharger(); }} />}
      <Avis />
    </Page>
  );
}

function NouvelleDeclaration({ fermer, apres }: { fermer: () => void; apres: () => void }) {
  const [tiers, setTiers] = useState<{ id: string; nom: string } | null>(null);
  const [contenu, setContenu] = useState('');
  const action = useAction();
  return (
    <Modale titre="Nouvelle déclaration de soupçon" fermer={fermer}>
      <div className="formulaire">
        <Champ libelle="Tiers concerné" large><ChoixTiers valeur={tiers} choisir={setTiers} /></Champ>
        <Champ libelle="Exposé des faits" large><textarea rows={8} value={contenu} onChange={e => setContenu(e.target.value)} /></Champ>
      </div>
      <MessageErreur erreur={action.erreur} />
      <div className="boutons"><button className="bouton" disabled={!tiers || contenu.trim().length < 10 || action.enCours}
        onClick={() => void action.executer(() => api('POST', '/conformite/declarations', { tiersId: tiers!.id, contenu })).then(r => r !== undefined && apres())}>Enregistrer</button></div>
    </Modale>
  );
}

// ---------------------------------------------------------------- protection des données

interface DemandeDroit { id: string; droit: string; statut: string; precisions: string | null; reponse: string | null; donnees_conservees_motif: string | null; cree_le: string; traite_le: string | null; reponse_document_id: string | null; reclamation: string; echeance: string; personne: string; code_tiers: string }
interface Traitement { id: string; traitement: string; finalite: string; categories_donnees: string; destinataires: string; transfert_hors_guinee: boolean; duree_conservation: string; transfert_valide_par: string | null }
interface Violation { id: string; detectee_le: string; description: string; personnes_concernees: number | null; notifiee_le: string | null; mesures: string | null }
const DROITS: Record<string, string> = { ACCES: 'Accès', RECTIFICATION: 'Rectification', OPPOSITION: 'Opposition', LIMITATION: 'Limitation', EFFACEMENT: 'Effacement' };
const STATUTS_DEM: Record<string, [string, string]> = { RECUE: ['À traiter', 'orange'], TRAITEE: ['Traitée', 'vert'], REFUSEE: ['Refusée', 'rouge'] };
type Onglet = 'DEMANDES' | 'REGISTRE' | 'VIOLATIONS' | 'ARCHIVES';

export function PageDonneesPersonnelles() {
  const [onglet, setOnglet] = useState<Onglet>('DEMANDES');
  return (
    <Page fil={['Conformité', 'Données personnelles']} titre="Protection des données personnelles">
      <Onglets actif={onglet} choisir={setOnglet} onglets={[{ code: 'DEMANDES', libelle: 'Demandes des personnes' }, { code: 'REGISTRE', libelle: 'Registre des traitements' }, { code: 'VIOLATIONS', libelle: 'Violations' }, { code: 'ARCHIVES', libelle: 'Conservation' }]} />
      {onglet === 'DEMANDES' && <Demandes />}
      {onglet === 'REGISTRE' && <Registre />}
      {onglet === 'VIOLATIONS' && <Violations />}
      {onglet === 'ARCHIVES' && <Archives />}
    </Page>
  );
}

function Demandes() {
  const { peut } = useSession();
  const l = useDonnees<DemandeDroit[]>('/conformite/demandes-droits');
  const [nouvelle, setNouvelle] = useState(false);
  const [choisie, setChoisie] = useState<DemandeDroit | null>(null);
  const { avis, Avis } = useAvis();
  return (
    <>
      {peut('DONNEES_PERSONNELLES:CREER') && <div className="boutons"><button className="bouton" onClick={() => setNouvelle(true)}>Enregistrer une demande reçue au bureau</button></div>}
      <Carte titre="Demandes d'exercice de droits">
        {l.chargement ? <Chargement /> : !l.donnees?.length ? <div className="vide">Aucune demande.</div> :
          <table className="tableau"><thead><tr><th>Reçue le</th><th>Personne</th><th>Droit</th><th>Réclamation</th><th>Échéance</th><th>Statut</th><th>Réponse</th><th /></tr></thead>
            <tbody>{l.donnees.map(d => <tr key={d.id}><td>{dateHeure(d.cree_le)}</td><td>{d.personne}<br /><small className="doux">{d.code_tiers}</small></td><td>{DROITS[d.droit]}{d.precisions && <><br /><small className="doux">{d.precisions}</small></>}</td>
              <td>{d.reclamation}</td><td>{date(d.echeance)}</td><td><Statut couleur={STATUTS_DEM[d.statut]?.[1]}>{STATUTS_DEM[d.statut]?.[0]}</Statut></td>
              <td>{d.reponse ?? '—'}{d.donnees_conservees_motif && <><br /><small className="doux">Conservé : {d.donnees_conservees_motif}</small></>}</td>
              <td style={{ whiteSpace: 'nowrap' }}>{d.statut === 'RECUE' && peut('DONNEES_PERSONNELLES:VALIDER') && <button className="lien" onClick={() => setChoisie(d)}>Traiter</button>}
                {d.reponse_document_id && <button className="lien" onClick={() => void ouvrirFichier('GET', `/documents/${d.reponse_document_id}/fichier`)}>Réponse PDF</button>}</td></tr>)}</tbody></table>}
      </Carte>
      <Message>Chaque demande ouvre une réclamation (objet « données personnelles ») avec le délai paramétré. L'effacement est refusé tant qu'un contrat ou un sinistre est en cours ; sinon, les données non nécessaires sont effacées et celles que la loi impose de conserver (pièces et dossiers de moins de dix ans) sont archivées chiffrées, isolées, puis purgées à l'échéance.</Message>
      {nouvelle && <NouvelleDemande fermer={() => setNouvelle(false)} apres={() => { setNouvelle(false); avis('Demande enregistrée.'); void l.recharger(); }} />}
      {choisie && <TraiterDemande d={choisie} fermer={() => setChoisie(null)} apres={m => { setChoisie(null); avis(m); void l.recharger(); }} />}
      <Avis />
    </>
  );
}

function NouvelleDemande({ fermer, apres }: { fermer: () => void; apres: () => void }) {
  const [tiers, setTiers] = useState<{ id: string; nom: string } | null>(null);
  const [droit, setDroit] = useState('ACCES');
  const [precisions, setPrecisions] = useState('');
  const action = useAction();
  return (
    <Modale titre="Demande d'exercice de droits" fermer={fermer}>
      <div className="formulaire">
        <Champ libelle="Personne" large><ChoixTiers valeur={tiers} choisir={setTiers} /></Champ>
        <Champ libelle="Droit"><select value={droit} onChange={e => setDroit(e.target.value)}>{Object.entries(DROITS).map(([k, v]) => <option key={k} value={k}>{v}</option>)}</select></Champ>
        <Champ libelle="Précisions" large><textarea value={precisions} onChange={e => setPrecisions(e.target.value)} /></Champ>
      </div>
      <MessageErreur erreur={action.erreur} />
      <div className="boutons"><button className="bouton" disabled={!tiers || action.enCours}
        onClick={() => void action.executer(() => api('POST', '/conformite/demandes-droits', { tiersId: tiers!.id, droit, precisions: precisions.trim() || undefined, canal: 'COURRIER' })).then(r => r !== undefined && apres())}>Enregistrer</button></div>
    </Modale>
  );
}

function TraiterDemande({ d, fermer, apres }: { d: DemandeDroit; fermer: () => void; apres: (m: string) => void }) {
  const effacement = d.droit === 'EFFACEMENT';
  const o = useDonnees<{ contrats: number; sinistres: number; derniere: string | null; conserverJusquAu: string | null } | null>(effacement ? `/conformite/demandes-droits/${d.id}/obligations` : null);
  const [reponse, setReponse] = useState('');
  const [refus, setRefus] = useState(false);
  const action = useAction();
  return (
    <Modale titre={`${DROITS[d.droit]} – ${d.personne}`} fermer={fermer}>
      {effacement ? (o.chargement ? <Chargement /> : o.donnees && <dl className="details">
        <dt>Contrats en cours</dt><dd>{o.donnees.contrats}</dd><dt>Sinistres en cours</dt><dd>{o.donnees.sinistres}</dd>
        <dt>Dernière pièce</dt><dd>{date(o.donnees.derniere)}</dd><dt>Conservation légale</dt><dd>{o.donnees.conserverJusquAu ? `jusqu'au ${date(o.donnees.conserverJusquAu)}` : 'aucune'}</dd>
      </dl>) : <div className="formulaire">
        <Champ libelle="Réponse motivée" large><textarea rows={5} value={reponse} onChange={e => setReponse(e.target.value)} /></Champ>
        <Champ libelle="Refus"><label><input type="checkbox" checked={refus} onChange={e => setRefus(e.target.checked)} /> La demande est refusée (motif dans la réponse)</label></Champ>
      </div>}
      {effacement && <Message>La réponse motivée est rédigée par le système selon les obligations constatées, puis remise en PDF et à la réclamation.</Message>}
      <MessageErreur erreur={action.erreur} />
      <div className="boutons"><button className="bouton" disabled={action.enCours || (!effacement && !reponse.trim())}
        onClick={() => void action.executer(() => api<{ statut: string }>('POST', `/conformite/demandes-droits/${d.id}/traitement`, effacement ? {} : { reponse, refus }))
          .then(r => r && apres(r.statut === 'REFUSEE' ? 'Demande refusée : réponse motivée envoyée.' : 'Demande traitée : réponse envoyée.'))}>{effacement ? 'Effacer et répondre' : 'Répondre'}</button></div>
    </Modale>
  );
}

function Registre() {
  const { peut } = useSession();
  const l = useDonnees<Traitement[]>('/conformite/registre');
  const [edite, setEdite] = useState<Partial<Traitement> | null>(null);
  const action = useAction();
  const { avis, Avis } = useAvis();
  return (
    <>
      {peut('DONNEES_PERSONNELLES:CREER') && <div className="boutons"><button className="bouton" onClick={() => setEdite({ transfert_hors_guinee: false })}>Ajouter un traitement</button></div>}
      <MessageErreur erreur={action.erreur} />
      <Carte titre="Registre des traitements (loi L/2016/037/AN)">
        {l.chargement ? <Chargement /> : <div className="defilement"><table className="tableau"><thead><tr><th>Traitement</th><th>Finalité</th><th>Données</th><th>Destinataires</th><th>Conservation</th><th>Hors de Guinée</th><th /></tr></thead>
          <tbody>{(l.donnees ?? []).map(t => <tr key={t.id}><td>{t.traitement}</td><td>{t.finalite}</td><td>{t.categories_donnees}</td><td>{t.destinataires}</td><td>{t.duree_conservation}</td>
            <td>{!t.transfert_hors_guinee ? 'Non' : t.transfert_valide_par ? <Statut couleur="vert">Validé ({t.transfert_valide_par})</Statut> : <>
              <Statut couleur="rouge">À valider</Statut>{peut('DONNEES_PERSONNELLES:VALIDER') && <><br /><button className="lien" onClick={() => void action.executer(() => api('POST', `/conformite/registre/${t.id}/transfert`)).then(r => { if (r !== undefined) { avis('Transfert validé.'); void l.recharger(); } })}>Valider le transfert</button></>}</>}</td>
            <td>{peut('DONNEES_PERSONNELLES:MODIFIER') && <button className="lien" onClick={() => setEdite(t)}>Modifier</button>}</td></tr>)}</tbody></table></div>}
      </Carte>
      <Message>Tout transfert de données hors de Guinée (messagerie, hébergement, sauvegardes) et le choix de l'hébergeur des données de santé sont validés par écrit par la Conformité avant la mise en production du lot concerné ; une modification du traitement annule la validation.</Message>
      {edite && <EditionTraitement t={edite} fermer={() => setEdite(null)} apres={() => { setEdite(null); avis('Registre mis à jour.'); void l.recharger(); }} />}
      <Avis />
    </>
  );
}

function EditionTraitement({ t, fermer, apres }: { t: Partial<Traitement>; fermer: () => void; apres: () => void }) {
  const [x, setX] = useState({ traitement: t.traitement ?? '', finalite: t.finalite ?? '', categoriesDonnees: t.categories_donnees ?? '', destinataires: t.destinataires ?? '', dureeConservation: t.duree_conservation ?? '', transfertHorsGuinee: !!t.transfert_hors_guinee });
  const action = useAction();
  const champ = (k: keyof typeof x, libelle: string) => <Champ libelle={libelle} large><input value={String(x[k])} onChange={e => setX({ ...x, [k]: e.target.value })} /></Champ>;
  return (
    <Modale titre={t.id ? 'Modifier le traitement' : 'Nouveau traitement'} fermer={fermer}>
      <div className="formulaire">
        {champ('traitement', 'Traitement')}{champ('finalite', 'Finalité')}{champ('categoriesDonnees', 'Catégories de données')}{champ('destinataires', 'Destinataires')}{champ('dureeConservation', 'Durée de conservation')}
        <Champ libelle="Transfert hors de Guinée"><label><input type="checkbox" checked={x.transfertHorsGuinee} onChange={e => setX({ ...x, transfertHorsGuinee: e.target.checked })} /> Oui</label></Champ>
      </div>
      <MessageErreur erreur={action.erreur} />
      <div className="boutons"><button className="bouton" disabled={action.enCours}
        onClick={() => void action.executer(() => api(t.id ? 'PUT' : 'POST', t.id ? `/conformite/registre/${t.id}` : '/conformite/registre', x)).then(r => r !== undefined && apres())}>Enregistrer</button></div>
    </Modale>
  );
}

function Violations() {
  const { peut } = useSession();
  const l = useDonnees<Violation[]>('/conformite/violations');
  const [nouvelle, setNouvelle] = useState(false);
  const [desc, setDesc] = useState({ detecteeLe: aujourdhui(), description: '', personnes: '', mesures: '' });
  const action = useAction();
  const { avis, Avis } = useAvis();
  return (
    <>
      {peut('DONNEES_PERSONNELLES:CREER') && <div className="boutons"><button className="bouton" onClick={() => setNouvelle(true)}>Déclarer une violation</button></div>}
      <MessageErreur erreur={action.erreur} />
      <Carte titre="Violations de données">
        {l.chargement ? <Chargement /> : !l.donnees?.length ? <div className="vide">Aucune violation déclarée.</div> :
          <table className="tableau"><thead><tr><th>Détectée le</th><th>Description</th><th className="droite">Personnes</th><th>Mesures</th><th>Notifiée à l'autorité</th></tr></thead>
            <tbody>{l.donnees.map(v => <tr key={v.id}><td>{dateHeure(v.detectee_le)}</td><td>{v.description}</td><td className="droite">{v.personnes_concernees ?? '—'}</td><td>{v.mesures ?? '—'}</td>
              <td>{v.notifiee_le ? dateHeure(v.notifiee_le) : peut('DONNEES_PERSONNELLES:MODIFIER') ? <button className="lien" onClick={() => void action.executer(() => api('POST', `/conformite/violations/${v.id}/notification`, { notifieeLe: new Date().toISOString() })).then(r => { if (r !== undefined) { avis('Notification enregistrée.'); void l.recharger(); } })}>Notifiée ce jour</button> : <Statut couleur="rouge">Non notifiée</Statut>}</td></tr>)}</tbody></table>}
      </Carte>
      {nouvelle && <Modale titre="Déclarer une violation de données" fermer={() => setNouvelle(false)}>
        <div className="formulaire">
          <Champ libelle="Détectée le"><input type="date" value={desc.detecteeLe} onChange={e => setDesc({ ...desc, detecteeLe: e.target.value })} /></Champ>
          <Champ libelle="Personnes concernées"><input type="number" min={0} value={desc.personnes} onChange={e => setDesc({ ...desc, personnes: e.target.value })} /></Champ>
          <Champ libelle="Description" large><textarea value={desc.description} onChange={e => setDesc({ ...desc, description: e.target.value })} /></Champ>
          <Champ libelle="Mesures prises" large><textarea value={desc.mesures} onChange={e => setDesc({ ...desc, mesures: e.target.value })} /></Champ>
        </div>
        <div className="boutons"><button className="bouton" disabled={!desc.description.trim() || action.enCours}
          onClick={() => void action.executer(() => api('POST', '/conformite/violations', { detecteeLe: desc.detecteeLe, description: desc.description, personnesConcernees: desc.personnes ? Number(desc.personnes) : undefined, mesures: desc.mesures || undefined }))
            .then(r => { if (r !== undefined) { setNouvelle(false); avis('Violation enregistrée.'); void l.recharger(); } })}>Enregistrer</button></div>
      </Modale>}
      <Avis />
    </>
  );
}

function Archives() {
  const { peut } = useSession();
  const l = useDonnees<{ id: string; categorie: string; motif: string; conserver_jusqu_au: string; purge_le: string | null; code_tiers: string }[]>('/conformite/archives');
  const action = useAction();
  const { avis, Avis } = useAvis();
  return (
    <>
      {peut('DONNEES_PERSONNELLES:PARAMETRER') && <div className="boutons"><button className="bouton secondaire" disabled={action.enCours}
        onClick={() => void action.executer(() => api<{ dossiers: number; prospects: number; archives: number }>('POST', '/conformite/purge')).then(r => { if (r) { avis(`Purge : ${r.dossiers} dossier(s), ${r.prospects} prospect(s), ${r.archives} archive(s).`); void l.recharger(); } })}>Lancer la purge maintenant</button></div>}
      <MessageErreur erreur={action.erreur} />
      <Carte titre="Archives isolées (conservation légale)">
        {l.chargement ? <Chargement /> : !l.donnees?.length ? <div className="vide">Aucune archive isolée.</div> :
          <table className="tableau"><thead><tr><th>Tiers</th><th>Catégorie</th><th>Motif</th><th>Conservée jusqu'au</th><th>Purgée le</th></tr></thead>
            <tbody>{l.donnees.map(a => <tr key={a.id}><td>{a.code_tiers}</td><td>{a.categorie.toLowerCase()}</td><td>{a.motif}</td><td>{date(a.conserver_jusqu_au)}</td><td>{a.purge_le ? dateHeure(a.purge_le) : '—'}</td></tr>)}</tbody></table>}
      </Carte>
      <Message>Durées paramétrées : pièces comptables et dossiers (CONSERVATION_PIECES_ANS, 10 ans), dossiers de souscription non aboutis, prospects non convertis. La purge s'exécute le 2 de chaque mois.</Message>
      <Avis />
    </>
  );
}
