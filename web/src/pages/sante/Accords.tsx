/** SA-01 – Accords préalables (médecin-conseil) : file des demandes, urgences à confirmer, accidents à qualifier ; décision motivée. */
import { useState } from 'react';
import { api, dateHeure, montant } from '../../noyau/api';
import { Carte, Champ, Chargement, Indicateur, Message, MessageErreur, Page, useAvis } from '../../noyau/composants';
import { useAction, useDonnees } from '../../noyau/donnees';
import { DetailEntree, type Entree } from '../../prestataire/Carnet';
import { STATUTS_ACCORD, STATUTS_ACTE_PUBLIC, STATUTS_PEC, StatutDe, TYPES_ACCORD } from '../../prestataire/PrisesEnCharge';

interface Demande {
  id: string; type: string; motif: string; montant_estime: string | null; statut: string; demande_le: string; heures: number; pieces: string[] | null; donnees: Record<string, unknown> | null;
  pec_id: string; pec: string; type_pec: string; statut_pec: string; motif_urgence: string | null; circonstances_accident: string | null; provisoire_jusqu_au: string | null;
  assure: string; tiers_id: string; carte: string; prestataire: string; demande_par: string | null;
}
interface Fiche { actes: { id: string; acte_code: string; libelle: string; garantie: string; montant: string; part_compagnie: string; statut: string; motif: string | null; realise_par: string }[] }

const DELAI_CIBLE = 4;

export function PageAccords() {
  const l = useDonnees<Demande[]>('/sante/accords');
  const [choix, setChoix] = useState<Demande | null>(null);
  const { avis, Avis } = useAvis();
  const d = l.donnees ?? [];
  return (
    <Page fil={['Santé', 'Accords préalables']} titre="Accords préalables">
      <div className="grille quatre">
        <Indicateur libelle="En attente" valeur={d.length} />
        <Indicateur libelle="Délai cible" valeur={`${DELAI_CIBLE} h ouvrées`} />
        <Indicateur libelle="Hors délai" valeur={d.filter(x => x.heures > DELAI_CIBLE).length} couleur={d.some(x => x.heures > DELAI_CIBLE) ? 'rouge' : undefined} />
        <Indicateur libelle="Urgences à confirmer" valeur={d.filter(x => x.type === 'URGENCE').length} couleur="orange" />
      </div>
      <Carte titre="File" repere={1}>
        {l.erreur ? <MessageErreur erreur={l.erreur} /> : !l.donnees ? <Chargement /> : !d.length ? <div className="vide">Aucune demande en attente.</div> :
          <table className="tableau"><thead><tr><th>Prise en charge</th><th>Assuré</th><th>Structure</th><th>Objet</th><th className="nombre">Montant</th><th>Reçue</th><th>Statut</th></tr></thead>
            <tbody>{d.map(x => <tr key={x.id} className={choix?.id === x.id ? 'choisie' : undefined} onClick={() => setChoix(x)} style={{ cursor: 'pointer' }}>
              <td className="code">{x.pec}</td><td>{x.assure}</td><td>{x.prestataire}</td><td><b>{TYPES_ACCORD[x.type] ?? x.type}</b> : {x.motif}</td>
              <td className="nombre">{montant(x.montant_estime)}</td><td>{dateHeure(x.demande_le)}{x.heures > DELAI_CIBLE && <><br /><small className="rouge">{x.heures} h</small></>}</td>
              <td>{x.type === 'URGENCE' ? <StatutDe table={STATUTS_PEC} v={x.statut_pec} /> : <StatutDe table={STATUTS_ACCORD} v={x.statut} />}</td></tr>)}</tbody></table>}
      </Carte>
      {choix && <Decision key={choix.id} d={choix} apres={m => { setChoix(null); avis(m); void l.recharger(); }} />}
      <Avis />
    </Page>
  );
}

function Decision({ d, apres }: { d: Demande; apres: (m: string) => void }) {
  const f = useDonnees<Fiche>(`/sante/prises-en-charge/${d.pec_id}`);
  const [decision, setDecision] = useState<'ACCORDE' | 'REFUSE' | 'COMPLEMENT_DEMANDE'>('ACCORDE');
  const [motivation, setMotivation] = useState('');
  const a = useAction();
  const libelles: Record<string, [string, string]> = d.type === 'ACCIDENT' ? { ACCORDE: ['Accident confirmé', ''], REFUSE: ['Requalifié (pas un accident)', ''] }
    : d.type === 'URGENCE' ? { ACCORDE: ['Urgence confirmée', ''], REFUSE: ['Urgence non retenue', ''] } : { ACCORDE: ['Accordé', ''], REFUSE: ['Refusé', ''] };
  return (
    <div className="grille deux">
      <Carte titre={`Demande – ${d.pec}`} repere={2}>
        <dl className="ps-dl">
          <dt>Objet</dt><dd>{TYPES_ACCORD[d.type] ?? d.type} : {d.motif}</dd>
          <dt>Assuré</dt><dd>{d.assure} · carte <span className="code">{d.carte}</span></dd>
          <dt>Structure</dt><dd>{d.prestataire}{d.demande_par ? ` · ${d.demande_par}` : ''}</dd>
          {d.motif_urgence && <><dt>Urgence</dt><dd>{d.motif_urgence} · provisoire jusqu'au {dateHeure(d.provisoire_jusqu_au)}</dd></>}
          {d.circonstances_accident && <><dt>Circonstances</dt><dd>{d.circonstances_accident}</dd></>}
          {d.donnees?.precisions ? <><dt>Précisions</dt><dd>{String(d.donnees.precisions)}</dd></> : null}
          <dt>Pièces</dt><dd>{d.pieces?.length ? `${d.pieces.length} pièce(s)` : 'Aucune'}</dd>
        </dl>
        <CarnetMedecinConseil tiersId={d.tiers_id} motif={`Examen de la demande ${d.pec}`} />
        {f.donnees && !!f.donnees.actes.length && <table className="tableau" style={{ marginTop: 12 }}><thead><tr><th>Acte</th><th className="nombre">Montant</th><th className="nombre">Part Compagnie</th><th>Statut</th></tr></thead>
          <tbody>{f.donnees.actes.map(x => <tr key={x.id}><td><span className="code">{x.acte_code}</span> {x.libelle}<br /><small className="doux">{x.garantie} · {x.realise_par}</small></td>
            <td className="nombre">{montant(x.montant)}</td><td className="nombre">{montant(x.part_compagnie)}</td><td><StatutDe table={STATUTS_ACTE_PUBLIC} v={x.statut} /></td></tr>)}</tbody></table>}
      </Carte>
      <Carte titre="Décision" repere={3}>
        <div className="formulaire" style={{ ['--colonnes' as string]: 1 }}>
          <Champ libelle="Décision"><select value={decision} onChange={e => setDecision(e.target.value as typeof decision)}>
            <option value="ACCORDE">{libelles.ACCORDE![0]}</option><option value="REFUSE">{libelles.REFUSE![0]}</option>
            {!['URGENCE', 'ACCIDENT'].includes(d.type) && <option value="COMPLEMENT_DEMANDE">Demander un complément</option>}</select></Champ>
          <Champ libelle="Motivation"><textarea rows={3} value={motivation} onChange={e => setMotivation(e.target.value)} /></Champ>
        </div>
        {decision === 'REFUSE' && <Message type="attention">Refus : les compteurs réservés sont libérés et les actes concernés rejetés ; la décision est susceptible de réclamation.</Message>}
        <MessageErreur erreur={a.erreur} />
        <div className="boutons"><button className="bouton" disabled={motivation.trim().length < 3 || a.enCours}
          onClick={() => void a.executer(async () => { await api('POST', `/sante/accords/${d.id}/decision`, { decision, motivation }); apres('Décision enregistrée et tracée.'); })}>Enregistrer la décision</button></div>
      </Carte>
    </div>
  );
}

/** SAN-RG-052 : le médecin-conseil voit le carnet complet ; la consultation est journalisée et visible de l'assuré. */
function CarnetMedecinConseil({ tiersId, motif }: { tiersId: string; motif: string }) {
  const [entrees, setEntrees] = useState<Entree[] | null>(null);
  const a = useAction();
  return (<div style={{ marginTop: 12 }}>
    {!entrees ? <button className="lien" disabled={a.enCours} onClick={() => void a.executer(async () => setEntrees((await api<{ entrees: Entree[] }>('POST', `/sante/carnets/${tiersId}`, { motif })).entrees))}>Consulter le carnet de santé (accès journalisé)</button>
      : !entrees.length ? <div className="vide">Carnet vide.</div> : entrees.map(e => <DetailEntree key={e.id} e={e} />)}
    <MessageErreur erreur={a.erreur} />
  </div>);
}

