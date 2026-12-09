/** FI-13 États BCRG (§ 14.1 ; FIN-RG-004 ; ETA-RG-001, 002) : production sur période clôturée, versions, détail jusqu'aux écritures, correspondance. */
import { useState } from 'react';
import { api, date, dateHeure, montant, ouvrirFichier } from '../../noyau/api';
import { Carte, Champ, Chargement, Message, MessageErreur, Modale, Onglets, Page, Statut, useAvis } from '../../noyau/composants';
import { useAction, useDonnees } from '../../noyau/donnees';
import { useSession } from '../../noyau/session';

interface Colonne { cle: string; libelle: string; nombre?: boolean }
interface Tableau { titre: string; colonnes: Colonne[]; lignes: Record<string, string | number | null>[]; totaux: Record<string, string | number | null> | null }
interface Etat { id: string; code: string; titre: string; arrete: string; debut: string; exercice: string; statut: string; version: number; tableaux: Tableau[]; controles: string[]; detail: Record<string, unknown[]> }
interface Produit { id: string; etat: string; date_arrete: string; version: number; statut: string; document_id: string; cree_le: string; produit_par: string | null; controles: number }
interface Catalogue { catalogue: { code: string; titre: string; periodicite: string; actif: boolean }[]; produits: Produit[] }
type Onglet = 'etats' | 'correspondance';

export function PageEtatsBcrg() {
  const { peut } = useSession();
  const [onglet, setOnglet] = useState<Onglet>('etats');
  return (
    <Page fil={['Comptabilité', 'États BCRG']} titre="États réglementaires BCRG">
      <Onglets<Onglet> actif={onglet} choisir={setOnglet} onglets={[{ code: 'etats', libelle: 'États produits' }, { code: 'correspondance', libelle: 'Table de correspondance' }]} />
      {onglet === 'etats' ? <Etats peut={peut} /> : <Correspondance peut={peut('ETATS_REGLEMENTAIRES:PARAMETRER')} />}
    </Page>
  );
}

function Etats({ peut }: { peut: (d: string) => boolean }) {
  const d = useDonnees<Catalogue>('/etats-bcrg');
  const periodes = useDonnees<{ mois: string; statut: string }[]>('/periodes');
  const closes = (periodes.donnees ?? []).filter(p => p.statut === 'CLOTUREE').map(p => p.mois).sort().reverse();
  const finDe = (m: string) => { const [a, n] = m.split('-').map(Number) as [number, number]; return new Date(Date.UTC(a, n, 0)).toISOString().slice(0, 10); };
  const [etat, setEtat] = useState('BILAN');
  const [arrete, setArrete] = useState('');
  const [vue, setVue] = useState<string | null>(null);
  const a = useAction();
  const { avis, Avis } = useAvis();
  const choisi = arrete || (closes[0] ? finDe(closes[0]) : '');
  const produire = () => void a.executer(() => api<{ id: string; version: number; statut: string; controles: string[] }>('POST', '/etats-bcrg', { etat, arrete: choisi })).then(r => {
    if (!r) return;
    avis(`État produit : version ${r.version}, ${r.statut === 'DEFINITIF' ? 'définitif' : 'provisoire'}${r.controles.length ? ` – ${r.controles.length} contrôle(s) à examiner` : ''}.`);
    void d.recharger(); setVue(r.id);
  });
  const titre = (code: string) => d.donnees?.catalogue.find(c => c.code === code)?.titre ?? code;
  return <>
    <Carte titre="Produire un état" repere={1}>
      <p className="doux">Un état n'est produit qu'à la fin d'une période clôturée ; il est provisoire tant que l'exercice n'est pas clôturé, porte sa date d'arrêté et sa version, et son PDF est archivé (ETA-RG-001).</p>
      <div className="filtres">
        <select value={etat} onChange={e => setEtat(e.target.value)}>{(d.donnees?.catalogue ?? []).map(c => <option key={c.code} value={c.code} disabled={!c.actif}>{c.titre}{c.actif ? '' : ' (désactivé)'}</option>)}</select>
        <select value={choisi} onChange={e => setArrete(e.target.value)}>{!closes.length && <option value="">Aucune période clôturée</option>}{closes.map(m => <option key={m} value={finDe(m)}>Arrêté au {date(finDe(m))}</option>)}</select>
        {peut('ETATS_REGLEMENTAIRES:CREER') && <button className="bouton" disabled={!choisi || a.enCours} onClick={produire}>Produire</button>}
      </div>
      <MessageErreur erreur={a.erreur} />
    </Carte>
    <Carte titre="États produits" repere={2}>
      {d.chargement ? <Chargement /> : !d.donnees?.produits.length ? <div className="vide">Aucun état produit.</div> :
        <table className="tableau"><thead><tr><th>État</th><th>Arrêté</th><th>Version</th><th>Statut</th><th>Produit</th><th>Contrôles</th><th /></tr></thead>
          <tbody>{d.donnees.produits.map(p => <tr key={p.id}><td><button className="lien" onClick={() => setVue(p.id)}>{titre(p.etat)}</button></td><td>{date(p.date_arrete)}</td><td>{p.version}</td>
            <td>{p.statut === 'DEFINITIF' ? <Statut couleur="vert">Définitif</Statut> : <Statut couleur="orange">Provisoire</Statut>}</td><td>{dateHeure(p.cree_le)}{p.produit_par ? ` · ${p.produit_par}` : ''}</td>
            <td>{p.controles ? <Statut couleur="rouge">{p.controles}</Statut> : <Statut couleur="vert">OK</Statut>}</td>
            <td className="actions-ligne"><button className="lien" onClick={() => void ouvrirFichier('GET', `/documents/${p.document_id}/fichier`)}>PDF</button> · <button className="lien" onClick={() => void ouvrirFichier('GET', `/etats-bcrg/${p.id}?format=xlsx`, undefined, `${p.etat}-${p.date_arrete}-v${p.version}.xlsx`)}>Excel</button></td></tr>)}</tbody></table>}
    </Carte>
    {vue && <VueEtat id={vue} fermer={() => setVue(null)} />}
    <Avis />
  </>;
}

function VueEtat({ id, fermer }: { id: string; fermer: () => void }) {
  const e = useDonnees<Etat>(`/etats-bcrg/${id}`);
  const [rubrique, setRubrique] = useState<string | null>(null);
  const cellule = (c: Colonne, v: string | number | null | undefined) => v === null || v === undefined || v === '' ? '' : c.nombre ? montant(v) : String(v);
  return (
    <Modale titre={e.donnees ? `${e.donnees.titre} – arrêté au ${date(e.donnees.arrete)} (v${e.donnees.version})` : 'État'} fermer={fermer} large>
      {!e.donnees ? <Chargement /> : <>
        <p className="doux">Exercice {e.donnees.exercice} · {e.donnees.statut === 'DEFINITIF' ? 'définitif' : 'provisoire'} · montants en GNF{Object.keys(e.donnees.detail).length ? ' · cliquez une rubrique pour voir ses comptes' : ''}</p>
        {e.donnees.controles.map(x => <Message key={x} type="attention">{x}</Message>)}
        {e.donnees.tableaux.map(t => <div key={t.titre}><h3>{t.titre}</h3>
          <div className="defilement"><table className="tableau"><thead><tr>{t.colonnes.map(c => <th key={c.cle} className={c.nombre ? 'nombre' : undefined}>{c.libelle}</th>)}</tr></thead>
            <tbody>{t.lignes.map((l, i) => <tr key={i} className={l.code && e.donnees!.detail[String(l.code)] ? 'cliquable' : undefined} onClick={() => l.code && e.donnees!.detail[String(l.code)] && setRubrique(String(l.code))}>
              {t.colonnes.map(c => <td key={c.cle} className={c.nombre ? 'nombre' : undefined}>{cellule(c, l[c.cle])}</td>)}</tr>)}</tbody>
            {t.totaux && <tfoot><tr>{t.colonnes.map(c => <td key={c.cle} className={c.nombre ? 'nombre' : undefined}>{cellule(c, t.totaux![c.cle])}</td>)}</tr></tfoot>}</table></div></div>)}
      </>}
      {rubrique && e.donnees && <DetailRubrique etat={e.donnees} rubrique={rubrique} fermer={() => setRubrique(null)} />}
    </Modale>
  );
}

/** ETA-RG-002 : rubrique → comptes → écritures (grand livre jusqu'à l'arrêté). */
function DetailRubrique({ etat, rubrique, fermer }: { etat: Etat; rubrique: string; fermer: () => void }) {
  const d = useDonnees<{ comptes: { numero: string; libelle: string; montant: number }[]; du: string; au: string }>(`/etats-bcrg/${etat.id}/rubriques/${rubrique}`);
  const [compte, setCompte] = useState<string | null>(null);
  const gl = useDonnees<{ lignes: Record<string, string | number | null>[] }>(compte && d.donnees ? `/comptabilite/editions/grand-livre?compte=${compte}&du=${d.donnees.du}&au=${d.donnees.au}` : null);
  return (
    <Modale titre={`Rubrique ${rubrique}`} fermer={fermer} large>
      {!d.donnees ? <Chargement /> : <table className="tableau"><thead><tr><th>Compte</th><th>Libellé</th><th className="nombre">Montant</th></tr></thead>
        <tbody>{d.donnees.comptes.map(c => <tr key={c.numero} className={compte === c.numero ? 'choisie cliquable' : 'cliquable'} onClick={() => setCompte(c.numero)}><td className="code">{c.numero}</td><td>{c.libelle}</td><td className="nombre">{montant(c.montant)}</td></tr>)}</tbody></table>}
      {compte && <><h3>Écritures du compte {compte}</h3>{gl.chargement ? <Chargement /> : <div className="defilement"><table className="tableau"><thead><tr><th>Date</th><th>Pièce</th><th>Journal</th><th>Libellé</th><th className="nombre">Débit</th><th className="nombre">Crédit</th><th className="nombre">Solde</th></tr></thead>
        <tbody>{(gl.donnees?.lignes ?? []).map((l, i) => <tr key={i}><td>{l.date}</td><td className="code">{l.piece}</td><td>{l.journal}</td><td>{l.libelle}</td><td className="nombre">{montant(l.debit)}</td><td className="nombre">{montant(l.credit)}</td><td className="nombre">{montant(l.solde)}</td></tr>)}</tbody></table></div>}</>}
    </Modale>
  );
}

interface LigneCorrespondance { id: string; etat: string; section: string; code: string; rubrique: string; comptes: string; signe: string; mode: string }
const MODES: Record<string, string> = { NET: 'Solde net', DEBITEUR: 'Soldes débiteurs', CREDITEUR: 'Soldes créditeurs' };

function Correspondance({ peut }: { peut: boolean }) {
  const l = useDonnees<LigneCorrespondance[]>('/correspondance-etats');
  const [edition, setEdition] = useState<LigneCorrespondance | null>(null);
  const { avis, Avis } = useAvis();
  return (
    <Carte titre="Table de correspondance comptes ↔ états (FIN-RG-004)">
      <p className="doux">Chaque rubrique regroupe des préfixes de comptes ; le préfixe le plus long l'emporte. La ligne d'état saisie sur un compte du plan prime sur la table. Proposition initiale à ajuster sur les modèles fournis par la BCRG.</p>
      {l.chargement ? <Chargement /> : <table className="tableau"><thead><tr><th>État</th><th>Section</th><th>Réf.</th><th>Rubrique</th><th>Comptes</th><th>Signe</th><th>Mode</th><th /></tr></thead>
        <tbody>{(l.donnees ?? []).map(x => <tr key={x.id}><td>{x.etat === 'BILAN' ? 'Bilan' : 'Compte de résultat'}</td><td>{x.section.toLowerCase()}</td><td className="code">{x.code}</td><td>{x.rubrique}</td>
          <td className="code">{x.comptes}</td><td>{x.signe}</td><td>{MODES[x.mode]}</td><td>{peut && <button className="lien" onClick={() => setEdition(x)}>Modifier</button>}</td></tr>)}</tbody></table>}
      {edition && <ModifierLigne ligne={edition} fermer={() => setEdition(null)} fait={() => { setEdition(null); avis('Correspondance modifiée ; elle s\'applique aux prochains états produits.'); void l.recharger(); }} />}
      <Avis />
    </Carte>
  );
}

function ModifierLigne({ ligne, fermer, fait }: { ligne: LigneCorrespondance; fermer: () => void; fait: () => void }) {
  const [v, setV] = useState({ comptes: ligne.comptes, rubrique: ligne.rubrique });
  const a = useAction();
  return (
    <Modale titre={`Rubrique ${ligne.code}`} fermer={fermer}>
      <Champ libelle="Rubrique"><input value={v.rubrique} maxLength={60} onChange={e => setV({ ...v, rubrique: e.target.value })} /></Champ>
      <Champ libelle="Préfixes de comptes" aide="Séparés par des virgules, ex. 22,23,24"><input value={v.comptes} onChange={e => setV({ ...v, comptes: e.target.value })} /></Champ>
      <MessageErreur erreur={a.erreur} />
      <div className="boutons"><button className="bouton" disabled={a.enCours} onClick={() => void a.executer(() => api('PUT', `/correspondance-etats/${ligne.id}`, v)).then(r => { if (r !== undefined) fait(); })}>Enregistrer</button></div>
    </Modale>
  );
}
