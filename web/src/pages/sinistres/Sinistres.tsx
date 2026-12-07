/** SI-01 Corbeille des sinistres, SI-05 Déclarer un sinistre (back-office), SI-02 Dossier (déclaration, pièces, doublon, décès erroné). */
import React, { useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router-dom';
import { api, date, dateHeure, montant, ouvrirFichier } from '../../noyau/api';
import { Carte, Champ, Chargement, ChoixTiers, DepotPiece, Indicateur, Message, MessageErreur, Modale, Page, useAvis } from '../../noyau/composants';
import { useAction, useDonnees } from '../../noyau/donnees';
import { useSession } from '../../noyau/session';
import { StatutDe } from '../../prestataire/PrisesEnCharge';

export const TYPES_SINISTRE: Record<string, string> = {
  ACCIDENT_SOINS: 'Accident – soins', URGENCE_HORS_RESEAU: 'Urgence hors réseau', INCAPACITE_TEMPORAIRE: 'Incapacité temporaire', INCAPACITE_PERMANENTE: 'Incapacité permanente',
  DECES_ACCIDENTEL: 'Décès accidentel', FRAIS_FUNERAIRES: 'Frais funéraires',
};
export const STATUTS_SINISTRE: Record<string, [string, string]> = {
  DECLARE: ['Déclaré', 'bleu'], INCOMPLET: ['Incomplet', 'orange'], EN_INSTRUCTION: ['En instruction', 'bleu'], EN_DECISION: ['En décision', 'gris'], ACCEPTE: ['Accepté', 'vert'],
  REJETE: ['Rejeté', 'rouge'], OFFRE_ACCEPTEE: ['Offre acceptée', 'vert'], EN_PAIEMENT: ['En paiement', 'bleu'], CLOS: ['Clos', 'gris'], ROUVERT: ['Rouvert', 'orange'],
};
const LIENS: Record<string, string> = { ASSURE: 'Assuré lui-même', SOUSCRIPTEUR: 'Souscripteur', MEMBRE_FOYER: 'Membre majeur du foyer', BENEFICIAIRE: 'Bénéficiaire désigné', REPRESENTANT_HABILITE: 'Représentant habilité' };

interface Ligne {
  id: string; numero: string; type: string; statut: string; date_evenement: string; declare_le: string; tardif: boolean; provision_courante: string; doublon: boolean; doublon_de: string | null;
  pieces_total: number; pieces_recues: number; police: string; victime: string; gestionnaire: string | null;
  rejet_propose: string | null; precoce: boolean; jours_decision: number | null; delai_cible: number;
}
interface Piece { id: string; code: string | null; libelle: string; original_requis: boolean; recue: boolean; conforme: boolean | null; piece_recue_id: string | null; document_id: string | null }
interface Fiche {
  id: string; numero: string; type: string; libelle_type: string; statut: string; police: string; victime: string; declarant: string; lien_assure: string; date_evenement: string; lieu: string;
  circonstances: string; declare_le: string; tardif: boolean; dossier_complet_le: string | null; gestionnaire: string | null; assiste: string | null; doublon_de: string | null; doublon_decision: string | null;
  motif_cloture: string | null; provision_courante: string; garanties: { id: string; code: string; libelle: string; type: string; montant_calcule: string | number | null }[]; pieces: Piece[];
}

export function PageCorbeilleSinistres() {
  const [statut, setStatut] = useState(''), [type, setType] = useState(''), [miens, setMiens] = useState(false);
  const qs = new URLSearchParams({ ...(statut ? { statut } : {}), ...(type ? { type } : {}), ...(miens ? { miens: '1' } : {}) });
  const l = useDonnees<Ligne[]>(`/sinistres?${qs}`);
  const nav = useNavigate();
  const { peut } = useSession();
  const d = l.donnees ?? [];
  const ouverts = d.filter(x => !['CLOS', 'REJETE'].includes(x.statut));
  return (
    <Page fil={['Sinistres', 'Corbeille']} titre="Corbeille des sinistres" actions={peut('DECISION_SINISTRE:CREER') && <Link className="bouton" to="/sinistres/declaration">Nouvelle déclaration</Link>}>
      <div className="grille quatre">
        <Indicateur libelle="Dossiers ouverts" valeur={ouverts.length} />
        <Indicateur libelle="Incomplets" valeur={d.filter(x => x.statut === 'INCOMPLET').length} couleur="orange" />
        <Indicateur libelle={`Décision > ${d[0]?.delai_cible ?? 30} jours ouvrables`} valeur={d.filter(x => (x.jours_decision ?? 0) > x.delai_cible).length} couleur={d.some(x => (x.jours_decision ?? 0) > x.delai_cible) ? 'rouge' : undefined} />
        <Indicateur libelle="Provisions (GNF)" valeur={montant(ouverts.reduce((s, x) => s + Number(x.provision_courante), 0))} />
      </div>
      <div className="filtres">
        <select value={statut} onChange={e => setStatut(e.target.value)}><option value="">Statut : tous</option>{Object.entries(STATUTS_SINISTRE).map(([k, [v]]) => <option key={k} value={k}>{v}</option>)}</select>
        <select value={type} onChange={e => setType(e.target.value)}><option value="">Type : tous</option>{Object.entries(TYPES_SINISTRE).map(([k, v]) => <option key={k} value={k}>{v}</option>)}</select>
        <label><input type="checkbox" checked={miens} onChange={e => setMiens(e.target.checked)} /> Mes dossiers</label>
      </div>
      <Carte titre="Dossiers" repere={2}>
        {l.erreur ? <MessageErreur erreur={l.erreur} /> : !l.donnees ? <Chargement /> : !d.length ? <div className="vide">Aucun dossier.</div> :
          <table className="tableau"><thead><tr><th>Dossier</th><th>Victime</th><th>Type</th><th>Événement</th><th>Pièces</th><th className="nombre">Provision</th><th>Alerte</th><th>Gestionnaire</th><th>Statut</th></tr></thead>
            <tbody>{d.map(x => <tr key={x.id} onClick={() => nav(`/sinistres/${x.id}`)} style={{ cursor: 'pointer' }}>
              <td className="code">{x.numero}</td><td>{x.victime}<br /><small className="doux">{x.police}</small></td><td>{TYPES_SINISTRE[x.type] ?? x.type}</td><td>{date(x.date_evenement)}</td>
              <td>{x.pieces_recues} / {x.pieces_total}</td><td className="nombre">{montant(x.provision_courante)}</td>
              <td>{[x.rejet_propose && <span key="r" className="rouge">Rejet proposé : {x.rejet_propose}</span>, x.doublon && <span key="d" className="rouge">Doublon probable de {x.doublon_de}</span>,
                (x.jours_decision ?? 0) > x.delai_cible && <span key="j" className="rouge">Décision en retard ({x.jours_decision} j. ouvrables)</span>, x.precoce && <span key="p" className="orange">Sinistre précoce</span>,
                x.tardif && <span key="t" className="orange">Déclaration tardive</span>].filter(Boolean).reduce<React.ReactNode[]>((a, e, i) => (i ? [...a, <br key={`b${i}`} />, e] : [e]), []) }{!x.rejet_propose && !x.doublon && !x.precoce && !x.tardif && !((x.jours_decision ?? 0) > x.delai_cible) && '—'}</td>
              <td>{x.gestionnaire ?? '—'}</td><td><StatutDe table={STATUTS_SINISTRE} v={x.statut} /></td></tr>)}</tbody></table>}
      </Carte>
    </Page>
  );
}

interface Declarable { police_id: string; police: string; victime_id: string; victime: string; souscripteur: string }

export function PageDeclarationSinistre() {
  const [declarant, setDeclarant] = useState<{ id: string; nom: string } | null>(null);
  const polices = useDonnees<Declarable[]>(declarant ? `/sinistres/declarables/${declarant.id}` : null);
  const [choix, setChoix] = useState(''), [type, setType] = useState('ACCIDENT_SOINS'), [dateEvt, setDateEvt] = useState(''), [lieu, setLieu] = useState(''), [circ, setCirc] = useState(''), [fm, setFm] = useState(false);
  const [attente, setAttente] = useState<{ declarationId: string; envoyeA: string; lien: string } | null>(null);
  const [code, setCode] = useState('');
  const a = useAction();
  const nav = useNavigate();
  const sel = (polices.donnees ?? []).find(x => `${x.police_id}|${x.victime_id}` === choix);
  const envoyer = () => void a.executer(() => api<{ declarationId: string; envoyeA: string; lien: string }>('POST', '/sinistres/declarations', {
    declarantTiersId: declarant!.id, policeId: sel!.police_id, victimeId: sel!.victime_id, type, dateEvenement: dateEvt, lieu, circonstances: circ, forceMajeure: fm || undefined,
  })).then(r => r && setAttente(r));
  const confirmer = () => void a.executer(() => api<{ sinistreId: string }>('POST', `/sinistres/declarations/${attente!.declarationId}/confirmation`, { code })).then(r => r && nav(`/sinistres/${r.sinistreId}`));
  return (
    <Page fil={['Sinistres', 'Nouvelle déclaration']} titre="Nouvelle déclaration de sinistre">
      <MessageErreur erreur={a.erreur} />
      <div className="grille deux">
        <Carte titre="Déclarant" repere={2}>
          <Champ libelle="Déclarant *" aide="L'assuré, le souscripteur, un membre majeur du foyer, un bénéficiaire désigné ; pour un contrat d'entreprise, un représentant habilité.">
            <ChoixTiers valeur={declarant} choisir={t => { setDeclarant(t); setChoix(''); setAttente(null); }} />
          </Champ>
          {declarant && polices.donnees && !polices.donnees.length && <Message type="attention">Aucun contrat sur lequel ce tiers peut déclarer.</Message>}
          {attente && <Message type="info">Lien : {LIENS[attente.lien] ?? attente.lien}. Code envoyé au {attente.envoyeA} : le déclarant confirme sa déclaration par ce code, sans signature papier.</Message>}
        </Carte>
        <Carte titre="Sinistre" repere={1}>
          <Champ libelle="Police et victime *">
            <select value={choix} onChange={e => setChoix(e.target.value)} disabled={!polices.donnees?.length || !!attente}><option value="">—</option>
              {(polices.donnees ?? []).map(x => <option key={`${x.police_id}|${x.victime_id}`} value={`${x.police_id}|${x.victime_id}`}>{x.police} – {x.victime} ({x.souscripteur})</option>)}</select>
          </Champ>
          <div className="grille deux">
            <Champ libelle="Nature *"><select value={type} onChange={e => setType(e.target.value)} disabled={!!attente}>{Object.entries(TYPES_SINISTRE).map(([k, v]) => <option key={k} value={k}>{v}</option>)}</select></Champ>
            <Champ libelle="Date de l'événement *"><input type="date" value={dateEvt} onChange={e => setDateEvt(e.target.value)} disabled={!!attente} /></Champ>
          </div>
          <Champ libelle="Lieu *"><input value={lieu} onChange={e => setLieu(e.target.value)} disabled={!!attente} /></Champ>
          <Champ libelle="Circonstances *"><textarea rows={3} value={circ} onChange={e => setCirc(e.target.value)} disabled={!!attente} /></Champ>
          <label><input type="checkbox" checked={fm} onChange={e => setFm(e.target.checked)} disabled={!!attente} /> Force majeure (délai de déclaration prolongé de 5 jours ouvrables)</label>
          <div className="actions">
            {!attente ? <button className="bouton" disabled={!sel || !dateEvt || lieu.length < 2 || circ.length < 5 || a.enCours} onClick={envoyer}>Envoyer le code au déclarant</button> : <>
              <input inputMode="numeric" maxLength={6} placeholder="Code reçu" value={code} onChange={e => setCode(e.target.value.replace(/\D/g, ''))} style={{ width: '9em' }} />
              <button className="bouton" disabled={code.length !== 6 || a.enCours} onClick={confirmer}>Enregistrer</button>
              <button className="bouton secondaire" onClick={envoyer}>Renvoyer le code</button></>}
          </div>
        </Carte>
      </div>
      <Message>Contrôles à l'enregistrement : victime couverte, déclarant habilité, décès déclaré une seule fois, doublon d'accident (± 1 jour), délai de déclaration en jours ouvrables.</Message>
    </Page>
  );
}

export function PageFicheSinistre() {
  const { id } = useParams();
  const f = useDonnees<Fiche>(`/sinistres/${id}`);
  const { peut } = useSession();
  const { avis, Avis } = useAvis();
  const [modale, setModale] = useState<null | 'doublon' | 'deces' | { piece: Piece }>(null);
  const a = useAction();
  if (f.erreur) return <Page titre="Dossier de sinistre"><MessageErreur erreur={f.erreur} /></Page>;
  if (!f.donnees) return <Page titre="Dossier de sinistre"><Chargement /></Page>;
  const s = f.donnees;
  const ouvert = !['CLOS', 'REJETE'].includes(s.statut);
  const rattacher = (p: Piece, documentId: string) => void a.executer(() => api('POST', `/sinistres/${s.id}/pieces`, { pieceExigeeId: p.id, documentId })).then(r => { if (r) { avis('Pièce reçue'); void f.recharger(); } });
  return (
    <Page fil={['Sinistres', <Link key="c" to="/sinistres">Corbeille</Link>, s.numero]} titre={`Dossier ${s.numero}`} actions={<StatutDe table={STATUTS_SINISTRE} v={s.statut} />}>
      <MessageErreur erreur={a.erreur} />
      {s.doublon_de && !s.doublon_decision && <Message type="attention" titre="Doublon probable">Accident de la même victime à ± 1 jour : dossier {s.doublon_de}.{' '}
        {peut('DECISION_SINISTRE:MODIFIER') && <button className="lien" onClick={() => setModale('doublon')}>Trancher</button>}</Message>}
      {s.tardif && <Message type="attention">Déclaration tardive : au-delà du délai de déclaration en jours ouvrables.</Message>}
      {s.motif_cloture && <Message>{s.motif_cloture}</Message>}
      <div className="grille deux">
        <Carte titre="Déclaration" repere={1}>
          <dl className="ps-dl">
            <dt>Nature</dt><dd>{s.libelle_type}</dd>
            <dt>Police</dt><dd className="code">{s.police}</dd>
            <dt>Victime</dt><dd>{s.victime}</dd>
            <dt>Événement</dt><dd>{date(s.date_evenement)} – {s.lieu}</dd>
            <dt>Circonstances</dt><dd>{s.circonstances}</dd>
            <dt>Déclarant</dt><dd>{s.declarant} ({LIENS[s.lien_assure] ?? s.lien_assure}){s.assiste ? `, assisté par ${s.assiste}` : ''} – confirmé par code le {dateHeure(s.declare_le)}</dd>
            <dt>Gestionnaire</dt><dd>{s.gestionnaire ?? 'à désigner'}</dd>
            <dt>Garanties sollicitées</dt><dd>{s.garanties.map(g => g.libelle).join(', ') || '—'}</dd>
            <dt>Dossier complet</dt><dd>{s.dossier_complet_le ? dateHeure(s.dossier_complet_le) : 'non – le délai de décision n\'a pas commencé'}</dd>
          </dl>
          {s.type === 'DECES_ACCIDENTEL' && ouvert && peut('DECISION_SINISTRE:VALIDER') && <div className="actions"><button className="bouton secondaire" onClick={() => setModale('deces')}>Déclaration de décès erronée</button></div>}
        </Carte>
        <Carte titre={`Pièces exigées – ${s.libelle_type.toLowerCase()}`} repere={3}>
          <table className="tableau"><thead><tr><th>Pièce</th><th>État</th><th /></tr></thead>
            <tbody>{s.pieces.map(p => <tr key={p.id}>
              <td>{p.libelle}{p.original_requis && <small className="doux"> · original exigé</small>}</td>
              <td>{!p.recue ? <span className="statut rouge">Manquante</span> : p.conforme ? <span className="statut vert">Conforme</span> : <span className="statut bleu">Reçue</span>}</td>
              <td>{p.document_id && <button className="lien" onClick={() => void ouvrirFichier('GET', `/documents/${p.document_id}/fichier`)}>voir</button>}
                {p.recue && p.conforme === null && peut('DECISION_SINISTRE:MODIFIER') && <> · <button className="lien" onClick={() => setModale({ piece: p })}>contrôler</button></>}
                {!p.recue && ouvert && peut('DECISION_SINISTRE:CREER') && <DepotPiece objetType="sinistre" objetId={s.id} typeDocument="PIECE_SINISTRE" libelle="Déposer" depose={d => rattacher(p, d.id)} />}</td>
            </tr>)}</tbody></table>
        </Carte>
      </div>
      <Instruction s={s} recharger={() => void f.recharger()} avis={avis} />
      <Reglement s={s} recharger={() => void f.recharger()} avis={avis} />
      {modale === 'doublon' && <Doublon id={s.id} de={s.doublon_de!} fermer={() => setModale(null)} apres={m => { setModale(null); avis(m); void f.recharger(); }} />}
      {modale === 'deces' && <DecesErrone id={s.id} fermer={() => setModale(null)} apres={m => { setModale(null); avis(m); void f.recharger(); }} />}
      {modale && typeof modale === 'object' && <Controle p={modale.piece} fermer={() => setModale(null)} apres={m => { setModale(null); avis(m); void f.recharger(); }} />}
      <Avis />
    </Page>
  );
}

function Doublon({ id, de, fermer, apres }: { id: string; de: string; fermer: () => void; apres: (m: string) => void }) {
  const [decision, setDecision] = useState<'RATTACHE' | 'DISTINCT'>('DISTINCT'), [motif, setMotif] = useState('');
  const a = useAction();
  return <Modale titre={`Doublon probable de ${de}`} fermer={fermer}>
    <MessageErreur erreur={a.erreur} />
    <Champ libelle="Décision"><select value={decision} onChange={e => setDecision(e.target.value as 'RATTACHE')}><option value="DISTINCT">Sinistre distinct</option><option value="RATTACHE">Rattacher au dossier {de} (ce dossier est clos)</option></select></Champ>
    <Champ libelle="Motif *"><textarea rows={2} value={motif} onChange={e => setMotif(e.target.value)} /></Champ>
    <div className="actions"><button className="bouton" disabled={motif.length < 3 || a.enCours} onClick={() => void a.executer(() => api('POST', `/sinistres/${id}/doublon`, { decision, motif })).then(r => r !== undefined && apres('Décision enregistrée'))}>Enregistrer</button></div>
  </Modale>;
}

function DecesErrone({ id, fermer, apres }: { id: string; fermer: () => void; apres: (m: string) => void }) {
  const [motif, setMotif] = useState('');
  const a = useAction();
  return <Modale titre="Déclaration de décès erronée" fermer={fermer}>
    <MessageErreur erreur={a.erreur} />
    <Message type="attention">Le blocage conservatoire de la carte est levé sans délai, le dossier est rejeté et la Conformité est alertée.</Message>
    <Champ libelle="Motif *"><textarea rows={2} value={motif} onChange={e => setMotif(e.target.value)} /></Champ>
    <div className="actions"><button className="bouton danger" disabled={motif.length < 3 || a.enCours} onClick={() => void a.executer(() => api('POST', `/sinistres/${id}/deces-errone`, { motif })).then(r => r !== undefined && apres('Blocage levé, Conformité alertée'))}>Confirmer</button></div>
  </Modale>;
}

function Controle({ p, fermer, apres }: { p: Piece; fermer: () => void; apres: (m: string) => void }) {
  const [motif, setMotif] = useState('');
  const a = useAction();
  const decider = (conforme: boolean) => void a.executer(() => api('POST', `/sinistres/pieces/${p.piece_recue_id}/verification`, { conforme, motif: conforme ? undefined : motif }))
    .then(r => r && apres(conforme ? 'Pièce conforme' : 'Pièce non conforme : de nouveau réclamée'));
  return <Modale titre={`Contrôle – ${p.libelle}`} fermer={fermer}>
    <MessageErreur erreur={a.erreur} />
    {p.code === 'ACTE_DECES' && <Message>Un acte de décès conforme rend le blocage de la carte définitif et sort l'adhérent de l'effectif à la date du décès.</Message>}
    <Champ libelle="Motif de non-conformité"><input value={motif} onChange={e => setMotif(e.target.value)} /></Champ>
    <div className="actions"><button className="bouton" disabled={a.enCours} onClick={() => decider(true)}>Conforme</button>
      <button className="bouton secondaire" disabled={motif.length < 3 || a.enCours} onClick={() => decider(false)}>Non conforme</button></div>
  </Modale>;
}

interface Instr {
  controles: { code: string; libelle: string; ok: boolean; detail?: string }[]; rejet_propose: string | null; precoce: boolean; delai: { jours: number; cible: number } | null;
  provisions: { cree_le: string; ancienne_valeur: string; nouvelle_valeur: string; motif: string; statut: string; auteur: string | null }[];
  decisions: { cree_le: string; decision: string; montant_total: string; motif: string; clause: string | null; lettre_document_id: string | null }[];
  decision_en_cours: { id: string; montant: string; niveaux_requis: number; niveaux_valides: number; donnees: { decision: string; motif: string } } | null;
  expertises: { id: string; expert: string; objet: string; demandee_le: string; conclusions_le: string | null; conclusions: string | null; facture_achat_id: string | null }[];
  reclamations: { numero: string; statut: string; echeance: string; reponse: string | null }[];
  sinistre_garanties?: never;
}

/** SI-02 / SI-03 : contrôles, provision, expertise, calcul, décision (SIN-RG-020 à 025). */
function Instruction({ s, recharger, avis }: { s: Fiche; recharger: () => void; avis: (m: string) => void }) {
  const i = useDonnees<Instr>(`/sinistres/${s.id}/instruction`);
  const { peut } = useSession();
  const a = useAction();
  const [modale, setModale] = useState<null | 'provision' | 'expertise' | 'decision' | { calcul: Fiche['garanties'][number] } | { conclusions: string }>(null);
  const apres = (m: string) => { setModale(null); avis(m); recharger(); void i.recharger(); };
  if (i.erreur) return <MessageErreur erreur={i.erreur} />;
  if (!i.donnees) return <Chargement />;
  const x = i.donnees;
  const enInstruction = ['DECLARE', 'INCOMPLET', 'EN_INSTRUCTION'].includes(s.statut);
  const modifier = peut('DECISION_SINISTRE:MODIFIER');
  return <>
    <MessageErreur erreur={a.erreur} />
    {x.rejet_propose && <Message type="erreur" titre="Rejet proposé">{x.rejet_propose}. Le dossier est ouvert : la décision reste motivée et validée.</Message>}
    {x.precoce && <Message type="attention">Sinistre précoce : survenu peu après l'entrée de la victime au contrat.</Message>}
    <div className="grille deux">
      <Carte titre="Contrôles automatiques (moteur de droits)" repere={4}>
        <ul className="liste-controles">{x.controles.map(c => <li key={c.code}><span className={c.ok ? 'vert' : 'rouge'}>{c.ok ? '✓' : '✗'}</span> {c.libelle}{c.detail ? <small className="doux"> – {c.detail}</small> : null}</li>)}</ul>
        {x.delai && <p className={x.delai.jours > x.delai.cible ? 'rouge' : 'doux'}>Délai de décision : {x.delai.jours} / {x.delai.cible} jours ouvrables depuis le dossier complet.</p>}
      </Carte>
      <Carte titre="Provision du dossier" repere={5} actions={modifier && !['CLOS', 'REJETE'].includes(s.statut) && <button className="bouton secondaire petit" onClick={() => setModale('provision')}>Réévaluer</button>}>
        <p><b>{montant(s.provision_courante)} GNF</b></p>
        <table className="tableau"><thead><tr><th>Date</th><th className="nombre">Avant</th><th className="nombre">Après</th><th>Motif</th><th>Auteur</th></tr></thead>
          <tbody>{x.provisions.map((p, k) => <tr key={k}><td>{dateHeure(p.cree_le)}</td><td className="nombre">{montant(p.ancienne_valeur)}</td><td className="nombre">{montant(p.nouvelle_valeur)}</td>
            <td>{p.motif}{p.statut !== 'APPLIQUE' && <> <span className={`statut ${p.statut === 'A_VALIDER' ? 'orange' : 'rouge'}`}>{p.statut === 'A_VALIDER' ? 'À valider' : 'Refusée'}</span></>}</td><td>{p.auteur ?? 'barème'}</td></tr>)}</tbody></table>
      </Carte>
    </div>
    <div className="grille deux">
      <Carte titre="Calcul des garanties" repere={6}>
        <table className="tableau"><thead><tr><th>Garantie</th><th className="nombre">Montant</th><th /></tr></thead>
          <tbody>{s.garanties.map(g => <tr key={g.id}><td>{g.libelle}</td><td className="nombre">{montant(g.montant_calcule)}</td>
            <td>{enInstruction && modifier && <button className="lien" onClick={() => setModale({ calcul: g })}>calculer</button>}</td></tr>)}</tbody></table>
        <p className="doux">Total : {montant(s.garanties.reduce((t, g) => t + Number(g.montant_calcule ?? 0), 0))} GNF</p>
      </Carte>
      <Carte titre="Expertise médicale" repere={7} actions={enInstruction && modifier && <button className="bouton secondaire petit" onClick={() => setModale('expertise')}>Demander</button>}>
        {!x.expertises.length ? <div className="vide">Aucune expertise.</div> : x.expertises.map(e => <div key={e.id} className="el-prescription">
          <b>{e.expert}</b> – {e.objet} <small className="doux">({dateHeure(e.demandee_le)})</small>
          <div>{e.conclusions ?? <>Conclusions attendues. {modifier && <button className="lien" onClick={() => setModale({ conclusions: e.id })}>Saisir</button>}</>}</div>
          <small className="doux">{e.facture_achat_id ? 'Facture d\'achat rattachée' : 'Facture de l\'expert : à saisir en facture d\'achat'}</small>
        </div>)}
      </Carte>
    </div>
    <Carte titre="Décision" repere={8} actions={enInstruction && peut('DECISION_SINISTRE:CREER') && <button className="bouton" onClick={() => setModale('decision')}>Proposer la décision</button>}>
      {x.decision_en_cours && <Message type="info">Décision proposée ({x.decision_en_cours.donnees.decision === 'ACCEPTE' ? 'acceptation' : 'rejet'}, {montant(x.decision_en_cours.montant)} GNF) : {x.decision_en_cours.niveaux_valides} / {x.decision_en_cours.niveaux_requis} niveau(x) de validation.</Message>}
      {!x.decisions.length && !x.decision_en_cours ? <div className="vide">Aucune décision.</div> : <table className="tableau"><tbody>{x.decisions.map((d, k) => <tr key={k}>
        <td>{dateHeure(d.cree_le)}</td><td><StatutDe table={STATUTS_SINISTRE} v={d.decision} /></td><td className="nombre">{montant(d.montant_total)}</td><td>{d.motif}{d.clause ? <><br /><small className="doux">{d.clause}</small></> : null}</td>
        <td>{d.lettre_document_id && <button className="lien" onClick={() => void ouvrirFichier('GET', `/documents/${d.lettre_document_id}/fichier`)}>lettre</button>}</td></tr>)}</tbody></table>}
      {x.reclamations.map(r => <p key={r.numero}>Réclamation {r.numero} : {r.statut.toLowerCase()} (échéance {date(r.echeance)}){r.reponse ? ` – ${r.reponse}` : ''}</p>)}
    </Carte>
    {modale === 'provision' && <Formulaire titre="Réévaluer la provision" fermer={() => setModale(null)} champs={[['montant', 'Nouvelle provision (GNF)', 'nombre'], ['motif', 'Motif', 'texte']]}
      envoyer={v => api<{ aValider: boolean }>('POST', `/sinistres/${s.id}/provision`, { montant: Number(v.montant), motif: v.motif }).then(r => apres(r.aValider ? 'Écart au-delà du seuil : réévaluation soumise à validation' : 'Provision réévaluée'))} />}
    {modale === 'decision' && <Formulaire titre="Proposer la décision" fermer={() => setModale(null)} champs={[['decision', 'Décision', ['ACCEPTE:Acceptation', 'REJETE:Rejet']], ['motif', 'Motif', 'texte'], ['clause', 'Clause du contrat invoquée (rejet)', 'ligne']]}
      envoyer={v => api<{ niveaux: number }>('POST', `/sinistres/${s.id}/decision`, { decision: v.decision, motif: v.motif, clause: v.clause || undefined }).then(r => apres(`Décision soumise : ${r.niveaux} niveau(x) de validation`))} />}
    {modale === 'expertise' && <Expertise id={s.id} fermer={() => setModale(null)} apres={apres} />}
    {modale && typeof modale === 'object' && 'conclusions' in modale && <Formulaire titre="Conclusions de l'expert" fermer={() => setModale(null)} champs={[['texte', 'Conclusions (chiffrées, secret médical)', 'texte']]}
      envoyer={v => api('POST', `/sinistres/expertises/${modale.conclusions}/conclusions`, { texte: v.texte }).then(() => apres('Conclusions enregistrées'))} />}
    {modale && typeof modale === 'object' && 'calcul' in modale && <Formulaire titre={`Calcul – ${modale.calcul.libelle}`} fermer={() => setModale(null)}
      champs={modale.calcul.type === 'FRAIS_SOINS' ? [['fraisReels', 'Frais justifiés (GNF)', 'nombre']] : modale.calcul.type === 'INCAPACITE_TEMPORAIRE' ? [['joursIncapacite', 'Jours d\'incapacité', 'nombre']] : modale.calcul.type === 'INCAPACITE_PERMANENTE' ? [['tauxIncapacite', 'Taux d\'incapacité (%)', 'nombre']] : []}
      envoyer={v => api('POST', `/sinistres/garanties/${modale.calcul.id}/calcul`, {
        ...(v.fraisReels ? { fraisReels: Number(v.fraisReels) } : {}), ...(v.joursIncapacite ? { joursIncapacite: Number(v.joursIncapacite) } : {}), ...(v.tauxIncapacite ? { tauxIncapacite: Number(v.tauxIncapacite) / 100 } : {}),
      }).then(() => apres('Garantie calculée'))} />}
  </>;
}

type Champ = [string, string, 'texte' | 'ligne' | 'nombre' | string[]];
function Formulaire({ titre, champs, envoyer, fermer }: { titre: string; champs: Champ[]; envoyer: (v: Record<string, string>) => Promise<unknown>; fermer: () => void }) {
  const [v, setV] = useState<Record<string, string>>(Object.fromEntries(champs.map(([k, , t]) => [k, Array.isArray(t) ? t[0]!.split(':')[0]! : ''])));
  const a = useAction();
  return <Modale titre={titre} fermer={fermer}>
    <MessageErreur erreur={a.erreur} />
    {champs.map(([k, l, t]) => <Champ key={k} libelle={l}>{Array.isArray(t) ? <select value={v[k]} onChange={e => setV({ ...v, [k]: e.target.value })}>{t.map(o => { const [c, x] = o.split(':'); return <option key={c} value={c}>{x}</option>; })}</select>
      : t === 'texte' ? <textarea rows={3} value={v[k]} onChange={e => setV({ ...v, [k]: e.target.value })} /> : <input inputMode={t === 'nombre' ? 'decimal' : undefined} value={v[k]} onChange={e => setV({ ...v, [k]: e.target.value })} />}</Champ>)}
    <div className="actions"><button className="bouton" disabled={a.enCours} onClick={() => void a.executer(() => envoyer(v))}>Enregistrer</button></div>
  </Modale>;
}

function Expertise({ id, fermer, apres }: { id: string; fermer: () => void; apres: (m: string) => void }) {
  const [expert, setExpert] = useState<{ id: string; nom: string } | null>(null), [objet, setObjet] = useState('');
  const a = useAction();
  return <Modale titre="Demander une expertise médicale" fermer={fermer}>
    <MessageErreur erreur={a.erreur} />
    <Champ libelle="Médecin expert"><ChoixTiers valeur={expert} choisir={setExpert} /></Champ>
    <Champ libelle="Objet"><input value={objet} onChange={e => setObjet(e.target.value)} /></Champ>
    <Message>La facture de l'expert est prise en charge par la Compagnie : elle est saisie en facture d'achat et rattachée au dossier.</Message>
    <div className="actions"><button className="bouton" disabled={!expert || objet.length < 3 || a.enCours} onClick={() => void a.executer(() => api('POST', `/sinistres/${id}/expertises`, { expertTiersId: expert!.id, objet })).then(r => r && apres('Expertise demandée'))}>Demander</button></div>
  </Modale>;
}

interface Reg {
  offres: { id: string; montant_total: string; statut: string; envoyee_le: string }[];
  parts: { id: string; tiers_id: string; beneficiaire: string; quotite: string | null; montant: string; bloque_attente_tutelle: boolean; accepte_le: string | null; document_id: string;
    representant: string | null; dette: boolean; ordre: string | null; ordre_statut: string | null; execute_le: string | null; echeance: string | null }[];
  recours: { id: string; tiers: string; montant_reclame: string; montant_reconnu: string | null; montant_encaisse: string; statut: string; motif: string | null }[];
  versees: number; suites: string[];
}

/** SI-03 / SI-04 : offre, acceptation par code, paiement, tutelle, clôture et réouverture, recours (SIN-RG-030 à 038). */
function Reglement({ s, recharger, avis }: { s: Fiche; recharger: () => void; avis: (m: string) => void }) {
  const r = useDonnees<Reg>(`/sinistres/${s.id}/reglement`);
  const { peut } = useSession();
  const a = useAction();
  const [modale, setModale] = useState<null | 'offre' | 'recours' | 'reouverture' | { code: string } | { tuteur: string } | { reconnaitre: string } | { encaisser: string }>(null);
  const apres = (m: string) => { setModale(null); avis(m); recharger(); void r.recharger(); };
  if (r.erreur) return <MessageErreur erreur={r.erreur} />;
  if (!r.donnees) return null;
  const x = r.donnees;
  const modifier = peut('DECISION_SINISTRE:MODIFIER');
  const offreEnCours = x.offres.some(o => o.statut === 'ENVOYEE');
  const aOrdonner = x.parts.some(p => p.accepte_le && p.dette && !p.ordre && !p.bloque_attente_tutelle);
  if (!x.offres.length && !['ACCEPTE', 'CLOS', 'ROUVERT'].includes(s.statut) && !x.recours.length && !x.suites.length) return null;
  return <>
    <MessageErreur erreur={a.erreur} />
    {x.suites.map(t => <Message key={t} type="attention">{t}</Message>)}
    <Carte titre="Offre et règlement" repere={9} actions={<>
      {s.statut === 'ACCEPTE' && !offreEnCours && modifier && <button className="bouton petit" onClick={() => setModale('offre')}>Établir l'offre</button>}
      {aOrdonner && modifier && <button className="bouton petit" onClick={() => void a.executer(() => api<{ ordonnes: string[]; sansCoordonnees: string[] }>('POST', `/sinistres/${s.id}/reglements`))
        .then(o => o && apres(`${o.ordonnes.length} ordre(s) de paiement${o.sansCoordonnees.length ? ` ; coordonnées vérifiées manquantes : ${o.sansCoordonnees.join(', ')}` : ''}`))}>Ordonner les paiements</button>}
      {['CLOS', 'REJETE'].includes(s.statut) && modifier && <button className="bouton secondaire petit" onClick={() => setModale('reouverture')}>Rouvrir</button>}
    </>}>
      {!x.parts.length ? <div className="vide">Aucune offre.</div> :
        <table className="tableau"><thead><tr><th>Bénéficiaire</th><th>Quotité</th><th className="nombre">Montant</th><th>Acceptation</th><th>Paiement</th><th /></tr></thead>
          <tbody>{x.parts.map(p => <tr key={p.id}>
            <td>{p.beneficiaire}{p.representant ? <><br /><small className="doux">représenté par {p.representant}</small></> : null}</td>
            <td>{p.quotite ? `${Number(p.quotite)} %` : '—'}</td><td className="nombre">{montant(p.montant)}</td>
            <td>{p.bloque_attente_tutelle ? <span className="statut orange">Tuteur à désigner</span> : p.accepte_le ? <>acceptée le {dateHeure(p.accepte_le)}</> : <span className="statut bleu">En attente</span>}
              {p.dette && !p.accepte_le && <><br /><small className="doux">conservée en compte</small></>}</td>
            <td>{p.ordre ? <>{p.ordre} · {p.ordre_statut === 'EXECUTE' ? `payé le ${date(p.execute_le)}` : p.ordre_statut?.toLowerCase()}</> : p.echeance ? <small className={new Date(p.echeance) < new Date() ? 'rouge' : 'doux'}>à payer avant le {date(p.echeance)}</small> : '—'}</td>
            <td><button className="lien" onClick={() => void ouvrirFichier('GET', `/documents/${p.document_id}/fichier`)}>offre</button>
              {!p.accepte_le && !p.bloque_attente_tutelle && peut('DECISION_SINISTRE:CREER') && <> · <button className="lien" onClick={() => void a.executer(() => api('POST', `/sinistres/parts/${p.id}/code`)).then(o => o && setModale({ code: p.id }))}>code d'acceptation</button></>}
              {p.bloque_attente_tutelle && modifier && <> · <button className="lien" onClick={() => setModale({ tuteur: p.id })}>tuteur</button></>}</td>
          </tr>)}</tbody></table>}
    </Carte>
    {(x.versees > 0 || x.recours.length > 0) && <Carte titre="Recours contre le tiers responsable" repere={10} actions={modifier && <button className="bouton secondaire petit" onClick={() => setModale('recours')}>Ouvrir un recours</button>}>
      <p className="doux">Sommes versées au titre du dossier : {montant(x.versees)} GNF.</p>
      {x.recours.map(c => <div key={c.id} className="el-prescription"><b>{c.tiers}</b> – réclamé {montant(c.montant_reclame)} · reconnu {montant(c.montant_reconnu)} · encaissé {montant(c.montant_encaisse)} · {c.statut.toLowerCase()}
        {c.motif && <div><small className="doux">{c.motif}</small></div>}
        <div className="actions">{c.statut === 'OUVERT' && modifier && <button className="lien" onClick={() => setModale({ reconnaitre: c.id })}>Reconnaissance</button>}
          {c.statut === 'RECONNU' && peut('PAIEMENT:CREER') && <button className="lien" onClick={() => setModale({ encaisser: c.id })}>Encaissement</button>}</div></div>)}
    </Carte>}
    {modale === 'offre' && <Offre s={s} fermer={() => setModale(null)} apres={apres} />}
    {modale === 'reouverture' && <Formulaire titre="Rouvrir le dossier" fermer={() => setModale(null)} champs={[['motif', 'Motif (validé par un second gestionnaire)', 'texte']]}
      envoyer={v => api('POST', `/sinistres/${s.id}/reouverture`, { motif: v.motif }).then(() => apres('Réouverture soumise à validation'))} />}
    {modale && typeof modale === 'object' && 'code' in modale && <Formulaire titre="Acceptation de la part" fermer={() => setModale(null)} champs={[['code', 'Code reçu par le bénéficiaire ou son représentant', 'ligne']]}
      envoyer={v => api('POST', `/sinistres/parts/${modale.code}/acceptation`, { code: v.code }).then(() => apres('Part acceptée : dette constatée'))} />}
    {modale && typeof modale === 'object' && 'tuteur' in modale && <Tuteur partId={modale.tuteur} sinistreId={s.id} fermer={() => setModale(null)} apres={apres} />}
    {modale === 'recours' && <Recours sinistreId={s.id} fermer={() => setModale(null)} apres={apres} />}
    {modale && typeof modale === 'object' && 'reconnaitre' in modale && <PieceEtMontant titre="Recours reconnu" objet={['sinistre', s.id]} fermer={() => setModale(null)} champs={[]}
      envoyer={(v, doc) => api('POST', `/sinistres/recours/${modale.reconnaitre}/reconnaissance`, { montant: Number(v.montant), pieceDocumentId: doc }).then(() => apres('Recours reconnu (EVT-25)'))} />}
    {modale && typeof modale === 'object' && 'encaisser' in modale && <PieceEtMontant titre="Encaissement du recours" objet={['recours', modale.encaisser]} fermer={() => setModale(null)} champs={[['banque', 'Banque ou opérateur (code)', 'ligne'], ['reference', 'Référence du virement', 'ligne']]}
      envoyer={(v, doc) => api('POST', `/sinistres/recours/${modale.encaisser}/encaissement`, { montant: Number(v.montant), banque: v.banque, reference: v.reference, pieceDocumentId: doc }).then(() => apres('Encaissement enregistré (EVT-25)'))} />}
  </>;
}

function Offre({ s, fermer, apres }: { s: Fiche; fermer: () => void; apres: (m: string) => void }) {
  const deces = s.garanties.some(g => g.type === 'DECES' || g.type === 'FRAIS_FUNERAIRES');
  const [liste, setListe] = useState<{ t: { id: string; nom: string } | null; quotite: string; mineur: boolean; rep: { id: string; nom: string } | null; aucunRep: boolean }[]>([]);
  const [frais, setFrais] = useState<{ id: string; nom: string } | null>(null);
  const a = useAction();
  const maj = (i: number, v: Partial<typeof liste[number]>) => setListe(liste.map((x, k) => (k === i ? { ...x, ...v } : x)));
  const envoyer = () => void a.executer(() => api<{ total: number }>('POST', `/sinistres/${s.id}/offre`, {
    beneficiaires: liste.length ? liste.filter(x => x.t).map(x => ({ tiersId: x.t!.id, quotite: Number(x.quotite.replace(',', '.')) })) : undefined,
    representants: Object.fromEntries(liste.filter(x => x.t && x.mineur).map(x => [x.t!.id, x.aucunRep ? null : x.rep?.id ?? null])),
    fraisFunerairesA: frais?.id,
  })).then(r => r && apres(`Offre de ${montant(r.total)} GNF envoyée aux bénéficiaires`));
  return <Modale titre="Établir l'offre d'indemnité" fermer={fermer} large>
    <MessageErreur erreur={a.erreur} />
    {deces ? <>
      <Message>Capital décès : laissez la liste vide pour appliquer la désignation nominative ; pour une clause type, établissez la liste et les quotités selon la clause et les pièces.</Message>
      {liste.map((x, i) => <div key={i} className="grille trois">
        <Champ libelle="Bénéficiaire"><ChoixTiers valeur={x.t} choisir={t => maj(i, { t })} /></Champ>
        <Champ libelle="Quotité (%)"><input value={x.quotite} onChange={e => maj(i, { quotite: e.target.value })} /></Champ>
        <Champ libelle="Mineur"><label><input type="checkbox" checked={x.mineur} onChange={e => maj(i, { mineur: e.target.checked })} /> représentant légal :</label>
          {x.mineur && <>{!x.aucunRep && <ChoixTiers valeur={x.rep} choisir={rep => maj(i, { rep })} />}
            <label><input type="checkbox" checked={x.aucunRep} onChange={e => maj(i, { aucunRep: e.target.checked })} /> aucun représentant légal vivant (part conservée)</label></>}</Champ>
      </div>)}
      <button className="lien" onClick={() => setListe([...liste, { t: null, quotite: '', mineur: false, rep: null, aucunRep: false }])}>+ bénéficiaire</button>
      {s.garanties.some(g => g.type === 'FRAIS_FUNERAIRES') && <Champ libelle="Frais funéraires versés à"><ChoixTiers valeur={frais} choisir={setFrais} /></Champ>}
    </> : <Message>L'indemnité est versée à la victime (ou à son représentant légal si elle est mineure).</Message>}
    <div className="actions"><button className="bouton" disabled={a.enCours} onClick={envoyer}>Envoyer l'offre</button></div>
  </Modale>;
}

function Tuteur({ partId, sinistreId, fermer, apres }: { partId: string; sinistreId: string; fermer: () => void; apres: (m: string) => void }) {
  const [t, setT] = useState<{ id: string; nom: string } | null>(null), [doc, setDoc] = useState<string | null>(null);
  const a = useAction();
  return <Modale titre="Tuteur du bénéficiaire mineur" fermer={fermer}>
    <MessageErreur erreur={a.erreur} />
    <Champ libelle="Tuteur désigné"><ChoixTiers valeur={t} choisir={setT} /></Champ>
    <Champ libelle="Décision de justice"><DepotPiece objetType="sinistre" objetId={sinistreId} typeDocument="DECISION_TUTELLE" depose={d => setDoc(d.id)} /></Champ>
    <div className="actions"><button className="bouton" disabled={!t || !doc || a.enCours} onClick={() => void a.executer(() => api('POST', `/sinistres/parts/${partId}/tuteur`, { tuteurTiersId: t!.id, decisionDocumentId: doc })).then(r => r !== undefined && apres('Tuteur enregistré : il accepte la part par code'))}>Enregistrer</button></div>
  </Modale>;
}

function Recours({ sinistreId, fermer, apres }: { sinistreId: string; fermer: () => void; apres: (m: string) => void }) {
  const [t, setT] = useState<{ id: string; nom: string } | null>(null), [motif, setMotif] = useState('');
  const a = useAction();
  return <Modale titre="Ouvrir un recours" fermer={fermer}>
    <MessageErreur erreur={a.erreur} />
    <Champ libelle="Tiers responsable ou son assureur"><ChoixTiers valeur={t} choisir={setT} /></Champ>
    <Champ libelle="Motif"><textarea rows={2} value={motif} onChange={e => setMotif(e.target.value)} /></Champ>
    <Message>Le recours s'exerce à concurrence des sommes versées au titre du dossier.</Message>
    <div className="actions"><button className="bouton" disabled={!t || motif.length < 3 || a.enCours} onClick={() => void a.executer(() => api<{ montant: number }>('POST', `/sinistres/${sinistreId}/recours`, { tiersResponsableId: t!.id, motif })).then(r => r && apres(`Recours ouvert pour ${montant(r.montant)} GNF`))}>Ouvrir</button></div>
  </Modale>;
}

function PieceEtMontant({ titre, objet, champs, envoyer, fermer }: { titre: string; objet: [string, string]; champs: Champ[]; envoyer: (v: Record<string, string>, doc: string) => Promise<unknown>; fermer: () => void }) {
  const [v, setV] = useState<Record<string, string>>({ montant: '' }), [doc, setDoc] = useState<string | null>(null);
  const a = useAction();
  return <Modale titre={titre} fermer={fermer}>
    <MessageErreur erreur={a.erreur} />
    <Champ libelle="Montant (GNF)"><input inputMode="numeric" value={v.montant} onChange={e => setV({ ...v, montant: e.target.value })} /></Champ>
    {champs.map(([k, l]) => <Champ key={k} libelle={l}><input value={v[k] ?? ''} onChange={e => setV({ ...v, [k]: e.target.value })} /></Champ>)}
    <Champ libelle="Pièce justificative"><DepotPiece objetType={objet[0]} objetId={objet[1]} typeDocument="PIECE_RECOURS" depose={d => setDoc(d.id)} /></Champ>
    <div className="actions"><button className="bouton" disabled={!doc || !v.montant || a.enCours} onClick={() => void a.executer(() => envoyer(v, doc!))}>Enregistrer</button></div>
  </Modale>;
}
