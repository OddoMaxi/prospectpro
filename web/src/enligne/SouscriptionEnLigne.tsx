/**
 * Espace assuré – souscription en ligne (maquette AS-07 ; PROD-RG-070 à 074, COM-RG-083).
 * Parcours public : identification par code SMS, étapes 1 à 7, paiement intégral par monnaie électronique ;
 * le dossier payé est vérifié et émis par la cellule Canal digital. Session propre au client, distincte du back-office.
 */
import { Fragment, useCallback, useEffect, useState } from 'react';
import { api, date, ErreurApi, montant } from '../noyau/api';
import { CarteNumeriqueVue, type CarteNumerique } from '../pages/sante/Cartes';
import { SoldesVue, type SoldesPersonne } from '../pages/sante/Consommation';
import { DetailEntree, type Entree } from '../prestataire/Carnet';
import { Mouvement } from '../pages/production/Collectifs';
import { STATUTS_SINISTRE, TYPES_SINISTRE } from '../pages/sinistres/Sinistres';

const CLE = 'prospectpro.enligne';
const lire = () => { try { return JSON.parse(sessionStorage.getItem(CLE) ?? 'null') as { jeton: string; nom: string } | null; } catch { return null; } };

interface Formule { id: string; code: string; libelle: string; produit: string; type_couverture: string; age_min: number; age_max: number; composition: { conjointsMax: number; enfantsMax: number; personnesMax: number }; accessoires: number }
interface Offre { formules: Formule[]; operateurs: { code: string; nom: string }[]; canal: boolean }
interface Assure { tiersId: string; qualite: 'ASSURE_PRINCIPAL' | 'CONJOINT' | 'ENFANT'; parentTiersId?: string; categorieEnfant?: string }
interface Donnees { dateEffet: string; assures: Assure[]; beneficiaires?: { mode: 'NOMINATIVE' | 'CLAUSE_TYPE'; liste: { tiersId: string; quotite: number; rang: number }[] }; consentementsDeces: unknown[]; pieces: { tiersId: string; type: string; documentId: string }[] }
interface Dossier {
  id: string; numero: string; statut: string; etape: number; donnees: Donnees; primeNette: number | null; accessoires: number | null; taxes: number | null; primeTotale: number | null;
  accepte: boolean; motifRejet: string | null; expireLe: string; personnes: { id: string; nom: string; prenoms: string | null; date_naissance: string }[];
  formule: string; produit: string; composition: Formule['composition']; documents_exiges: string[]; codePrescripteur: string | null; anomalies: string[];
}
interface Espace { dossiers: { id: string; numero_dossier: string; statut: string; prime_totale: number | null; motif_rejet: string | null; formule: string; police: string | null }[]; polices: { id: string; numero: string; statut: string; produit: string; echeance: string }[] }

const ETAPES = ['Vous', 'Formule', 'Personnes', 'Bénéficiaires', 'Pièces', 'Prime', 'Récapitulatif', 'Paiement'];
const QUALITES: Record<string, string> = { ASSURE_PRINCIPAL: 'vous', CONJOINT: 'conjoint', ENFANT: 'enfant' };
const PIECES: Record<string, string> = { PIECE_IDENTITE: 'Pièce d\'identité', PHOTO: 'Photo', ACTE_NAISSANCE: 'Acte de naissance' };
const message = (e: unknown) => (e instanceof ErreurApi ? e.message : 'Une erreur est survenue, réessayez.');

export function SouscriptionEnLigne() {
  const [session, setSession] = useState(lire);
  const [offre, setOffre] = useState<Offre | null>(null);
  const [espace, setEspace] = useState<Espace | null>(null);
  const [dossier, setDossier] = useState<Dossier | null>(null);
  const [etape, setEtape] = useState(1);
  const [erreur, setErreur] = useState<string | null>(null);
  const [enCours, setEnCours] = useState(false);
  const appel = useCallback(async <T,>(m: 'GET' | 'POST' | 'PUT', chemin: string, corps?: unknown) => api<T>(m, `/public/en-ligne${chemin}`, corps, session?.jeton), [session]);
  const agir = async (f: () => Promise<unknown>) => {
    setErreur(null); setEnCours(true);
    try { await f(); } catch (e) {
      if (e instanceof ErreurApi && e.statut === 401 && session) { sessionStorage.removeItem(CLE); setSession(null); }
      setErreur(message(e));
    } finally { setEnCours(false); }
  };
  const recharger = useCallback(async (id?: string) => {
    if (!session) return;
    const e = await appel<Espace>('GET', '/moi');
    setEspace(e);
    // Dossier en cours, sinon le dernier dossier pour en afficher l'issue (émis, rejeté)
    const courant = id ?? e.dossiers.find(d => ['BROUILLON', 'PAYE_A_EMETTRE'].includes(d.statut))?.id ?? e.dossiers[0]?.id;
    if (courant) {
      const d = await appel<Dossier>('GET', `/dossiers/${courant}`);
      setDossier(d);
      if (d.statut === 'BROUILLON') setEtape(x => Math.max(x, d.accepte ? 8 : d.primeTotale !== null ? 6 : Math.min(d.etape + 1, 5)));
    }
  }, [appel, session]);
  useEffect(() => { void api<Offre>('GET', '/public/en-ligne/offre').then(setOffre).catch(() => setOffre({ formules: [], operateurs: [], canal: false })); }, []);
  useEffect(() => { void recharger().catch(e => setErreur(message(e))); }, [recharger]);
  const enregistrer = async (donnees: Donnees, e: number) => { await appel('PUT', `/dossiers/${dossier!.id}/donnees`, { donnees, etape: e }); await recharger(dossier!.id); };

  const termine = dossier && dossier.statut !== 'BROUILLON';
  return (
    <div className="el-app">
      <header className="el-entete"><div><b>Mon espace assuré</b><small>Souscription en ligne</small></div>
        {session && <div className="el-moi"><span>{session.nom}</span><button className="lien" onClick={() => { sessionStorage.removeItem(CLE); setSession(null); setDossier(null); setEspace(null); setEtape(1); }}>Se déconnecter</button></div>}</header>
      <main className="el-contenu">
        <h1>{dossier ? `Souscrire en ligne – ${dossier.produit}` : 'Souscrire en ligne'}</h1>
        {offre && !offre.canal && <div className="message attention">La souscription en ligne n'est pas encore ouverte. Rapprochez-vous d'un bureau de la Compagnie.</div>}
        {!termine && <ol className="el-etapes">{ETAPES.map((l, i) => { const n = i + 1, fait = session ? n < (dossier ? etape : 2) : false, actif = session ? n === (dossier ? etape : 2) : n === 1;
          return <li key={l} className={actif ? 'actif' : fait ? 'fait' : ''}><span>{fait ? '✓' : n}</span>{l}</li>; })}</ol>}
        {erreur && <div className="message erreur">{erreur}</div>}
        {!session ? <Identification apres={s => { sessionStorage.setItem(CLE, JSON.stringify(s)); setSession(s); }} agir={agir} enCours={enCours} />
          : termine ? <Suivi d={dossier!} espace={espace} nouveau={() => { setDossier(null); setEtape(1); }} />
          : !dossier ? <ChoixFormule offre={offre} agir={agir} enCours={enCours} ouvrir={async (formuleId, code) => {
            const r = await appel<{ id: string }>('POST', '/dossiers', { formuleId, codePrescripteur: code || undefined }); setEtape(3); await recharger(r.id); }} espace={espace} />
          : <>
            {etape === 3 && <Personnes d={dossier} agir={agir} enCours={enCours} declarer={p => appel<{ tiersId: string }>('POST', `/dossiers/${dossier.id}/personnes`, p)}
              enregistrer={x => enregistrer(x, 3)} suivant={() => setEtape(4)} />}
            {etape === 4 && <Beneficiaires d={dossier} agir={agir} enCours={enCours} enregistrer={async x => { await enregistrer(x, 4); setEtape(5); }} retour={() => setEtape(3)} />}
            {etape === 5 && <Pieces d={dossier} agir={agir} enCours={enCours} jeton={session.jeton} enregistrer={x => enregistrer(x, 5)} suivant={() => setEtape(6)} retour={() => setEtape(4)} />}
            {etape === 6 && <Prime d={dossier} agir={agir} enCours={enCours} tarifer={async () => { await appel('POST', `/dossiers/${dossier.id}/tarif`); await recharger(dossier.id); }} suivant={() => setEtape(7)} retour={() => setEtape(5)} />}
            {etape === 7 && <Recapitulatif d={dossier} agir={agir} enCours={enCours} jeton={session.jeton} appel={appel} apres={async () => { await recharger(dossier.id); setEtape(8); }} />}
            {etape === 8 && <Paiement d={dossier} offre={offre} agir={agir} enCours={enCours} appel={appel} apres={() => recharger(dossier.id)} />}
          </>}
      </main>
    </div>
  );
}

function Identification({ apres, agir, enCours }: { apres: (s: { jeton: string; nom: string }) => void; agir: (f: () => Promise<unknown>) => Promise<void>; enCours: boolean }) {
  const [v, setV] = useState({ nom: '', prenoms: '', dateNaissance: '', telephone: '+224 ', sexe: '' });
  const [tiersId, setTiersId] = useState<string | null>(null);
  const [code, setCode] = useState('');
  if (tiersId) return (
    <section className="el-carte"><h2>Vérification de votre téléphone</h2>
      <p>Saisissez le code à 6 chiffres reçu par SMS au {v.telephone}.</p>
      <div className="el-ligne"><input inputMode="numeric" maxLength={6} value={code} onChange={e => setCode(e.target.value.replace(/\D/g, ''))} placeholder="Code" />
        <button className="bouton" disabled={code.length !== 6 || enCours} onClick={() => void agir(async () => apres(await api<{ jeton: string; nom: string }>('POST', '/public/en-ligne/verification', { tiersId, code })))}>Valider</button></div>
      <button className="lien" onClick={() => { setTiersId(null); setCode(''); }}>Modifier mes informations</button>
    </section>);
  return (
    <section className="el-carte"><h2>Vous</h2>
      <p>Déjà client ? Indiquez le même numéro de téléphone : vous retrouverez votre fiche.</p>
      <div className="formulaire">
        <label className="champ"><span>Nom</span><input value={v.nom} onChange={e => setV({ ...v, nom: e.target.value })} /></label>
        <label className="champ"><span>Prénoms</span><input value={v.prenoms} onChange={e => setV({ ...v, prenoms: e.target.value })} /></label>
        <label className="champ"><span>Date de naissance</span><input type="date" value={v.dateNaissance} onChange={e => setV({ ...v, dateNaissance: e.target.value })} /></label>
        <label className="champ"><span>Sexe</span><select value={v.sexe} onChange={e => setV({ ...v, sexe: e.target.value })}><option value="">—</option><option value="F">Femme</option><option value="M">Homme</option></select></label>
        <label className="champ"><span>Téléphone (mobile)</span><input inputMode="tel" value={v.telephone} onChange={e => setV({ ...v, telephone: e.target.value })} /></label>
      </div>
      <button className="bouton" disabled={!v.nom.trim() || !v.prenoms.trim() || !v.dateNaissance || v.telephone.replace(/\D/g, '').length < 8 || enCours}
        onClick={() => void agir(async () => setTiersId((await api<{ tiersId: string }>('POST', '/public/en-ligne/identification', { ...v, sexe: v.sexe || undefined })).tiersId))}>Recevoir un code par SMS</button>
    </section>);
}

function ChoixFormule({ offre, espace, ouvrir, agir, enCours }: { offre: Offre | null; espace: Espace | null; ouvrir: (f: string, c: string) => Promise<void>; agir: (f: () => Promise<unknown>) => Promise<void>; enCours: boolean }) {
  const [choix, setChoix] = useState('');
  const [code, setCode] = useState('');
  if (!offre) return <div className="vide">Chargement…</div>;
  return (<>
    {!!espace?.polices.length && <MesCartes />}
    {!!espace?.polices.length && <MaConsommation />}
    {!!espace?.polices.length && <MesOrdonnances />}
    {espace && <MonEntreprise />}
    {espace && <MesAdhesions />}
    {espace && <MesSinistres />}
    {espace && <MesIndemnites />}
    {!!espace?.polices.length && <CodeSecours />}
    {espace && <MesDonnees />}
    {!!espace?.polices.length && <Teleconsultation />}
    {!!espace?.polices.length && <MonCarnet />}
    {!!espace?.polices.length && <section className="el-carte"><h2>Mes contrats</h2>{espace.polices.map(p => <div key={p.id} className="el-ligne"><b className="code">{p.numero}</b><span>{p.produit}</span><span className="doux">échéance {date(p.echeance)}</span></div>)}</section>}
    <section className="el-carte"><h2>Formule</h2>
      <div className="el-formules">{offre.formules.map(f => <button key={f.id} className={`el-formule${choix === f.id ? ' choisie' : ''}`} onClick={() => setChoix(f.id)}>
        <b>{f.produit}</b><span>{f.libelle}</span><small>{f.composition.personnesMax > 1 ? `Jusqu'à ${f.composition.personnesMax} personnes` : 'Une personne'} · {f.age_min} à {f.age_max} ans</small></button>)}</div>
      <label className="champ"><span>Code prescripteur (facultatif)</span><input value={code} onChange={e => setCode(e.target.value.toUpperCase())} placeholder="Ex. KARAMOKO" /></label>
      <p className="doux">Le code rattache votre contrat à la personne qui vous l'a recommandé ; il ne modifie pas la prime.</p>
      <button className="bouton" disabled={!choix || enCours} onClick={() => void agir(() => ouvrir(choix, code))}>Continuer</button>
    </section>
  </>);
}

function Personnes({ d, declarer, enregistrer, suivant, agir, enCours }: { d: Dossier; declarer: (p: unknown) => Promise<{ tiersId: string }>; enregistrer: (x: Donnees) => Promise<void>; suivant: () => void; agir: (f: () => Promise<unknown>) => Promise<void>; enCours: boolean }) {
  const [p, setP] = useState({ qualite: 'CONJOINT' as 'CONJOINT' | 'ENFANT', nom: '', prenoms: '', dateNaissance: '' });
  const nom = (id: string) => { const x = d.personnes.find(y => y.id === id); return x ? `${x.prenoms ?? ''} ${x.nom}`.trim() : ''; };
  const nb = (q: string) => d.donnees.assures.filter(a => a.qualite === q).length;
  const possible = d.donnees.assures.length < d.composition.personnesMax && (p.qualite === 'CONJOINT' ? nb('CONJOINT') < d.composition.conjointsMax : nb('ENFANT') < d.composition.enfantsMax);
  return (
    <section className="el-carte"><h2>Personnes assurées</h2>
      <ul className="el-liste">{d.donnees.assures.map(a => <li key={a.tiersId}><b>{nom(a.tiersId)}</b> <span className="doux">{QUALITES[a.qualite]}</span>
        {a.qualite !== 'ASSURE_PRINCIPAL' && <button className="lien" disabled={enCours} onClick={() => void agir(() => enregistrer({ ...d.donnees, assures: d.donnees.assures.filter(x => x.tiersId !== a.tiersId), pieces: d.donnees.pieces.filter(x => x.tiersId !== a.tiersId) }))}>Retirer</button>}</li>)}</ul>
      {d.composition.personnesMax > 1 && <>
        <h3>Ajouter une personne</h3>
        <div className="formulaire">
          <label className="champ"><span>Lien</span><select value={p.qualite} onChange={e => setP({ ...p, qualite: e.target.value as typeof p.qualite })}><option value="CONJOINT">Conjoint</option><option value="ENFANT">Enfant</option></select></label>
          <label className="champ"><span>Nom</span><input value={p.nom} onChange={e => setP({ ...p, nom: e.target.value })} /></label>
          <label className="champ"><span>Prénoms</span><input value={p.prenoms} onChange={e => setP({ ...p, prenoms: e.target.value })} /></label>
          <label className="champ"><span>Date de naissance</span><input type="date" value={p.dateNaissance} onChange={e => setP({ ...p, dateNaissance: e.target.value })} /></label>
        </div>
        <button className="bouton secondaire" disabled={!possible || !p.nom.trim() || !p.prenoms.trim() || !p.dateNaissance || enCours}
          onClick={() => void agir(async () => {
            const { tiersId } = await declarer({ nom: p.nom, prenoms: p.prenoms, dateNaissance: p.dateNaissance });
            await enregistrer({ ...d.donnees, assures: [...d.donnees.assures, { tiersId, qualite: p.qualite, ...(p.qualite === 'ENFANT' ? { categorieEnfant: 'A_CHARGE' } : {}) }] });
            setP({ ...p, nom: '', prenoms: '', dateNaissance: '' });
          })}>Ajouter</button>
        {!possible && <p className="doux">Composition maximale de la formule atteinte pour ce lien.</p>}
      </>}
      <div className="el-actions"><button className="bouton" onClick={suivant}>Continuer</button></div>
    </section>);
}

function Beneficiaires({ d, enregistrer, retour, agir, enCours }: { d: Dossier; enregistrer: (x: Donnees) => Promise<void>; retour: () => void; agir: (f: () => Promise<unknown>) => Promise<void>; enCours: boolean }) {
  const [mode, setMode] = useState<'CLAUSE_TYPE' | 'NOMINATIVE'>(d.donnees.beneficiaires?.mode ?? 'CLAUSE_TYPE');
  const autres = d.donnees.assures.filter(a => a.qualite !== 'ASSURE_PRINCIPAL');
  const [quotites, setQuotites] = useState<Record<string, string>>(Object.fromEntries((d.donnees.beneficiaires?.liste ?? []).map(b => [b.tiersId, String(b.quotite)])));
  const nom = (id: string) => { const x = d.personnes.find(y => y.id === id); return x ? `${x.prenoms ?? ''} ${x.nom}`.trim() : ''; };
  const liste = Object.entries(quotites).filter(([, v]) => Number(v) > 0).map(([tiersId, v]) => ({ tiersId, quotite: Number(v), rang: 1 }));
  return (
    <section className="el-carte"><h2>Bénéficiaires du capital décès</h2>
      <label className="el-choix"><input type="radio" checked={mode === 'CLAUSE_TYPE'} onChange={() => setMode('CLAUSE_TYPE')} /> Clause type : mes conjoints, à défaut mes enfants, à défaut mes héritiers</label>
      <label className="el-choix"><input type="radio" checked={mode === 'NOMINATIVE'} disabled={!autres.length} onChange={() => setMode('NOMINATIVE')} /> Je désigne des personnes déclarées au contrat{!autres.length && ' (aucune personne déclarée)'}</label>
      {mode === 'NOMINATIVE' && <div className="formulaire">{autres.map(a => <label key={a.tiersId} className="champ"><span>{nom(a.tiersId)} (%)</span>
        <input inputMode="decimal" value={quotites[a.tiersId] ?? ''} onChange={e => setQuotites({ ...quotites, [a.tiersId]: e.target.value.replace(',', '.') })} /></label>)}</div>}
      <div className="el-actions"><button className="lien" onClick={retour}>‹ Retour</button>
        <button className="bouton" disabled={enCours || (mode === 'NOMINATIVE' && Math.round(liste.reduce((s, b) => s + b.quotite, 0) * 100) !== 10000)}
          onClick={() => void agir(() => enregistrer({ ...d.donnees, beneficiaires: { mode, liste: mode === 'NOMINATIVE' ? liste : [] } }))}>Continuer</button></div>
    </section>);
}

function Pieces({ d, jeton, enregistrer, suivant, retour, agir, enCours }: { d: Dossier; jeton: string; enregistrer: (x: Donnees) => Promise<void>; suivant: () => void; retour: () => void; agir: (f: () => Promise<unknown>) => Promise<void>; enCours: boolean }) {
  const exigees = d.documents_exiges ?? [];
  const nom = (id: string) => { const x = d.personnes.find(y => y.id === id); return x ? `${x.prenoms ?? ''} ${x.nom}`.trim() : ''; };
  const deposer = (tiersId: string, type: string, f: File) => agir(async () => {
    const doc = await api<{ id: string }>('POST', `/public/en-ligne/dossiers/${d.id}/pieces?typeDocument=${encodeURIComponent(type)}`, f, jeton);
    await enregistrer({ ...d.donnees, pieces: [...d.donnees.pieces.filter(p => !(p.tiersId === tiersId && p.type === type)), { tiersId, type, documentId: doc.id }] });
  });
  const total = exigees.length * d.donnees.assures.length, fournies = d.donnees.pieces.filter(p => exigees.includes(p.type)).length;
  return (
    <section className="el-carte"><h2>Pièces ({fournies} / {total})</h2>
      {!exigees.length ? <p>Aucune pièce n'est demandée pour cette formule.</p> :
        <table className="tableau"><tbody>{d.donnees.assures.map(a => <Fragment key={a.tiersId}>{exigees.map(t => { const ok = d.donnees.pieces.some(p => p.tiersId === a.tiersId && p.type === t);
          return <tr key={t}><td>{nom(a.tiersId)}</td><td>{PIECES[t] ?? t.toLowerCase().replace(/_/g, ' ')}</td><td>{ok ? <span className="el-ok">✓ reçue</span> : null}</td>
            <td><label className="bouton secondaire petit">{ok ? 'Remplacer' : 'Photo ou PDF'}<input type="file" hidden accept="application/pdf,image/jpeg,image/png" disabled={enCours}
              onChange={e => { const f = e.target.files?.[0]; if (f) void deposer(a.tiersId, t, f); e.target.value = ''; }} /></label></td></tr>; })}</Fragment>)}</tbody></table>}
      <div className="el-actions"><button className="lien" onClick={retour}>‹ Retour</button><button className="bouton" disabled={fournies < total} onClick={suivant}>Continuer</button></div>
    </section>);
}

function Prime({ d, tarifer, suivant, retour, agir, enCours }: { d: Dossier; tarifer: () => Promise<void>; suivant: () => void; retour: () => void; agir: (f: () => Promise<unknown>) => Promise<void>; enCours: boolean }) {
  useEffect(() => { if (d.primeTotale === null && !d.anomalies.length) void agir(tarifer); }, []); // eslint-disable-line react-hooks/exhaustive-deps
  return (
    <section className="el-carte"><h2>Votre prime</h2>
      {d.anomalies.length ? <div className="message attention"><b>À compléter :</b><ul>{d.anomalies.map(a => <li key={a}>{a}</li>)}</ul></div>
        : d.primeTotale === null ? <div className="vide">Calcul…</div>
        : <dl className="details"><dt>Prime nette</dt><dd>{montant(d.primeNette)} GNF</dd><dt>Accessoires</dt><dd>{montant(d.accessoires)} GNF</dd><dt>Taxes</dt><dd>{montant(d.taxes)} GNF</dd>
          <dt>Prime totale</dt><dd><b>{montant(d.primeTotale)} GNF</b>, payée en une fois</dd></dl>}
      <div className="el-actions"><button className="lien" onClick={retour}>‹ Retour</button><button className="bouton" disabled={d.primeTotale === null || enCours} onClick={suivant}>Continuer</button></div>
    </section>);
}

type Appel = <T>(m: 'GET' | 'POST' | 'PUT', chemin: string, corps?: unknown) => Promise<T>;

function Recapitulatif({ d, jeton, appel, apres, agir, enCours }: { d: Dossier; jeton: string; appel: Appel; apres: () => Promise<void>; agir: (f: () => Promise<unknown>) => Promise<void>; enCours: boolean }) {
  const [doc, setDoc] = useState<string | null>(null);
  const [code, setCode] = useState('');
  const ouvrir = async (id: string) => {
    const r = await fetch(`/api/public/en-ligne/dossiers/${d.id}/documents/${id}`, { headers: { Authorization: `Bearer ${jeton}` } });
    if (r.ok) window.open(URL.createObjectURL(await r.blob()), '_blank');
  };
  return (
    <section className="el-carte"><h2>Récapitulatif</h2>
      <dl className="details"><dt>Formule</dt><dd>{d.produit} – {d.formule}</dd><dt>Personnes</dt><dd>{d.donnees.assures.length} ({d.donnees.assures.map(a => QUALITES[a.qualite]).join(', ')})</dd>
        <dt>Bénéficiaires</dt><dd>{d.donnees.beneficiaires?.mode === 'NOMINATIVE' ? 'Désignation nominative' : 'Clause type'}</dd><dt>Pièces</dt><dd>{d.donnees.pieces.length} ✓</dd>
        <dt>Prime totale</dt><dd><b>{montant(d.primeTotale)} GNF</b>, payée en une fois</dd>{d.codePrescripteur && <><dt>Code prescripteur</dt><dd>{d.codePrescripteur} ✓</dd></>}</dl>
      {!doc ? <button className="bouton" disabled={enCours} onClick={() => void agir(async () => setDoc((await appel<{ documentId: string }>('POST', `/dossiers/${d.id}/recapitulatif`)).documentId))}>Lire le récapitulatif et recevoir le code</button>
        : <><p>Lisez le <button className="lien" onClick={() => void ouvrir(doc)}>récapitulatif (PDF)</button>, puis saisissez le code reçu par SMS pour l'accepter.</p>
          <div className="el-ligne"><input inputMode="numeric" maxLength={6} value={code} onChange={e => setCode(e.target.value.replace(/\D/g, ''))} placeholder="Code" />
            <button className="bouton" disabled={code.length !== 6 || enCours} onClick={() => void agir(async () => { await appel('POST', `/dossiers/${d.id}/acceptation`, { documentId: doc, code }); await apres(); })}>J'accepte</button></div></>}
    </section>);
}

function Paiement({ d, offre, appel, apres, agir, enCours }: { d: Dossier; offre: Offre | null; appel: Appel; apres: () => Promise<void>; agir: (f: () => Promise<unknown>) => Promise<void>; enCours: boolean }) {
  const [operateur, setOperateur] = useState(offre?.operateurs[0]?.code ?? '');
  const [telephone, setTelephone] = useState('+224 ');
  const [attente, setAttente] = useState<string | null>(null);
  const simulation = import.meta.env.DEV;
  return (<div className="el-deux">
    <section className="el-carte"><h2>Récapitulatif</h2>
      <dl className="details"><dt>Formule</dt><dd>{d.produit} – {d.formule}</dd><dt>Personnes</dt><dd>{d.donnees.assures.length}</dd><dt>Prime totale</dt><dd><b>{montant(d.primeTotale)} GNF</b>, payée en une fois</dd></dl>
      <div className="message info">Votre dossier est vérifié par la cellule Canal digital ; votre carte numérique est disponible dès l'émission. En cas de rejet, vous êtes remboursé automatiquement.</div>
    </section>
    <section className="el-carte"><h2>Paiement</h2>
      {d.codePrescripteur && <p>Code prescripteur : <b>{d.codePrescripteur} ✓</b></p>}
      <div className="formulaire">
        <label className="champ"><span>Opérateur</span><select value={operateur} onChange={e => setOperateur(e.target.value)}>{offre?.operateurs.map(o => <option key={o.code} value={o.code}>{o.nom}</option>)}</select></label>
        <label className="champ"><span>Téléphone du portefeuille</span><input inputMode="tel" value={telephone} onChange={e => setTelephone(e.target.value)} /></label>
      </div>
      {attente ? <div className="message info">Validez le paiement de {montant(d.primeTotale)} GNF sur votre téléphone (référence {attente}). <button className="lien" onClick={() => void agir(apres)}>J'ai validé</button></div>
        : <button className="bouton el-payer" disabled={!operateur || telephone.replace(/\D/g, '').length < 8 || enCours}
          onClick={() => void agir(async () => {
            if (simulation) { await appel('POST', `/dossiers/${d.id}/paiement/simulation`, { operateur, telephone }); await apres(); }
            else setAttente((await appel<{ reference: string }>('POST', `/dossiers/${d.id}/paiement`, { operateur, telephone })).reference);
          })}>Payer {montant(d.primeTotale)} GNF</button>}
      {simulation && <p className="doux">Environnement d'essai : le paiement est simulé.</p>}
    </section>
  </div>);
}

function Suivi({ d, espace, nouveau }: { d: Dossier; espace: Espace | null; nouveau: () => void }) {
  const police = espace?.dossiers.find(x => x.id === d.id)?.police;
  return (
    <section className="el-carte">
      {d.statut === 'PAYE_A_EMETTRE' && <><h2>Paiement reçu</h2><p>Votre dossier {d.numero} ({montant(d.primeTotale)} GNF) est en cours de vérification par la cellule Canal digital. Vous recevrez un SMS dès l'émission de votre contrat.</p></>}
      {d.statut === 'EMIS' && <><h2>Votre contrat est émis</h2><p>Police n° <b className="code">{police}</b>. Votre carte numérique est disponible. Vous disposez d'un délai de renonciation après la souscription en ligne.</p></>}
      {d.statut === 'REJETE' && <><h2>Dossier non accepté</h2><p>{d.motifRejet}. Le paiement vous a été remboursé automatiquement.</p></>}
      {d.statut === 'EXPIRE' && <><h2>Dossier expiré</h2><p>La proposition a expiré le {date(d.expireLe)}.</p></>}
      {d.statut !== 'PAYE_A_EMETTRE' && <button className="bouton" onClick={nouveau}>Nouvelle souscription</button>}
    </section>);
}

/** AS-02 : cartes numériques (une par personne couverte), perte ou vol, carte physique sur demande. */
function MesCartes() {
  const session = lire();
  const [cartes, setCartes] = useState<CarteNumerique[] | null>(null);
  const [choisie, setChoisie] = useState(0);
  const [message, setMessage] = useState<string | null>(null);
  const charger = useCallback(() => api<CarteNumerique[]>('GET', '/public/en-ligne/cartes', undefined, session?.jeton).then(setCartes).catch(() => setCartes([])), [session?.jeton]);
  useEffect(() => { void charger(); }, [charger]);
  if (!cartes?.length) return null;
  const c = cartes[Math.min(choisie, cartes.length - 1)]!;
  const agir = async (chemin: string, corps: unknown, ok: string) => {
    try { await api('POST', `/public/en-ligne/cartes/${c.id}/${chemin}`, corps, session?.jeton); setMessage(ok); await charger(); } catch (e) { setMessage((e as Error).message); }
  };
  return (
    <section className="el-carte"><h2>Mes cartes</h2>
      <CarteNumeriqueVue c={c} />
      <div className="el-ligne">{cartes.map((x, i) => <button key={x.id} className={`bouton ${i === choisie ? '' : 'secondaire'} petit`} onClick={() => setChoisie(i)}>{x.assure.split(' ')[0]} ({x.rang})</button>)}</div>
      {message && <div className="message info">{message}</div>}
      <div className="el-ligne">
        <button className="bouton secondaire" onClick={() => { if (window.confirm('Révoquer cette carte et en émettre une nouvelle ?')) void agir('perte', { motif: 'PERTE' }, 'Carte révoquée : votre nouvelle carte numérique est affichée.'); }}>Déclarer une perte ou un vol</button>
        {c.production === 'NUMERIQUE_SEULE' && <button className="bouton secondaire" onClick={() => void agir('physique', { lieu: 'SIEGE' }, 'Carte physique demandée : vous serez prévenu par SMS dès son impression (retrait au siège).')}>Demander une carte physique</button>}
      </div>
    </section>);
}

/** SAN-RG-022 : l'assuré consulte à tout moment sa consommation et ses soldes. */
function MaConsommation() {
  const session = lire();
  const [l, setL] = useState<SoldesPersonne[] | null>(null);
  useEffect(() => { void api<SoldesPersonne[]>('GET', '/public/en-ligne/consommation', undefined, session?.jeton).then(setL).catch(() => setL([])); }, [session?.jeton]);
  if (!l?.length) return null;
  return <section className="el-carte"><h2>Ma consommation</h2>{l.map(p => <SoldesVue key={p.id} p={p} />)}</section>;
}

/** § 9.7 étape 5 : ordonnances et bons transmis à l'espace assuré, servis dans tout le réseau. */
function MesOrdonnances() {
  const session = lire();
  const [l, setL] = useState<{ id: string; nom: string; ordonnances: { id: string; numero: string; valide_jusqu_au: string; prescripteur: string; structure: string; lignes: { id: string; denomination: string; posologie: string; quantite_prescrite: number; quantite_servie: number }[] }[];
    bons: { id: string; numero: string; valide_jusqu_au: string; prescripteur: string; actes: { acteCode: string; libelle: string }[]; realises: string[] }[] }[] | null>(null);
  useEffect(() => { void api<typeof l>('GET', '/public/en-ligne/prescriptions', undefined, session?.jeton).then(setL).catch(() => setL([])); }, [session?.jeton]);
  if (!l?.length) return null;
  const fr = (d: string) => d.split('-').reverse().join('/');
  return <section className="el-carte"><h2>Mes ordonnances et bons d'examens</h2>
    {l.map(p => <div key={p.id}><h3>{p.nom}</h3>
      {p.ordonnances.map(o => <div key={o.id} className="el-prescription"><b>Ordonnance {o.numero}</b> · {o.prescripteur}, {o.structure} · valable jusqu'au {fr(o.valide_jusqu_au)}
        <ul>{o.lignes.map(x => <li key={x.id}>{x.denomination} – {x.posologie} ({x.quantite_servie}/{x.quantite_prescrite} servi)</li>)}</ul></div>)}
      {p.bons.map(b => <div key={b.id} className="el-prescription"><b>Bon {b.numero}</b> · {b.prescripteur} · valable jusqu'au {fr(b.valide_jusqu_au)}
        <ul>{b.actes.map(x => <li key={x.acteCode}>{x.libelle}{b.realises.includes(x.acteCode) ? ' – réalisé' : ''}</li>)}</ul></div>)}
    </div>)}
    <p className="doux">Présentez votre carte dans toute pharmacie ou tout laboratoire du réseau : le professionnel voit vos prescriptions en cours de validité.</p>
  </section>;
}

/** § 9.10 : carnet de santé (le sien, et celui des mineurs qu'il représente), accès, masquage, export (SAN-RG-053 à 056). */
function MonCarnet() {
  const session = lire();
  const [personnes, setPersonnes] = useState<{ tiers_id: string; nom: string }[]>([]);
  const [choix, setChoix] = useState<string | null>(null);
  const [c, setC] = useState<{ entrees: Entree[]; acces: { horodatage: string; acces_urgence: boolean; motif: string | null; refuse: boolean; qui: string; structure: string | null }[] } | null>(null);
  const [erreur, setErreur] = useState<string | null>(null);
  const charger = useCallback((id: string) => { setChoix(id); void api<typeof c>('GET', `/public/en-ligne/carnets/${id}`, undefined, session?.jeton).then(setC).catch(e => setErreur((e as Error).message)); }, [session?.jeton]);
  useEffect(() => { void api<{ tiers_id: string; nom: string }[]>('GET', '/public/en-ligne/carnets', undefined, session?.jeton).then(l => { setPersonnes(l); if (l[0]) charger(l[0].tiers_id); }).catch(() => setPersonnes([])); }, [session?.jeton, charger]);
  if (!personnes.length) return null;
  const masquer = (id: string, masque: boolean) => void api('POST', `/public/en-ligne/carnets/entrees/${id}/masquage`, { masque }, session?.jeton).then(() => choix && charger(choix)).catch(e => setErreur((e as Error).message));
  const exporter = async () => {
    const r = await fetch(`/api/public/en-ligne/carnets/${choix}/export`, { headers: { Authorization: `Bearer ${session?.jeton}` } });
    if (!r.ok) { setErreur('Export impossible'); return; }
    const u = URL.createObjectURL(await r.blob()); const a = document.createElement('a'); a.href = u; a.download = 'carnet-de-sante.pdf'; a.click(); setTimeout(() => URL.revokeObjectURL(u), 60_000);
  };
  return <section className="el-carte"><h2>Mon carnet de santé</h2>
    {personnes.length > 1 && <div className="el-onglets">{personnes.map(p => <button key={p.tiers_id} className={choix === p.tiers_id ? 'actif' : ''} onClick={() => charger(p.tiers_id)}>{p.nom}</button>)}</div>}
    {erreur && <p className="message erreur">{erreur}</p>}
    {c && <>
      {!c.entrees.length ? <p className="doux">Carnet vide : il se remplit lors de vos prises en charge.</p> : c.entrees.map(e => <Fragment key={e.id}><DetailEntree e={e} />
        {e.sensible && <button className="lien" onClick={() => masquer(e.id, !e.masque)}>{e.masque ? 'Rendre visible aux professionnels' : 'Masquer aux autres professionnels'}</button>}</Fragment>)}
      <button className="bouton secondaire" onClick={() => void exporter()}>Exporter mon carnet (PDF)</button>
      <h3>Qui a consulté ce carnet</h3>
      {!c.acces.length ? <p className="doux">Aucun accès.</p> : <ul className="el-acces">{c.acces.map((x, i) => <li key={i}>{new Date(x.horodatage).toLocaleString('fr-FR', { timeZone: 'Africa/Conakry' })} · {x.qui}{x.structure ? `, ${x.structure}` : ''}
        {x.acces_urgence ? ` · accès d'urgence : ${x.motif}` : ''}{x.refuse ? ' · refusé' : ''}</li>)}</ul>}
      <p className="doux">Seuls les professionnels agréés qui vous prennent en charge, avec votre code, et le médecin-conseil accèdent à votre carnet. Un élément sensible masqué reste visible de son auteur et peut être consulté en urgence ; vous en êtes alors averti.</p>
    </>}
  </section>;
}

/** § 9.12 : réservation d'une téléconsultation (droits vérifiés), mes rendez-vous, annulation jusqu'à 2 heures avant. */
function Teleconsultation() {
  const session = lire();
  const j = session?.jeton;
  const [creneaux, setCreneaux] = useState<{ id: string; debut: string; duree_minutes: number; medecin: string; specialite: string | null; structure: string }[]>([]);
  const [avertissement, setAvertissement] = useState('');
  const [rdv, setRdv] = useState<{ id: string; numero: string; statut: string; debut: string; medecin: string; structure: string; reference_paiement_tm: string | null; montant_tm: number; remboursement_tm: string | null; assure: string }[]>([]);
  const [cartes, setCartes] = useState<CarteNumerique[]>([]);
  const [choix, setChoix] = useState<{ creneauId: string; carteId: string; motif: string } | null>(null);
  const [message, setMessage] = useState<{ type: 'ok' | 'erreur'; texte: string } | null>(null);
  const charger = useCallback(() => {
    void api<{ creneaux: typeof creneaux; avertissement: string }>('GET', '/public/en-ligne/teleconsultation/creneaux', undefined, j).then(r => { setCreneaux(r.creneaux); setAvertissement(r.avertissement); }).catch(() => undefined);
    void api<typeof rdv>('GET', '/public/en-ligne/teleconsultation/rendez-vous', undefined, j).then(setRdv).catch(() => undefined);
    void api<CarteNumerique[]>('GET', '/public/en-ligne/cartes', undefined, j).then(setCartes).catch(() => undefined);
  }, [j]);
  useEffect(() => { charger(); }, [charger]);
  const reserver = () => choix && void api<{ numero: string; ticketModerateur: number; referencePaiement: string | null }>('POST', '/public/en-ligne/teleconsultation/rendez-vous', choix, j)
    .then(r => { setMessage({ type: 'ok', texte: `Rendez-vous ${r.numero} confirmé.${r.referencePaiement ? ` Ticket modérateur : ${montant(r.ticketModerateur)} GNF à payer à la structure, référence ${r.referencePaiement}.` : ''}` }); setChoix(null); charger(); })
    .catch(e => setMessage({ type: 'erreur', texte: (e as Error).message }));
  const annuler = (id: string) => { const motif = window.prompt('Motif de l\'annulation'); if (!motif || motif.trim().length < 3) return;
    void api('POST', `/public/en-ligne/teleconsultation/rendez-vous/${id}/annulation`, { motif }, j).then(() => { setMessage({ type: 'ok', texte: 'Rendez-vous annulé.' }); charger(); }).catch(e => setMessage({ type: 'erreur', texte: (e as Error).message })); };
  const fr = (d: string) => new Date(d).toLocaleString('fr-FR', { timeZone: 'Africa/Conakry', dateStyle: 'medium', timeStyle: 'short' });
  return <section className="el-carte"><h2>Téléconsultation</h2>
    <div className="message attention">{avertissement}</div>
    {message && <div className={`message ${message.type === 'ok' ? 'succes' : 'erreur'}`}>{message.texte}</div>}
    {!!rdv.length && <><h3>Mes rendez-vous</h3><ul className="el-acces">{rdv.map(x => <li key={x.id}><b>{x.numero}</b> · {fr(x.debut)} · {x.medecin}, {x.structure} · {x.assure} · {x.statut === 'CONFIRME' ? 'confirmé' : x.statut === 'ANNULE' ? 'annulé' : x.statut === 'REALISE' ? 'réalisé' : x.statut.toLowerCase()}
      {x.reference_paiement_tm && x.statut === 'CONFIRME' ? ` · ticket ${montant(x.montant_tm)} GNF, réf. ${x.reference_paiement_tm}` : ''}{x.remboursement_tm === 'A_REMBOURSER' ? ' · ticket à rembourser par la structure' : x.remboursement_tm === 'REMBOURSE' ? ' · ticket remboursé' : ''}
      {x.statut === 'CONFIRME' && <> <button className="lien" onClick={() => annuler(x.id)}>Annuler</button></>}</li>)}</ul></>}
    <h3>Prendre rendez-vous</h3>
    {!creneaux.length ? <p className="doux">Aucun créneau disponible pour le moment.</p> : <ul className="el-acces">{creneaux.slice(0, 30).map(cr => <li key={cr.id}>{fr(cr.debut)} ({cr.duree_minutes} min) · {cr.medecin}{cr.specialite ? `, ${cr.specialite}` : ''} · {cr.structure}{' '}
      <button className="lien" onClick={() => setChoix({ creneauId: cr.id, carteId: cartes.find(k => k.valide)?.id ?? cartes[0]?.id ?? '', motif: '' })}>Réserver</button></li>)}</ul>}
    {choix && <div className="el-prescription">
      <div className="champ"><label>Pour</label><select value={choix.carteId} onChange={e => setChoix({ ...choix, carteId: e.target.value })}>{cartes.map(k => <option key={k.id} value={k.id}>{k.assure} ({k.numero})</option>)}</select></div>
      <div className="champ"><label>Motif (facultatif)</label><input value={choix.motif} onChange={e => setChoix({ ...choix, motif: e.target.value })} /></div>
      <div className="el-actions"><button className="bouton" disabled={!choix.carteId} onClick={reserver}>Confirmer le rendez-vous</button><button className="bouton secondaire" onClick={() => setChoix(null)}>Annuler</button></div>
    </div>}
  </section>;
}

/** SAN-RG-080 : code personnel de secours, utilisé si le SMS de prise en charge n'arrive pas (coupure du réseau). */
function CodeSecours() {
  const session = lire();
  const [cartes, setCartes] = useState<CarteNumerique[]>([]);
  const [d, setD] = useState({ carteId: '', code: '' });
  const [message, setMessage] = useState<{ ok: boolean; texte: string } | null>(null);
  useEffect(() => { void api<CarteNumerique[]>('GET', '/public/en-ligne/cartes', undefined, session?.jeton).then(l => { setCartes(l); setD(x => ({ ...x, carteId: l[0]?.id ?? '' })); }).catch(() => undefined); }, [session?.jeton]);
  if (!cartes.length) return null;
  return <section className="el-carte"><h2>Code de secours et annuaire</h2>
    <p className="doux">Choisissez un code personnel de 6 chiffres : en cas de coupure, si vous ne recevez pas le SMS de prise en charge, donnez-le au professionnel de santé. Ne le communiquez à personne d'autre.</p>
    <div className="formulaire">
      <div className="champ"><label>Carte</label><select value={d.carteId} onChange={e => setD({ ...d, carteId: e.target.value })}>{cartes.map(k => <option key={k.id} value={k.id}>{k.assure} ({k.numero})</option>)}</select></div>
      <div className="champ"><label>Code de secours</label><input type="password" inputMode="numeric" maxLength={6} value={d.code} onChange={e => setD({ ...d, code: e.target.value.replace(/\D/g, '') })} /></div>
    </div>
    {message && <div className={`message ${message.ok ? 'succes' : 'erreur'}`}>{message.texte}</div>}
    <div className="el-actions"><button className="bouton" disabled={d.code.length !== 6} onClick={() => void api('POST', `/public/en-ligne/cartes/${d.carteId}/code-secours`, { code: d.code }, session?.jeton)
      .then(() => { setMessage({ ok: true, texte: 'Code de secours enregistré.' }); setD({ ...d, code: '' }); }).catch(e => setMessage({ ok: false, texte: (e as Error).message }))}>Enregistrer le code</button>
      <a className="bouton secondaire" href="/annuaire">Annuaire des partenaires</a></div>
  </section>;
}

/** CONF-RG-006 : consentements et exercice des droits sur les données personnelles depuis l'espace du client. */
function MesDonnees() {
  const session = lire();
  const [d, setD] = useState<{ consentements: { id: string; type: string; donne_le: string; retire_le: string | null }[]; demandes: { id: string; droit: string; statut: string; reclamation: string; echeance: string; reponse: string | null }[] } | null>(null);
  const [droit, setDroit] = useState('ACCES');
  const [precisions, setPrecisions] = useState('');
  const [message, setMessage] = useState<{ ok: boolean; texte: string } | null>(null);
  const charger = useCallback(() => void api<NonNullable<typeof d>>('GET', '/public/en-ligne/donnees-personnelles', undefined, session?.jeton).then(setD).catch(() => undefined), [session?.jeton]);
  useEffect(charger, [charger]);
  if (!d) return null;
  const DROITS: Record<string, string> = { ACCES: 'Obtenir une copie de mes données', RECTIFICATION: 'Corriger mes données', OPPOSITION: 'M\'opposer à un traitement', LIMITATION: 'Limiter le traitement', EFFACEMENT: 'Effacer mes données' };
  const ETATS: Record<string, string> = { RECUE: 'en cours de traitement', TRAITEE: 'traitée', REFUSEE: 'refusée (voir la réponse)' };
  return <section className="el-carte"><h2>Mes données personnelles</h2>
    <ul>{d.consentements.map(c => <li key={c.id}>Consentement {c.type === 'DONNEES_SANTE' ? 'aux données de santé' : 'aux données personnelles'} donné le {new Date(c.donne_le).toLocaleDateString('fr-FR')}{c.retire_le ? ` – retiré le ${new Date(c.retire_le).toLocaleDateString('fr-FR')}` : ''}</li>)}</ul>
    {d.demandes.map(x => <p key={x.id} className="doux">Demande {x.reclamation} : {DROITS[x.droit]?.toLowerCase()} – {ETATS[x.statut]}{x.statut === 'RECUE' ? `, réponse au plus tard le ${x.echeance.split('-').reverse().join('/')}` : ''}{x.reponse ? `. ${x.reponse}` : ''}</p>)}
    <div className="formulaire">
      <div className="champ"><label>Ma demande</label><select value={droit} onChange={e => setDroit(e.target.value)}>{Object.entries(DROITS).map(([k, v]) => <option key={k} value={k}>{v}</option>)}</select></div>
      <div className="champ"><label>Précisions</label><input value={precisions} onChange={e => setPrecisions(e.target.value)} placeholder={droit === 'RECTIFICATION' ? 'Donnée à corriger et valeur exacte' : 'Facultatif'} /></div>
    </div>
    {droit === 'EFFACEMENT' && <p className="doux">Les données que la loi nous impose de conserver (pièces comptables et dossiers de moins de dix ans) sont archivées séparément jusqu'à leur échéance ; un effacement n'est possible qu'après la fin de vos contrats et sinistres.</p>}
    {message && <div className={`message ${message.ok ? 'succes' : 'erreur'}`}>{message.texte}</div>}
    <div className="el-actions"><button className="bouton" onClick={() => void api<{ reclamation: string; echeance: string }>('POST', '/public/en-ligne/demandes-droits', { droit, precisions: precisions.trim() || undefined }, session?.jeton)
      .then(r => { setMessage({ ok: true, texte: `Demande ${r.reclamation} enregistrée : réponse au plus tard le ${r.echeance.split('-').reverse().join('/')}.` }); setPrecisions(''); charger(); })
      .catch(e => setMessage({ ok: false, texte: (e as Error).message }))}>Envoyer ma demande</button></div>
  </section>;
}

/** § 8.6 : profil entreprise du représentant habilité – effectif, mouvements, appels, paiements, rapports anonymes. */
function MonEntreprise() {
  const session = lire();
  const j = session?.jeton;
  const [contrats, setContrats] = useState<{ id: string; numero: string; souscripteur: string; gere_effectif: boolean; adherents: number }[]>([]);
  const [choix, setChoix] = useState<string | null>(null);
  const [x, setX] = useState<{ id: string; numero: string; souscripteur: string; nature_lien_collectif: string; colleges: { code: string; libelle: string }[];
    adherents: { id: string; numero_adherent: string; nom: string; college: string; date_entree: string; date_sortie: string | null; ayants_droit: number; carte: string | null; mouvement_en_attente: string | null }[];
    appels: { id: string; numero: string; montant: number; montant_recu: number; statut: string; echeance: string }[]; paiements: { cree_le: string; montant: number; reference_externe: string; appel: string }[];
    rapport: { code: string; libelle: string; personnes: number; consomme: number; prestations: number }[] } | null>(null);
  const [mvt, setMvt] = useState<{ type: 'entree' } | { type: 'sortie' | 'college'; adhesion: { id: string; nom: string } } | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const charger = useCallback((id: string) => { setChoix(id); void api<NonNullable<typeof x>>('GET', `/public/en-ligne/entreprise/contrats/${id}`, undefined, j).then(setX).catch(() => setX(null)); }, [j]);
  useEffect(() => { void api<typeof contrats>('GET', '/public/en-ligne/entreprise/contrats', undefined, j).then(l => { const g = l.filter(c => c.gere_effectif); setContrats(g); if (g[0]) charger(g[0].id); }).catch(() => undefined); }, [j, charger]);
  if (!contrats.length) return null;
  const fr = (d: string | null) => (d ? d.slice(0, 10).split('-').reverse().join('/') : '—');
  return <section className="el-carte"><h2>Mon entreprise</h2>
    {contrats.length > 1 && <div className="el-onglets">{contrats.map(c => <button key={c.id} className={choix === c.id ? 'actif' : ''} onClick={() => charger(c.id)}>{c.souscripteur}</button>)}</div>}
    {message && <div className="message succes">{message}</div>}
    {x && <>
      <p><b>{x.souscripteur}</b> – contrat {x.numero} · {x.adherents.filter(a => !a.date_sortie).length} adhérent(s)</p>
      <div className="el-actions"><button className="bouton" onClick={() => setMvt({ type: 'entree' })}>Déclarer une entrée</button></div>
      <table className="tableau"><thead><tr><th>N°</th><th>Adhérent</th><th>Collège</th><th>Ayants droit</th><th>Carte</th><th>Entrée</th><th>Sortie</th><th /></tr></thead>
        <tbody>{x.adherents.map(a => <tr key={a.id}><td className="code">{a.numero_adherent}</td><td>{a.nom}{a.mouvement_en_attente ? <><br /><small className="doux">{a.mouvement_en_attente.toLowerCase().replace('_', ' ')}</small></> : null}</td>
          <td>{a.college}</td><td>{a.ayants_droit}</td><td className="code">{a.carte ?? '—'}</td><td>{fr(a.date_entree)}</td><td>{fr(a.date_sortie)}</td>
          <td>{!a.date_sortie && <><button className="lien" onClick={() => setMvt({ type: 'sortie', adhesion: a })}>Sortie</button> · <button className="lien" onClick={() => setMvt({ type: 'college', adhesion: a })}>Collège</button></>}</td></tr>)}</tbody></table>
      <h3>Appels de prime et paiements</h3>
      <ul className="el-acces">{x.appels.map(a => <li key={a.id}>{a.numero} · {montant(a.montant)} GNF · reçu {montant(a.montant_recu)} · échéance {fr(a.echeance)} · {a.statut.toLowerCase().replace('_', ' ')}</li>)}
        {x.paiements.map((p, i) => <li key={i}>Virement {p.reference_externe} du {fr(p.cree_le)} : {montant(p.montant)} GNF ({p.appel})</li>)}</ul>
      <h3>Rapport anonyme</h3>
      <table className="tableau"><thead><tr><th>Collège</th><th>Personnes couvertes</th><th>Prestations</th><th className="nombre">Montant pris en charge</th></tr></thead>
        <tbody>{x.rapport.map(r => <tr key={r.code}><td>{r.code} – {r.libelle}</td><td>{r.personnes}</td><td>{r.prestations}</td><td className="nombre">{montant(r.consomme)}</td></tr>)}</tbody></table>
      <p className="doux">Données agrégées par collège : aucune information médicale nominative n'est communiquée à l'employeur.</p>
      <RapportsEntreprise policeId={x.id} jeton={j} />
    </>}
    {mvt && x && <Mouvement fiche={x} m={mvt} base="/public/en-ligne/entreprise" jeton={j} fermer={() => setMvt(null)} apres={m => { setMvt(null); setMessage(m); charger(x.id); }} />}
  </section>;
}

/** ETA-RG-003 : rapports trimestriels anonymes du contrat, lisibles par le représentant habilité. */
function RapportsEntreprise({ policeId, jeton }: { policeId: string; jeton?: string }) {
  const [l, setL] = useState<{ id: string; cree_le: string }[]>([]);
  useEffect(() => { void api<typeof l>('GET', `/public/en-ligne/entreprise/contrats/${policeId}/rapports`, undefined, jeton).then(setL).catch(() => setL([])); }, [policeId, jeton]);
  const ouvrir = async (id: string) => {
    const r = await fetch(`/api/public/en-ligne/entreprise/contrats/${policeId}/rapports/${id}`, { headers: { Authorization: `Bearer ${jeton}` } });
    if (r.ok) window.open(URL.createObjectURL(await r.blob()), '_blank');
  };
  return <><h3>Rapports trimestriels</h3>
    {!l.length ? <p className="doux">Le rapport du trimestre est mis à disposition le premier jour du trimestre suivant.</p>
      : <ul className="el-acces">{l.map(r => <li key={r.id}><button className="lien" onClick={() => void ouvrir(r.id)}>Rapport du {r.cree_le.slice(0, 10).split('-').reverse().join('/')}</button></li>)}</ul>}</>;
}

/** PROD-RG-035, 037 : adhésions de l'assuré – notice, consentement à la garantie décès, désignation déléguée. */
function MesAdhesions() {
  const session = lire();
  const j = session?.jeton;
  const [l, setL] = useState<{ id: string; numero_adherent: string; police: string; souscripteur: string; designation_deleguee: boolean; clause_collective: string; notice_document_id: string | null; consenti: boolean; beneficiaires: { nom: string; quotite: number }[] | null }[]>([]);
  const [code, setCode] = useState<{ id: string; type: 'consentement' | 'designation'; envoyeA: string } | null>(null);
  const [saisie, setSaisie] = useState('');
  const [message, setMessage] = useState<{ ok: boolean; texte: string } | null>(null);
  const charger = useCallback(() => void api<typeof l>('GET', '/public/en-ligne/adhesions', undefined, j).then(setL).catch(() => setL([])), [j]);
  useEffect(() => { charger(); }, [charger]);
  if (!l.length) return null;
  const erreur = (e: unknown) => setMessage({ ok: false, texte: (e as Error).message });
  const notice = async (id: string) => {
    const r = await fetch(`/api/public/en-ligne/adhesions/${id}/notice`, { headers: { Authorization: `Bearer ${j}` } });
    if (r.ok) window.open(URL.createObjectURL(await r.blob()), '_blank');
  };
  return <section className="el-carte"><h2>Mes adhésions</h2>
    {message && <div className={`message ${message.ok ? 'succes' : 'erreur'}`}>{message.texte}</div>}
    {l.map(a => <div key={a.id} className="el-prescription">
      <b>{a.souscripteur}</b> – contrat {a.police}, adhérent {a.numero_adherent}
      <div className="el-actions">{a.notice_document_id && <button className="lien" onClick={() => void notice(a.id)}>Lire la notice d'information</button>}</div>
      <div>Garantie décès : {a.consenti ? 'consentement donné' : <>consentement non donné – la garantie décès n'est pas accordée.{' '}
        <button className="lien" onClick={() => void api<{ envoyeA: string }>('POST', `/public/en-ligne/adhesions/${a.id}/consentement/code`, undefined, j).then(r => setCode({ id: a.id, type: 'consentement', envoyeA: r.envoyeA })).catch(erreur)}>Donner mon consentement</button></>}</div>
      <div>Bénéficiaires : {a.beneficiaires?.length ? a.beneficiaires.map(b => `${b.nom} (${b.quotite} %)`).join(', ') : `clause collective – ${a.clause_collective}`}
        {!a.designation_deleguee && <small className="doux"> · désignation nominative non autorisée par le souscripteur</small>}</div>
    </div>)}
    {code && <div className="el-prescription">
      <p>Code envoyé au {code.envoyeA}. En le saisissant, vous donnez votre consentement écrit à la garantie décès sur votre tête (art. 193).</p>
      <div className="champ"><label>Code</label><input inputMode="numeric" maxLength={6} value={saisie} onChange={e => setSaisie(e.target.value.replace(/\D/g, ''))} /></div>
      <div className="el-actions"><button className="bouton" disabled={saisie.length !== 6} onClick={() => void api('POST', `/public/en-ligne/adhesions/${code.id}/consentement`, { code: saisie }, j)
        .then(() => { setCode(null); setSaisie(''); setMessage({ ok: true, texte: 'Consentement enregistré : la garantie décès vous est accordée.' }); charger(); }).catch(erreur)}>Confirmer</button></div>
    </div>}
  </section>;
}


/** § 10.2 : déclaration de sinistre par le déclarant (code par SMS), suivi de ses dossiers et dépôt des pièces manquantes. */
function MesSinistres() {
  const j = lire()?.jeton;
  type Dossier = { id: string; numero: string; type: string; statut: string; victime: string; police: string; date_evenement: string; pieces: { id: string; libelle: string; recue: boolean }[] };
  const [l, setL] = useState<Dossier[]>([]);
  const [declarables, setDeclarables] = useState<{ police_id: string; police: string; victime_id: string; victime: string; souscripteur: string }[]>([]);
  const [ouvert, setOuvert] = useState(false);
  const [f, setF] = useState({ choix: '', type: 'ACCIDENT_SOINS', dateEvenement: '', lieu: '', circonstances: '' });
  const [attente, setAttente] = useState<{ declarationId: string; envoyeA: string } | null>(null);
  const [code, setCode] = useState('');
  const [message, setMessage] = useState<{ ok: boolean; texte: string } | null>(null);
  const charger = useCallback(() => {
    void api<Dossier[]>('GET', '/public/en-ligne/sinistres', undefined, j).then(setL).catch(() => setL([]));
    void api<typeof declarables>('GET', '/public/en-ligne/sinistres/declarables', undefined, j).then(setDeclarables).catch(() => setDeclarables([]));
  }, [j]);
  useEffect(() => { charger(); }, [charger]);
  if (!l.length && !declarables.length) return null;
  const erreur = (e: unknown) => setMessage({ ok: false, texte: (e as Error).message });
  const [policeId, victimeId] = f.choix.split('|');
  const envoyer = () => void api<{ declarationId: string; envoyeA: string }>('POST', '/public/en-ligne/sinistres/declarations',
    { policeId, victimeId, type: f.type, dateEvenement: f.dateEvenement, lieu: f.lieu, circonstances: f.circonstances }, j).then(setAttente).catch(erreur);
  const confirmer = () => void api<{ numero: string; existant: boolean }>('POST', `/public/en-ligne/sinistres/declarations/${attente!.declarationId}/confirmation`, { code }, j)
    .then(r => { setAttente(null); setOuvert(false); setCode(''); setMessage({ ok: true, texte: r.existant ? `Ce sinistre est déjà déclaré : dossier ${r.numero}.` : `Déclaration enregistrée : dossier ${r.numero}.` }); charger(); }).catch(erreur);
  const lettre = async (id: string) => {
    const r = await fetch(`/api/public/en-ligne/sinistres/${id}/lettre`, { headers: { Authorization: `Bearer ${j}` } });
    if (r.ok) window.open(URL.createObjectURL(await r.blob()), '_blank');
  };
  const deposer = (dossier: string, piece: string, fichier: File) => void api('POST', `/public/en-ligne/sinistres/${dossier}/pieces?pieceExigeeId=${piece}`, fichier, j)
    .then(() => { setMessage({ ok: true, texte: 'Pièce reçue.' }); charger(); }).catch(erreur);
  return <section className="el-carte"><h2>Mes sinistres</h2>
    {message && <div className={`message ${message.ok ? 'succes' : 'erreur'}`}>{message.texte}</div>}
    {l.map(d => <div key={d.id} className="el-prescription">
      <b className="code">{d.numero}</b> – {TYPES_SINISTRE[d.type] ?? d.type}, {d.victime} ({date(d.date_evenement)}) · {STATUTS_SINISTRE[d.statut]?.[0] ?? d.statut}
      {d.statut === 'REJETE' && <div className="el-actions"><button className="lien" onClick={() => void lettre(d.id)}>Lire la lettre de décision</button>
        <button className="lien" onClick={() => { const t = window.prompt('Motif de votre réclamation'); if (t && t.trim().length >= 5) void api<{ numero: string }>('POST', `/public/en-ligne/sinistres/${d.id}/reclamation`, { description: t.trim() }, j).then(r => setMessage({ ok: true, texte: `Réclamation ${r.numero} enregistrée : réponse sous 15 jours ouvrables.` })).catch(erreur); }}>Former une réclamation</button></div>}
      {d.pieces.filter(p => !p.recue).map(p => <div key={p.id}>Pièce manquante : {p.libelle}{' '}
        <label className="lien">déposer<input type="file" hidden accept="application/pdf,image/jpeg,image/png" onChange={e => { const x = e.target.files?.[0]; if (x) deposer(d.id, p.id, x); e.target.value = ''; }} /></label></div>)}
    </div>)}
    {!!declarables.length && !ouvert && <div className="el-actions"><button className="bouton" onClick={() => setOuvert(true)}>Déclarer un sinistre</button></div>}
    {ouvert && <div className="el-prescription">
      <div className="champ"><label>Contrat et victime</label><select value={f.choix} disabled={!!attente} onChange={e => setF({ ...f, choix: e.target.value })}><option value="">—</option>
        {declarables.map(x => <option key={`${x.police_id}|${x.victime_id}`} value={`${x.police_id}|${x.victime_id}`}>{x.police} – {x.victime}</option>)}</select></div>
      <div className="champ"><label>Nature</label><select value={f.type} disabled={!!attente} onChange={e => setF({ ...f, type: e.target.value })}>{Object.entries(TYPES_SINISTRE).map(([k, v]) => <option key={k} value={k}>{v}</option>)}</select></div>
      <div className="champ"><label>Date de l'événement</label><input type="date" value={f.dateEvenement} disabled={!!attente} onChange={e => setF({ ...f, dateEvenement: e.target.value })} /></div>
      <div className="champ"><label>Lieu</label><input value={f.lieu} disabled={!!attente} onChange={e => setF({ ...f, lieu: e.target.value })} /></div>
      <div className="champ"><label>Circonstances</label><textarea rows={3} value={f.circonstances} disabled={!!attente} onChange={e => setF({ ...f, circonstances: e.target.value })} /></div>
      {!attente ? <div className="el-actions"><button className="bouton" disabled={!f.choix || !f.dateEvenement || f.lieu.length < 2 || f.circonstances.length < 5} onClick={envoyer}>Recevoir le code de confirmation</button>
        <button className="lien" onClick={() => setOuvert(false)}>Annuler</button></div> : <>
        <p>Code envoyé au {attente.envoyeA}. En le saisissant, vous certifiez l'exactitude de votre déclaration.</p>
        <div className="champ"><label>Code</label><input inputMode="numeric" maxLength={6} value={code} onChange={e => setCode(e.target.value.replace(/\D/g, ''))} /></div>
        <div className="el-actions"><button className="bouton" disabled={code.length !== 6} onClick={confirmer}>Confirmer la déclaration</button></div></>}
    </div>}
  </section>;
}

/** § 10.5 : parts d'indemnité du bénéficiaire (ou de son représentant légal) : offre, acceptation par code, paiement. */
function MesIndemnites() {
  const j = lire()?.jeton;
  type Part = { id: string; numero: string; beneficiaire: string; montant: string; accepte_le: string | null; bloque_attente_tutelle: boolean; en_representation: boolean; ordre_statut: string | null; execute_le: string | null };
  const [l, setL] = useState<Part[]>([]);
  const [code, setCode] = useState<{ id: string; envoyeA: string } | null>(null);
  const [saisie, setSaisie] = useState('');
  const [message, setMessage] = useState<{ ok: boolean; texte: string } | null>(null);
  const charger = useCallback(() => void api<Part[]>('GET', '/public/en-ligne/indemnites', undefined, j).then(setL).catch(() => setL([])), [j]);
  useEffect(() => { charger(); }, [charger]);
  if (!l.length) return null;
  const erreur = (e: unknown) => setMessage({ ok: false, texte: (e as Error).message });
  const offre = async (id: string) => {
    const r = await fetch(`/api/public/en-ligne/indemnites/${id}/offre`, { headers: { Authorization: `Bearer ${j}` } });
    if (r.ok) window.open(URL.createObjectURL(await r.blob()), '_blank');
  };
  return <section className="el-carte"><h2>Mes indemnités</h2>
    {message && <div className={`message ${message.ok ? 'succes' : 'erreur'}`}>{message.texte}</div>}
    {l.map(p => <div key={p.id} className="el-prescription">
      Dossier <b className="code">{p.numero}</b> – {p.en_representation ? `part de ${p.beneficiaire} (vous êtes son représentant légal)` : 'votre part'} : <b>{montant(p.montant)} GNF</b>
      <div>{p.ordre_statut === 'EXECUTE' ? `Payée le ${date(p.execute_le)}.` : p.accepte_le ? 'Acceptée : paiement en cours.' : p.bloque_attente_tutelle ? 'En attente de la désignation du tuteur.' : 'Offre à accepter.'}</div>
      <div className="el-actions"><button className="lien" onClick={() => void offre(p.id)}>Lire l'offre</button>
        {!p.accepte_le && !p.bloque_attente_tutelle && <button className="lien" onClick={() => void api<{ envoyeA: string }>('POST', `/public/en-ligne/indemnites/${p.id}/code`, undefined, j).then(r => setCode({ id: p.id, envoyeA: r.envoyeA })).catch(erreur)}>Accepter l'offre</button>}</div>
    </div>)}
    {code && <div className="el-prescription">
      <p>Code envoyé au {code.envoyeA}. En le saisissant, vous acceptez la proposition d'indemnité.</p>
      <div className="champ"><label>Code</label><input inputMode="numeric" maxLength={6} value={saisie} onChange={e => setSaisie(e.target.value.replace(/\D/g, ''))} /></div>
      <div className="el-actions"><button className="bouton" disabled={saisie.length !== 6} onClick={() => void api('POST', `/public/en-ligne/indemnites/${code.id}/acceptation`, { code: saisie }, j)
        .then(() => { setCode(null); setSaisie(''); setMessage({ ok: true, texte: 'Offre acceptée : le paiement interviendra au plus tard 30 jours après l\'acceptation.' }); charger(); }).catch(erreur)}>Confirmer</button></div>
    </div>}
  </section>;
}
