/**
 * Annuaire public des partenaires (SAN-RG-061 à 063) : sans connexion, ouvert par le QR code au verso de la carte ou
 * depuis l'espace assuré. Données professionnelles publiques seulement.
 */
import { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { api } from '../noyau/api';

interface Structure {
  id: string; nom: string; type: string; typeLibelle: string; adresse: string | null; ville: string | null; quartier: string | null; telephone: string | null;
  latitude: number | null; longitude: number | null; horaires: Record<string, string> | null; options: string[];
  professionnels: { nom: string; profession: string; specialite: string | null; teleconsultation: boolean }[];
}
const OPTIONS: Record<string, string> = { GARDE: 'Garde', H24: 'Ouvert 24 h/24', URGENCES: 'Urgences', TELECONSULTATION: 'Téléconsultation', HOSPITALISATION: 'Hospitalisation' };

export function PageAnnuaire() {
  const [f, setF] = useState({ recherche: '', ville: '', type: '', specialite: '', option: '' });
  const [l, setL] = useState<{ structures: Structure[]; types: { code: string; libelle: string }[] } | null>(null);
  const [erreur, setErreur] = useState<string | null>(null);
  useEffect(() => {
    const t = setTimeout(() => {
      const p = new URLSearchParams(Object.entries(f).filter(([, v]) => v.trim()));
      void api<NonNullable<typeof l>>('GET', `/public/annuaire?${p}`).then(x => { setL(x); setErreur(null); }).catch(e => setErreur((e as Error).message));
    }, 250);
    return () => clearTimeout(t);
  }, [f]);
  const maj = (k: keyof typeof f) => (e: { target: { value: string } }) => setF({ ...f, [k]: e.target.value });
  return (
    <div className="el-app">
      <header className="el-entete"><div><b>Annuaire des partenaires</b><small>Prospect Pro</small></div><Link to="/souscrire">Mon espace assuré</Link></header>
      <main className="el-contenu">
        <section className="el-carte">
          <h1>Où me soigner avec ma carte ?</h1>
          <p className="doux">Structures agréées par la Compagnie : présentez votre carte, le professionnel vérifie vos droits et vous envoie un code par SMS.</p>
          <div className="formulaire">
            <div className="champ"><label>Recherche</label><input value={f.recherche} onChange={maj('recherche')} placeholder="Nom, quartier…" /></div>
            <div className="champ"><label>Ville</label><input value={f.ville} onChange={maj('ville')} placeholder="Conakry" /></div>
            <div className="champ"><label>Type</label><select value={f.type} onChange={maj('type')}><option value="">Tous</option>{l?.types.map(t => <option key={t.code} value={t.code}>{t.libelle}</option>)}</select></div>
            <div className="champ"><label>Spécialité</label><input value={f.specialite} onChange={maj('specialite')} placeholder="Pédiatrie…" /></div>
            <div className="champ"><label>Service</label><select value={f.option} onChange={maj('option')}><option value="">Tous</option>{Object.entries(OPTIONS).map(([k, v]) => <option key={k} value={k}>{v}</option>)}</select></div>
          </div>
        </section>
        {erreur && <div className="message erreur">{erreur}</div>}
        {l && !l.structures.length && <p className="doux">Aucune structure ne correspond à votre recherche.</p>}
        {l?.structures.map(s => (
          <section key={s.id} className="el-carte annuaire-structure">
            <h2>{s.nom}</h2>
            <div className="doux">{s.typeLibelle}{s.quartier ? ` · ${s.quartier}` : ''}{s.ville ? `, ${s.ville}` : ''}</div>
            {s.adresse && <div>{s.adresse}</div>}
            <div className="annuaire-liens">
              {s.telephone && <a href={`tel:${s.telephone}`}>{s.telephone}</a>}
              {s.latitude !== null && s.longitude !== null && <a href={`https://www.openstreetmap.org/?mlat=${s.latitude}&mlon=${s.longitude}#map=17/${s.latitude}/${s.longitude}`} target="_blank" rel="noreferrer">Voir sur la carte</a>}
            </div>
            {!!s.options.length && <div className="annuaire-options">{s.options.map(o => <span key={o} className="statut bleu">{OPTIONS[o] ?? o}</span>)}</div>}
            {s.horaires && <div className="doux">{Object.entries(s.horaires).map(([j, h]) => `${j} : ${h}`).join(' · ')}</div>}
            {!!s.professionnels.length && <ul className="el-acces">{s.professionnels.map((p, i) => <li key={i}>{p.nom}{p.specialite ? ` – ${p.specialite}` : ''}{p.teleconsultation ? ' · téléconsultation' : ''}</li>)}</ul>}
          </section>
        ))}
        <p className="doux">Par SMS : envoyez ANNUAIRE suivi du nom de votre commune pour recevoir la liste des structures proches.</p>
      </main>
    </div>
  );
}
