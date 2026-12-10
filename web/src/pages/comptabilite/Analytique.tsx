/**
 * Comptabilité analytique (CDC § 11.6 ; FIN-RG-080 à 083) : plans et sections hiérarchisées, grilles de ventilation
 * (total 100 %, CA-FIN-16), paramétrage des comptes, ventilation d'une pièce et réimputation validée.
 * Les éditions (balance et grand livre analytiques) sont dans « Journaux et éditions ».
 */
import { Fragment, useState } from 'react';
import { api, montant } from '../../noyau/api';
import { Carte, Champ, Chargement, Message, MessageErreur, Modale, Onglets, Page, Statut, useAvis } from '../../noyau/composants';
import { useAction, useDonnees } from '../../noyau/donnees';
import { useSession } from '../../noyau/session';

interface Section { id: string; plan_id: string; code: string; libelle: string; type: 'DETAIL' | 'TOTAL'; parent_id: string | null; attente: boolean; en_sommeil: boolean; objet_type: string | null }
interface Grille { id: string; code: string; libelle: string; plan_id: string; repartition: { sectionId: string; pourcentage: number }[] }
interface Plan { id: string; code: string; libelle: string; source: string; sections: Section[]; grilles: Grille[] }
type Onglet = 'PLANS' | 'GRILLES' | 'COMPTES' | 'PIECE';

export function PageAnalytique() {
  const [onglet, setOnglet] = useState<Onglet>('PLANS');
  const plans = useDonnees<Plan[]>('/analytique/plans');
  return (
    <Page fil={['Comptabilité', 'Analytique']} titre="Comptabilité analytique">
      <Onglets actif={onglet} choisir={setOnglet} onglets={[{ code: 'PLANS', libelle: 'Plans et sections' }, { code: 'GRILLES', libelle: 'Grilles de ventilation' }, { code: 'COMPTES', libelle: 'Comptes' }, { code: 'PIECE', libelle: 'Ventilation d\'une pièce' }]} />
      {plans.chargement && !plans.donnees ? <Chargement /> : plans.donnees && <>
        {onglet === 'PLANS' && <Plans plans={plans.donnees} recharger={() => void plans.recharger()} />}
        {onglet === 'GRILLES' && <Grilles plans={plans.donnees} recharger={() => void plans.recharger()} />}
        {onglet === 'COMPTES' && <Comptes plans={plans.donnees} />}
        {onglet === 'PIECE' && <Piece plans={plans.donnees} />}
      </>}
    </Page>
  );
}

function Plans({ plans, recharger }: { plans: Plan[]; recharger: () => void }) {
  const { peut } = useSession();
  const [planCode, setPlanCode] = useState(plans[0]?.code ?? '');
  const [edite, setEdite] = useState<Partial<Section> | null>(null);
  const { avis, Avis } = useAvis();
  const plan = plans.find(p => p.code === planCode)!;
  const enfants = (id: string | null) => plan.sections.filter(s => s.parent_id === id).sort((a, b) => Number(b.attente) - Number(a.attente) || a.code.localeCompare(b.code));
  const arbre = (id: string | null, niveau: number): JSX.Element[] => enfants(id).flatMap(s => [
    <tr key={s.id}><td style={{ paddingLeft: 8 + niveau * 20 }} className="code">{s.code}</td><td>{s.libelle}</td>
      <td>{s.attente ? <Statut couleur="orange">Attente</Statut> : s.type === 'TOTAL' ? <Statut couleur="bleu">Total</Statut> : 'Détail'}{s.en_sommeil && <> <Statut couleur="gris">En sommeil</Statut></>}</td>
      <td className="doux">{s.objet_type ? `créée par l'activité (${s.objet_type})` : ''}</td>
      <td>{peut('ANALYTIQUE:PARAMETRER') && <button className="lien" onClick={() => setEdite(s)}>Modifier</button>}</td></tr>,
    ...arbre(s.id, niveau + 1),
  ]);
  return (
    <>
      <div className="filtres"><select value={planCode} onChange={e => setPlanCode(e.target.value)}>{plans.map(p => <option key={p.code} value={p.code}>{p.libelle}</option>)}</select>
        {peut('ANALYTIQUE:PARAMETRER') && <button className="bouton" onClick={() => setEdite({ plan_id: plan.id, type: 'DETAIL' })}>Nouvelle section</button>}</div>
      <Carte titre={`Plan ${plan.libelle}`}>
        <table className="tableau"><thead><tr><th>Section</th><th>Libellé</th><th>Type</th><th>Origine</th><th /></tr></thead><tbody>{arbre(null, 0)}</tbody></table>
      </Carte>
      <Message>Les sections des produits, branches, bureaux et prestataires sont créées à la première écriture qui les concerne ; rangez-les sous des sections totales pour les éditions. Une écriture sans section déterminée va en section d'attente, à réimputer.</Message>
      {edite && <EditionSection s={edite} plan={plan} fermer={() => setEdite(null)} apres={() => { setEdite(null); avis('Section enregistrée.'); recharger(); }} />}
      <Avis />
    </>
  );
}

function EditionSection({ s, plan, fermer, apres }: { s: Partial<Section>; plan: Plan; fermer: () => void; apres: () => void }) {
  const [x, setX] = useState({ code: s.code ?? '', libelle: s.libelle ?? '', type: s.type ?? 'DETAIL', parentId: s.parent_id ?? '', enSommeil: !!s.en_sommeil });
  const action = useAction();
  const totaux = plan.sections.filter(t => t.type === 'TOTAL' && t.id !== s.id);
  return (
    <Modale titre={s.id ? `Section ${s.code}` : 'Nouvelle section'} fermer={fermer}>
      <div className="formulaire">
        <Champ libelle="Code"><input value={x.code} onChange={e => setX({ ...x, code: e.target.value.toUpperCase() })} disabled={s.attente} /></Champ>
        <Champ libelle="Libellé" large><input value={x.libelle} onChange={e => setX({ ...x, libelle: e.target.value })} /></Champ>
        <Champ libelle="Type"><select value={x.type} onChange={e => setX({ ...x, type: e.target.value as 'DETAIL' | 'TOTAL' })} disabled={s.attente}><option value="DETAIL">Détail (imputable)</option><option value="TOTAL">Total (regroupement)</option></select></Champ>
        <Champ libelle="Rangée sous"><select value={x.parentId} onChange={e => setX({ ...x, parentId: e.target.value })}><option value="">(racine)</option>{totaux.map(t => <option key={t.id} value={t.id}>{t.code} – {t.libelle}</option>)}</select></Champ>
        {s.id && !s.attente && <Champ libelle="Sommeil"><label><input type="checkbox" checked={x.enSommeil} onChange={e => setX({ ...x, enSommeil: e.target.checked })} /> en sommeil</label></Champ>}
      </div>
      <MessageErreur erreur={action.erreur} />
      <div className="boutons"><button className="bouton" disabled={!x.code || !x.libelle.trim() || action.enCours}
        onClick={() => void action.executer(() => api('POST', '/analytique/sections', { id: s.id, planId: plan.id, code: x.code, libelle: x.libelle, type: x.type, parentId: x.parentId || null, enSommeil: x.enSommeil })).then(r => r !== undefined && apres())}>Enregistrer</button></div>
    </Modale>
  );
}

function Grilles({ plans, recharger }: { plans: Plan[]; recharger: () => void }) {
  const { peut } = useSession();
  const [edite, setEdite] = useState<Partial<Grille> | null>(null);
  const { avis, Avis } = useAvis();
  const section = (p: Plan, id: string) => p.sections.find(s => s.id === id);
  return (
    <>
      {peut('ANALYTIQUE:PARAMETRER') && <div className="boutons"><button className="bouton" onClick={() => setEdite({ plan_id: plans[0]!.id, repartition: [] })}>Nouvelle grille</button></div>}
      <Carte titre="Grilles de ventilation">
        {!plans.some(p => p.grilles.length) ? <div className="vide">Aucune grille.</div> :
          <table className="tableau"><thead><tr><th>Code</th><th>Libellé</th><th>Plan</th><th>Répartition</th><th /></tr></thead>
            <tbody>{plans.flatMap(p => p.grilles.map(g => <tr key={g.id}><td className="code">{g.code}</td><td>{g.libelle}</td><td>{p.libelle}</td>
              <td>{g.repartition.map(r => `${section(p, r.sectionId)?.code ?? '?'} ${r.pourcentage} %`).join(' · ')}</td>
              <td>{peut('ANALYTIQUE:PARAMETRER') && <button className="lien" onClick={() => setEdite(g)}>Modifier</button>}</td></tr>))}</tbody></table>}
      </Carte>
      <Message>Une grille répartit en pourcentages entre des sections de détail d'un même plan ; son total est exactement 100 %. Le reste d'arrondi d'une ventilation va à la plus grande part.</Message>
      {edite && <EditionGrille g={edite} plans={plans} fermer={() => setEdite(null)} apres={() => { setEdite(null); avis('Grille enregistrée.'); recharger(); }} />}
      <Avis />
    </>
  );
}

function EditionGrille({ g, plans, fermer, apres }: { g: Partial<Grille>; plans: Plan[]; fermer: () => void; apres: () => void }) {
  const [x, setX] = useState({ code: g.code ?? '', libelle: g.libelle ?? '', planId: g.plan_id ?? plans[0]!.id, repartition: g.repartition ?? [] });
  const action = useAction();
  const plan = plans.find(p => p.id === x.planId)!;
  const total = Math.round(x.repartition.reduce((s, r) => s + (Number(r.pourcentage) || 0), 0) * 100) / 100;
  const detail = plan.sections.filter(s => s.type === 'DETAIL' && !s.en_sommeil);
  return (
    <Modale titre={g.id ? `Grille ${g.code}` : 'Nouvelle grille'} fermer={fermer}>
      <div className="formulaire">
        <Champ libelle="Code"><input value={x.code} onChange={e => setX({ ...x, code: e.target.value.toUpperCase() })} disabled={!!g.id} /></Champ>
        <Champ libelle="Libellé"><input value={x.libelle} onChange={e => setX({ ...x, libelle: e.target.value })} /></Champ>
        <Champ libelle="Plan"><select value={x.planId} onChange={e => setX({ ...x, planId: e.target.value, repartition: [] })}>{plans.map(p => <option key={p.id} value={p.id}>{p.libelle}</option>)}</select></Champ>
      </div>
      <table className="tableau"><thead><tr><th>Section</th><th className="droite">%</th><th /></tr></thead><tbody>
        {x.repartition.map((r, i) => <tr key={i}>
          <td><select value={r.sectionId} onChange={e => setX({ ...x, repartition: x.repartition.map((y, j) => j === i ? { ...y, sectionId: e.target.value } : y) })}>
            <option value="">—</option>{detail.map(s => <option key={s.id} value={s.id}>{s.code} – {s.libelle}</option>)}</select></td>
          <td className="droite"><input type="number" step="0.01" min={0} style={{ width: 90 }} value={r.pourcentage} onChange={e => setX({ ...x, repartition: x.repartition.map((y, j) => j === i ? { ...y, pourcentage: Number(e.target.value) } : y) })} /></td>
          <td><button className="lien" onClick={() => setX({ ...x, repartition: x.repartition.filter((_, j) => j !== i) })}>Retirer</button></td></tr>)}
        <tr className="total"><td>Total <button className="lien" onClick={() => setX({ ...x, repartition: [...x.repartition, { sectionId: '', pourcentage: 0 }] })}>+ section</button></td>
          <td className="droite"><Statut couleur={total === 100 ? 'vert' : 'rouge'}>{total} %</Statut></td><td /></tr>
      </tbody></table>
      <MessageErreur erreur={action.erreur} />
      <div className="boutons"><button className="bouton" disabled={!x.code || !x.repartition.length || x.repartition.some(r => !r.sectionId) || action.enCours}
        onClick={() => void action.executer(() => api('POST', '/analytique/grilles', x)).then(r => r !== undefined && apres())}>Enregistrer</button></div>
    </Modale>
  );
}

interface CompteAna { numero: string; libelle: string; analytique_obligatoire: boolean; section_defaut: string | null; section_defaut_id: string | null; grille_defaut: string | null; grille_defaut_id: string | null }

function Comptes({ plans }: { plans: Plan[] }) {
  const { peut } = useSession();
  const l = useDonnees<CompteAna[]>('/analytique/comptes');
  const [edite, setEdite] = useState<CompteAna | null>(null);
  const { avis, Avis } = useAvis();
  return (
    <>
      <Carte titre="Comptes de charges et de produits">
        {l.chargement ? <Chargement /> : <div className="defilement"><table className="tableau"><thead><tr><th>Compte</th><th>Libellé</th><th>Analytique</th><th>Défaut</th><th /></tr></thead>
          <tbody>{(l.donnees ?? []).map(c => <tr key={c.numero}><td className="code">{c.numero}</td><td>{c.libelle}</td>
            <td>{c.analytique_obligatoire ? <Statut couleur="vert">Obligatoire</Statut> : <Statut couleur="gris">Non suivi</Statut>}</td>
            <td>{c.section_defaut ? `Section ${c.section_defaut}` : c.grille_defaut ? `Grille ${c.grille_defaut}` : '—'}</td>
            <td>{peut('ANALYTIQUE:PARAMETRER') && <button className="lien" onClick={() => setEdite(c)}>Paramétrer</button>}</td></tr>)}</tbody></table></div>}
      </Carte>
      <Message>Par défaut, les charges et les produits sont suivis en analytique. La section ou la grille par défaut s'applique sur son plan quand l'événement ne détermine pas la section ; les autres plans reçoivent la section d'attente.</Message>
      {edite && <ParametrageCompte c={edite} plans={plans} fermer={() => setEdite(null)} apres={() => { setEdite(null); avis('Compte paramétré.'); void l.recharger(); }} />}
      <Avis />
    </>
  );
}

function ParametrageCompte({ c, plans, fermer, apres }: { c: CompteAna; plans: Plan[]; fermer: () => void; apres: () => void }) {
  const [x, setX] = useState({ obligatoire: c.analytique_obligatoire, defaut: c.section_defaut_id ? `S:${c.section_defaut_id}` : c.grille_defaut_id ? `G:${c.grille_defaut_id}` : '' });
  const action = useAction();
  return (
    <Modale titre={`Compte ${c.numero} – ${c.libelle}`} fermer={fermer}>
      <div className="formulaire">
        <Champ libelle="Analytique"><label><input type="checkbox" checked={x.obligatoire} onChange={e => setX({ ...x, obligatoire: e.target.checked })} /> obligatoire</label></Champ>
        <Champ libelle="Par défaut" large><select value={x.defaut} onChange={e => setX({ ...x, defaut: e.target.value })} disabled={!x.obligatoire}>
          <option value="">Aucun (section d'attente)</option>
          {plans.map(p => <Fragment key={p.id}><optgroup label={`${p.libelle} – sections`}>{p.sections.filter(s => s.type === 'DETAIL' && !s.attente && !s.en_sommeil).map(s => <option key={s.id} value={`S:${s.id}`}>{s.code} – {s.libelle}</option>)}</optgroup>
            {!!p.grilles.length && <optgroup label={`${p.libelle} – grilles`}>{p.grilles.map(g => <option key={g.id} value={`G:${g.id}`}>Grille {g.code}</option>)}</optgroup>}</Fragment>)}
        </select></Champ>
      </div>
      <MessageErreur erreur={action.erreur} />
      <div className="boutons"><button className="bouton" disabled={action.enCours} onClick={() => void action.executer(() => api('PUT', `/analytique/comptes/${c.numero}`, {
        analytiqueObligatoire: x.obligatoire, sectionDefautId: x.defaut.startsWith('S:') ? x.defaut.slice(2) : null, grilleDefautId: x.defaut.startsWith('G:') ? x.defaut.slice(2) : null,
      })).then(r => r !== undefined && apres())}>Enregistrer</button></div>
    </Modale>
  );
}

interface LigneVentilee { ligne_id: string; compte: string; libelle: string; debit: string; credit: string; plan: string; section: string; section_libelle: string; montant: string; origine: string }

function Piece({ plans }: { plans: Plan[] }) {
  const { peut } = useSession();
  const [numero, setNumero] = useState('');
  const [piece, setPiece] = useState<{ id: string; statut: string; libelle: string; date: string; lignes: LigneVentilee[] } | null>(null);
  const [reimputer, setReimputer] = useState<{ ligneId: string; plan: Plan; montant: number } | null>(null);
  const action = useAction();
  const { avis, Avis } = useAvis();
  const chercher = () => void action.executer(() => api<NonNullable<typeof piece>>('GET', `/analytique/pieces/${encodeURIComponent(numero.trim())}`)).then(p => p && setPiece(p));
  const lignes = [...new Set(piece?.lignes.map(l => l.ligne_id) ?? [])];
  return (
    <>
      <div className="filtres"><input value={numero} onChange={e => setNumero(e.target.value.toUpperCase())} onKeyDown={e => e.key === 'Enter' && chercher()} placeholder="Numéro de pièce" />
        <button className="bouton secondaire" onClick={chercher}>Afficher la ventilation</button></div>
      <MessageErreur erreur={action.erreur} />
      {piece && <Carte titre={`${numero} – ${piece.libelle}`}>
        {!lignes.length ? <div className="vide">Aucune ligne ventilée (pièce sans charge ni produit).</div> : lignes.map(id => {
          const v = piece.lignes.filter(l => l.ligne_id === id), l0 = v[0]!;
          const total = Math.abs(Number(l0.debit) - Number(l0.credit));
          return <div key={id} style={{ marginBottom: 16 }}>
            <p><strong className="code">{l0.compte}</strong> {l0.libelle} – {montant(total)} GNF {Number(l0.debit) ? 'au débit' : 'au crédit'}</p>
            <table className="tableau"><thead><tr><th>Plan</th><th>Section</th><th className="droite">Montant</th><th>Origine</th><th /></tr></thead>
              <tbody>{plans.map(p => { const vp = v.filter(x => x.plan === p.code); return vp.map((x, i) => <tr key={`${p.code}${i}`}><td>{i === 0 ? p.libelle : ''}</td>
                <td>{x.section} – {x.section_libelle}</td><td className="droite">{montant(Math.abs(Number(x.montant)))}</td><td>{x.origine === 'ATTENTE' ? <Statut couleur="orange">attente</Statut> : x.origine.toLowerCase()}</td>
                <td>{i === 0 && peut('ANALYTIQUE:CREER') && <button className="lien" onClick={() => setReimputer({ ligneId: id, plan: p, montant: total })}>{piece.statut === 'VALIDEE' ? 'Réimputer' : 'Reventiler'}</button>}</td></tr>); })}</tbody></table>
          </div>;
        })}
      </Carte>}
      {reimputer && piece && <Reimputation r={reimputer} validee={piece.statut === 'VALIDEE'} fermer={() => setReimputer(null)}
        apres={m => { setReimputer(null); avis(m); chercher(); }} />}
      <Avis />
    </>
  );
}

function Reimputation({ r, validee, fermer, apres }: { r: { ligneId: string; plan: Plan; montant: number }; validee: boolean; fermer: () => void; apres: (m: string) => void }) {
  const [parts, setParts] = useState<{ sectionId: string; montant: number }[]>([{ sectionId: '', montant: r.montant }]);
  const [motif, setMotif] = useState('');
  const action = useAction();
  const total = parts.reduce((s, p) => s + (p.montant || 0), 0);
  const detail = r.plan.sections.filter(s => s.type === 'DETAIL' && !s.en_sommeil);
  return (
    <Modale titre={`${validee ? 'Réimputation' : 'Ventilation'} – plan ${r.plan.libelle}`} fermer={fermer}>
      <table className="tableau"><tbody>
        {parts.map((p, i) => <tr key={i}><td><select value={p.sectionId} onChange={e => setParts(parts.map((y, j) => j === i ? { ...y, sectionId: e.target.value } : y))}>
          <option value="">—</option>{detail.map(s => <option key={s.id} value={s.id}>{s.code} – {s.libelle}</option>)}</select></td>
          <td className="droite"><input type="number" min={1} value={p.montant} onChange={e => setParts(parts.map((y, j) => j === i ? { ...y, montant: Number(e.target.value) } : y))} /></td>
          <td>{parts.length > 1 && <button className="lien" onClick={() => setParts(parts.filter((_, j) => j !== i))}>Retirer</button>}</td></tr>)}
        <tr className="total"><td><button className="lien" onClick={() => setParts([...parts, { sectionId: '', montant: 0 }])}>+ section</button></td>
          <td className="droite"><Statut couleur={total === r.montant ? 'vert' : 'rouge'}>{montant(total)} / {montant(r.montant)}</Statut></td><td /></tr>
      </tbody></table>
      {validee && <div className="formulaire"><Champ libelle="Motif" large><input value={motif} onChange={e => setMotif(e.target.value)} /></Champ></div>}
      {validee && <Message>La pièce est validée : la nouvelle ventilation est soumise à validation ; l'écriture générale n'est pas modifiée et l'ancienne ventilation reste tracée.</Message>}
      <MessageErreur erreur={action.erreur} />
      <div className="boutons"><button className="bouton" disabled={total !== r.montant || parts.some(p => !p.sectionId) || (validee && motif.trim().length < 3) || action.enCours}
        onClick={() => void action.executer(() => validee
          ? api('POST', '/analytique/reimputations', { ligneId: r.ligneId, ventilation: parts, motif })
          : api('PUT', `/analytique/lignes/${r.ligneId}`, { ventilation: parts })).then(x => x !== undefined && apres(validee ? 'Réimputation soumise à validation.' : 'Ventilation modifiée.'))}>{validee ? 'Soumettre' : 'Enregistrer'}</button></div>
    </Modale>
  );
}
