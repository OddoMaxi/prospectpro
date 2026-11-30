/** Carnet de santé (§ 9.10 ; SAN-RG-050 à 056) : lecture journalisée selon la vue du professionnel, écriture, résultats. */
import { useState } from 'react';
import { api, dateHeure } from '../noyau/api';
import { Carte, Champ, Message, MessageErreur, Statut } from '../noyau/composants';
import { useAction, useDonnees } from '../noyau/donnees';

export interface Entree { id: string; date: string; type: string; libelle: string; auteur: string; structure: string | null; sensible: boolean; categorie: string | null; masque: boolean; contenu: Record<string, unknown> }
const VUES: Record<string, string> = { COMPLETE: 'carnet complet', PHARMACIEN: 'vue du pharmacien : ordonnances, allergies, traitements', EXECUTANT: 'vue de l\'exécutant : bons d\'examens, vos résultats, allergies', MEDECIN_CONSEIL: 'médecin-conseil' };

/** Détail lisible d'une entrée (contenu déchiffré par le serveur). */
export function DetailEntree({ e }: { e: Entree }) {
  const c = e.contenu as { texte?: string; code?: string; libelle?: string; examen?: string; numero?: string; lignes?: { medicament: string; posologie: string; quantite: number }[]; examens?: string[] };
  return (<div className="carnet-entree">
    <div><b>{e.libelle}</b>{c.code ? <> · <span className="code">{c.code}</span> {c.libelle}</> : null}{c.numero ? <> · <span className="code">{c.numero}</span></> : null}
      {e.sensible && <> <Statut couleur="violet">{e.masque ? 'Sensible, masquée' : 'Sensible'}</Statut></>}</div>
    {c.examen && <div>{c.examen}</div>}
    {c.lignes && <ul className="liste-simple">{c.lignes.map((l, i) => <li key={i}>{l.medicament} – {l.posologie} ({l.quantite})</li>)}</ul>}
    {c.examens && <div>{c.examens.join(', ')}</div>}
    {c.texte && !c.examens && <div>{c.texte}</div>}
    <small className="doux">{dateHeure(e.date)} · {e.auteur}{e.structure ? `, ${e.structure}` : ''}</small>
  </div>);
}

export function CarnetPec({ pecId, praticien, executant, bons }: { pecId: string; praticien: boolean; executant: boolean; bons: { id: string; numero: string }[] }) {
  const [carnet, setCarnet] = useState<{ vue: string; urgence: boolean; entrees: Entree[] } | null>(null);
  const [urgence, setUrgence] = useState<string | null>(null);
  const a = useAction();
  const ouvrir = (motif?: string) => a.executer(async () => setCarnet(await api('POST', `/portail/prises-en-charge/${pecId}/carnet`, motif === undefined ? {} : { urgence: motif })));
  return (
    <Carte titre="Carnet de santé" actions={carnet ? <button className="lien" onClick={() => void ouvrir()}>Actualiser</button> : undefined}>
      {!carnet ? <>
        <p>Le carnet regroupe l'historique de l'assuré dans toutes les structures. Chaque ouverture est enregistrée et visible de l'assuré.</p>
        <div className="boutons"><button className="bouton" disabled={a.enCours} onClick={() => void ouvrir()}>Ouvrir le carnet</button>
          {urgence === null ? <button className="lien" onClick={() => setUrgence('')}>Accès d'urgence…</button> : <>
            <input placeholder="Motif de l'accès d'urgence" value={urgence} onChange={e => setUrgence(e.target.value)} style={{ minWidth: 280 }} />
            <button className="bouton secondaire" disabled={urgence.trim().length < 3 || a.enCours} onClick={() => void ouvrir(urgence)}>Ouvrir en urgence</button></>}</div>
        <small className="doux">L'accès d'urgence lève le masquage des éléments sensibles ; le médecin-conseil est alerté et l'assuré notifié.</small>
      </> : <>
        <Message type={carnet.urgence ? 'attention' : 'info'}>{carnet.urgence ? 'Accès d\'urgence' : 'Accès'} enregistré · {VUES[carnet.vue] ?? carnet.vue}</Message>
        {!carnet.entrees.length ? <div className="vide">Aucun élément visible dans votre vue.</div> : carnet.entrees.map(e => <DetailEntree key={e.id} e={e} />)}
        {praticien && <Ecrire pecId={pecId} apres={() => void ouvrir()} />}
        {executant && <Resultat pecId={pecId} bons={bons} apres={() => void ouvrir()} />}
        {!praticien && !executant && <Allergie pecId={pecId} apres={() => void ouvrir()} />}
      </>}
      <MessageErreur erreur={a.erreur} />
    </Carte>
  );
}

function Ecrire({ pecId, apres }: { pecId: string; apres: () => void }) {
  const [d, setD] = useState({ type: 'CONSULTATION', texte: '', code: '', categorie: '' });
  const diag = useDonnees<{ code: string; libelle: string; categorie_sensible: boolean }[]>(d.type === 'DIAGNOSTIC' ? '/portail/diagnostics' : null);
  const a = useAction();
  return (<div className="ps-saisie">
    <div className="formulaire" style={{ ['--colonnes' as string]: 3 }}>
      <Champ libelle="Élément"><select value={d.type} onChange={e => setD({ ...d, type: e.target.value })}>
        <option value="CONSULTATION">Notes de consultation</option><option value="DIAGNOSTIC">Diagnostic (CIM-10)</option><option value="ANTECEDENT">Antécédent</option>
        <option value="ALLERGIE">Allergie</option><option value="TRAITEMENT">Traitement en cours</option><option value="NOTE">Note</option></select></Champ>
      {d.type === 'DIAGNOSTIC' && <Champ libelle="Code CIM-10"><select value={d.code} onChange={e => setD({ ...d, code: e.target.value })}><option value="">Choisir…</option>
        {diag.donnees?.map(x => <option key={x.code} value={x.code}>{x.code} – {x.libelle}{x.categorie_sensible ? ' (sensible)' : ''}</option>)}</select></Champ>}
      <Champ libelle="Catégorie sensible" aide="Masquable par l'assuré (SAN-RG-056)"><select value={d.categorie} onChange={e => setD({ ...d, categorie: e.target.value })}>
        <option value="">Aucune</option><option value="VIH">VIH</option><option value="SANTE_MENTALE">Santé mentale</option><option value="SANTE_REPRODUCTIVE">Santé reproductive</option></select></Champ>
      <Champ libelle="Texte" large><textarea rows={2} value={d.texte} onChange={e => setD({ ...d, texte: e.target.value })} /></Champ>
    </div>
    <MessageErreur erreur={a.erreur} />
    <div className="boutons"><button className="bouton secondaire" disabled={a.enCours || (d.type === 'DIAGNOSTIC' ? !d.code : d.texte.trim().length < 2)} onClick={() => void a.executer(async () => {
      await api('POST', `/portail/prises-en-charge/${pecId}/carnet/entrees`, { type: d.type, texte: d.texte, code: d.code || undefined, categorie: d.categorie || undefined });
      setD({ ...d, texte: '', code: '' }); apres();
    })}>Inscrire au carnet</button></div>
  </div>);
}

function Resultat({ pecId, bons, apres }: { pecId: string; bons: { id: string; numero: string }[]; apres: () => void }) {
  const [d, setD] = useState({ bonId: '', examen: '', texte: '' });
  const a = useAction();
  return (<div className="ps-saisie">
    <div className="formulaire" style={{ ['--colonnes' as string]: 3 }}>
      <Champ libelle="Bon d'examen"><select value={d.bonId} onChange={e => setD({ ...d, bonId: e.target.value })}><option value="">Sans bon</option>{bons.map(b => <option key={b.id} value={b.id}>{b.numero}</option>)}</select></Champ>
      <Champ libelle="Examen"><input value={d.examen} onChange={e => setD({ ...d, examen: e.target.value })} /></Champ>
      <Champ libelle="Résultat et compte rendu" large><textarea rows={3} value={d.texte} onChange={e => setD({ ...d, texte: e.target.value })} /></Champ>
    </div>
    <MessageErreur erreur={a.erreur} />
    <div className="boutons"><button className="bouton secondaire" disabled={a.enCours || d.examen.trim().length < 2 || d.texte.trim().length < 2} onClick={() => void a.executer(async () => {
      await api('POST', `/portail/prises-en-charge/${pecId}/resultats`, { ...d, bonId: d.bonId || undefined }); setD({ bonId: '', examen: '', texte: '' }); apres();
    })}>Déposer le résultat</button><small className="doux">Le prescripteur et l'assuré sont notifiés.</small></div>
  </div>);
}

function Allergie({ pecId, apres }: { pecId: string; apres: () => void }) {
  const [texte, setTexte] = useState('');
  const a = useAction();
  return (<div className="boutons">
    <input placeholder="Signaler une allergie" value={texte} onChange={e => setTexte(e.target.value)} style={{ minWidth: 280 }} />
    <button className="bouton secondaire" disabled={texte.trim().length < 2 || a.enCours} onClick={() => void a.executer(async () => {
      await api('POST', `/portail/prises-en-charge/${pecId}/carnet/entrees`, { type: 'ALLERGIE', texte }); setTexte(''); apres();
    })}>Signaler</button><MessageErreur erreur={a.erreur} />
  </div>);
}
