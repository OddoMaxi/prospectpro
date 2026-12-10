/**
 * Recette : SMS simulés (codes à usage unique compris), tant qu'aucun fournisseur SMS n'est branché.
 * Écran public protégé par le code d'accès de la recette ; le serveur le refuse en production.
 */
import { useCallback, useEffect, useState } from 'react';
import { Link } from 'react-router-dom';

interface Sms { adresse: string; texte: string; le: string }

const lireCode = () => { try { return localStorage.getItem('code-recette') ?? ''; } catch { return ''; } };
const garderCode = (c: string) => { try { localStorage.setItem('code-recette', c); } catch { /* navigation privée */ } };

export function PageSmsDeTest() {
  const [code, setCode] = useState(lireCode);
  const [telephone, setTelephone] = useState('');
  const [liste, setListe] = useState<Sms[] | null>(null);
  const [erreur, setErreur] = useState<string | null>(null);
  const charger = useCallback(async () => {
    const r = await fetch(`/api/recette/sms${telephone ? `?telephone=${encodeURIComponent(telephone)}` : ''}`, { headers: { 'x-code-recette': code } });
    if (r.ok) { setListe(await r.json()); setErreur(null); garderCode(code); return; }
    setListe(null);
    setErreur(r.status === 401 ? 'Code d\'accès de la recette incorrect.' : 'Écran indisponible (réservé à la recette).');
  }, [code, telephone]);
  useEffect(() => { void charger(); const t = setInterval(() => void charger(), 4000); return () => clearInterval(t); }, [charger]);
  const surligner = (t: string) => t.split(/(\b\d{6}\b)/).map((x, i) => /^\d{6}$/.test(x) ? <strong key={i} className="code" style={{ fontSize: 18, background: 'var(--fond-accent, #fff3c4)', padding: '0 4px' }}>{x}</strong> : x);
  return (
    <div style={{ maxWidth: 900, margin: '24px auto', padding: '0 16px' }}>
      <h1>SMS de test</h1>
      <p className="doux">Recette uniquement : aucun SMS n'est réellement envoyé. Chaque message, avec son code, s'affiche ici dès son envoi (actualisation automatique). <Link to="/connexion">Retour à la connexion</Link></p>
      <div className="filtres">
        <input type="password" value={code} onChange={e => setCode(e.target.value)} placeholder="Code d'accès de la recette" />
        <input value={telephone} onChange={e => setTelephone(e.target.value)} placeholder="Filtrer par téléphone (ex. 622…)" />
      </div>
      {erreur && <div className="message erreur">{erreur}</div>}
      {liste && (!liste.length ? <div className="vide">Aucun SMS depuis le dernier redémarrage du serveur.</div> :
        <table className="tableau"><thead><tr><th>Heure</th><th>Destinataire</th><th>Message</th></tr></thead>
          <tbody>{liste.map((m, i) => <tr key={i}><td style={{ whiteSpace: 'nowrap' }}>{new Date(m.le).toLocaleTimeString('fr-FR', { timeZone: 'Africa/Conakry' })}</td>
            <td className="code" style={{ whiteSpace: 'nowrap' }}>{m.adresse}</td><td>{surligner(m.texte)}</td></tr>)}</tbody></table>)}
    </div>
  );
}
