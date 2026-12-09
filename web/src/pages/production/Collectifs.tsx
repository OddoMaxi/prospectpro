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
  mouvements?: { adhesion_id: string; type: string; date_effet: string }[];
  appels: { id: string; numero: string; type: string; montant: number; montant_recu: number; statut: string; echeance: string; document_id: string | null }[];
  decompte: { code: string; libelle: string; adultes: number; enfants: number; montant: number }[];
}

export function PageFicheCollectif() {
  const { id } = useParams();
  const f = useDonnees<Fiche>(`/collectifs/${id}`);
  const [importer, setImporter] = useState(false);
  const [virement, setVirement] = useState<Fiche['appels'][number] | null>(null);
  const [exclusion, setExclusion] = useState<Fiche['adherents'][number] | null>(null);
  const [mvt, setMvt] = useState<{ type: 'entree' } | { type: 'sortie' | 'college'; adhesion: Fiche['adherents'][number] } | null>(null);
  const a = useAction();
  const { avis, Avis } = useAvis();
  const { peut } = useSession();
  if (f.erreur) return <MessageErreur erreur={f.erreur} />;
  if (!f.donnees) return <Chargement />;
  const x = f.donnees;
  const proposition = x.statut === 'PROPOSITION';
  const effectif = x.decompte.reduce((s, c) => s + c.adultes + c.enfants, 0);
  return (
    <Page fil={['Production', <Link key="c" to="/production/collectifs">Contrats collectifs</Link>, x.numero]} titre={`${x.souscripteur} – ${x.numero}`} actions={!proposition ? peut('CONTRAT_COLLECTIF:CREER') && x.statut !== 'ANNULEE' && <button className="bouton secondaire" onClick={() => void a.executer(async () => {
      const r = await api<{ numero: string; montant: number }>('POST', `/collectifs/${x.id}/renouvellement`); avis(`Appel de renouvellement ${r.numero} de ${montant(r.montant)} GNF émis.`); await f.recharger(); })}>Appel de renouvellement</button> : peut('CONTRAT_COLLECTIF:CREER') && <>
      <button className="bouton secondaire" onClick={() => setImporter(true)}>Importer la liste</button>
      <button className="bouton secondaire" onClick={() => { const motif = window.prompt('Motif de l\'abandon de la proposition'); if (motif && motif.trim().length >= 3) void a.executer(async () => {
        const r = await api<{ remboursements: unknown[] }>('POST', `/collectifs/${x.id}/abandon`, { motif }); avis(`Proposition abandonnée${r.remboursements.length ? ` ; ${r.remboursements.length} virement(s) à rembourser, ordres à valider par la DAF` : ''}.`); await f.recharger(); }); }}>Abandonner</button>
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
      {!proposition && <Regularisations policeId={x.id} peut={peut('CONTRAT_COLLECTIF:CREER')} avis={avis} />}
      {!proposition && <RapportsTrimestriels policeId={x.id} peut={peut('CONTRAT_COLLECTIF:CREER')} avis={avis} />}
      <Carte titre="Appels de prime">
        {!x.appels.length ? <div className="vide">Aucun appel de prime.</div> :
          <table className="tableau"><thead><tr><th>Appel</th><th>Type</th><th className="nombre">Montant</th><th className="nombre">Reçu</th><th>Échéance</th><th>Statut</th><th /></tr></thead>
            <tbody>{x.appels.map(ap => <tr key={ap.id}><td>{ap.document_id ? <button className="lien code" onClick={() => void ouvrirFichier('GET', `/documents/${ap.document_id}/fichier`)}>{ap.numero}</button> : ap.numero}</td>
              <td>{ap.type === 'EMISSION' ? 'Émission' : ap.type}</td><td className="nombre">{montant(ap.montant)}</td><td className="nombre">{montant(ap.montant_recu)}</td><td>{date(ap.echeance)}</td><td><S t={STATUTS_APPEL} v={ap.statut} /></td>
              <td>{['EMIS', 'PARTIELLEMENT_PAYE'].includes(ap.statut) && peut('CONTRAT_COLLECTIF:CREER') && <button className="lien" onClick={() => setVirement(ap)}>Enregistrer un virement</button>}</td></tr>)}</tbody></table>}
      </Carte>
      <Carte titre={`Adhérents (${x.adherents.length})`} actions={x.statut === 'ACTIVE' && peut('CONTRAT_COLLECTIF:CREER') && <button className="bouton secondaire petit" onClick={() => setMvt({ type: 'entree' })}>+ Entrée</button>}>
        {!x.adherents.length ? <div className="vide">Aucun adhérent : importez la liste initiale (fichier modèle).</div> :
          <table className="tableau"><thead><tr><th>N°</th><th>Adhérent</th><th>Naissance</th><th>Collège</th><th>Ayants droit</th><th>Entrée</th><th>Sortie</th></tr></thead>
            <tbody>{x.adherents.map(ad => <tr key={ad.id}><td className="code">{ad.numero_adherent}</td><td>{ad.nom}</td><td>{date(ad.date_naissance)}</td><td>{ad.college}</td><td>{ad.ayants_droit}</td><td>{date(ad.date_entree)}</td><td>{date(ad.date_sortie)}</td>
              <td className="actions-ligne">{x.statut === 'ACTIVE' && !ad.date_sortie && peut('CONTRAT_COLLECTIF:CREER') && <><button className="lien" onClick={() => setMvt({ type: 'sortie', adhesion: ad })}>Sortie</button> · <button className="lien" onClick={() => setMvt({ type: 'college', adhesion: ad })}>Collège</button>
                {' · '}<button className="lien" onClick={() => setExclusion(ad)}>Exclure</button></>}</td></tr>)}</tbody></table>}
      </Carte>
      {importer && <Import policeId={x.id} fermer={() => setImporter(false)} apres={m => { setImporter(false); avis(m); void f.recharger(); }} />}
      {exclusion && <Exclusion adhesion={exclusion} fermer={() => setExclusion(null)} apres={m => { setExclusion(null); avis(m); void f.recharger(); }} />}
      {mvt && <Mouvement fiche={x} m={mvt} fermer={() => setMvt(null)} apres={m => { setMvt(null); avis(m); void f.recharger(); }} />}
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

/** Mouvements d'effectif (PROD-RG-032, 034) : entrée datée, sortie motivée, changement de collège au 1er du mois suivant. */
export function Mouvement({ fiche, m, fermer, apres, base = '/collectifs', jeton }: { fiche: { id: string; colleges: { code: string; libelle: string }[]; nature_lien_collectif: string };
  m: { type: 'entree' } | { type: 'sortie' | 'college'; adhesion: { id: string; nom: string } }; fermer: () => void; apres: (m: string) => void; base?: string; jeton?: string }) {
  const [d, setD] = useState({ nom: '', prenoms: '', dateNaissance: '', telephone: '', college: fiche.colleges[0]?.code ?? '', dateEffet: new Date().toISOString().slice(0, 10), motif: '' });
  const a = useAction();
  const maj = (k: keyof typeof d) => (e: { target: { value: string } }) => setD({ ...d, [k]: e.target.value });
  const titre = m.type === 'entree' ? 'Entrée dans l\'effectif' : m.type === 'sortie' ? `Sortie de ${m.adhesion.nom}` : `Changement de collège de ${m.adhesion.nom}`;
  const envoyer = () => a.executer(async () => {
    if (m.type === 'entree') {
      const r = await api<{ numeroAdherent: string; cartes: number }>('POST', `${base}/${base === '/collectifs' ? fiche.id : `contrats/${fiche.id}`}/entrees`, {
        identite: { nom: d.nom, prenoms: d.prenoms || undefined, dateNaissance: d.dateNaissance, telephone: d.telephone || undefined }, college: d.college, natureLien: fiche.nature_lien_collectif, dateEffet: d.dateEffet }, jeton);
      apres(`Adhérent ${r.numeroAdherent} entré, ${r.cartes} carte(s) numérique(s) émise(s) ; notice envoyée.`);
    } else if (m.type === 'sortie') {
      const r = await api<{ bloqueeLe: string }>('POST', `${base}/adhesions/${m.adhesion.id}/sortie`, { dateEffet: d.dateEffet, motif: d.motif }, jeton);
      apres(`Sortie enregistrée : cartes bloquées le ${date(r.bloqueeLe)}.`);
    } else {
      const r = await api<{ dateEffet: string }>('POST', `${base}/adhesions/${m.adhesion.id}/college`, { college: d.college }, jeton);
      apres(`Changement de collège au ${date(r.dateEffet)} ; la différence de prime sera reprise dans la régularisation.`);
    }
  });
  return (
    <Modale titre={titre} fermer={fermer}>
      <div className="formulaire" style={{ ['--colonnes' as string]: 2 }}>
        {m.type === 'entree' && <>
          <Champ libelle="Nom"><input value={d.nom} onChange={maj('nom')} /></Champ>
          <Champ libelle="Prénoms"><input value={d.prenoms} onChange={maj('prenoms')} /></Champ>
          <Champ libelle="Date de naissance"><input type="date" value={d.dateNaissance} onChange={maj('dateNaissance')} /></Champ>
          <Champ libelle="Téléphone"><input value={d.telephone} onChange={maj('telephone')} placeholder="+224…" /></Champ>
        </>}
        {m.type !== 'sortie' && <Champ libelle="Collège"><select value={d.college} onChange={maj('college')}>{fiche.colleges.map(c => <option key={c.code} value={c.code}>{c.code} – {c.libelle}</option>)}</select></Champ>}
        {m.type !== 'college' && <Champ libelle="Date d'effet" aide="30 jours au plus en arrière"><input type="date" value={d.dateEffet} onChange={maj('dateEffet')} /></Champ>}
        {m.type === 'sortie' && <Champ libelle="Motif" large><input value={d.motif} onChange={maj('motif')} placeholder="Démission, fin de contrat…" /></Champ>}
      </div>
      {m.type === 'entree' && <p className="doux">Nature du lien : {fiche.nature_lien_collectif}. Les droits sont ouverts à la date d'effet (carence applicable) ; la carte numérique est immédiate.</p>}
      <MessageErreur erreur={a.erreur} />
      <div className="boutons"><button className="bouton" disabled={a.enCours || (m.type === 'entree' && (!d.nom || !d.dateNaissance)) || (m.type === 'sortie' && d.motif.trim().length < 3)} onClick={() => void envoyer()}>Enregistrer</button>
        <button className="bouton secondaire" onClick={fermer}>Annuler</button></div>
    </Modale>
  );
}

/** Régularisations mensuelles (PROD-RG-033) : appels à terme légal ou avis de remboursement. */
/** ETA-RG-003 : rapports trimestriels anonymes au souscripteur (produits chaque trimestre, ou à la demande). */
function RapportsTrimestriels({ policeId, peut, avis }: { policeId: string; peut: boolean; avis: (m: string) => void }) {
  const l = useDonnees<{ id: string; cree_le: string }[]>(`/collectifs/${policeId}/rapports`);
  const a = useAction();
  const maintenant = new Date();
  const courant = `${maintenant.getFullYear()}-T${Math.floor(maintenant.getMonth() / 3) + 1}`;
  const [trimestre, setTrimestre] = useState(courant);
  const choix = Array.from({ length: 6 }, (_, i) => { const t = maintenant.getFullYear() * 4 + Math.floor(maintenant.getMonth() / 3) - i; return `${Math.floor(t / 4)}-T${(t % 4) + 1}`; });
  return (
    <Carte titre="Rapports trimestriels au souscripteur" actions={peut && <span className="filtres"><select value={trimestre} onChange={e => setTrimestre(e.target.value)}>{choix.map(c => <option key={c} value={c}>{c.replace('-T', ' – trimestre ')}</option>)}</select>
      <button className="bouton secondaire petit" disabled={a.enCours} onClick={() => void a.executer(async () => { await api('POST', `/collectifs/${policeId}/rapports`, { trimestre }); avis(`Rapport ${trimestre} produit et mis à disposition des représentants.`); await l.recharger(); })}>Produire</button></span>}>
      <MessageErreur erreur={a.erreur} />
      <p className="doux">Effectif et mouvements, primes appelées et payées, consommation par grande famille de soins, rapport sinistres / primes. Anonyme : tout agrégat de moins de 10 personnes est regroupé.</p>
      {!l.donnees?.length ? <div className="vide">Aucun rapport : il est produit automatiquement le premier jour de chaque trimestre.</div> :
        <ul>{l.donnees.map(r => <li key={r.id}><button className="lien" onClick={() => void ouvrirFichier('GET', `/documents/${r.id}/fichier`)}>Rapport du {date(r.cree_le)}</button></li>)}</ul>}
    </Carte>
  );
}

function Regularisations({ policeId, peut, avis }: { policeId: string; peut: boolean; avis: (m: string) => void }) {
  const l = useDonnees<{ id: string; mois: string; prime_entrees: number; ristourne_sorties: number; solde_net: number; taxes: number; statut: string; document_id: string | null; appel: string | null; echeance: string | null; statut_appel: string | null }[]>(`/collectifs/${policeId}/regularisations`);
  const a = useAction();
  const STATUTS: Record<string, [string, string]> = { A_PAYER: ['À payer (terme légal)', 'orange'], PAYEE: ['Payée', 'vert'], A_REMBOURSER: ['À rembourser', 'violet'], REMBOURSEMENT_ORDONNANCE: ['Remboursement ordonnancé', 'bleu'], REMBOURSEE: ['Remboursée', 'vert'], NULLE: ['Nulle', 'gris'] };
  const mois = new Date().toISOString().slice(0, 7);
  return (
    <Carte titre="Régularisations" actions={peut && <button className="bouton secondaire petit" disabled={a.enCours} onClick={() => void a.executer(async () => {
      const r = await api<{ total: number } | null>('POST', `/collectifs/${policeId}/regularisations`, { mois }); avis(r ? `Régularisation de ${montant(r.total)} GNF établie.` : 'Aucun mouvement à régulariser.'); await l.recharger(); })}>Régulariser le mois en cours</button>}>
      {!l.donnees?.length ? <div className="vide">Aucune régularisation : elles sont établies le 1er de chaque mois pour les mouvements du mois écoulé.</div> :
        <table className="tableau"><thead><tr><th>Mois</th><th className="nombre">Entrées</th><th className="nombre">Sorties</th><th className="nombre">Taxes</th><th className="nombre">Solde</th><th>Appel</th><th>Statut</th><th /></tr></thead>
          <tbody>{l.donnees.map(r => <tr key={r.id}><td>{r.mois.split('-').reverse().join('/')}</td><td className="nombre">{montant(r.prime_entrees)}</td><td className="nombre">{montant(r.ristourne_sorties)}</td>
            <td className="nombre">{montant(r.taxes)}</td><td className="nombre">{montant(r.solde_net + r.taxes)}</td><td>{r.appel ? <>{r.appel}<br /><small className="doux">échéance {date(r.echeance)}</small></> : '—'}</td>
            <td><Statut couleur={STATUTS[r.statut]?.[1]}>{STATUTS[r.statut]?.[0] ?? r.statut}</Statut></td>
            <td className="actions-ligne">{r.document_id && <button className="lien" onClick={() => void ouvrirFichier('GET', `/documents/${r.document_id}/fichier`)}>Document</button>}
              {r.statut === 'A_REMBOURSER' && peut && <> · <button className="lien" onClick={() => void a.executer(async () => { await api('POST', `/collectifs/regularisations/${r.id}/remboursement`); avis('Remboursement ordonnancé : à valider par la DAF.'); await l.recharger(); })}>Ordonnancer le remboursement</button></>}</td></tr>)}</tbody></table>}
      <MessageErreur erreur={a.erreur} />
      <p className="doux">Prorata au jour près jusqu'à l'échéance. Un appel de régularisation est une prime à terme légal : impayé, il suit l'article 30 (relance, mise en demeure, suspension) sans bloquer les cartes avant son terme.</p>
    </Carte>
  );
}

/** PROD-RG-038 (art. 221) : exclusion motivée d'un adhérent. */
function Exclusion({ adhesion, fermer, apres }: { adhesion: { id: string; nom: string }; fermer: () => void; apres: (m: string) => void }) {
  const [d, setD] = useState({ motif: 'RUPTURE_LIEN', justification: '', dateEffet: new Date().toISOString().slice(0, 10), echeancePart: '', miseEnDemeureLe: '' });
  const a = useAction();
  return (
    <Modale titre={`Exclure ${adhesion.nom}`} fermer={fermer}>
      <div className="formulaire" style={{ ['--colonnes' as string]: 2 }}>
        <Champ libelle="Motif" large><select value={d.motif} onChange={e => setD({ ...d, motif: e.target.value })}><option value="RUPTURE_LIEN">Rupture du lien avec le souscripteur</option>
          <option value="FRAUDE">Fraude prouvée par la Compagnie</option><option value="NON_PAIEMENT_PART">Non-paiement de sa part (groupement)</option></select></Champ>
        <Champ libelle="Justification" large><input value={d.justification} onChange={e => setD({ ...d, justification: e.target.value })} /></Champ>
        <Champ libelle="Date d'effet"><input type="date" value={d.dateEffet} onChange={e => setD({ ...d, dateEffet: e.target.value })} /></Champ>
        {d.motif === 'NON_PAIEMENT_PART' && <>
          <Champ libelle="Échéance de la part impayée"><input type="date" value={d.echeancePart} onChange={e => setD({ ...d, echeancePart: e.target.value })} /></Champ>
          <Champ libelle="Envoi de la mise en demeure recommandée" aide="Au plus tôt 10 jours après l'échéance ; exclusion 40 jours après l'envoi"><input type="date" value={d.miseEnDemeureLe} onChange={e => setD({ ...d, miseEnDemeureLe: e.target.value })} /></Champ>
        </>}
      </div>
      <p className="doux">Les prestations acquises avant l'exclusion restent dues.</p>
      <MessageErreur erreur={a.erreur} />
      <div className="boutons"><button className="bouton danger" disabled={d.justification.trim().length < 3 || a.enCours} onClick={() => void a.executer(async () => {
        await api('POST', `/collectifs/adhesions/${adhesion.id}/exclusion`, { ...d, echeancePart: d.echeancePart || undefined, miseEnDemeureLe: d.miseEnDemeureLe || undefined }); apres('Adhérent exclu : cartes bloquées à la date d\'effet.');
      })}>Exclure</button><button className="bouton secondaire" onClick={fermer}>Annuler</button></div>
    </Modale>
  );
}

