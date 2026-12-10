/**
 * Contrôles d'intégrité de recette (sous-lot 5.6) sur la base DATABASE_URL : lecture seule, aucune écriture.
 * Code de sortie 1 si un invariant est rompu (ANOMALIE). Usage : npm run recette
 */
import 'dotenv/config';

const url = process.env.DATABASE_URL ?? '';
if (!url) throw new Error('DATABASE_URL absent');
const { initialiserPool, getPool, fermerPool } = await import('../src/db/pool.js');
const { controlesIntegrite } = await import('../src/modules/pilotage/controles.js');
initialiserPool(url);
const r = await controlesIntegrite(getPool());
const marque = { OK: '  OK     ', ALERTE: '  ALERTE ', ANOMALIE: '✗ ANOMALIE' };
console.log(`Contrôles d'intégrité – ${new Date().toLocaleString('fr-FR', { timeZone: 'Africa/Conakry' })}\n`);
for (const c of r.controles) console.log(`${marque[c.etat]}  ${c.libelle} [${c.reference}]\n             ${c.detail}`);
console.log(`\n${r.controles.length} contrôles : ${r.anomalies} anomalie(s), ${r.alertes} alerte(s).`);
await fermerPool();
process.exit(r.anomalies ? 1 : 0);
