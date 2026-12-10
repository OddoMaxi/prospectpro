/**
 * FI-12 Journaux, grand livre et balance (FIN-RG-030 à 032, 120) ; FI-05 interrogation des pièces et contre-passation ;
 * FI-02 schémas comptables (FIN-RG-020, 021).
 */
import { useState } from 'react';
import { api, aujourdhui, date, dateHeure, montant, ouvrirFichier } from '../../noyau/api';
import { Carte, Champ, Chargement, Message, MessageErreur, Modale, Onglets, Page, Statut, useAvis } from '../../noyau/composants';
import { useAction, useDonnees } from '../../noyau/donnees';
import { useSession } from '../../noyau/session';

const debutAnnee = () => `${aujourdhui().slice(0, 4)}-01-01`;
const TYPES_JOURNAL: Record<string, string> = {
  EMISSIONS: 'Émissions de primes', ENCAISSEMENTS: 'Encaissements', PRESTATIONS_SINISTRES: 'Prestations et sinistres', ACHATS: 'Achats', TRESORERIE_BANQUE: 'Trésorerie (banque)',
  TRESORERIE_CAISSE: 'Trésorerie (caisse)', INVENTAIRE: 'Inventaire', OPERATIONS_DIVERSES: 'Opérations diverses', A_NOUVEAUX: 'À-nouveaux',
};
const csv = (nom: string, entetes: string[], lignes: (string | number | null)[][]) => {
  const texte = [entetes, ...lignes].map(l => l.map(v => `"${String(v ?? '').replace(/"/g, '""')}"`).join(';')).join('\r\n');
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob(['﻿' + texte], { type: 'text/csv;charset=utf-8' })); a.download = nom; a.click();
};

// ---------------------------------------------------------------- FI-12

interface Journal { code: string; libelle: string; type: string; mode: string; ferme: boolean; compte_tresorerie: string | null; pieces: number; systeme: boolean }

export function PageEditions() {
  const { peut } = useSession();
  const journaux = useDonnees<Journal[]>('/comptabilite/journaux');
  const [nouveau, setNouveau] = useState(false);
  const action = useAction();
  const { avis, Avis } = useAvis();
  const fermer = (j: Journal) => void action.executer(() => api('POST', `/journaux/${j.code}/fermeture`)).then(x => { if (x !== undefined) { avis(`Journal ${j.code} fermé pour l'avenir.`); void journaux.recharger(); } });
  const supprimer = (j: Journal) => void action.executer(() => api('DELETE', `/journaux/${j.code}`)).then(x => { if (x !== undefined) { avis(`Journal ${j.code} supprimé.`); void journaux.recharger(); } });

  return (
    <Page fil={['Comptabilité', 'Journaux et éditions']} titre="Journaux et éditions">
      <Carte titre="Journaux" repere={1} actions={peut('JOURNAUX_TIERS:PARAMETRER') && <button className="bouton" onClick={() => setNouveau(true)}>+ Créer un journal</button>}>
        <MessageErreur erreur={action.erreur} />
        {journaux.chargement ? <Chargement /> :
          <table className="tableau"><thead><tr><th>Code</th><th>Journal</th><th>Type</th><th>Mode</th><th className="nombre">Pièces</th><th>État</th><th /></tr></thead>
            <tbody>{journaux.donnees?.map(j => <tr key={j.code}><td className="code">{j.code}</td><td>{j.libelle}{j.compte_tresorerie && <span className="doux"> · {j.compte_tresorerie}</span>}</td>
              <td>{TYPES_JOURNAL[j.type] ?? j.type}</td><td>{j.mode === 'MANUEL' ? 'Manuel, double validation' : 'Automatique'}</td><td className="nombre">{montant(j.pieces)}</td>
              <td>{j.ferme ? <Statut couleur="gris">Fermé</Statut> : <Statut couleur="vert">Ouvert</Statut>}</td>
              <td>{j.systeme ? <span className="doux">système</span> : peut('JOURNAUX_TIERS:PARAMETRER') && !j.ferme && (j.pieces ? <button className="lien" onClick={() => fermer(j)}>Fermer</button> : <button className="lien" onClick={() => supprimer(j)}>Supprimer</button>)}</td></tr>)}</tbody></table>}
      </Carte>
      <Editions />
      <Message>Un journal automatique ne reçoit que des écritures générées ; un journal manuel, que des saisies validées. Toute édition porte « provisoire » tant que la période n'est pas clôturée <span className="repere">3</span>.</Message>
      {nouveau && <NouveauJournal fermer={() => setNouveau(false)} apres={m => { setNouveau(false); avis(m); void journaux.recharger(); }} />}
      <Avis />
    </Page>
  );
}

// ---------------------------------------------------------------- éditions (§ 11.20, FIN-RG-120, 132, 133)

interface Colonne { cle: string; libelle: string; nombre?: boolean }
interface EditionCalculee { code: string; titre: string; sousTitre: string; provisoire: boolean; colonnes: Colonne[]; lignes: Record<string, string | number | null>[]; totaux: Record<string, string | number | null> | null }
const FILTRES: Record<string, ('journal' | 'compte' | 'collectif' | 'auxiliaire' | 'lettrees' | 'comparatif' | 'plan' | 'section')[]> = {
  brouillard: ['journal'], journal: ['journal'], centralisateur: [], 'grand-livre': ['compte', 'lettrees'], 'grand-livre-tiers': ['collectif', 'auxiliaire', 'lettrees'],
  balance: ['comparatif'], 'balance-tiers': ['collectif'], 'balance-agee': ['collectif'], echeancier: [], extrait: ['auxiliaire'], comptes: [], tiers: [],
  'balance-analytique': ['plan'], 'grand-livre-analytique': ['plan', 'section'],
};
const PLANS = [['PRODUIT', 'Produit'], ['BRANCHE', 'Branche BCRG'], ['BUREAU', 'Bureau direct'], ['SERVICE', 'Département et service'], ['PRESTATAIRE', 'Prestataire']];

function Editions() {
  const { peut } = useSession();
  const liste = useDonnees<{ code: string; titre: string }[]>('/comptabilite/editions');
  const [code, setCode] = useState('balance');
  const [f, setF] = useState({ du: debutAnnee(), au: aujourdhui(), journal: '', compte: '', collectif: '', auxiliaire: '', lettrees: true, comparatif: false, plan: 'PRODUIT', section: '' });
  const [importer, setImporter] = useState(false);
  const champs = FILTRES[code] ?? [];
  const requis = code === 'extrait' && !f.auxiliaire;
  const params = new URLSearchParams({ du: f.du, au: f.au });
  if (champs.includes('journal') && f.journal) params.set('journal', f.journal);
  if (champs.includes('compte') && f.compte) params.set('compte', f.compte);
  if (champs.includes('collectif') && f.collectif) params.set('collectif', f.collectif);
  if (champs.includes('auxiliaire') && f.auxiliaire) params.set('auxiliaire', f.auxiliaire);
  if (champs.includes('lettrees') && !f.lettrees) params.set('lettrees', 'non');
  if (champs.includes('comparatif') && f.comparatif) params.set('comparatif', 'oui');
  if (champs.includes('plan')) params.set('plan', f.plan);
  if (champs.includes('section') && f.section) params.set('section', f.section);
  const chemin = `/comptabilite/editions/${code}?${params}`;
  const e = useDonnees<EditionCalculee>(requis ? null : chemin);
  const exporter = (format: 'pdf' | 'xlsx') => void ouvrirFichier('GET', `${chemin}&format=${format}`, undefined, `${code}-${f.au}.${format}`);
  const cellule = (c: Colonne, v: string | number | null | undefined) => v === null || v === undefined || v === '' ? '' : c.nombre ? montant(v) : String(v);
  const exercice = f.au.slice(0, 4);
  return (
    <Carte titre="Éditions" repere={2} actions={<>
      <button className="bouton secondaire petit" onClick={() => void ouvrirFichier('GET', `/comptabilite/exercices/${exercice}/fichier-ecritures`, undefined, `ecritures-${exercice}.txt`)}>Fichier des écritures {exercice}</button>
      {peut('ECRITURE_MANUELLE:CREER') && <button className="bouton secondaire petit" onClick={() => setImporter(true)}>Importer des écritures</button>}</>}>
      <div className="filtres">
        <select value={code} onChange={x => setCode(x.target.value)}>{(liste.donnees ?? []).map(x => <option key={x.code} value={x.code}>{x.titre}</option>)}</select>
        <label>Du <input type="date" value={f.du} onChange={x => setF({ ...f, du: x.target.value })} /></label><label>au <input type="date" value={f.au} onChange={x => setF({ ...f, au: x.target.value })} /></label>
        {champs.includes('journal') && <input value={f.journal} onChange={x => setF({ ...f, journal: x.target.value.toUpperCase() })} placeholder="Journal (tous)" size={8} />}
        {champs.includes('compte') && <input value={f.compte} onChange={x => setF({ ...f, compte: x.target.value })} placeholder="Compte (tous)" size={10} />}
        {champs.includes('collectif') && <input value={f.collectif} onChange={x => setF({ ...f, collectif: x.target.value })} placeholder="Collectif (tous)" size={10} />}
        {champs.includes('auxiliaire') && <input value={f.auxiliaire} onChange={x => setF({ ...f, auxiliaire: x.target.value })} placeholder={code === 'extrait' ? 'Compte auxiliaire' : 'Auxiliaire (tous)'} size={12} />}
        {champs.includes('lettrees') && <label><input type="checkbox" checked={f.lettrees} onChange={x => setF({ ...f, lettrees: x.target.checked })} /> écritures lettrées</label>}
        {champs.includes('comparatif') && <label><input type="checkbox" checked={f.comparatif} onChange={x => setF({ ...f, comparatif: x.target.checked })} /> comparatif N-1</label>}
        {champs.includes('plan') && <select value={f.plan} onChange={x => setF({ ...f, plan: x.target.value })}>{PLANS.map(([c, l]) => <option key={c} value={c}>{l}</option>)}</select>}
        {champs.includes('section') && <input value={f.section} onChange={x => setF({ ...f, section: x.target.value.toUpperCase() })} placeholder="Section (toutes)" size={10} />}
        {e.donnees?.provisoire && <Statut couleur="orange">Provisoire</Statut>}
        {e.donnees && <><button className="bouton secondaire petit" onClick={() => exporter('pdf')}>PDF</button><button className="bouton secondaire petit" onClick={() => exporter('xlsx')}>Excel</button></>}
      </div>
      {requis ? <div className="vide">Saisissez le compte auxiliaire du tiers.</div> : e.chargement ? <Chargement /> : e.erreur ? <MessageErreur erreur={e.erreur} /> : e.donnees && <>
        <p className="doux">{e.donnees.sousTitre}</p>
        {e.donnees.lignes.length === 0 ? <div className="vide">Aucune ligne.</div> :
          <div className="defilement"><table className="tableau"><thead><tr>{e.donnees.colonnes.map(c => <th key={c.cle} className={c.nombre ? 'nombre' : undefined}>{c.libelle}</th>)}</tr></thead>
            <tbody>{e.donnees.lignes.slice(0, 1000).map((l, i) => <tr key={i} className={String(l.libelle ?? '').startsWith('Total') ? 'total' : undefined}>
              {e.donnees!.colonnes.map(c => <td key={c.cle} className={c.nombre ? 'nombre' : undefined}>{cellule(c, l[c.cle])}</td>)}</tr>)}</tbody>
            {e.donnees.totaux && <tfoot><tr>{e.donnees.colonnes.map((c, i) => <td key={c.cle} className={c.nombre ? 'nombre' : undefined}>{cellule(c, e.donnees!.totaux![c.cle] ?? (i === 0 ? e.donnees!.totaux!.libelle : null))}</td>)}</tr></tfoot>}
          </table></div>}
        {e.donnees.lignes.length > 1000 && <Message>Affichage limité aux 1 000 premières lignes : l'export PDF ou Excel contient l'édition complète.</Message>}
      </>}
      {importer && <ImportEcritures fermer={() => setImporter(false)} />}
    </Carte>
  );
}

function ImportEcritures({ fermer }: { fermer: () => void }) {
  const [texte, setTexte] = useState('');
  const [r, setR] = useState<{ importees: number; anomalies: { ligne: number; piece: string; message: string }[] } | null>(null);
  const a = useAction();
  return (
    <Modale titre="Importer des écritures" fermer={fermer}>
      <p className="doux">Fichier texte séparé par « ; » avec une ligne d'en-tête : journal ; date (AAAA-MM-JJ) ; référence ; libellé ; compte ; auxiliaire ; libellé de ligne ; débit ; crédit ; échéance.
        Une pièce = journal + date + référence. À la moindre anomalie, rien n'est importé ; sinon les pièces passent au brouillard et suivent la validation habituelle.</p>
      <Champ libelle="Fichier"><input type="file" accept=".csv,.txt" onChange={x => { const fi = x.target.files?.[0]; if (fi) void fi.text().then(setTexte); }} /></Champ>
      <MessageErreur erreur={a.erreur} />
      {r && (r.anomalies.length ? <Message type="erreur" titre="Import refusé : anomalies"><ul>{r.anomalies.map((x, i) => <li key={i}>Ligne {x.ligne} ({x.piece.replace(/\|/g, ' · ')}) : {x.message}</li>)}</ul></Message>
        : <Message type="succes">{r.importees} pièce(s) importée(s) au brouillard, en attente de validation.</Message>)}
      <div className="boutons"><button className="bouton" disabled={!texte || a.enCours} onClick={() => void a.executer(() => api<typeof r>('POST', '/comptabilite/import-ecritures', { texte })).then(x => { if (x) setR(x); })}>Contrôler et importer</button></div>
    </Modale>
  );
}

function NouveauJournal({ fermer, apres }: { fermer: () => void; apres: (m: string) => void }) {
  const [d, setD] = useState({ code: '', libelle: '', type: 'OPERATIONS_DIVERSES', mode: 'MANUEL', compteTresorerie: '' });
  const action = useAction();
  return (
    <Modale titre="Créer un journal" fermer={fermer}>
      <div className="formulaire">
        <Champ libelle="Code" aide="2 à 6 lettres ou chiffres"><input value={d.code} onChange={e => setD({ ...d, code: e.target.value.toUpperCase() })} /></Champ>
        <Champ libelle="Libellé"><input value={d.libelle} onChange={e => setD({ ...d, libelle: e.target.value })} /></Champ>
        <Champ libelle="Type"><select value={d.type} onChange={e => setD({ ...d, type: e.target.value })}>{Object.entries(TYPES_JOURNAL).map(([c, l]) => <option key={c} value={c}>{l}</option>)}</select></Champ>
        <Champ libelle="Mode"><select value={d.mode} onChange={e => setD({ ...d, mode: e.target.value })}><option value="MANUEL">Manuel (fiches d'imputation)</option><option value="AUTOMATIQUE">Automatique (schémas)</option></select></Champ>
        {d.type.startsWith('TRESORERIE') && <Champ libelle="Compte de trésorerie"><input value={d.compteTresorerie} onChange={e => setD({ ...d, compteTresorerie: e.target.value })} /></Champ>}
      </div>
      <MessageErreur erreur={action.erreur} />
      <div className="boutons"><button className="bouton" disabled={!d.code || !d.libelle || action.enCours}
        onClick={() => void action.executer(() => api('POST', '/journaux', { ...d, compteTresorerie: d.compteTresorerie || undefined })).then(x => x && apres(`Journal ${d.code} créé.`))}>Créer</button></div>
    </Modale>
  );
}

// ---------------------------------------------------------------- FI-05

interface Piece { id: string; numero_piece: string; journal: string; date_comptable: string; date_origine: string | null; libelle: string; reference: string; origine: string; statut: string; montant: number; scellee: boolean }
interface DetailPiece extends Piece {
  scelle_le: string | null; extourne_de_id: string | null;
  lignes: { id: string; compte: string; compte_libelle: string; auxiliaire: string | null; libelle: string; debit: number; credit: number; echeance: string | null; lettrage: string | null }[];
}

export function PageInterrogation() {
  const journaux = useDonnees<Journal[]>('/comptabilite/journaux');
  const [f, setF] = useState({ journal: '', du: debutAnnee(), au: aujourdhui(), reference: '' });
  const [appliques, setAppliques] = useState(f);
  const pieces = useDonnees<Piece[]>(`/comptabilite/pieces?${new URLSearchParams(Object.entries(appliques).filter(([, v]) => v))}`);
  const [choisie, setChoisie] = useState<string | null>(null);
  const { avis, Avis } = useAvis();
  return (
    <Page fil={['Comptabilité', 'Interrogation']} titre="Interrogation des pièces">
      <form className="filtres" onSubmit={e => { e.preventDefault(); setAppliques(f); }}>
        <select value={f.journal} onChange={e => setF({ ...f, journal: e.target.value })}><option value="">Tous les journaux</option>{journaux.donnees?.map(j => <option key={j.code} value={j.code}>{j.code} – {j.libelle}</option>)}</select>
        <label>Du <input type="date" value={f.du} onChange={e => setF({ ...f, du: e.target.value })} /></label><label>au <input type="date" value={f.au} onChange={e => setF({ ...f, au: e.target.value })} /></label>
        <input value={f.reference} onChange={e => setF({ ...f, reference: e.target.value })} placeholder="Référence ou libellé" />
        <button className="bouton secondaire">Rechercher</button>
      </form>
      <Carte titre={`Pièces (${pieces.donnees?.length ?? 0})`}>
        {pieces.chargement ? <Chargement /> : !pieces.donnees?.length ? <div className="vide">Aucune pièce.</div> :
          <table className="tableau"><thead><tr><th>Pièce</th><th>Journal</th><th>Date</th><th>Libellé</th><th>Référence</th><th>Origine</th><th className="nombre">Montant</th><th>État</th></tr></thead>
            <tbody>{pieces.donnees.map(p => <tr key={p.id} className="cliquable" onClick={() => setChoisie(p.id)}><td className="code">{p.numero_piece}</td><td>{p.journal}</td>
              <td>{date(p.date_comptable)}{p.date_origine && <span className="doux"> (origine {date(p.date_origine)})</span>}</td><td>{p.libelle}</td><td>{p.reference}</td><td>{p.origine.toLowerCase()}</td>
              <td className="nombre">{montant(p.montant)}</td><td>{p.statut === 'BROUILLARD' ? <Statut couleur="orange">Brouillard</Statut> : p.scellee ? <Statut couleur="vert">Scellée</Statut> : <Statut couleur="bleu">Validée</Statut>}</td></tr>)}</tbody></table>}
      </Carte>
      {choisie && <FichePiece id={choisie} fermer={() => setChoisie(null)} apres={m => { setChoisie(null); avis(m); }} />}
      <Avis />
    </Page>
  );
}

function FichePiece({ id, fermer, apres }: { id: string; fermer: () => void; apres: (m: string) => void }) {
  const { peut } = useSession();
  const p = useDonnees<DetailPiece>(`/comptabilite/pieces/${id}`);
  const [motif, setMotif] = useState('');
  const action = useAction();
  if (!p.donnees) return <Modale titre="Pièce" fermer={fermer}><Chargement /></Modale>;
  const d = p.donnees;
  return (
    <Modale titre={`Pièce ${d.numero_piece}`} large fermer={fermer}>
      <dl className="details"><dt>Journal</dt><dd>{d.journal}</dd><dt>Date comptable</dt><dd>{date(d.date_comptable)}</dd><dt>Libellé</dt><dd>{d.libelle}</dd><dt>Référence</dt><dd>{d.reference}</dd>
        <dt>Scellement</dt><dd>{d.scelle_le ? dateHeure(d.scelle_le) : 'en attente du prochain lot'}</dd></dl>
      <table className="tableau"><thead><tr><th>Compte</th><th>Auxiliaire</th><th>Libellé</th><th className="nombre">Débit</th><th className="nombre">Crédit</th><th>Échéance</th><th>Lettrage</th></tr></thead>
        <tbody>{d.lignes.map(l => <tr key={l.id}><td className="code" title={l.compte_libelle}>{l.compte}</td><td className="code">{l.auxiliaire ?? ''}</td><td>{l.libelle}</td>
          <td className="nombre">{Number(l.debit) ? montant(l.debit) : ''}</td><td className="nombre">{Number(l.credit) ? montant(l.credit) : ''}</td><td>{date(l.echeance)}</td><td className="code">{l.lettrage ?? ''}</td></tr>)}</tbody></table>
      {d.statut === 'VALIDEE' && peut('JOURNAUX_TIERS:CREER') && <>
        <h3>Contre-passation</h3>
        <Message>Une écriture validée n'est jamais modifiée : elle se corrige par contre-passation, validée par la DAF.</Message>
        <div className="filtres"><input style={{ minWidth: 320 }} value={motif} onChange={e => setMotif(e.target.value)} placeholder="Motif" />
          <button className="bouton secondaire" disabled={!motif.trim() || action.enCours} onClick={() => void action.executer(() => api('POST', `/comptabilite/pieces/${id}/extourne`, { motif })).then(x => x && apres('Contre-passation soumise à la DAF.'))}>Proposer la contre-passation</button></div>
        <MessageErreur erreur={action.erreur} />
      </>}
    </Modale>
  );
}

// ---------------------------------------------------------------- FI-02

interface Schema { id: string; code_evt: string; type_evenement: string; journal: string; libelle_modele: string; date_effet: string; actif: boolean; lignes: { rang: number; compte: string | null; compte_libelle: string | null; regle: string | null; sens: string; formule: string }[] }

export function PageSchemas() {
  const s = useDonnees<{ schemas: Schema[]; regles: Record<string, string> }>('/comptabilite/schemas');
  return (
    <Page fil={['Comptabilité', 'Schémas comptables']} titre="Schémas comptables">
      <Message>Chaque événement métier génère ses écritures dans la même transaction, selon le schéma en vigueur à sa date. Un événement sans schéma actif est bloqué. Toute modification est proposée par le chef comptable et validée par la DAF ; elle prend effet à une date, sans effet rétroactif.</Message>
      {s.chargement ? <Chargement /> : s.donnees?.schemas.map(x => <Carte key={x.id} titre={<><span className="code">{x.code_evt}</span> · {x.type_evenement.toLowerCase().replace(/_/g, ' ')} · journal {x.journal}</>}
        actions={<span className="doux">en vigueur depuis le {date(x.date_effet)}</span>}>
        <p className="doux">{x.libelle_modele}</p>
        <table className="tableau"><thead><tr><th>Sens</th><th>Compte</th><th>Montant</th></tr></thead>
          <tbody>{x.lignes.map(l => <tr key={l.rang}><td>{l.sens === 'D' ? 'Débit' : 'Crédit'}</td>
            <td>{l.compte ? <><span className="code">{l.compte}</span> {l.compte_libelle}</> : <span title={s.donnees!.regles[l.regle!]}>{s.donnees!.regles[l.regle!] ?? l.regle}</span>}</td>
            <td className="code">{l.formule === '*' ? 'une ligne par élément' : l.formule}</td></tr>)}</tbody></table>
      </Carte>)}
    </Page>
  );
}
