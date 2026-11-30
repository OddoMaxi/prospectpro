/**
 * Portail – téléconsultation du médecin (§ 9.12 ; SAN-RG-071 à 077) : agenda, début avec le code de l'assuré, appel
 * lancé par la plateforme (WhatsApp vidéo, bascule téléphonique), clôture confirmée par l'assuré.
 */
import { useState } from 'react';
import { Link } from 'react-router-dom';
import { api, dateHeure, montant } from '../noyau/api';
import { Carte, Champ, Chargement, Message, MessageErreur, Modale, Statut, useAvis } from '../noyau/composants';
import { useAction, useDonnees } from '../noyau/donnees';
import { Photo } from './PrisesEnCharge';

interface Creneau {
  id: string; debut: string; duree_minutes: number; disponible: boolean; motif_indisponibilite: string | null; rdv_id: string | null; numero: string | null; statut: string | null; motif: string | null;
  remboursement_tm: string | null; montant_tm: number; prise_en_charge_id: string | null; carte_assure_id: string | null; appel_en_cours: { canal: string; motif: string | null } | null; assure: string | null;
}
const STATUTS: Record<string, [string, string]> = { CONFIRME: ['Confirmé', 'bleu'], REALISE: ['Réalisé', 'vert'], NON_HONORE: ['Non facturé', 'rouge'], ANNULE: ['Annulé', 'gris'] };
const AVERTISSEMENT = 'La téléconsultation n\'est pas un service d\'urgence : en cas d\'urgence, orientez l\'assuré vers une structure d\'urgences et clôturez avec le motif « orientation ».';

export function PageAgenda() {
  const l = useDonnees<Creneau[]>('/portail/agenda');
  const [plage, setPlage] = useState({ jour: new Date(Date.now() + 86_400_000).toISOString().slice(0, 10), de: '09:00', a: '12:00', duree: '20' });
  const [action, setAction] = useState<{ type: 'demarrer' | 'cloturer'; c: Creneau } | null>(null);
  const a = useAction();
  const { avis, Avis } = useAvis();
  const iso = (h: string) => new Date(`${plage.jour}T${h}:00Z`).toISOString(); // heure de Conakry = UTC
  const agir = (f: () => Promise<unknown>, m: string) => void a.executer(async () => { await f(); avis(m); await l.recharger(); });
  return (<>
    <div className="pp-titre"><h1>Téléconsultation</h1></div>
    <Message type="attention">{AVERTISSEMENT}</Message>
    <Carte titre="Ouvrir des créneaux">
      <div className="formulaire" style={{ ['--colonnes' as string]: 4 }}>
        <Champ libelle="Jour"><input type="date" value={plage.jour} onChange={e => setPlage({ ...plage, jour: e.target.value })} /></Champ>
        <Champ libelle="De"><input type="time" value={plage.de} onChange={e => setPlage({ ...plage, de: e.target.value })} /></Champ>
        <Champ libelle="À"><input type="time" value={plage.a} onChange={e => setPlage({ ...plage, a: e.target.value })} /></Champ>
        <Champ libelle="Durée (minutes)"><input inputMode="numeric" value={plage.duree} onChange={e => setPlage({ ...plage, duree: e.target.value.replace(/\D/g, '') })} /></Champ>
      </div>
      <div className="boutons"><button className="bouton" disabled={a.enCours} onClick={() => agir(async () => {
        const r = await api<{ crees: number }>('POST', '/portail/agenda/creneaux', { debut: iso(plage.de), fin: iso(plage.a), dureeMinutes: Number(plage.duree) }); avis(`${r.crees} créneau(x) ouvert(s).`);
      }, 'Agenda mis à jour.')}>Ouvrir les créneaux</button></div>
    </Carte>
    <Carte titre="Mon agenda">
      {l.erreur ? <MessageErreur erreur={l.erreur} /> : !l.donnees ? <Chargement /> : !l.donnees.length ? <div className="vide">Aucun créneau à venir.</div> :
        <table className="tableau"><thead><tr><th>Créneau</th><th>Assuré</th><th>Rendez-vous</th><th>Ticket modérateur</th><th /></tr></thead>
          <tbody>{l.donnees.map(c => <tr key={c.id}>
            <td>{dateHeure(c.debut)} · {c.duree_minutes} min{!c.disponible && <><br /><small className="doux">Indisponible : {c.motif_indisponibilite}</small></>}</td>
            <td>{c.assure ?? (c.disponible ? <span className="doux">Libre</span> : '—')}{c.motif ? <><br /><small className="doux">{c.motif}</small></> : null}</td>
            <td>{c.numero ? <><span className="code">{c.numero}</span> <Statut couleur={STATUTS[c.statut!]?.[1]}>{STATUTS[c.statut!]?.[0] ?? c.statut}</Statut></> : '—'}
              {c.appel_en_cours && <><br /><Statut couleur="vert">Appel en cours · {c.appel_en_cours.canal === 'TELEPHONE' ? 'téléphone' : 'WhatsApp vidéo'}</Statut></>}</td>
            <td>{c.montant_tm ? `${montant(c.montant_tm)} GNF` : '—'}{c.remboursement_tm === 'A_REMBOURSER' ? <><br /><button className="lien" onClick={() => agir(() => api('POST', `/portail/rendez-vous/${c.rdv_id}/remboursement-tm`), 'Remboursement enregistré.')}>Marquer remboursé</button></> : c.remboursement_tm === 'REMBOURSE' ? <><br /><small className="doux">remboursé</small></> : null}</td>
            <td className="actions-ligne">
              {c.statut === 'CONFIRME' && !c.prise_en_charge_id && <><button className="lien" onClick={() => setAction({ type: 'demarrer', c })}>Démarrer</button> · <button className="lien" onClick={() => {
                const motif = window.prompt('Motif de l\'annulation'); if (motif && motif.trim().length >= 3) agir(() => api('POST', `/portail/rendez-vous/${c.rdv_id}/annulation`, { motif }), 'Rendez-vous annulé, assuré à prévenir.');
              }}>Annuler</button></>}
              {c.statut === 'CONFIRME' && c.prise_en_charge_id && <>
                {!c.appel_en_cours ? <button className="lien" onClick={() => agir(async () => {
                  const r = await api<{ canal: string; bascule: string | null }>('POST', `/portail/rendez-vous/${c.rdv_id}/appel`); if (r.bascule) avis(r.bascule);
                }, 'Appel lancé par la plateforme.')}>Lancer l'appel</button> : <button className="lien" onClick={() => agir(() => api('POST', `/portail/rendez-vous/${c.rdv_id}/appel/fin`), 'Appel terminé, journalisé.')}>Raccrocher</button>}
                {' · '}<Link to={`/prestataire/prises-en-charge/${c.prise_en_charge_id}`}>Notes, ordonnance</Link>
                {' · '}<button className="lien" onClick={() => setAction({ type: 'cloturer', c })}>Clôturer</button></>}
              {c.disponible && !c.rdv_id && <button className="lien" onClick={() => {
                const motif = window.prompt('Motif de l\'indisponibilité'); if (motif && motif.trim().length >= 3) agir(() => api('POST', `/portail/agenda/creneaux/${c.id}/indisponibilite`, { motif }), 'Créneau retiré.');
              }}>Indisponible</button>}
            </td></tr>)}</tbody></table>}
      <MessageErreur erreur={a.erreur} />
    </Carte>
    {action && <Etape type={action.type} c={action.c} fermer={() => setAction(null)} apres={m => { setAction(null); avis(m); void l.recharger(); }} />}
    <Avis />
  </>);
}

/** Début (code, photo, consentement) ou clôture (code de confirmation, orientation) d'une téléconsultation. */
function Etape({ type, c, fermer, apres }: { type: 'demarrer' | 'cloturer'; c: Creneau; fermer: () => void; apres: (m: string) => void }) {
  const [envoye, setEnvoye] = useState<string | null>(null);
  const [code, setCode] = useState('');
  const [photo, setPhoto] = useState(false);
  const [consentement, setConsentement] = useState(false);
  const [orientation, setOrientation] = useState('');
  const a = useAction();
  const envoyer = () => a.executer(async () => setEnvoye((await api<{ envoyeA: string }>('POST', `/portail/cartes/${c.carte_assure_id}/code`)).envoyeA));
  return (
    <Modale titre={`${type === 'demarrer' ? 'Démarrer' : 'Clôturer'} la téléconsultation ${c.numero} – ${c.assure}`} fermer={fermer}>
      {type === 'demarrer' && <><div className="ps-identite"><Photo carteId={c.carte_assure_id!} /><div>
        <label className="case"><input type="checkbox" checked={photo} onChange={e => setPhoto(e.target.checked)} /> J'ai vérifié l'identité sur la photo (assuré en vidéo)</label>
        <label className="case"><input type="checkbox" checked={consentement} onChange={e => setConsentement(e.target.checked)} /> L'assuré consent à la téléconsultation</label>
      </div></div><Message type="attention">{AVERTISSEMENT}</Message></>}
      {type === 'cloturer' && <Champ libelle="Orientation vers les urgences (le cas échéant)"><input value={orientation} onChange={e => setOrientation(e.target.value)} placeholder="Structure d'urgences conseillée" /></Champ>}
      <p>{type === 'demarrer' ? 'L\'assuré donne le code reçu par SMS pour ouvrir la prise en charge.' : 'L\'assuré confirme la consultation avec le code reçu par SMS ; sans journal d\'appel ni confirmation, la téléconsultation n\'est pas facturable.'}</p>
      {!envoye ? <div className="boutons"><button className="bouton secondaire" disabled={a.enCours} onClick={() => void envoyer()}>Envoyer le code à l'assuré</button></div> : <>
        <p>Code envoyé au {envoye}.</p>
        <Champ libelle="Code de l'assuré"><input className="ps-code" inputMode="numeric" maxLength={6} value={code} onChange={e => setCode(e.target.value.replace(/\D/g, ''))} /></Champ>
      </>}
      <MessageErreur erreur={a.erreur} />
      <div className="boutons">
        {type === 'demarrer' ? <button className="bouton" disabled={code.length !== 6 || !photo || !consentement || a.enCours} onClick={() => void a.executer(async () => {
          await api('POST', `/portail/rendez-vous/${c.rdv_id}/demarrage`, { code, photoComparee: photo, consentement }); apres('Prise en charge ouverte : lancez l\'appel.');
        })}>Ouvrir la prise en charge</button>
          : <button className="bouton" disabled={a.enCours || (!!envoye && code.length !== 6)} onClick={() => void a.executer(async () => {
            const r = await api<{ facturee: boolean; motif?: string }>('POST', `/portail/rendez-vous/${c.rdv_id}/cloture`, { code: code || undefined, orientation: orientation || undefined });
            apres(r.facturee ? 'Téléconsultation clôturée et facturée à la structure.' : `Clôturée sans facture : ${r.motif}`);
          })}>Clôturer</button>}
        <button className="bouton secondaire" onClick={fermer}>Annuler</button>
      </div>
    </Modale>
  );
}
