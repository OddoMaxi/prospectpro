/**
 * Contrats collectifs (CDC § 8.6 ; PROD-RG-030, 031, 080) : conditions particulières, liste des adhérents (saisie,
 * import du fichier modèle), appel de prime, virements reçus et émission au paiement intégral.
 */
import { useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router-dom';
import { api, date, montant, ouvrirFichier } from '../../noyau/api';
import { Carte, Champ, ChoixTiers, Chargement, Indicateur, Message, MessageErreur, Modale, Page, Statut, useAvis } from '../../noyau/composants';
import { useAction, useDonnees } from '../../noyau/donnees';
import { useSession } from '../../noyau/session';

const STATUTS_APPEL: Record<string, [string, string]> = { EMIS: ['Émis', 'orange'], PARTIELLEMENT_PAYE: ['Partiellement payé', 'orange'], PAYE: ['Payé', 'vert'], ANNULE: ['Annulé', 'gris'], A_TERME_LEGAL: ['À terme légal', 'bleu'], EN_MISE_EN_DEMEURE: ['Mise en demeure', 'rouge'] };
const S = ({ t, v }: { t: Record<string, [string, string]>; v: string | null }) => v ? <Statut couleur={t[v]?.[1]}>{t[v]?.[0] ?? v}</Statut> : <>—</>;

export function PageCollectifs() {
  const l = useDonnees<{ id: string; numero: string; statut: string; souscripteur: string; produit: string; date_effet_proposee: string; adherents: number; dernier_appel: string | null }[]>('/collectifs');
  const [nouveau, setNouveau] = useState(false);
  const { peut } = useSession();
  return (
    <Page fil={['Production', 'Contrats collectifs']} titre="Contrats collectifs" actions={peut('CONTRAT_COLLECTIF:CREER') && <button className="bouton" onClick={() => setNouveau(true)}>+ Contrat collectif</button>}>
      <Carte>
        {l.erreur ? <MessageErreur erreur={l.erreur} /> : !l.donnees ? <Chargement /> : !l.donnees.length ? <div className="vide">Aucun contrat collectif.</div> :
          <table className="tableau"><thead><tr><th>Numéro</th><th>Souscripteur</th><th>Produit</th><th>Effet</th><th>Adhérents</th><th>Dernier appel</th><th>Statut</th></tr></thead>
            <tbody>{l.donnees.map(c => <tr key={c.id}><td><Link className="code" to={`/production/collectifs/${c.id}`}>{c.numero}</Link></td><td>{c.souscripteur}</td><td>{c.produit}</td><td>{date(c.date_effet_proposee)}</td>
              <td>{c.adherents}</td><td><S t={STATUTS_APPEL} v={c.dernier_appel} /></td><td><Statut valeur={c.statut === 'PROPOSITION' ? 'A_TRAITER' : c.statut}>{c.statut === 'PROPOSITION' ? 'Proposition' : undefined}</Statut></td></tr>)}</tbody></table>}
      </Carte>
      {nouveau && <NouveauCollectif fermer={() => setNouveau(false)} />}
    </Page>
  );
}

function NouveauCollectif({ fermer }: { fermer: () => void }) {
  const catalogue = useDonnees<{ id: string; code: string; libelle: string; type_contrat: string; formules: { id: string; code: string; libelle: string }[] }[]>('/catalogue');
  const bureaux = useDonnees<{ id: string; code: string; nom: string }[]>('/bureaux');
  const titulaires = useDonnees<{ id: string; nom: string; code: string }[]>('/collectifs/titulaires');
  const [souscripteur, setSouscripteur] = useState<{ id: string; nom: string } | null>(null);
  const [rep, setRep] = useState<{ id: string; nom: string } | null>(null);
  const [d, setD] = useState({ produitId: '', bureauId: '', titulaireId: '', dateEffet: new Date().toISOString().slice(0, 10), natureLien: 'Salariés', adhesionObligatoire: true, fonction: 'Directeur des ressources humaines' });
  const [colleges, setColleges] = useState([{ code: 'CAD', libelle: 'Cadres', formuleId: '', tarifAdulte: '', tarifEnfant: '' }]);
  const a = useAction();
  const aller = useNavigate();
  const produits = (catalogue.donnees ?? []).filter(p => p.type_contrat === 'COLLECTIF');
  const formules = produits.find(p => p.id === d.produitId)?.formules ?? [];
  const majC = (i: number, k: string, v: string) => setColleges(colleges.map((c, j) => (j === i ? { ...c, [k]: v } : c)));
  const pret = souscripteur && rep && d.produitId && d.bureauId && d.titulaireId && colleges.every(c => c.code && c.formuleId && Number(c.tarifAdulte) > 0);
  return (
    <Modale titre="Nouveau contrat collectif" fermer={fermer} large>
      <div className="formulaire">
        <Champ libelle="Souscripteur (personne morale)" large><ChoixTiers valeur={souscripteur} choisir={setSouscripteur} /></Champ>
        <Champ libelle="Produit collectif"><select value={d.produitId} onChange={e => setD({ ...d, produitId: e.target.value })}><option value="">Choisir…</option>{produits.map(p => <option key={p.id} value={p.id}>{p.code} – {p.libelle}</option>)}</select></Champ>
        <Champ libelle="Bureau"><select value={d.bureauId} onChange={e => setD({ ...d, bureauId: e.target.value })}><option value="">Choisir…</option>{bureaux.donnees?.map(b => <option key={b.id} value={b.id}>{b.code} – {b.nom}</option>)}</select></Champ>
        <Champ libelle="Agent titulaire"><select value={d.titulaireId} onChange={e => setD({ ...d, titulaireId: e.target.value })}><option value="">Choisir…</option>{titulaires.donnees?.map(t => <option key={t.id} value={t.id}>{t.nom}</option>)}</select></Champ>
        <Champ libelle="Date d'effet"><input type="date" value={d.dateEffet} onChange={e => setD({ ...d, dateEffet: e.target.value })} /></Champ>
        <Champ libelle="Nature du lien (art. 219)"><input value={d.natureLien} onChange={e => setD({ ...d, natureLien: e.target.value })} /></Champ>
        <Champ libelle="Adhésion"><select value={d.adhesionObligatoire ? 'O' : 'F'} onChange={e => setD({ ...d, adhesionObligatoire: e.target.value === 'O' })}><option value="O">Obligatoire</option><option value="F">Facultative</option></select></Champ>
      </div>
      <h3>Collèges</h3>
      {colleges.map((c, i) => <div key={i} className="formulaire" style={{ ['--colonnes' as string]: 5 }}>
        <Champ libelle="Code"><input value={c.code} onChange={e => majC(i, 'code', e.target.value.toUpperCase())} /></Champ>
        <Champ libelle="Libellé"><input value={c.libelle} onChange={e => majC(i, 'libelle', e.target.value)} /></Champ>
        <Champ libelle="Formule"><select value={c.formuleId} onChange={e => majC(i, 'formuleId', e.target.value)}><option value="">Choisir…</option>{formules.map(f => <option key={f.id} value={f.id}>{f.libelle}</option>)}</select></Champ>
        <Champ libelle="Tarif adulte (an)"><input inputMode="numeric" value={c.tarifAdulte} onChange={e => majC(i, 'tarifAdulte', e.target.value.replace(/\D/g, ''))} /></Champ>
        <Champ libelle="Tarif enfant (an)"><input inputMode="numeric" value={c.tarifEnfant} onChange={e => majC(i, 'tarifEnfant', e.target.value.replace(/\D/g, ''))} /></Champ>
      </div>)}
      <button className="lien" onClick={() => setColleges([...colleges, { code: '', libelle: '', formuleId: '', tarifAdulte: '', tarifEnfant: '' }])}>+ Collège</button>
      <h3>Représentant habilité</h3>
      <div className="formulaire" style={{ ['--colonnes' as string]: 2 }}>
        <Champ libelle="Représentant (gère l'effectif et déclare les sinistres)"><ChoixTiers valeur={rep} choisir={setRep} /></Champ>
        <Champ libelle="Fonction"><input value={d.fonction} onChange={e => setD({ ...d, fonction: e.target.value })} /></Champ>
      </div>
      <MessageErreur erreur={a.erreur} />
      <div className="boutons"><button className="bouton" disabled={!pret || a.enCours} onClick={() => void a.executer(async () => {
        const r = await api<{ policeId: string }>('POST', '/collectifs', { souscripteurId: souscripteur!.id, produitId: d.produitId, bureauId: d.bureauId, titulaireId: d.titulaireId, dateEffet: d.dateEffet,
          natureLien: d.natureLien, adhesionObligatoire: d.adhesionObligatoire, colleges: colleges.map(c => ({ ...c, tarifAdulte: Number(c.tarifAdulte), tarifEnfant: Number(c.tarifEnfant || 0) })),
          representants: [{ tiersId: rep!.id, fonction: d.fonction, gereEffectif: true, declarant: true }] });
        aller(`/production/collectifs/${r.policeId}`);
      })}>Enregistrer la proposition</button><button className="bouton secondaire" onClick={fermer}>Annuler</button></div>
    </Modale>
  );
}

interface Fiche {
  id: string; numero: string; statut: string; souscripteur: string; produit: string; bureau: string; nature_lien_collectif: string; adhesion_obligatoire: boolean; clause_collective: string; date_effet_proposee: string; date_premiere_effet: string;
  colleges: { id: string; code: string; libelle: string; formule: string; tarif_adulte: number; tarif_enfant: number }[];
  representants: { id: string; nom: string; telephone: string | null; fonction: string; gere_effectif: boolean; declarant: boolean }[];
  adherents: { id: string; numero_adherent: string; nom: string; date_naissance: string; college: string; date_entree: string; date_sortie: string | null; ayants_droit: number }[];
  appels: { id: string; numero: string; type: string; montant: number; montant_recu: number; statut: string; echeance: string; document_id: string | null }[];
  decompte: { code: string; libelle: string; adultes: number; enfants: number; montant: number }[];
}

export function PageFicheCollectif() {
  const { id } = useParams();
  const f = useDonnees<Fiche>(`/collectifs/${id}`);
  const [importer, setImporter] = useState(false);
  const [virement, setVirement] = useState<Fiche['appels'][number] | null>(null);
  const a = useAction();
  const { avis, Avis } = useAvis();
  const { peut } = useSession();
  if (f.erreur) return <MessageErreur erreur={f.erreur} />;
  if (!f.donnees) return <Chargement />;
  const x = f.donnees;
  const proposition = x.statut === 'PROPOSITION';
  const effectif = x.decompte.reduce((s, c) => s + c.adultes + c.enfants, 0);
  return (
    <Page fil={['Production', <Link key="c" to="/production/collectifs">Contrats collectifs</Link>, x.numero]} titre={`${x.souscripteur} – ${x.numero}`} actions={proposition && peut('CONTRAT_COLLECTIF:CREER') && <>
      <button className="bouton secondaire" onClick={() => setImporter(true)}>Importer la liste</button>
      <button className="bouton" disabled={!effectif || a.enCours} onClick={() => void a.executer(async () => { const r = await api<{ numero: string; montant: number }>('POST', `/collectifs/${x.id}/appels`); avis(`Appel de prime ${r.numero} de ${montant(r.montant)} GNF émis et envoyé au souscripteur.`); await f.recharger(); })}>Émettre l'appel de prime</button></>}>
      {proposition && <Message type="attention">Proposition : le contrat est émis et les cartes activées à la réception du paiement intégral de l'appel de prime (PROD-RG-031). Aucun droit n'est ouvert auparavant.</Message>}
      <MessageErreur erreur={a.erreur} />
      <div className="grille quatre">
        <Indicateur libelle="Statut" valeur={proposition ? 'Proposition' : x.statut === 'ACTIVE' ? 'Actif' : x.statut} />
        <Indicateur libelle="Adhérents" valeur={x.adherents.filter(y => !y.date_sortie).length} />
        <Indicateur libelle="Personnes couvertes" valeur={effectif} />
        <Indicateur libelle="Prime nette annuelle" valeur={`${montant(x.decompte.reduce((s, c) => s + c.montant, 0))} GNF`} />
      </div>
      <div className="grille deux">
        <Carte titre="Conditions particulières">
          <dl className="details"><dt>Produit</dt><dd>{x.produit}</dd><dt>Bureau</dt><dd>{x.bureau}</dd><dt>Effet</dt><dd>{date(x.date_premiere_effet ?? x.date_effet_proposee)}</dd>
            <dt>Nature du lien</dt><dd>{x.nature_lien_collectif}</dd><dt>Adhésion</dt><dd>{x.adhesion_obligatoire ? 'Obligatoire' : 'Facultative'}</dd><dt>Clause bénéficiaire</dt><dd>{x.clause_collective}</dd></dl>
          <table className="tableau"><thead><tr><th>Collège</th><th>Formule</th><th className="nombre">Adulte</th><th className="nombre">Enfant</th><th>Effectif</th><th className="nombre">Prime</th></tr></thead>
            <tbody>{x.colleges.map(c => { const dc = x.decompte.find(y => y.code === c.code); return <tr key={c.id}><td>{c.code} – {c.libelle}</td><td>{c.formule}</td><td className="nombre">{montant(c.tarif_adulte)}</td>
              <td className="nombre">{montant(c.tarif_enfant)}</td><td>{dc ? `${dc.adultes} adulte(s), ${dc.enfants} enfant(s)` : '—'}</td><td className="nombre">{montant(dc?.montant ?? 0)}</td></tr>; })}</tbody></table>
        </Carte>
        <Carte titre="Représentants habilités">
          {x.representants.map(r => <div key={r.id}><b>{r.nom}</b> · {r.fonction}<br /><small className="doux">{[r.gere_effectif && 'gère l\'effectif', r.declarant && 'déclare les sinistres'].filter(Boolean).join(', ')}{r.telephone ? ` · ${r.telephone}` : ''}</small></div>)}
        </Carte>
      </div>
      <Carte titre="Appels de prime">
        {!x.appels.length ? <div className="vide">Aucun appel de prime.</div> :
          <table className="tableau"><thead><tr><th>Appel</th><th>Type</th><th className="nombre">Montant</th><th className="nombre">Reçu</th><th>Échéance</th><th>Statut</th><th /></tr></thead>
            <tbody>{x.appels.map(ap => <tr key={ap.id}><td>{ap.document_id ? <button className="lien code" onClick={() => void ouvrirFichier('GET', `/documents/${ap.document_id}/fichier`)}>{ap.numero}</button> : ap.numero}</td>
              <td>{ap.type === 'EMISSION' ? 'Émission' : ap.type}</td><td className="nombre">{montant(ap.montant)}</td><td className="nombre">{montant(ap.montant_recu)}</td><td>{date(ap.echeance)}</td><td><S t={STATUTS_APPEL} v={ap.statut} /></td>
              <td>{['EMIS', 'PARTIELLEMENT_PAYE'].includes(ap.statut) && peut('CONTRAT_COLLECTIF:CREER') && <button className="lien" onClick={() => setVirement(ap)}>Enregistrer un virement</button>}</td></tr>)}</tbody></table>}
      </Carte>
      <Carte titre={`Adhérents (${x.adherents.length})`}>
        {!x.adherents.length ? <div className="vide">Aucun adhérent : importez la liste initiale (fichier modèle).</div> :
          <table className="tableau"><thead><tr><th>N°</th><th>Adhérent</th><th>Naissance</th><th>Collège</th><th>Ayants droit</th><th>Entrée</th><th>Sortie</th></tr></thead>
            <tbody>{x.adherents.map(ad => <tr key={ad.id}><td className="code">{ad.numero_adherent}</td><td>{ad.nom}</td><td>{date(ad.date_naissance)}</td><td>{ad.college}</td><td>{ad.ayants_droit}</td><td>{date(ad.date_entree)}</td><td>{date(ad.date_sortie)}</td></tr>)}</tbody></table>}
      </Carte>
      {importer && <Import policeId={x.id} fermer={() => setImporter(false)} apres={m => { setImporter(false); avis(m); void f.recharger(); }} />}
      {virement && <Virement appel={virement} fermer={() => setVirement(null)} apres={m => { setVirement(null); avis(m); void f.recharger(); }} />}
      <Avis />
    </Page>
  );
}

function Import({ policeId, fermer, apres }: { policeId: string; fermer: () => void; apres: (m: string) => void }) {
  const [contenu, setContenu] = useState('');
  const [erreurs, setErreurs] = useState<{ ligne: number; message: string }[]>([]);
  const a = useAction();
  return (
    <Modale titre="Importer la liste des adhérents" fermer={fermer} large>
      <p>Fichier modèle, une ligne par personne, séparateur « ; » : <span className="code">nom;prénoms;naissance (AAAA-MM-JJ);téléphone;collège;nature du lien;qualité (ADHERENT, CONJOINT, ENFANT);ligne de l'adhérent</span></p>
      <input type="file" accept=".csv,.txt" onChange={e => { const fi = e.target.files?.[0]; if (fi) void fi.text().then(setContenu); }} />
      <textarea rows={10} value={contenu} onChange={e => setContenu(e.target.value)} style={{ width: '100%', marginTop: 8, fontFamily: 'monospace' }} />
      {!!erreurs.length && <Message type="attention" titre="Lignes refusées">{erreurs.map(e => `ligne ${e.ligne} : ${e.message}`).join(' ; ')}</Message>}
      <MessageErreur erreur={a.erreur} />
      <div className="boutons"><button className="bouton" disabled={!contenu.trim() || a.enCours} onClick={() => void a.executer(async () => {
        const r = await api<{ importes: number; erreurs: { ligne: number; message: string }[] }>('POST', `/collectifs/${policeId}/import`, { contenu });
        if (r.erreurs.length) { setErreurs(r.erreurs); if (!r.importes) return; }
        apres(`${r.importes} personne(s) importée(s)${r.erreurs.length ? `, ${r.erreurs.length} ligne(s) refusée(s)` : ''}.`);
      })}>Importer</button><button className="bouton secondaire" onClick={fermer}>Fermer</button></div>
    </Modale>
  );
}

function Virement({ appel, fermer, apres }: { appel: Fiche['appels'][number]; fermer: () => void; apres: (m: string) => void }) {
  const banques = useDonnees<{ code: string; nom: string }[]>('/banques-operateurs');
  const [d, setD] = useState({ montant: String(appel.montant - appel.montant_recu), banque: '', reference: '' });
  const a = useAction();
  return (
    <Modale titre={`Virement reçu – appel ${appel.numero}`} fermer={fermer}>
      <p>Reste dû : <b>{montant(appel.montant - appel.montant_recu)} GNF</b>. Un paiement partiel reste en encaissements en attente sans ouvrir de droits.</p>
      <div className="formulaire" style={{ ['--colonnes' as string]: 1 }}>
        <Champ libelle="Montant reçu"><input inputMode="numeric" value={d.montant} onChange={e => setD({ ...d, montant: e.target.value.replace(/\D/g, '') })} /></Champ>
        <Champ libelle="Banque"><select value={d.banque} onChange={e => setD({ ...d, banque: e.target.value })}><option value="">Choisir…</option>{banques.donnees?.map(b => <option key={b.code} value={b.code}>{b.nom}</option>)}</select></Champ>
        <Champ libelle="Référence du virement"><input value={d.reference} onChange={e => setD({ ...d, reference: e.target.value })} /></Champ>
      </div>
      <MessageErreur erreur={a.erreur} />
      <div className="boutons"><button className="bouton" disabled={!Number(d.montant) || !d.banque || d.reference.trim().length < 2 || a.enCours} onClick={() => void a.executer(async () => {
        const r = await api<{ complet: boolean; reste?: number; numero?: string; cartes?: number }>('POST', `/collectifs/appels/${appel.id}/paiements`, { montant: Number(d.montant), moyen: 'BANQUE', banque: d.banque, reference: d.reference });
        apres(r.complet ? `Paiement intégral : contrat ${r.numero} émis, ${r.cartes} carte(s) activée(s).` : `Virement enregistré en attente ; reste ${montant(r.reste)} GNF.`);
      })}>Enregistrer</button><button className="bouton secondaire" onClick={fermer}>Annuler</button></div>
    </Modale>
  );
}
