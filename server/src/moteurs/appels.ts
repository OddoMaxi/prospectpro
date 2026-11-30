/**
 * Appels de téléconsultation lancés par la plateforme (SAN-RG-074) : appel vidéo WhatsApp (API WhatsApp Business de la
 * Compagnie) ou, à défaut, appel téléphonique sortant au même numéro. Aucun numéro personnel n'est échangé entre le
 * médecin et l'assuré ; aucun enregistrement audio ou vidéo.
 *
 * Tant que le contrat avec le fournisseur n'est pas branché, un simulateur répond (développement, tests, recette).
 */
import { randomUUID } from 'node:crypto';

export type CanalAppel = 'WHATSAPP_VIDEO' | 'TELEPHONE';
export interface FournisseurAppel {
  /** Lance l'appel entre le portail du médecin et le numéro vérifié de l'assuré ; renvoie l'identifiant du fournisseur. */
  appeler(canal: CanalAppel, numero: string): Promise<{ identifiant: string }>;
}

export class SimulateurAppel implements FournisseurAppel {
  /** Canaux rendus indisponibles (tests de bascule, CA-SAN-25). */
  readonly indisponibles = new Set<CanalAppel>();
  readonly appels: { canal: CanalAppel; numero: string; identifiant: string }[] = [];
  async appeler(canal: CanalAppel, numero: string) {
    if (this.indisponibles.has(canal)) throw new Error(`${canal === 'WHATSAPP_VIDEO' ? 'WhatsApp' : 'Téléphonie'} indisponible`);
    const identifiant = `${canal === 'WHATSAPP_VIDEO' ? 'wa' : 'tel'}-${randomUUID()}`;
    this.appels.push({ canal, numero, identifiant });
    return { identifiant };
  }
}

let fournisseur: FournisseurAppel = new SimulateurAppel();
export function brancherFournisseurAppel(f: FournisseurAppel) { fournisseur = f; }
export const fournisseurAppel = () => fournisseur;
