/**
 * Classeur Excel (.xlsx, Office Open XML) produit sans dépendance (FIN-RG-120) : une feuille par tableau, en-tête en
 * gras, nombres en cellules numériques au format « # ##0 », texte en chaînes en ligne. Archive ZIP sans compression.
 */
import { crc32 } from 'node:zlib';

export type Cellule = string | number | null;
export interface Feuille { nom: string; titre?: string[]; entetes: string[]; lignes: Cellule[][] }

const xml = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, '');
const colonne = (i: number) => { let s = ''; i += 1; while (i > 0) { const r = (i - 1) % 26; s = String.fromCharCode(65 + r) + s; i = Math.floor((i - 1) / 26); } return s; };

function feuilleXml(f: Feuille): string {
  const rangs: string[] = [];
  let r = 0;
  const ligne = (cellules: Cellule[], style = 0) => {
    r += 1;
    const c = cellules.map((v, i) => {
      const ref = `${colonne(i)}${r}`;
      if (v === null || v === '') return '';
      if (typeof v === 'number' && Number.isFinite(v)) return `<c r="${ref}" s="${style === 1 ? 1 : 2}"><v>${v}</v></c>`;
      return `<c r="${ref}" t="inlineStr"${style ? ` s="${style}"` : ''}><is><t xml:space="preserve">${xml(String(v))}</t></is></c>`;
    }).join('');
    rangs.push(`<row r="${r}">${c}</row>`);
  };
  for (const t of f.titre ?? []) ligne([t], 1);
  if (f.titre?.length) r += 1;
  ligne(f.entetes, 1);
  for (const l of f.lignes) ligne(l);
  const largeurs = f.entetes.map((e, i) => Math.min(60, Math.max(10, e.length + 2, ...f.lignes.slice(0, 200).map(l => String(l[i] ?? '').length + 2))));
  return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">`
    + `<cols>${largeurs.map((w, i) => `<col min="${i + 1}" max="${i + 1}" width="${w}" customWidth="1"/>`).join('')}</cols>`
    + `<sheetData>${rangs.join('')}</sheetData></worksheet>`;
}

/** Archive ZIP « stockée » (sans compression) : suffisante pour un classeur et lisible par tous les tableurs. */
function zip(fichiers: { nom: string; contenu: Buffer }[]): Buffer {
  const locaux: Buffer[] = [], centraux: Buffer[] = [];
  let decalage = 0;
  for (const f of fichiers) {
    const nom = Buffer.from(f.nom, 'utf8'), crc = crc32(f.contenu) >>> 0, n = f.contenu.length;
    const l = Buffer.alloc(30);
    l.writeUInt32LE(0x04034b50, 0); l.writeUInt16LE(20, 4); l.writeUInt16LE(0x0800, 6); l.writeUInt16LE(0, 8); l.writeUInt16LE(0, 10); l.writeUInt16LE(0x21, 12);
    l.writeUInt32LE(crc, 14); l.writeUInt32LE(n, 18); l.writeUInt32LE(n, 22); l.writeUInt16LE(nom.length, 26); l.writeUInt16LE(0, 28);
    locaux.push(l, nom, f.contenu);
    const c = Buffer.alloc(46);
    c.writeUInt32LE(0x02014b50, 0); c.writeUInt16LE(20, 4); c.writeUInt16LE(20, 6); c.writeUInt16LE(0x0800, 8); c.writeUInt16LE(0, 10); c.writeUInt16LE(0, 12); c.writeUInt16LE(0x21, 14);
    c.writeUInt32LE(crc, 16); c.writeUInt32LE(n, 20); c.writeUInt32LE(n, 24); c.writeUInt16LE(nom.length, 28); c.writeUInt32LE(decalage, 42);
    centraux.push(c, nom);
    decalage += 30 + nom.length + n;
  }
  const central = Buffer.concat(centraux);
  const fin = Buffer.alloc(22);
  fin.writeUInt32LE(0x06054b50, 0); fin.writeUInt16LE(fichiers.length, 8); fin.writeUInt16LE(fichiers.length, 10); fin.writeUInt32LE(central.length, 12); fin.writeUInt32LE(decalage, 16);
  return Buffer.concat([...locaux, central, fin]);
}

export function classeur(feuilles: Feuille[]): Buffer {
  const noms = feuilles.map((f, i) => xml((f.nom.replace(/[\\/?*[\]:]/g, ' ').slice(0, 31).trim() || `Feuille ${i + 1}`)));
  const b = (s: string) => Buffer.from(s, 'utf8');
  return zip([
    { nom: '[Content_Types].xml', contenu: b(`<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">`
      + `<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/>`
      + `<Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>`
      + `<Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/>`
      + feuilles.map((_, i) => `<Override PartName="/xl/worksheets/sheet${i + 1}.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>`).join('') + `</Types>`) },
    { nom: '_rels/.rels', contenu: b(`<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">`
      + `<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/></Relationships>`) },
    { nom: 'xl/workbook.xml', contenu: b(`<?xml version="1.0" encoding="UTF-8" standalone="yes"?><workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets>`
      + noms.map((n, i) => `<sheet name="${n}" sheetId="${i + 1}" r:id="rId${i + 1}"/>`).join('') + `</sheets></workbook>`) },
    { nom: 'xl/_rels/workbook.xml.rels', contenu: b(`<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">`
      + feuilles.map((_, i) => `<Relationship Id="rId${i + 1}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet${i + 1}.xml"/>`).join('')
      + `<Relationship Id="rId${feuilles.length + 1}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/></Relationships>`) },
    { nom: 'xl/styles.xml', contenu: b(`<?xml version="1.0" encoding="UTF-8" standalone="yes"?><styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">`
      + `<numFmts count="1"><numFmt numFmtId="164" formatCode="#,##0"/></numFmts>`
      + `<fonts count="2"><font><sz val="11"/><name val="Calibri"/></font><font><b/><sz val="11"/><name val="Calibri"/></font></fonts>`
      + `<fills count="2"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill></fills>`
      + `<borders count="1"><border><left/><right/><top/><bottom/><diagonal/></border></borders><cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>`
      + `<cellXfs count="3"><xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/><xf numFmtId="164" fontId="1" fillId="0" borderId="0" xfId="0" applyFont="1" applyNumberFormat="1"/>`
      + `<xf numFmtId="164" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1"/></cellXfs></styleSheet>`) },
    ...feuilles.map((f, i) => ({ nom: `xl/worksheets/sheet${i + 1}.xml`, contenu: b(feuilleXml(f)) })),
  ]);
}

/** Lecture des cellules d'un classeur produit par `classeur` (contrôle des exports en test). */
export function lireClasseur(x: Buffer): string[][][] {
  const fichiers = new Map<string, string>();
  let i = 0;
  while (x.readUInt32LE(i) === 0x04034b50) {
    const n = x.readUInt32LE(i + 18), ln = x.readUInt16LE(i + 26), le = x.readUInt16LE(i + 28);
    const nom = x.subarray(i + 30, i + 30 + ln).toString('utf8');
    fichiers.set(nom, x.subarray(i + 30 + ln + le, i + 30 + ln + le + n).toString('utf8'));
    i += 30 + ln + le + n;
  }
  return [...fichiers.entries()].filter(([n]) => n.startsWith('xl/worksheets/')).sort().map(([, s]) =>
    [...s.matchAll(/<row [^>]*>(.*?)<\/row>/g)].map(r => [...r[1]!.matchAll(/<c [^>]*>(?:<v>(.*?)<\/v>|<is><t[^>]*>(.*?)<\/t><\/is>)<\/c>/g)].map(c => c[1] ?? c[2] ?? '')));
}
