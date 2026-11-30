/** SA-02 et SA-05 – Contrôle des factures des prestataires (gestionnaire santé ; SAN-RG-040 à 044). */
import { useState } from 'react';
import { Link } from 'react-router-dom';
import { api, date, dateHeure, montant, ouvrirFichier } from '../../noyau/api';
import { Carte, Chargement, Message, MessageErreur, Page, Statut, useAvis } from '../../noyau/composants';
import { useAction, useDonnees } from '../../noyau/donnees';
import { useSession } from '../../noyau/session';
import { STATUTS_FACTURE, type FicheFacture } from '../../prestataire/Factures';

interface Liste {
  factures: { id: string; numero: string; prestataire: string; mois: string; montant: number; statut: string; soumise_le: string | null; echeance_paiement: string | null; lignes: number; contestations: number }[];
  lignes: { id: string; numero: string; date_acte: string; montant_compagnie: number; montant_total: number; motif_rejet: string | null; prestataire: string; pec: string; assure: string }[];
  echeances: { id: string; numero: string; prestataire: string; montant: number; echeance_paiement: string }[];
}
const S = ({ v }: { v: string }) => <Statut couleur={STATUTS_FACTURE[v]?.[1]}>{STATUTS_FACTURE[v]?.[0] ?? v}</Statut>;

export function PageControleFactures() {
  const [statut, setStatut] = useState('');
  const l = useDonnees<Liste>(`/sante/factures${statut ? `?statut=${statut}` : ''}`);
  const [choix, setChoix] = useState<string | null>(null);
  const { avis, Avis } = useAvis();
  const a = useAction();
  const { peut } = useSession();
  const examiner = (id: string, decision: 'CONFORME' | 'REJETEE') => {
    const motif = window.prompt(decision === 'CONFORME' ? 'Motif de l\'acceptation' : 'Motif du rejet');
    if (!motif || motif.trim().length < 3) return;
    void a.executer(async () => { await api('POST', `/sante/factures/lignes/${id}/examen`, { decision, motif }); avis(decision === 'CONFORME' ? 'Ligne acceptée.' : 'Ligne rejetée, compteurs rendus.'); await l.recharger(); });
  };
  return (
    <Page fil={['Santé', 'Contrôle des factures']} titre="Factures des prestataires">
      {!!l.donnees?.echeances.length && <Message type="attention" titre="Échéances proches">{l.donnees.echeances.map(e => `${e.numero} (${e.prestataire}, ${montant(e.montant)} GNF) avant le ${date(e.echeance_paiement)}`).join(' ; ')}</Message>}
      <Carte titre="Factures mensuelles" repere={1} actions={<select value={statut} onChange={e => setStatut(e.target.value)}><option value="">Tous les statuts</option>
        {Object.entries(STATUTS_FACTURE).map(([k, v]) => <option key={k} value={k}>{v[0]}</option>)}</select>}>
        {l.erreur ? <MessageErreur erreur={l.erreur} /> : !l.donnees ? <Chargement /> : !l.donnees.factures.length ? <div className="vide">Aucune facture.</div> :
          <table className="tableau"><thead><tr><th>Facture</th><th>Prestataire</th><th>Mois</th><th className="nombre">Montant</th><th>Lignes</th><th>Contestations</th><th>Soumise le</th><th>Échéance</th><th>Statut</th></tr></thead>
            <tbody>{l.donnees.factures.map(f => <tr key={f.id} className={choix === f.id ? 'choisie' : undefined} onClick={() => setChoix(f.id)} style={{ cursor: 'pointer' }}>
              <td className="code">{f.numero}</td><td>{f.prestataire}</td><td>{f.mois.split('-').reverse().join('/')}</td><td className="nombre">{montant(f.montant)}</td><td>{f.lignes}</td>
              <td>{f.contestations || '—'}</td><td>{dateHeure(f.soumise_le)}</td><td>{date(f.echeance_paiement)}</td><td><S v={f.statut} /></td></tr>)}</tbody></table>}
      </Carte>
      {choix && <Detail key={choix} id={choix} peutOrdonnancer={peut('FACTURE_PRESTATAIRE:CREER')} apres={m => { avis(m); void l.recharger(); }} />}
      <Carte titre="Lignes à examiner" repere={2}>
        {!l.donnees?.lignes.length ? <div className="vide">Aucune ligne à examiner.</div> :
          <table className="tableau"><thead><tr><th>Facture</th><th>Prestataire</th><th>Assuré</th><th>Date</th><th className="nombre">Part Compagnie</th><th>Motif</th><th /></tr></thead>
            <tbody>{l.donnees.lignes.map(x => <tr key={x.id}><td className="code">{x.numero}</td><td>{x.prestataire}</td><td>{x.assure}</td><td>{date(x.date_acte)}</td><td className="nombre">{montant(x.montant_compagnie)}</td>
              <td>{x.motif_rejet}</td><td className="actions-ligne"><button className="lien" onClick={() => examiner(x.id, 'CONFORME')}>Accepter</button> <button className="lien" onClick={() => examiner(x.id, 'REJETEE')}>Rejeter</button></td></tr>)}</tbody></table>}
        <MessageErreur erreur={a.erreur} />
      </Carte>
      <Message>Vous voyez les codes d'actes, les montants et les statuts, jamais les diagnostics. La validation d'une facture soumise se fait dans <Link to="/validations">Validations</Link> (gestionnaire santé, puis DAF) et génère la dette envers le prestataire (EVT-08).</Message>
      <Avis />
    </Page>
  );
}

function Detail({ id, peutOrdonnancer, apres }: { id: string; peutOrdonnancer: boolean; apres: (m: string) => void }) {
  const f = useDonnees<FicheFacture & { ordre_paiement_id: string | null }>(`/sante/factures/${id}`);
  const a = useAction();
  if (!f.donnees) return <Chargement />;
  const x = f.donnees;
  const decider = (cid: string, decision: 'ACCEPTEE' | 'REJETEE') => {
    const motif = window.prompt(decision === 'ACCEPTEE' ? 'Motif : la ligne sort de la facture et repasse à examiner' : 'Motif du maintien de la ligne');
    if (!motif || motif.trim().length < 3) return;
    void a.executer(async () => { await api('POST', `/sante/factures/contestations/${cid}/decision`, { decision, motif }); await f.recharger(); apres('Contestation tranchée.'); });
  };
  const enCours = x.contestations.filter(c => !c.decision);
  return (
    <Carte titre={`${x.numero} – ${x.prestataire}`} actions={<>
      {x.document_id && <button className="bouton secondaire" onClick={() => void ouvrirFichier('GET', `/documents/${x.document_id}/fichier`)}>Facture PDF</button>}
      {x.statut === 'VALIDEE' && peutOrdonnancer && <button className="bouton" disabled={a.enCours} onClick={() => void a.executer(async () => {
        const o = await api<{ numero: string }>('POST', `/sante/factures/${x.id}/paiement`); await f.recharger(); apres(`Paiement ordonnancé (${o.numero}), à valider par la DAF.`);
      })}>Ordonnancer le paiement</button>}</>}>
      <div className="grille deux">
        <table className="tableau"><thead><tr><th>Professionnel</th><th>Prestations</th><th className="nombre">Montant</th></tr></thead>
          <tbody>{x.parProfessionnel.map(p => <tr key={p.professionnel}><td>{p.professionnel}</td><td>{p.nombre}</td><td className="nombre">{montant(p.montant)}</td></tr>)}</tbody></table>
        <div>
          <h3>Contestations</h3>
          {!x.contestations.length ? <div className="vide">Aucune contestation.</div> :
            <table className="tableau"><thead><tr><th>Ligne</th><th>Motif</th><th>Décision</th></tr></thead>
              <tbody>{x.contestations.map(c => { const ligne = x.lignes.find(l => l.id === c.facture_prestation_id); return (
                <tr key={c.id}><td className="code">{ligne?.numero ?? '(retirée)'}{ligne ? ` · ${montant(ligne.montant_compagnie)}` : ''}</td><td>{c.motif}</td>
                  <td>{c.decision ? `${c.decision === 'ACCEPTEE' ? 'Acceptée' : 'Rejetée'} – ${c.motif_decision}` : <><button className="lien" onClick={() => decider(c.id, 'ACCEPTEE')}>Accepter</button> · <button className="lien" onClick={() => decider(c.id, 'REJETEE')}>Maintenir</button></>}</td></tr>); })}</tbody></table>}
          {!!enCours.length && <p className="doux">La facture est retournée au prestataire après la décision sur chaque ligne.</p>}
        </div>
      </div>
      <MessageErreur erreur={a.erreur} />
    </Carte>
  );
}
