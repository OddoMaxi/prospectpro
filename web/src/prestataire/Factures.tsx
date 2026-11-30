/** PS-08 – Mes factures et facture mensuelle (administrateur du prestataire ; SAN-RG-041 à 046). */
import { useState } from 'react';
import { Link, useParams } from 'react-router-dom';
import { api, date, dateHeure, montant, ouvrirFichier } from '../noyau/api';
import { Carte, Chargement, Indicateur, Message, MessageErreur, Modale, Statut, useAvis } from '../noyau/composants';
import { useAction, useDonnees } from '../noyau/donnees';

export const STATUTS_FACTURE: Record<string, [string, string]> = {
  GENEREE: ['Générée', 'bleu'], SOUMISE: ['Soumise', 'orange'], CONTESTEE: ['Contestée', 'rouge'], VALIDEE: ['Validée', 'vert'], ORDONNANCEE: ['Ordonnancée', 'violet'], PAYEE: ['Payée', 'vert'],
};
export const CONTROLES: Record<string, [string, string]> = { CONFORME: ['Conforme', 'vert'], REJETEE: ['Rejetée', 'rouge'], A_EXAMINER: ['À examiner', 'orange'] };
const S = ({ t, v }: { t: Record<string, [string, string]>; v: string }) => <Statut couleur={t[v]?.[1]}>{t[v]?.[0] ?? v}</Statut>;
const moisFr = (m: string) => new Date(`${m}-01T00:00:00Z`).toLocaleDateString('fr-FR', { month: 'long', year: 'numeric', timeZone: 'UTC' });

export interface FicheFacture {
  id: string; numero: string; prestataire: string; mois: string; montant: number; statut: string; soumise_le: string | null; echeance_paiement: string | null; document_id: string | null;
  lignes: { id: string; numero: string; date_acte: string; montant_compagnie: number; montant_total: number; reste_assure: number; assure: string; professionnel: string; pec: string; contestation: string | null; contestation_decision: string | null }[];
  contestations: { id: string; facture_prestation_id: string; motif: string; decision: string | null; motif_decision: string | null; cree_le: string }[];
  parProfessionnel: { professionnel: string; nombre: number; montant: number }[];
}

export function PageMesFactures() {
  const l = useDonnees<{ factures: { id: string; numero: string; mois: string; montant: number; statut: string; soumise_le: string | null; echeance_paiement: string | null; paye_le: string | null }[];
    prestations: { id: string; numero: string; date_acte: string; montant_compagnie: number; statut_controle: string; motif_rejet: string | null }[] }>('/portail/factures');
  if (l.erreur) return <MessageErreur erreur={l.erreur} />;
  if (!l.donnees) return <Chargement />;
  const { factures, prestations } = l.donnees;
  return (<>
    <div className="pp-titre"><h1>Mes factures</h1></div>
    <Carte titre="Factures mensuelles">
      {!factures.length ? <div className="vide">Aucune facture mensuelle : elle est préparée le 1er de chaque mois avec les prestations conformes du mois écoulé.</div> :
        <table className="tableau"><thead><tr><th>Facture</th><th>Mois</th><th className="nombre">Montant</th><th>Soumise</th><th>Échéance</th><th>Statut</th></tr></thead>
          <tbody>{factures.map(f => <tr key={f.id}><td><Link className="code" to={`/prestataire/factures/${f.id}`}>{f.numero}</Link></td><td>{moisFr(f.mois)}</td><td className="nombre">{montant(f.montant)}</td>
            <td>{dateHeure(f.soumise_le)}</td><td>{date(f.echeance_paiement)}</td><td><S t={STATUTS_FACTURE} v={f.statut} /></td></tr>)}</tbody></table>}
    </Carte>
    <Carte titre="Prestations hors facture mensuelle">
      {!prestations.length ? <div className="vide">Aucune prestation en attente.</div> :
        <table className="tableau"><thead><tr><th>Facture de prestation</th><th>Date de l'acte</th><th className="nombre">Part Compagnie</th><th>Contrôle</th></tr></thead>
          <tbody>{prestations.map(p => <tr key={p.id}><td className="code">{p.numero}</td><td>{date(p.date_acte)}</td><td className="nombre">{montant(p.montant_compagnie)}</td>
            <td><S t={CONTROLES} v={p.statut_controle} />{p.motif_rejet ? <> <small className="doux">{p.motif_rejet}</small></> : null}</td></tr>)}</tbody></table>}
      <p className="doux">Les prestations conformes entrent dans la facture mensuelle du mois suivant ; une prestation présentée plus de 45 jours après l'acte est rejetée.</p>
    </Carte>
  </>);
}

const ETAPES = ['GENEREE', 'SOUMISE', 'VALIDEE', 'ORDONNANCEE', 'PAYEE'];

export function PageFactureMensuelle() {
  const { id } = useParams();
  const f = useDonnees<FicheFacture>(`/portail/factures/${id}`);
  const [conteste, setConteste] = useState<FicheFacture['lignes'][number] | null>(null);
  const a = useAction();
  const { avis, Avis } = useAvis();
  if (f.erreur) return <MessageErreur erreur={f.erreur} />;
  if (!f.donnees) return <Chargement />;
  const x = f.donnees;
  const rang = ETAPES.indexOf(x.statut);
  return (<>
    <div className="pp-titre"><h1>Facture mensuelle de {moisFr(x.mois)}</h1><S t={STATUTS_FACTURE} v={x.statut} /><Link className="lien" to="/prestataire/factures">← Mes factures</Link></div>
    <div className="grille quatre">
      <Indicateur libelle="Prestations" valeur={x.lignes.length} />
      <Indicateur libelle="Montant (GNF)" valeur={montant(x.montant)} />
      <Indicateur libelle="Lignes contestées" valeur={x.contestations.filter(c => !c.decision).length} couleur={x.contestations.some(c => !c.decision) ? 'rouge' : undefined} />
      <Indicateur libelle="Échéance de paiement" valeur={x.echeance_paiement ? date(x.echeance_paiement) : '—'} detail={x.echeance_paiement ? undefined : '30 jours après la soumission'} />
    </div>
    <Carte titre="Détail par professionnel" repere={1}>
      <table className="tableau"><thead><tr><th>Professionnel</th><th>Prestations</th><th className="nombre">Part Compagnie</th></tr></thead>
        <tbody>{x.parProfessionnel.map(p => <tr key={p.professionnel}><td>{p.professionnel}</td><td>{p.nombre}</td><td className="nombre">{montant(p.montant)}</td></tr>)}</tbody></table>
      <table className="tableau" style={{ marginTop: 14 }}><thead><tr><th>Facture</th><th>Professionnel</th><th>Patient</th><th>Date</th><th className="nombre">Part Compagnie</th><th>Contrôle</th><th /></tr></thead>
        <tbody>{x.lignes.map(l => <tr key={l.id}><td className="code">{l.numero}</td><td>{l.professionnel}</td><td>{l.assure}</td><td>{date(l.date_acte)}</td><td className="nombre">{montant(l.montant_compagnie)}</td>
          <td>{l.contestation && !l.contestation_decision ? <Statut couleur="rouge">Contestée</Statut> : <Statut couleur="vert">Conforme</Statut>}</td>
          <td>{['GENEREE', 'CONTESTEE'].includes(x.statut) && !(l.contestation && !l.contestation_decision) && <button className="lien" onClick={() => setConteste(l)}>Contester</button>}</td></tr>)}</tbody></table>
    </Carte>
    <div className="grille deux">
      <div>
        <MessageErreur erreur={a.erreur} />
        <div className="boutons">
          {x.statut === 'GENEREE' && <button className="bouton" disabled={a.enCours} onClick={() => void a.executer(async () => {
            const r = await api<{ echeance: string }>('POST', `/portail/factures/${x.id}/soumission`); avis(`Facture soumise : paiement au plus tard le ${date(r.echeance)}.`); await f.recharger();
          })}>Soumettre la facture mensuelle</button>}
          {x.document_id && <button className="bouton secondaire" onClick={() => void ouvrirFichier('GET', `/portail/factures/${x.id}/document`)}>Télécharger la facture</button>}
        </div>
        {x.statut === 'CONTESTEE' && <Message type="attention">Contestation en cours : la Compagnie tranche ligne par ligne ; vous soumettrez ensuite la facture.</Message>}
      </div>
      <Carte titre="Suivi" repere={3}>
        <ol className="suivi">{ETAPES.map((e, i) => <li key={e} className={i <= rang ? 'fait' : ''}>{STATUTS_FACTURE[e]![0]}{e === 'SOUMISE' && x.soumise_le ? ` · ${dateHeure(x.soumise_le)}` : ''}</li>)}</ol>
      </Carte>
    </div>
    {conteste && <Contester facture={x} ligne={conteste} fermer={() => setConteste(null)} apres={() => { setConteste(null); avis('Ligne contestée : la Compagnie vous répondra.'); void f.recharger(); }} />}
    <Avis />
  </>);
}

function Contester({ facture, ligne, fermer, apres }: { facture: FicheFacture; ligne: FicheFacture['lignes'][number]; fermer: () => void; apres: () => void }) {
  const [motif, setMotif] = useState('');
  const a = useAction();
  return (
    <Modale titre={`Contester la ligne ${ligne.numero}`} fermer={fermer}>
      <p>{ligne.assure} · {date(ligne.date_acte)} · {montant(ligne.montant_compagnie)} GNF</p>
      <textarea rows={3} value={motif} onChange={e => setMotif(e.target.value)} placeholder="Motif de la contestation" style={{ width: '100%' }} />
      <MessageErreur erreur={a.erreur} />
      <div className="boutons"><button className="bouton" disabled={motif.trim().length < 3 || a.enCours} onClick={() => void a.executer(async () => {
        await api('POST', `/portail/factures/${facture.id}/lignes/${ligne.id}/contestation`, { motif }); apres();
      })}>Contester</button><button className="bouton secondaire" onClick={fermer}>Annuler</button></div>
    </Modale>
  );
}
