/**
 * Portail des prestataires – professionnels de santé (maquettes PS-01 à PS-06 ; § 9.7, SAN-RG-018, 024, 090 à 092) :
 * vérification de la carte, ouverture par le code de l'assuré, urgence, hospitalisation, actes, clôture.
 */
import { useEffect, useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router-dom';
import { api, date, dateHeure, jetonCourant, montant } from '../noyau/api';
import { Carte, Champ, Chargement, Message, MessageErreur, Modale, Statut, useAvis } from '../noyau/composants';
import { useAction, useDonnees } from '../noyau/donnees';
import type { Solde } from '../pages/sante/Consommation';
import { useSession } from '../noyau/session';
import { CarnetPec } from './Carnet';
import { Dispensations, Prescrire, PrescriptionsEmises, PrescriptionsEnCours, type Dispensation, type Prescrite } from './Prescriptions';

interface Verification {
  carteId: string; numero: string; assure: string; age: number | null; police: string; valide: boolean; etat: string; motif: string | null; photoDocumentId: string | null;
  periode: { date_debut: string; date_fin: string } | null; soldes: Solde[]; carences: { garantie: string; fin: string }[]; autresContrats: string[]; cumul: boolean;
  prisesEnChargeEnCours: { id: string; numero: string; type: string; statut: string; ouverte_le: string }[];
}
interface Acte {
  id: string; acte_code: string; libelle: string; famille: string; garantie: string; montant: string; part_compagnie: string; ticket_moderateur: string; part_non_couverte: string;
  statut: string; motif: string | null; consultation_controle: boolean; urgent: boolean; realise_le: string; realise_par: string;
}
interface Accord { id: string; type: string; motif: string; montant_estime: string | null; statut: string; demande_le: string; decide_le: string | null; motivation: string | null }
interface FichePec {
  id: string; numero: string; type: string; statut: string; ouverte_le: string; provisoire_jusqu_au: string | null; acces_carnet_jusqu_au: string; code_assure_verifie: boolean;
  confirmee_le: string | null; motif_urgence: string | null; qualification_accident: boolean; accident_statut: string | null; circonstances_accident: string | null;
  carte: string; assure: string; prestataire: string; ouverte_par: string; motif_annulation: string | null;
  actes: Acte[]; accords: Accord[]; dispensations: Dispensation[]; ordonnances: Prescrite[]; bons: Prescrite[]; totaux: { montant: number; partCompagnie: number; ticketModerateur: number; partNonCouverte: number };
  hospitalisation: { date_entree: string; duree_prevue_jours: number; devis: string; prolongations: { jours: number; montant: number }[] | null; date_sortie: string | null; ecart_devis: string | null } | null;
}
export const STATUTS_PEC: Record<string, [string, string]> = {
  OUVERTE: ['Ouverte', 'bleu'], PROVISOIRE: ['Provisoire', 'orange'], CLOTUREE: ['Clôturée', 'vert'], ANNULEE: ['Annulée', 'gris'], REJETEE: ['Rejetée', 'rouge'],
};
export const STATUTS_ACTE_PUBLIC: Record<string, [string, string]> = {
  RESERVE: ['Réservé', 'bleu'], EN_ATTENTE_ACCORD: ['Accord en attente', 'orange'], VALIDE: ['Validé', 'vert'], ANNULE: ['Retiré', 'gris'], REJETE: ['Rejeté', 'rouge'],
};
const STATUTS_ACTE: Record<string, [string, string]> = {
  RESERVE: ['Réservé', 'bleu'], EN_ATTENTE_ACCORD: ['Accord en attente', 'orange'], VALIDE: ['Validé', 'vert'], ANNULE: ['Retiré', 'gris'], REJETE: ['Rejeté', 'rouge'],
};
export const STATUTS_ACCORD: Record<string, [string, string]> = {
  DEMANDE: ['Demandé', 'orange'], COMPLEMENT_DEMANDE: ['Complément demandé', 'violet'], ACCORDE: ['Accordé', 'vert'], REFUSE: ['Refusé', 'rouge'],
};
export const TYPES_ACCORD: Record<string, string> = {
  ACTE: 'Acte', HOSPITALISATION: 'Hospitalisation', PROLONGATION: 'Prolongation', ECART_DEVIS: 'Écart sur devis', ACCIDENT: 'Qualification « accident »', URGENCE: 'Urgence à confirmer',
};
const TYPES_PEC: Record<string, string> = { STANDARD: 'Consultation / soins', URGENCE: 'Urgence', HOSPITALISATION: 'Hospitalisation', TELECONSULTATION: 'Téléconsultation', MODE_DEGRADE: 'Mode dégradé' };
export const StatutDe = ({ table, v }: { table: Record<string, [string, string]>; v: string }) => <Statut couleur={table[v]?.[1]}>{table[v]?.[0] ?? v}</Statut>;

/** SAN-RG-018 : la photo vient du serveur, pas de la carte. */
export function Photo({ carteId }: { carteId: string }) {
  const [url, setUrl] = useState<string | null>(null);
  useEffect(() => {
    let u: string | null = null;
    void fetch(`/api/portail/cartes/${carteId}/photo`, { headers: { Authorization: `Bearer ${jetonCourant()}` } })
      .then(r => (r.ok ? r.blob() : null)).then(b => { if (b) { u = URL.createObjectURL(b); setUrl(u); } });
    return () => { if (u) URL.revokeObjectURL(u); };
  }, [carteId]);
  return <div className="ps-photo">{url ? <img src={url} alt="Photo de l'assuré" /> : <span>Aucune photo au dossier</span>}</div>;
}

/** PS-01 et PS-02 : vérifier la carte, puis ouvrir la prise en charge avec le code de l'assuré. */
export function PageVerification() {
  const [numero, setNumero] = useState('');
  const [v, setV] = useState<Verification | null>(null);
  const [envoye, setEnvoye] = useState<string | null>(null);
  const [code, setCode] = useState('');
  const [accident, setAccident] = useState(false);
  const [circonstances, setCirconstances] = useState('');
  const [modale, setModale] = useState<'urgence' | 'hospitalisation' | null>(null);
  const a = useAction();
  const aller = useNavigate();
  const verifier = () => a.executer(async () => {
    setV(null); setEnvoye(null); setCode('');
    const s = numero.trim();
    setV(await api<Verification>('GET', `/portail/cartes/verification?${/^[0-9]/.test(s) ? 'numero' : 'jeton'}=${encodeURIComponent(s)}`));
  });
  const envoyer = () => a.executer(async () => setEnvoye((await api<{ envoyeA: string }>('POST', `/portail/cartes/${v!.carteId}/code`)).envoyeA));
  const ouvrir = () => a.executer(async () => {
    const p = await api<{ id: string }>('POST', '/portail/prises-en-charge', { carteId: v!.carteId, code, accident: accident ? { circonstances } : undefined });
    aller(`/prestataire/prises-en-charge/${p.id}`);
  });
  const ouverts = v?.soldes.filter(s => s.niveau === 'GARANTIE') ?? [];
  const personne = v?.soldes.find(s => s.niveau === 'PERSONNE');
  return (<>
    <div className="pp-titre"><h1>Vérifier une carte</h1></div>
    <div className="grille ps-verif">
      <Carte titre="Scanner ou saisir" repere={1}>
        <div className="ps-scan">Lecteur de QR code : le jeton lu s'inscrit dans le champ ci-dessous</div>
        <Champ libelle="Numéro de carte ou jeton du QR code">
          <input value={numero} onChange={e => setNumero(e.target.value)} onKeyDown={e => { if (e.key === 'Enter') void verifier(); }} placeholder="1010100012526 04-00" autoFocus />
        </Champ>
        <div className="boutons"><button className="bouton" disabled={!numero.trim() || a.enCours} onClick={() => void verifier()}>Vérifier</button></div>
      </Carte>
      <Carte titre="Résultat" repere={2}>
        <MessageErreur erreur={a.erreur} />
        {!v ? <div className="vide">Scannez la carte de l'assuré.</div> : <>
          <div className="ps-identite">
            <Photo carteId={v.carteId} />
            <dl className="ps-dl">
              <dt>Assuré</dt><dd><b>{v.assure}</b>{v.age !== null ? `, ${v.age} ans` : ''}</dd>
              <dt>Police</dt><dd className="code">{v.police}</dd>
              <dt>Statut</dt><dd>{v.valide ? <Statut couleur="vert">Droits ouverts</Statut> : <Statut couleur="rouge">{v.etat === 'REVOQUEE' ? 'Carte révoquée' : 'Droits fermés'}</Statut>}</dd>
              {v.periode && <><dt>Couvert jusqu'au</dt><dd>{date(v.periode.date_fin)}</dd></>}
            </dl>
          </div>
          {!v.valide ? <Message type="erreur" titre="Prise en charge refusée">{v.motif}</Message> : <>
            <p className="doux">Comparez la photo affichée (issue du serveur) avec la personne présente.</p>
            {v.cumul && <Message type="attention" titre="Cumul de contrats">assuré aussi couvert par {v.autresContrats.join(', ')}. Les frais de soins ne sont payés qu'une fois : le contrat collectif d'abord, l'autre en complément, dans la limite des frais réels. La répartition s'affiche sur chaque acte (SAN-RG-093).</Message>}
            <table className="tableau"><thead><tr><th>Garantie</th><th className="nombre">Solde</th><th>Actes</th><th>Carence</th></tr></thead><tbody>
              {personne && <tr><td><b>Plafond annuel</b></td><td className="nombre">{personne.disponible === null ? '—' : montant(personne.disponible)}</td><td>{personne.actesMax ? `${personne.actes} / ${personne.actesMax}` : personne.actes}</td><td /></tr>}
              {ouverts.map(s => { const c = v.carences.find(x => x.garantie === s.garantie); return (
                <tr key={s.garantie}><td>{s.garantie}</td><td className="nombre">{s.disponible === null ? 'Sans plafond' : montant(s.disponible)}</td><td>{s.actesMax ? `${s.actes} / ${s.actesMax}` : '—'}</td>
                  <td>{c ? <><Statut couleur="gris">Carence</Statut> jusqu'au {date(c.fin)}</> : 'Acquise'}</td></tr>); })}
            </tbody></table>
            {!!v.prisesEnChargeEnCours.length && <Message titre="Déjà ouverte ici">{v.prisesEnChargeEnCours.map(p => <Link key={p.id} to={`/prestataire/prises-en-charge/${p.id}`}> {p.numero}</Link>)}</Message>}
          </>}
        </>}
      </Carte>
    </div>
    {v?.valide && <Carte titre="Ouvrir la prise en charge" repere={3}>
      {!envoye ? <>
        <p>Un code à usage unique est envoyé à l'assuré (ou à son représentant légal pour un mineur) : il prouve sa présence.</p>
        <div className="boutons"><button className="bouton" disabled={a.enCours} onClick={() => void envoyer()}>Envoyer le code à l'assuré</button>
          <button className="bouton secondaire" onClick={() => setModale('hospitalisation')}>Hospitalisation…</button></div>
      </> : <>
        <p>Code envoyé au {envoye}. Saisissez le code que l'assuré vous communique :</p>
        <div className="formulaire" style={{ ['--colonnes' as string]: 2 }}>
          <Champ libelle="Code de l'assuré"><input className="ps-code" inputMode="numeric" maxLength={6} value={code} onChange={e => setCode(e.target.value.replace(/\D/g, ''))} /></Champ>
          <Champ libelle="Qualification"><label className="case"><input type="checkbox" checked={accident} onChange={e => setAccident(e.target.checked)} /> Acte lié à un accident</label></Champ>
          {accident && <Champ libelle="Circonstances de l'accident" large aide="Sans déclaration de sinistre rattachée, la prise en charge est soumise au médecin-conseil (SAN-RG-092)."><textarea rows={2} value={circonstances} onChange={e => setCirconstances(e.target.value)} /></Champ>}
        </div>
        <div className="boutons"><button className="bouton" disabled={code.length !== 6 || (accident && circonstances.trim().length < 3) || a.enCours} onClick={() => void ouvrir()}>Ouvrir la prise en charge</button>
          <button className="lien" onClick={() => void envoyer()}>Renvoyer un code</button>
          <button className="bouton secondaire" onClick={() => setModale('hospitalisation')}>Hospitalisation…</button></div>
      </>}
    </Carte>}
    {v?.valide && <Message type="attention">Assuré inconscient ou sans téléphone ? Utilisez la <button className="lien" onClick={() => setModale('urgence')}>prise en charge d'urgence</button>.</Message>}
    {modale === 'urgence' && v && <Urgence v={v} fermer={() => setModale(null)} />}
    {modale === 'hospitalisation' && v && <Hospitalisation v={v} code={code} envoye={!!envoye} envoyer={envoyer} fermer={() => setModale(null)} />}
  </>);
}

/** PS-05 : urgence sans code (SAN-RG-090). */
function Urgence({ v, fermer }: { v: Verification; fermer: () => void }) {
  const [motif, setMotif] = useState('');
  const [photo, setPhoto] = useState(false);
  const a = useAction();
  const aller = useNavigate();
  return (
    <Modale titre="Prise en charge d'urgence" fermer={fermer}>
      <Message type="attention">Réservée au médecin, quand l'assuré ne peut ni recevoir ni transmettre le code. Provisoire 72 heures : confirmée par l'assuré ou le médecin-conseil, sinon les actes non urgents sont rejetés.</Message>
      <div className="formulaire" style={{ ['--colonnes' as string]: 1 }}>
        <Champ libelle="Motif de l'urgence"><textarea rows={3} value={motif} onChange={e => setMotif(e.target.value)} placeholder="Patient inconscient, admis aux urgences…" /></Champ>
        <Champ libelle="Identité"><label className="case"><input type="checkbox" checked={photo} onChange={e => setPhoto(e.target.checked)} /> J'ai comparé la photo de {v.assure} avec le patient</label></Champ>
      </div>
      <MessageErreur erreur={a.erreur} />
      <div className="boutons"><button className="bouton" disabled={motif.trim().length < 3 || !photo || a.enCours}
        onClick={() => void a.executer(async () => { const p = await api<{ id: string }>('POST', '/portail/prises-en-charge/urgence', { carteId: v.carteId, motif, photoComparee: photo }); aller(`/prestataire/prises-en-charge/${p.id}`); })}>Ouvrir l'urgence</button>
        <button className="bouton secondaire" onClick={fermer}>Annuler</button></div>
    </Modale>
  );
}

/** PS-06 : ouverture d'une hospitalisation (code de l'assuré, devis, accord préalable). */
function Hospitalisation({ v, code: codeInitial, envoye, envoyer, fermer }: { v: Verification; code: string; envoye: boolean; envoyer: () => Promise<unknown>; fermer: () => void }) {
  const [d, setD] = useState({ dateEntree: new Date().toISOString().slice(0, 10), dureePrevueJours: '3', devis: '', motif: '', code: codeInitial });
  const a = useAction();
  const aller = useNavigate();
  const maj = (k: keyof typeof d) => (e: { target: { value: string } }) => setD({ ...d, [k]: e.target.value });
  return (
    <Modale titre={`Hospitalisation de ${v.assure}`} fermer={fermer}>
      <div className="formulaire" style={{ ['--colonnes' as string]: 2 }}>
        <Champ libelle="Date d'entrée"><input type="date" value={d.dateEntree} onChange={maj('dateEntree')} /></Champ>
        <Champ libelle="Durée prévue (jours)"><input type="number" min={1} value={d.dureePrevueJours} onChange={maj('dureePrevueJours')} /></Champ>
        <Champ libelle="Devis (GNF)"><input inputMode="numeric" value={d.devis} onChange={e => setD({ ...d, devis: e.target.value.replace(/\D/g, '') })} /></Champ>
        <Champ libelle="Code de l'assuré" aide={envoye ? undefined : <button className="lien" onClick={() => void envoyer()}>Envoyer le code</button>}>
          <input inputMode="numeric" maxLength={6} value={d.code} onChange={e => setD({ ...d, code: e.target.value.replace(/\D/g, '') })} /></Champ>
        <Champ libelle="Motif médical" large><textarea rows={2} value={d.motif} onChange={maj('motif')} /></Champ>
      </div>
      <p className="doux">Les compteurs sont réservés sur le devis ; l'hospitalisation est couverte après l'accord du médecin-conseil. Accès au carnet pendant le séjour plus 24 heures.</p>
      <MessageErreur erreur={a.erreur} />
      <div className="boutons"><button className="bouton" disabled={!d.devis || d.code.length !== 6 || d.motif.trim().length < 3 || a.enCours}
        onClick={() => void a.executer(async () => {
          const p = await api<{ id: string }>('POST', '/portail/prises-en-charge/hospitalisation', { carteId: v.carteId, code: d.code, dateEntree: d.dateEntree, dureePrevueJours: Number(d.dureePrevueJours), devis: Number(d.devis), motif: d.motif });
          aller(`/prestataire/prises-en-charge/${p.id}`);
        })}>Ouvrir et demander l'accord</button><button className="bouton secondaire" onClick={fermer}>Annuler</button></div>
    </Modale>
  );
}

/** Prises en charge de la structure (CA-SAN-09 : chacune au nom de son professionnel). */
export function PagePrisesEnCharge() {
  const [tous, setTous] = useState(false);
  const l = useDonnees<{ id: string; numero: string; type: string; statut: string; ouverte_le: string; assure: string; carte: string; ouverte_par: string }[]>(`/portail/prises-en-charge${tous ? '?tous=1' : ''}`);
  return (<>
    <div className="pp-titre"><h1>Prises en charge</h1><label className="case"><input type="checkbox" checked={tous} onChange={e => setTous(e.target.checked)} /> Afficher aussi les clôturées</label>
      <Link className="bouton" to="/prestataire/verification">Vérifier une carte</Link></div>
    <Carte>
      {l.erreur ? <MessageErreur erreur={l.erreur} /> : !l.donnees ? <Chargement /> : !l.donnees.length ? <div className="vide">Aucune prise en charge en cours dans la structure.</div> :
        <table className="tableau"><thead><tr><th>Numéro</th><th>Assuré</th><th>Type</th><th>Ouverte</th><th>Par</th><th>Statut</th></tr></thead>
          <tbody>{l.donnees.map(p => <tr key={p.id}><td><Link className="code" to={`/prestataire/prises-en-charge/${p.id}`}>{p.numero}</Link></td><td>{p.assure}<br /><small className="doux">{p.carte}</small></td>
            <td>{TYPES_PEC[p.type] ?? p.type}</td><td>{dateHeure(p.ouverte_le)}</td><td className="code">{p.ouverte_par}</td><td><StatutDe table={STATUTS_PEC} v={p.statut} /></td></tr>)}</tbody></table>}
    </Carte>
  </>);
}

/** PS-03, PS-04, PS-06 : actes, accords, hospitalisation, clôture. */
export function PageFichePec() {
  const { id } = useParams();
  const f = useDonnees<FichePec>(`/portail/prises-en-charge/${id}`);
  const actes = useDonnees<{ code: string; libelle: string; famille: string }[]>('/portail/actes');
  const [saisie, setSaisie] = useState({ acteCode: '', montant: '', urgent: false, motifAccord: '' });
  const [modale, setModale] = useState<'annuler' | 'prolongation' | 'sortie' | 'confirmer' | null>(null);
  const a = useAction();
  const { avis, Avis } = useAvis();
  const { moi } = useSession();
  const profils = new Set(moi?.profils.map(x => x.code));
  const prescripteur = profils.has('MEDECIN_PRESCRIPTEUR'), pharmacien = profils.has('PHARMACIEN');
  if (f.erreur) return <MessageErreur erreur={f.erreur} />;
  if (!f.donnees) return <Chargement />;
  const p = f.donnees;
  const enCours = ['OUVERTE', 'PROVISOIRE'].includes(p.statut);
  const nonConfirmee = p.statut === 'OUVERTE' && !p.code_assure_verifie && !p.confirmee_le;
  const ajouter = () => a.executer(async () => {
    await api('POST', `/portail/prises-en-charge/${p.id}/actes`, { acteCode: saisie.acteCode, montant: saisie.montant ? Number(saisie.montant) : undefined, urgent: saisie.urgent || undefined,
      accordPrealable: saisie.motifAccord.trim().length >= 3 ? { motif: saisie.motifAccord } : undefined });
    setSaisie({ acteCode: '', montant: '', urgent: false, motifAccord: '' }); await f.recharger();
  });
  const cloturer = () => a.executer(async () => {
    const t = await api<{ partCompagnie: number; ticketModerateur: number; facture: { numero: string; statut: string; motif: string | null } | null }>('POST', `/portail/prises-en-charge/${p.id}/cloture`);
    avis(`Prise en charge clôturée : ${montant(t.partCompagnie)} GNF à la charge de la Compagnie, ${montant(t.ticketModerateur)} GNF de ticket modérateur à encaisser. ${
      !t.facture ? 'Aucune facture (rien à la charge de la Compagnie).' : t.facture.statut === 'CONFORME' ? `Facture ${t.facture.numero} conforme.` : `Facture ${t.facture.numero} : ${t.facture.motif}.`}`); await f.recharger();
  });
  return (<>
    <div className="pp-titre"><h1>{p.type === 'HOSPITALISATION' ? 'Hospitalisation – ' : ''}{p.numero} · {p.assure}</h1><StatutDe table={STATUTS_PEC} v={p.statut} />
      <Link to="/prestataire/prises-en-charge" className="lien">← Prises en charge</Link></div>
    {p.statut === 'PROVISOIRE' && <Message type="attention" titre="Urgence provisoire">à confirmer avant le {dateHeure(p.provisoire_jusqu_au)} par l'assuré (code) ou par le médecin-conseil. Motif : {p.motif_urgence}
      {' '}<button className="lien" onClick={() => setModale('confirmer')}>Confirmer avec le code de l'assuré</button></Message>}
    {nonConfirmee && <Message type="erreur">Urgence non confirmée : les actes non urgents ont été rejetés ; seule la clôture reste possible.</Message>}
    {p.accident_statut === 'A_EXAMINER' && <Message type="attention" titre="Accident">sans déclaration de sinistre rattachée : soumis au médecin-conseil, les actes restent en attente de sa décision.</Message>}
    <div className="grille cote">
      <Carte titre="Actes" repere={1}>
        {!p.actes.length ? <div className="vide">{pharmacien ? 'Les médicaments délivrés figurent ci-dessous.' : 'Aucun acte saisi.'}</div> :
          <table className="tableau"><thead><tr><th>Acte</th><th className="nombre">Tarif</th><th className="nombre">Part Compagnie</th><th className="nombre">Ticket mod.</th><th className="nombre">Non couvert</th><th>Statut</th><th /></tr></thead>
            <tbody>{p.actes.map(x => <tr key={x.id}><td><span className="code">{x.acte_code}</span> {x.libelle}{x.urgent ? ' · urgent' : ''}<br /><small className="doux">{x.garantie} · {x.realise_par}{x.motif ? ` · ${x.motif}` : ''}</small></td>
              <td className="nombre">{montant(x.montant)}</td><td className="nombre">{montant(x.part_compagnie)}</td><td className="nombre">{montant(x.ticket_moderateur)}</td><td className="nombre">{montant(x.part_non_couverte)}</td>
              <td><StatutDe table={STATUTS_ACTE} v={x.statut} /></td>
              <td>{enCours && ['RESERVE', 'EN_ATTENTE_ACCORD'].includes(x.statut) && <button className="lien" onClick={() => void a.executer(async () => { await api('POST', `/portail/prises-en-charge/${p.id}/actes/${x.id}/retrait`, { motif: 'Saisi par erreur' }); await f.recharger(); })}>Retirer</button>}</td></tr>)}
              <tr className="total"><td>Total</td><td className="nombre">{montant(p.totaux.montant)}</td><td className="nombre">{montant(p.totaux.partCompagnie)}</td><td className="nombre">{montant(p.totaux.ticketModerateur)}</td><td className="nombre">{montant(p.totaux.partNonCouverte)}</td><td colSpan={2} /></tr>
            </tbody></table>}
        {enCours && !nonConfirmee && !pharmacien && <div className="ps-saisie">
          <div className="formulaire" style={{ ['--colonnes' as string]: 3 }}>
            <Champ libelle="Acte (nomenclature)"><select value={saisie.acteCode} onChange={e => setSaisie({ ...saisie, acteCode: e.target.value })}>
              <option value="">Choisir…</option>{actes.donnees?.map(x => <option key={x.code} value={x.code}>{x.code} – {x.libelle}</option>)}</select></Champ>
            <Champ libelle="Montant (GNF)" aide="Le tarif conventionné de la structure s'applique s'il existe"><input inputMode="numeric" value={saisie.montant} onChange={e => setSaisie({ ...saisie, montant: e.target.value.replace(/\D/g, '') })} /></Champ>
            <Champ libelle="Accord préalable" aide="Motif transmis au médecin-conseil si l'acte l'exige"><input value={saisie.motifAccord} onChange={e => setSaisie({ ...saisie, motifAccord: e.target.value })} /></Champ>
            {p.statut === 'PROVISOIRE' && <Champ libelle="Urgence"><label className="case"><input type="checkbox" checked={saisie.urgent} onChange={e => setSaisie({ ...saisie, urgent: e.target.checked })} /> Acte urgent</label></Champ>}
          </div>
          <div className="boutons"><button className="bouton" disabled={!saisie.acteCode || a.enCours} onClick={() => void ajouter()}>Ajouter l'acte</button></div>
        </div>}
        <MessageErreur erreur={a.erreur} />
      </Carte>
      <div className="grille">
        <Carte titre="Prise en charge">
          <dl className="ps-dl">
            <dt>Carte</dt><dd className="code">{p.carte}</dd>
            <dt>Ouverte</dt><dd>{dateHeure(p.ouverte_le)} par {p.ouverte_par}</dd>
            <dt>Code de l'assuré</dt><dd>{p.code_assure_verifie ? 'Vérifié' : 'Non (urgence)'}</dd>
            <dt>Accès au carnet</dt><dd>jusqu'au {dateHeure(p.acces_carnet_jusqu_au)}</dd>
            {p.qualification_accident && <><dt>Accident</dt><dd>{p.circonstances_accident} · <StatutDe table={{ A_EXAMINER: ['À examiner', 'orange'], RATTACHE: ['Déclaration rattachée', 'vert'], CONFIRME: ['Confirmé', 'vert'], REQUALIFIE: ['Requalifié', 'rouge'] }} v={p.accident_statut ?? ''} /></dd></>}
            {p.motif_annulation && <><dt>Annulation</dt><dd>{p.motif_annulation}</dd></>}
          </dl>
          <Message>Un confrère agréé de la structure peut poursuivre cette prise en charge ; chaque action reste à son nom.</Message>
        </Carte>
        {p.hospitalisation && <Carte titre="Séjour">
          <dl className="ps-dl">
            <dt>Entrée</dt><dd>{date(p.hospitalisation.date_entree)}</dd>
            <dt>Durée prévue</dt><dd>{p.hospitalisation.duree_prevue_jours} jours</dd>
            <dt>Devis</dt><dd>{montant(p.hospitalisation.devis)} GNF</dd>
            {p.hospitalisation.prolongations?.map((x, i) => <span key={i} style={{ display: 'contents' }}><dt>Prolongation</dt><dd>{x.jours} j · {montant(x.montant)} GNF</dd></span>)}
            <dt>Sortie</dt><dd>{p.hospitalisation.date_sortie ? `${date(p.hospitalisation.date_sortie)} · écart ${montant(p.hospitalisation.ecart_devis)} GNF` : '—'}</dd>
          </dl>
          {p.statut === 'OUVERTE' && !p.hospitalisation.date_sortie && <div className="boutons"><button className="bouton secondaire" onClick={() => setModale('prolongation')}>Demander une prolongation</button><button className="bouton secondaire" onClick={() => setModale('sortie')}>Enregistrer la sortie</button></div>}
        </Carte>}
        {!!p.accords.length && <Carte titre="Accords du médecin-conseil">
          {p.accords.map(x => <div key={x.id} className="ps-accord"><div><b>{TYPES_ACCORD[x.type] ?? x.type}</b> <StatutDe table={STATUTS_ACCORD} v={x.statut} /></div>
            <small className="doux">{x.motif}{x.montant_estime ? ` · ${montant(x.montant_estime)} GNF` : ''} · {dateHeure(x.demande_le)}</small>{x.motivation && <div>« {x.motivation} »</div>}</div>)}
        </Carte>}
      </div>
    </div>
    <CarnetPec pecId={p.id} praticien={prescripteur} executant={!prescripteur && !pharmacien} bons={p.bons.map(b => ({ id: b.id, numero: b.numero }))} />
    <PrescriptionsEmises ordonnances={p.ordonnances} bons={p.bons} />
    {enCours && !nonConfirmee && prescripteur && <Prescrire pecId={p.id} apres={m => { avis(m); void f.recharger(); }} />}
    {!prescripteur && <PrescriptionsEnCours key={`${p.id}-${p.dispensations.length}-${p.actes.length}`} pecId={p.id} pharmacien={pharmacien} actif={p.statut === 'OUVERTE' && p.code_assure_verifie} apres={m => { avis(m); void f.recharger(); }} />}
    <Dispensations liste={p.dispensations} />
    {enCours && <div className="boutons">
      <button className="bouton" disabled={p.statut !== 'OUVERTE' || a.enCours} onClick={() => void cloturer()}>Clôturer la prise en charge</button>
      <button className="bouton secondaire" onClick={() => setModale('annuler')}>Annuler la prise en charge</button>
      <span className="doux">La facture de la prestation est générée à la clôture.</span>
    </div>}
    {modale === 'annuler' && <Saisie titre="Annuler la prise en charge" champs={[['motif', 'Motif', 'texte']]} fermer={() => setModale(null)}
      envoyer={d => api('POST', `/portail/prises-en-charge/${p.id}/annulation`, d)} apres={() => { setModale(null); avis('Prise en charge annulée, compteurs libérés.'); void f.recharger(); }} />}
    {modale === 'prolongation' && <Saisie titre="Prolongation du séjour" champs={[['jours', 'Jours supplémentaires', 'nombre'], ['montant', 'Devis complémentaire (GNF)', 'nombre'], ['motif', 'Motif médical', 'texte']]} fermer={() => setModale(null)}
      envoyer={d => api('POST', `/portail/prises-en-charge/${p.id}/prolongation`, d)} apres={() => { setModale(null); avis('Prolongation demandée au médecin-conseil.'); void f.recharger(); }} />}
    {modale === 'sortie' && <Saisie titre="Sortie du patient" champs={[['dateSortie', 'Date de sortie', 'date'], ['montantFacture', 'Facture du séjour (GNF)', 'nombre']]} fermer={() => setModale(null)}
      envoyer={d => api<{ soumisMedecinConseil: boolean }>('POST', `/portail/prises-en-charge/${p.id}/sortie`, d)}
      apres={r => { setModale(null); avis((r as { soumisMedecinConseil: boolean }).soumisMedecinConseil ? 'Écart au-delà du seuil : soumis au médecin-conseil.' : 'Sortie enregistrée.'); void f.recharger(); }} />}
    {modale === 'confirmer' && <Confirmation pec={p} fermer={() => setModale(null)} apres={() => { setModale(null); avis('Urgence confirmée par l\'assuré.'); void f.recharger(); }} />}
    <Avis />
  </>);
}

function Confirmation({ pec, fermer, apres }: { pec: FichePec; fermer: () => void; apres: () => void }) {
  const [envoye, setEnvoye] = useState<string | null>(null);
  const [code, setCode] = useState('');
  const a = useAction();
  return (
    <Modale titre="Confirmer l'urgence" fermer={fermer}>
      {!envoye ? <div className="boutons"><button className="bouton" onClick={() => void a.executer(async () => {
        const v = await api<{ carteId: string }>('GET', `/portail/cartes/verification?numero=${encodeURIComponent(pec.carte)}`);
        setEnvoye((await api<{ envoyeA: string }>('POST', `/portail/cartes/${v.carteId}/code`)).envoyeA);
      })}>Envoyer le code à l'assuré</button></div> : <>
        <p>Code envoyé au {envoye}.</p>
        <Champ libelle="Code de l'assuré"><input className="ps-code" inputMode="numeric" maxLength={6} value={code} onChange={e => setCode(e.target.value.replace(/\D/g, ''))} /></Champ>
        <div className="boutons"><button className="bouton" disabled={code.length !== 6 || a.enCours} onClick={() => void a.executer(async () => { await api('POST', `/portail/prises-en-charge/${pec.id}/confirmation`, { code }); apres(); })}>Confirmer</button></div>
      </>}
      <MessageErreur erreur={a.erreur} />
    </Modale>
  );
}

/** Petit formulaire générique en modale. */
function Saisie({ titre, champs, fermer, envoyer, apres }: { titre: string; champs: [string, string, 'texte' | 'nombre' | 'date'][]; fermer: () => void; envoyer: (d: Record<string, unknown>) => Promise<unknown>; apres: (r: unknown) => void }) {
  const [d, setD] = useState<Record<string, string>>({});
  const a = useAction();
  const complet = champs.every(([k]) => (d[k] ?? '').trim().length > 0);
  return (
    <Modale titre={titre} fermer={fermer}>
      <div className="formulaire" style={{ ['--colonnes' as string]: 1 }}>
        {champs.map(([k, l, t]) => <Champ key={k} libelle={l}>{t === 'texte' ? <textarea rows={2} value={d[k] ?? ''} onChange={e => setD({ ...d, [k]: e.target.value })} />
          : <input type={t === 'date' ? 'date' : 'text'} inputMode={t === 'nombre' ? 'numeric' : undefined} value={d[k] ?? ''} onChange={e => setD({ ...d, [k]: t === 'nombre' ? e.target.value.replace(/\D/g, '') : e.target.value })} />}</Champ>)}
      </div>
      <MessageErreur erreur={a.erreur} />
      <div className="boutons"><button className="bouton" disabled={!complet || a.enCours} onClick={() => void a.executer(async () => {
        const corps = Object.fromEntries(champs.map(([k, , t]) => [k, t === 'nombre' ? Number(d[k]) : d[k]]));
        apres(await envoyer(corps));
      })}>Enregistrer</button><button className="bouton secondaire" onClick={fermer}>Annuler</button></div>
    </Modale>
  );
}
