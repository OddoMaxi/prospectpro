/**
 * Portail – ordonnances et bons d'examens (maquette PS-03, zone 2 ; § 9.7 étape 5, 9.8, 9.8.1) : le prescripteur
 * établit l'ordonnance et les bons ; le pharmacien sert les ordonnances en cours, l'exécutant réalise les bons.
 */
import { useState } from 'react';
import { api, date, montant, ouvrirFichier } from '../noyau/api';
import { Carte, Champ, Message, MessageErreur } from '../noyau/composants';
import { useAction, useDonnees } from '../noyau/donnees';
import { StatutDe } from './PrisesEnCharge';

export const STATUTS_PRESCRIPTION: Record<string, [string, string]> = {
  EMISE: ['Émise', 'bleu'], PARTIELLEMENT_SERVIE: ['Partiellement servie', 'orange'], SERVIE: ['Servie', 'vert'], EXPIREE: ['Expirée', 'gris'],
};
export interface Prescrite { id: string; numero: string; statut: string; valide_jusqu_au: string; document_id: string | null; longue_duree?: boolean; type?: string }
export interface Dispensation {
  id: string; code: string; denomination: string; ordonnance: string; quantite: number; substitution_generique: boolean; montant: string; part_compagnie: string;
  ticket_moderateur: string; part_non_couverte: string; statut: string; delivre_par: string;
}
interface EnCours {
  ordonnances: { id: string; numero: string; statut: string; valide_jusqu_au: string; longue_duree: boolean; accord: string | null; prescripteur: string; structure: string;
    lignes: { id: string; code: string; denomination: string; dci: string; posologie: string; quantite_prescrite: number; quantite_servie: number }[] }[];
  bons: { id: string; numero: string; type: string; valide_jusqu_au: string; actes: { acteCode: string; libelle: string }[]; realises: string[]; prescripteur: string; structure: string }[];
}
const voir = (id: string | null) => id && void ouvrirFichier('GET', `/documents/${id}/fichier`);

/** Ordonnances et bons établis pendant cette prise en charge. */
export function PrescriptionsEmises({ ordonnances, bons }: { ordonnances: Prescrite[]; bons: Prescrite[] }) {
  if (!ordonnances.length && !bons.length) return null;
  return (<ul className="liste-simple">
    {ordonnances.map(o => <li key={o.id}>Ordonnance <button className="lien code" onClick={() => voir(o.document_id)}>{o.numero}</button> <StatutDe table={STATUTS_PRESCRIPTION} v={o.statut} /> jusqu'au {date(o.valide_jusqu_au)}{o.longue_duree ? ' · traitement long : accord du médecin-conseil' : ''}</li>)}
    {bons.map(b => <li key={b.id}>Bon <button className="lien code" onClick={() => voir(b.document_id)}>{b.numero}</button> <StatutDe table={STATUTS_PRESCRIPTION} v={b.statut} /> jusqu'au {date(b.valide_jusqu_au)}</li>)}
  </ul>);
}

/** Le prescripteur établit l'ordonnance et les bons d'examens. */
export function Prescrire({ pecId, apres }: { pecId: string; apres: (m: string) => void }) {
  const meds = useDonnees<{ code: string; denomination: string; couvert: boolean; quantite_max_ordonnance: number | null }[]>('/portail/medicaments');
  const actes = useDonnees<{ code: string; libelle: string; famille: string }[]>('/portail/actes');
  const [lignes, setLignes] = useState([{ medicamentCode: '', posologie: '', quantite: '1' }]);
  const [duree, setDuree] = useState('');
  const [bon, setBon] = useState<{ type: 'ANALYSE' | 'IMAGERIE' | 'AUTRE'; actes: string[] }>({ type: 'ANALYSE', actes: [] });
  const a = useAction();
  const maj = (i: number, k: string, v: string) => setLignes(lignes.map((l, j) => (j === i ? { ...l, [k]: v } : l)));
  const pretes = lignes.filter(l => l.medicamentCode && l.posologie.trim().length >= 2 && Number(l.quantite) > 0);
  return (
    <Carte titre="Ordonnance et bons d'examens" repere={2}>
      {lignes.map((l, i) => <div key={i} className="formulaire" style={{ ['--colonnes' as string]: 3 }}>
        <Champ libelle={`Médicament ${i + 1}`}><select value={l.medicamentCode} onChange={e => maj(i, 'medicamentCode', e.target.value)}>
          <option value="">Choisir…</option>{meds.donnees?.map(m => <option key={m.code} value={m.code}>{m.denomination}{m.couvert ? '' : ' (non couvert)'}</option>)}</select></Champ>
        <Champ libelle="Posologie"><input value={l.posologie} onChange={e => maj(i, 'posologie', e.target.value)} placeholder="1 comprimé matin et soir" /></Champ>
        <Champ libelle="Quantité (boîtes)"><input inputMode="numeric" value={l.quantite} onChange={e => maj(i, 'quantite', e.target.value.replace(/\D/g, ''))} /></Champ>
      </div>)}
      <div className="boutons" style={{ marginTop: 6 }}><button className="lien" onClick={() => setLignes([...lignes, { medicamentCode: '', posologie: '', quantite: '1' }])}>+ Médicament</button>
        <Champ libelle="Durée du traitement (jours)" aide="Au-delà de 30 jours : accord préalable du médecin-conseil"><input inputMode="numeric" value={duree} onChange={e => setDuree(e.target.value.replace(/\D/g, ''))} /></Champ></div>
      <div className="boutons"><button className="bouton" disabled={!pretes.length || a.enCours} onClick={() => void a.executer(async () => {
        const o = await api<{ numero: string; accordPrealable: boolean }>('POST', `/portail/prises-en-charge/${pecId}/ordonnances`, { lignes: pretes.map(l => ({ ...l, quantite: Number(l.quantite) })), dureeTraitementJours: duree ? Number(duree) : undefined });
        setLignes([{ medicamentCode: '', posologie: '', quantite: '1' }]); setDuree('');
        apres(`Ordonnance ${o.numero} signée et transmise à l'assuré${o.accordPrealable ? ' ; traitement long soumis au médecin-conseil' : ''}.`);
      })}>Signer l'ordonnance</button></div>
      <hr />
      <div className="formulaire" style={{ ['--colonnes' as string]: 2 }}>
        <Champ libelle="Bon d'examens"><select value={bon.type} onChange={e => setBon({ type: e.target.value as typeof bon.type, actes: [] })}>
          <option value="ANALYSE">Analyses</option><option value="IMAGERIE">Imagerie</option><option value="AUTRE">Autres actes</option></select></Champ>
        <Champ libelle="Examens"><select multiple size={4} value={bon.actes} onChange={e => setBon({ ...bon, actes: [...e.target.selectedOptions].map(o => o.value) })}>
          {actes.donnees?.filter(x => bon.type === 'AUTRE' ? !['CONSULTATION', 'HOSPITALISATION', 'TELECONSULTATION'].includes(x.famille) : x.famille === bon.type).map(x => <option key={x.code} value={x.code}>{x.code} – {x.libelle}</option>)}</select></Champ>
      </div>
      <div className="boutons"><button className="bouton secondaire" disabled={!bon.actes.length || a.enCours} onClick={() => void a.executer(async () => {
        const b = await api<{ numero: string }>('POST', `/portail/prises-en-charge/${pecId}/bons`, bon);
        setBon({ ...bon, actes: [] }); apres(`Bon ${b.numero} signé et transmis à l'assuré.`);
      })}>Signer le bon</button></div>
      <Message>Validité : 7 jours. Transmis à l'espace de l'assuré ; servis dans toute pharmacie ou tout laboratoire du réseau.</Message>
      <MessageErreur erreur={a.erreur} />
    </Carte>
  );
}

/** Pharmacien, exécutant : prescriptions en cours de l'assuré, quel que soit le prescripteur. */
export function PrescriptionsEnCours({ pecId, pharmacien, actif, apres }: { pecId: string; pharmacien: boolean; actif: boolean; apres: (m: string) => void }) {
  const l = useDonnees<EnCours>(`/portail/prises-en-charge/${pecId}/prescriptions`);
  const [saisie, setSaisie] = useState<Record<string, { quantite: string; generique: string; montant: string }>>({});
  const a = useAction();
  const s = (id: string) => saisie[id] ?? { quantite: '', generique: '', montant: '' };
  if (!l.donnees) return null;
  const { ordonnances, bons } = l.donnees;
  return (
    <Carte titre={pharmacien ? 'Ordonnances en cours de l\'assuré' : 'Bons d\'examens en cours de l\'assuré'} repere={2}>
      {pharmacien ? (!ordonnances.length ? <div className="vide">Aucune ordonnance en cours de validité.</div> : ordonnances.map(o => <div key={o.id} className="ps-ordonnance">
        <div><b className="code">{o.numero}</b> <StatutDe table={STATUTS_PRESCRIPTION} v={o.statut} /> <small className="doux">{o.prescripteur} · {o.structure} · valable jusqu'au {date(o.valide_jusqu_au)}</small></div>
        {o.longue_duree && o.accord !== 'ACCORDE' && <Message type="attention">Traitement de longue durée : {o.accord === 'REFUSE' ? 'refusé par le médecin-conseil, pas de tiers payant' : 'accord du médecin-conseil en attente'}.</Message>}
        <table className="tableau"><thead><tr><th>Médicament</th><th>Posologie</th><th>Servi</th><th>Quantité</th><th>Générique délivré</th><th>Montant</th><th /></tr></thead><tbody>
          {o.lignes.map(x => <tr key={x.id}><td>{x.denomination}<br /><small className="doux">{x.dci}</small></td><td>{x.posologie}</td><td>{x.quantite_servie} / {x.quantite_prescrite}</td>
            {actif && x.quantite_servie < x.quantite_prescrite ? <>
              <td><input className="court" inputMode="numeric" value={s(x.id).quantite} onChange={e => setSaisie({ ...saisie, [x.id]: { ...s(x.id), quantite: e.target.value.replace(/\D/g, '') } })} /></td>
              <td><input className="court" placeholder="code" value={s(x.id).generique} onChange={e => setSaisie({ ...saisie, [x.id]: { ...s(x.id), generique: e.target.value.toUpperCase() } })} /></td>
              <td><input className="court" placeholder="si pas de tarif" inputMode="numeric" value={s(x.id).montant} onChange={e => setSaisie({ ...saisie, [x.id]: { ...s(x.id), montant: e.target.value.replace(/\D/g, '') } })} /></td>
              <td><button className="bouton petit" disabled={!Number(s(x.id).quantite) || a.enCours} onClick={() => void a.executer(async () => {
                const d = await api<{ partCompagnie: number; ticketModerateur: number; partNonCouverte: number }>('POST', `/portail/prises-en-charge/${pecId}/dispensations`, {
                  ligneOrdonnanceId: x.id, quantite: Number(s(x.id).quantite), medicamentDelivreCode: s(x.id).generique || undefined, montant: s(x.id).montant ? Number(s(x.id).montant) : undefined });
                setSaisie({ ...saisie, [x.id]: { quantite: '', generique: '', montant: '' } }); await l.recharger();
                apres(`Délivré : ${montant(d.partCompagnie)} GNF à la charge de la Compagnie, ${montant(d.ticketModerateur + d.partNonCouverte)} GNF à encaisser auprès de l'assuré.`);
              })}>Servir</button></td></> : <td colSpan={4} className="doux">{x.quantite_servie >= x.quantite_prescrite ? 'Servi' : ''}</td>}</tr>)}
        </tbody></table>
      </div>)) : (!bons.length ? <div className="vide">Aucun bon d'examens en cours de validité.</div> : bons.map(b => <div key={b.id} className="ps-ordonnance">
        <div><b className="code">{b.numero}</b> <small className="doux">{b.prescripteur} · {b.structure} · valable jusqu'au {date(b.valide_jusqu_au)}</small></div>
        <ul className="liste-simple">{b.actes.map(x => <li key={x.acteCode}><span className="code">{x.acteCode}</span> {x.libelle} {b.realises.includes(x.acteCode) ? <small className="doux">· réalisé</small>
          : actif && <button className="lien" disabled={a.enCours} onClick={() => void a.executer(async () => { await api('POST', `/portail/prises-en-charge/${pecId}/actes`, { acteCode: x.acteCode, bonId: b.id }); await l.recharger(); apres(`Examen ${x.acteCode} réalisé sur le bon ${b.numero}.`); })}>Réaliser</button>}</li>)}</ul>
      </div>))}
      {!pharmacien && <p className="doux">Un examen non prescrit n'est pris en charge que sur accord préalable du médecin-conseil.</p>}
      <MessageErreur erreur={a.erreur} />
    </Carte>
  );
}

export function Dispensations({ liste }: { liste: Dispensation[] }) {
  if (!liste.length) return null;
  return (
    <Carte titre="Médicaments délivrés">
      <table className="tableau"><thead><tr><th>Médicament</th><th>Ordonnance</th><th>Qté</th><th className="nombre">Montant</th><th className="nombre">Part Compagnie</th><th className="nombre">À la charge de l'assuré</th><th>Statut</th></tr></thead>
        <tbody>{liste.map(d => <tr key={d.id}><td>{d.denomination}{d.substitution_generique ? <><br /><small className="doux">générique substitué</small></> : null}</td><td className="code">{d.ordonnance}</td><td>{d.quantite}</td>
          <td className="nombre">{montant(d.montant)}</td><td className="nombre">{montant(d.part_compagnie)}</td><td className="nombre">{montant(Number(d.ticket_moderateur) + Number(d.part_non_couverte))}</td>
          <td>{d.statut === 'ANNULE' ? 'Retiré' : d.statut === 'VALIDE' ? 'Validé' : 'Réservé'}</td></tr>)}</tbody></table>
    </Carte>
  );
}
