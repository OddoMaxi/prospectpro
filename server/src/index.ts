/** Démarrage : configuration validée, migrations appliquées, adaptateurs branchés, écoute HTTP. */
import 'dotenv/config';
import { chargerConfig } from './config.js';
import { initialiserPool } from './db/pool.js';
import { migrer } from './db/migrer.js';
import { brancherAdaptateur, exposerSimulateur, Simulateur } from './moteurs/notifications.js';
import { AdaptateurInteract, numeroInteract } from './moteurs/sms-interact.js';
import { creerApplication } from './app.js';
import { demarrerOrdonnanceur } from './ordonnanceur.js';

const config = chargerConfig();
initialiserPool(config.DATABASE_URL);
const appliquees = await migrer(config.DATABASE_URL, 'up');
if (appliquees.length) console.log(`Migrations appliquées : ${appliquees.join(', ')}`);

// SMS : fournisseur Interact si configuré ; hors production, chaque message est aussi copié dans le simulateur (écran
// « SMS de test ») et seuls les numéros autorisés (testeurs) reçoivent un vrai SMS : les numéros fictifs du jeu d'essai
// peuvent appartenir à de vraies personnes.
const production = config.NODE_ENV === 'production';
const reel = config.SMS_PROVIDER === 'interact'
  ? new AdaptateurInteract({ url: config.INTERACT_SMS_URL, utilisateur: config.INTERACT_SMS_USER!, hash: config.INTERACT_SMS_HASH!, expediteur: config.INTERACT_SMS_FROM })
  : null;
if (production && !reel) throw new Error('Aucun fournisseur SMS configuré (SMS_PROVIDER=interact) : démarrage en production refusé');
const sms = production ? null : new Simulateur();
if (sms) exposerSimulateur(sms);
const autorise = (a: string) => production || config.SMS_NUMEROS_AUTORISES.some(n => n === '*' || numeroInteract(a).endsWith(n.replace(/^00/, '')));
brancherAdaptateur('SMS', {
  envoyer: async (a, t) => {
    const copie = sms ? await sms.envoyer(a, t) : null;
    if (reel && autorise(a)) return reel.envoyer(a, t);
    console.log(`[SMS simulé] ${a} : ${t}`);
    return copie!;
  },
});
if (reel) {
  reel.credit().then(c => console.log(`SMS Interact : ${c} crédits ; ${production ? 'tous les numéros' : `numéros autorisés : ${config.SMS_NUMEROS_AUTORISES.join(', ') || 'aucun (tout est simulé)'}`}`))
    .catch(e => console.error(`SMS Interact indisponible : ${(e as Error).message}`));
}

if (config.SECOND_FACTEUR_DISPENSE.length) {
  console.warn(`ATTENTION : second facteur désactivé pour ${config.SECOND_FACTEUR_DISPENSE.join(', ')} (essais uniquement, interdit en production)`);
}
const { app } = creerApplication(config);
const arreter = config.ORDONNANCEUR_ACTIF === 'OUI' ? await demarrerOrdonnanceur(config.DATABASE_URL) : null;
for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.once(signal, async () => {
    await arreter?.();
    process.exit(0);
  });
}
app.listen(config.PORT, () => console.log(`Prospect Pro (serveur cible) – port ${config.PORT}, environnement ${config.NODE_ENV}`));
