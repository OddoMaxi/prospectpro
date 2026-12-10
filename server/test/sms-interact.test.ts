/** Adaptateur SMS Interact (playSMS) : requête, numéro, texte GSM, erreurs. Réseau simulé : aucun SMS n'est envoyé. */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AdaptateurInteract, numeroInteract, texteGsm } from '../src/moteurs/sms-interact.js';

const config = { url: 'https://sms.exemple.test/index.php', utilisateur: 'u1', hash: 'h1', expediteur: 'CGS' };
const reponse = (corps: unknown) => vi.fn(async () => new Response(JSON.stringify(corps), { status: 200 }));
afterEach(() => vi.unstubAllGlobals());

describe('SMS Interact', () => {
  it('numéro international sans « + », texte ramené à l\'alphabet GSM', () => {
    expect(numeroInteract('+224 622 00 00 01')).toBe('224622000001');
    expect(texteGsm('Côté « assuré » – prêt’')).toBe('Coté " assuré " - pret\''); // é, è, à sont dans l'alphabet GSM
  });

  it('envoi : paramètres du webservice, référence du message', async () => {
    const f = reponse({ data: [{ status: 'OK', error: '0', smslog_id: 42, to: '224622000001' }] });
    vi.stubGlobal('fetch', f);
    expect(await new AdaptateurInteract(config).envoyer('+224622000001', 'Code 123456')).toEqual({ reference: 'INTERACT-42' });
    const url = new URL(String((f.mock.calls[0] as unknown[])[0]));
    expect(Object.fromEntries(url.searchParams)).toEqual({ app: 'ws', u: 'u1', h: 'h1', op: 'pv', to: '224622000001', msg: 'Code 123456', from: 'CGS' });
  });

  it('refus du fournisseur ou réponse illisible : erreur levée', async () => {
    vi.stubGlobal('fetch', reponse({ status: 'ERR', error: '100', error_string: 'authentication failed' }));
    await expect(new AdaptateurInteract(config).envoyer('+224622000001', 'x')).rejects.toThrow(/authentication failed/);
    vi.stubGlobal('fetch', vi.fn(async () => new Response('<html>', { status: 502 })));
    await expect(new AdaptateurInteract(config).envoyer('+224622000001', 'x')).rejects.toThrow(/illisible/);
  });

  it('crédit : contrôle des identifiants sans envoi', async () => {
    vi.stubGlobal('fetch', reponse({ status: 'OK', error: '0', credit: 1978 }));
    expect(await new AdaptateurInteract(config).credit()).toBe(1978);
  });
});
