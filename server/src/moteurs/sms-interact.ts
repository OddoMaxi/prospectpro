/**
 * Adaptateur SMS Interact (plateforme playSMS, webservice `app=ws`) : envoi `op=pv`, crédit `op=cr`.
 * - Numéro au format international sans « + » (224…) ; texte ramené à l'alphabet GSM (accents rares, guillemets,
 *   tirets) pour tenir dans le moins de segments possible.
 * - Réponse JSON : `status` OK ou ERR, `error` (« 0 » si succès). Une erreur est levée en cas d'échec : l'appelant
 *   (moteur de notifications) trace l'échec sans bloquer l'opération métier.
 */
import type { Adaptateur } from './notifications.js';

export interface ConfigInteract { url: string; utilisateur: string; hash: string; expediteur: string }

const REMPLACEMENTS: [RegExp, string][] = [
  [/[êë]/g, 'e'], [/[ÊË]/g, 'E'], [/[âä]/g, 'a'], [/[ÂÀ]/g, 'A'], [/[îï]/g, 'i'], [/[ÎÏ]/g, 'I'], [/[ôö]/g, 'o'], [/[ÔÖ]/g, 'O'],
  [/[ûü]/g, 'u'], [/[ÛÜ]/g, 'U'], [/[ÿ]/g, 'y'], [/œ/g, 'oe'], [/Œ/g, 'OE'], [/[«»“”]/g, '"'], [/[‘’]/g, '\''], [/[–—]/g, '-'],
  [/…/g, '...'], [/[  ]/g, ' '],
];

/** Texte compatible GSM 03.38 (é, è, à, ù, ç sont conservés ; les autres accents sont simplifiés). */
export function texteGsm(t: string) {
  return REMPLACEMENTS.reduce((s, [re, r]) => s.replace(re, r), t);
}

export const numeroInteract = (adresse: string) => adresse.replace(/[^\d]/g, '').replace(/^00/, '');

async function appeler(c: ConfigInteract, params: Record<string, string>) {
  const u = new URL(c.url);
  for (const [k, v] of Object.entries({ app: 'ws', u: c.utilisateur, h: c.hash, ...params })) u.searchParams.set(k, v);
  const r = await fetch(u, { signal: AbortSignal.timeout(15_000) });
  const texte = await r.text();
  let x: { status?: string; error?: string; error_string?: string | null; data?: { status?: string; error?: string; smslog_id?: string | number }[]; credit?: number };
  try { x = JSON.parse(texte); } catch { throw new Error(`SMS Interact : réponse illisible (HTTP ${r.status})`); }
  return x;
}

export class AdaptateurInteract implements Adaptateur {
  constructor(private readonly c: ConfigInteract) {}

  async envoyer(adresse: string, texte: string) {
    const x = await appeler(this.c, { op: 'pv', to: numeroInteract(adresse), msg: texteGsm(texte), from: this.c.expediteur });
    const d = x.data?.[0];
    const ok = (d ? d.status === 'OK' && (d.error ?? '0') === '0' : x.status === 'OK' && (x.error ?? '0') === '0');
    if (!ok) throw new Error(`SMS Interact refusé : ${x.error_string ?? d?.error ?? x.error ?? 'erreur inconnue'}`);
    return { reference: `INTERACT-${d?.smslog_id ?? Date.now()}` };
  }

  /** Crédit restant (contrôle des identifiants sans envoyer de SMS). */
  async credit(): Promise<number> {
    const x = await appeler(this.c, { op: 'cr' });
    if (x.status !== 'OK') throw new Error(`SMS Interact : ${x.error_string ?? 'authentification refusée'}`);
    return Number(x.credit ?? 0);
  }
}
