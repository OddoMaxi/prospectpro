/** PI-01 Tableaux de bord par département (§ 14.2) et dématérialisation (DIG-RG-006). */
import { useState } from 'react';
import { useNavigate, useParams } from 'react-router-dom';
import { aujourdhui, montant, ouvrirFichier } from '../../noyau/api';
import { Carte, Chargement, Indicateur, MessageErreur, Onglets, Page } from '../../noyau/composants';
import { useDonnees } from '../../noyau/donnees';

interface Colonne { cle: string; libelle: string; nombre?: boolean }
interface TableauDeBord {
  code: string; titre: string; du: string; au: string;
  indicateurs: { libelle: string; valeur: number | string | null; unite?: string; aide?: string; alerte?: boolean }[];
  tableaux: { titre: string; colonnes: Colonne[]; lignes: Record<string, string | number | null>[] }[];
}

const valeur = (v: number | string | null, unite?: string) => v === null ? '—' : typeof v === 'number' ? `${unite === '%' || unite === 'jours' ? v.toLocaleString('fr-FR') : montant(v)}${unite ? ` ${unite === 'GNF' ? '' : unite}`.trimEnd() : ''}` : v;

export function PageTableauxDeBord() {
  const { code } = useParams();
  const naviguer = useNavigate();
  const liste = useDonnees<{ code: string; titre: string }[]>('/tableaux-de-bord');
  const [du, setDu] = useState(`${aujourdhui().slice(0, 4)}-01-01`);
  const [au, setAu] = useState(aujourdhui());
  const actif = code ?? liste.donnees?.[0]?.code;
  const t = useDonnees<TableauDeBord>(actif ? `/tableaux-de-bord/${actif}?du=${du}&au=${au}` : null);
  if (liste.chargement) return <Chargement />;
  return (
    <Page fil={['Pilotage', 'Tableaux de bord']} titre={t.donnees ? `Tableau de bord – ${t.donnees.titre}` : 'Tableaux de bord'}
      actions={actif && <button className="bouton secondaire" onClick={() => void ouvrirFichier('GET', `/tableaux-de-bord/${actif}?du=${du}&au=${au}&format=xlsx`, undefined, `tableau-de-bord-${actif.toLowerCase()}-${au}.xlsx`)}>Excel</button>}>
      {(liste.donnees?.length ?? 0) > 1 && <Onglets<string> actif={actif ?? ''} choisir={c => naviguer(`/pilotage/${c}`)} onglets={(liste.donnees ?? []).map(x => ({ code: x.code, libelle: x.titre }))} />}
      <div className="filtres"><label>Du <input type="date" value={du} onChange={e => setDu(e.target.value)} /></label><label>au <input type="date" value={au} onChange={e => setAu(e.target.value)} /></label></div>
      {!liste.donnees?.length ? <div className="vide">Aucun tableau de bord n'est ouvert à vos profils.</div> : t.chargement ? <Chargement /> : t.erreur ? <MessageErreur erreur={t.erreur} /> : t.donnees && <>
        <div className="grille quatre" style={{ marginBottom: 18 }}>
          {t.donnees.indicateurs.map(i => <Indicateur key={i.libelle} libelle={i.libelle} valeur={valeur(i.valeur, i.unite)} detail={i.aide ?? (i.unite === 'GNF' ? 'GNF' : undefined)} couleur={i.alerte ? 'rouge' : undefined} />)}
        </div>
        <div className="grille deux">
          {t.donnees.tableaux.map(x => <Carte key={x.titre} titre={x.titre}>
            {!x.lignes.length ? <div className="vide">Aucune donnée sur la période.</div> :
              <div className="defilement"><table className="tableau"><thead><tr>{x.colonnes.map(c => <th key={c.cle} className={c.nombre ? 'nombre' : undefined}>{c.libelle}</th>)}</tr></thead>
                <tbody>{x.lignes.map((l, i) => <tr key={i}>{x.colonnes.map(c => <td key={c.cle} className={c.nombre ? 'nombre' : undefined}>{l[c.cle] === null || l[c.cle] === undefined ? '—' : c.nombre ? montant(l[c.cle]) : String(l[c.cle])}</td>)}</tr>)}</tbody></table></div>}
          </Carte>)}
        </div>
      </>}
    </Page>
  );
}
