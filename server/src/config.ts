/**
 * Configuration lue dans l'environnement et validée au démarrage.
 * Le serveur refuse de démarrer si un secret manque ou garde une valeur d'exemple (sous-lot 1.0).
 */
import { z } from 'zod';

const secret = (nom: string) =>
  z.string({ error: `${nom} manquant` })
    .min(32, `${nom} : 32 caractères au moins`)
    .refine(v => !/change|exemple|remplacer|secret_/i.test(v), `${nom} : valeur d'exemple refusée`);

const schema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'recette', 'production']).default('development'),
  PORT: z.coerce.number().int().positive().default(4000),
  DATABASE_URL: z.string().url(),
  JWT_SECRET: secret('JWT_SECRET'),
  /** Durée de validité du jeton de session, en minutes */
  SESSION_MINUTES: z.coerce.number().int().positive().default(480),
  /** Clé maîtresse locale du chiffrement par enveloppe, 32 octets en hexadécimal.
   * Développement et tests uniquement : en recette et en production, les clés sont dans Vault (partie G). */
  CLE_MAITRESSE_LOCALE: z.string().regex(/^[0-9a-f]{64}$/i).optional(),
  VAULT_ADDR: z.string().url().optional(),
  VAULT_TOKEN: z.string().optional(),
  /** Stockage des documents (PDF/A produits, pièces déposées) : répertoire en ajout seul, sauvegardé avec la base. */
  STOCKAGE_DIR: z.string().default('./stockage'),
  /** Ordonnanceur (traitements planifiés et distribution des événements) : désactivable pour les tests. */
  ORDONNANCEUR_ACTIF: z.enum(['OUI', 'NON']).default('OUI'),
  /** Interface compilée (web/dist) servie par le même serveur ; absente en développement (serveur Vite). */
  WEB_DIR: z.string().default('../web/dist'),
  /** Identifiants dispensés du second facteur, séparés par des virgules : essais uniquement, interdit en production. */
  /** Secret partagé avec l'opérateur de monnaie électronique : signature HMAC-SHA256 de ses confirmations de paiement. */
  PAIEMENT_OPERATEUR_SECRET: z.string().min(16).optional(),
  /** Secret partagé avec la passerelle SMS / USSD : signature HMAC-SHA256 des messages reçus (mode dégradé, annuaire). */
  SMS_PASSERELLE_SECRET: z.string().min(16).optional(),
  /** Fournisseur SMS : « log » (simulateur, messages visibles sur /sms-de-test) ou « interact » (plateforme Interact / playSMS). */
  SMS_PROVIDER: z.enum(['log', 'interact']).default('log'),
  INTERACT_SMS_URL: z.string().url().default('https://sms.interactgroup.net/index.php'),
  INTERACT_SMS_USER: z.string().optional(),
  INTERACT_SMS_HASH: z.string().optional(),
  INTERACT_SMS_FROM: z.string().max(11).default('CGS'),
  /** Hors production : seuls ces numéros reçoivent de vrais SMS (testeurs) ; « * » pour tous. Les autres restent simulés. */
  SMS_NUMEROS_AUTORISES: z.string().default('').transform(v => v.split(',').map(x => x.replace(/[^\d*]/g, '')).filter(Boolean)),
  /** Recette : code d'accès de l'écran « SMS de test » (messages simulés, dont les codes à usage unique). Sans effet en production. */
  RECETTE_CODE_SMS: z.string().min(6).optional(),
  SECOND_FACTEUR_DISPENSE: z.string().default('').transform(v => v.split(',').map(x => x.trim().toLowerCase()).filter(Boolean)),
});

export type Config = z.infer<typeof schema>;

export function chargerConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const r = schema.safeParse(env);
  if (!r.success) {
    const details = r.error.issues.map(i => `- ${i.path.join('.')} : ${i.message}`).join('\n');
    throw new Error(`Configuration invalide, démarrage refusé :\n${details}`);
  }
  const c = r.data;
  if (c.NODE_ENV === 'production' && !(c.VAULT_ADDR && c.VAULT_TOKEN)) {
    throw new Error('Configuration invalide : VAULT_ADDR et VAULT_TOKEN sont obligatoires en production.');
  }
  // Recette : Vault recommandé ; une clé maîtresse locale est admise tant que la recette ne porte que des données fictives
  if (c.NODE_ENV === 'recette' && !(c.VAULT_ADDR && c.VAULT_TOKEN) && !c.CLE_MAITRESSE_LOCALE) {
    throw new Error('Configuration invalide : en recette, VAULT_ADDR et VAULT_TOKEN, ou CLE_MAITRESSE_LOCALE, sont requis.');
  }
  if (c.SMS_PROVIDER === 'interact' && !(c.INTERACT_SMS_USER && c.INTERACT_SMS_HASH)) {
    throw new Error('Configuration invalide : INTERACT_SMS_USER et INTERACT_SMS_HASH sont obligatoires avec SMS_PROVIDER=interact.');
  }
  if (c.NODE_ENV === 'production' && c.SECOND_FACTEUR_DISPENSE.length) {
    throw new Error('Configuration invalide : SECOND_FACTEUR_DISPENSE est interdit en production (double authentification obligatoire).');
  }
  if (c.NODE_ENV !== 'production' && c.NODE_ENV !== 'recette' && !c.CLE_MAITRESSE_LOCALE && !c.VAULT_ADDR) {
    throw new Error('Configuration invalide : CLE_MAITRESSE_LOCALE ou VAULT_ADDR requis.');
  }
  return c;
}
