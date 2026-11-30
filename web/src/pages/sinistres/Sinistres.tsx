/** SI-01 Corbeille des sinistres, SI-05 Déclarer un sinistre (back-office), SI-02 Dossier (déclaration, pièces, doublon, décès erroné). */
import { useState } from 'react';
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
}
interface Piece { id: string; code: string | null; libelle: string; original_requis: boolean; recue: boolean; conforme: boolean | null; piece_recue_id: string | null; document_id: string | null }
interface Fiche {
  id: string; numero: string; type: string; libelle_type: string; statut: string; police: string; victime: string; declarant: string; lien_assure: string; date_evenement: string; lieu: string;
  circonstances: string; declare_le: string; tardif: boolean; dossier_complet_le: string | null; gestionnaire: string | null; assiste: string | null; doublon_de: string | null; doublon_decision: string | null;
  motif_cloture: string | null; provision_courante: string; garanties: { id: string; code: string; libelle: string }[]; pieces: Piece[];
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
        <Indicateur libelle="Doublons à trancher" valeur={d.filter(x => x.doublon).length} couleur={d.some(x => x.doublon) ? 'rouge' : undefined} />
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
              <td>{x.doublon ? <span className="rouge">Doublon probable de {x.doublon_de}</span> : x.tardif ? <span className="orange">Déclaration tardive</span> : '—'}</td>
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
