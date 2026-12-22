/**
 * Quién firma las propuestas, las cartas y los correos a negocios: el titular y
 * sus datos de contacto (panel de Nubimio, «Remitente y dominios»).
 */
import { getBillingProfile } from './company';
import { getSetting, setSetting } from './db';
import { safeParse } from './util';

export interface Remitente {
  titular: string;
  nif: string;
  direccion: string;
  correo: string;
  whatsapp: string;
}

/** Lo guardado o, si falta un dato, el del perfil fiscal: así no hay que escribirlo dos veces. */
export function getRemitente(): Remitente {
  const g = safeParse<Partial<Remitente>>(getSetting('remitente'), {});
  const p = getBillingProfile();
  return {
    titular: g.titular || p.companyName || '',
    nif: g.nif || p.taxId || '',
    direccion: g.direccion || p.address || '',
    correo: g.correo || p.email || '',
    whatsapp: g.whatsapp || '',
  };
}

export function guardarRemitente(r: Remitente): Remitente {
  setSetting('remitente', JSON.stringify(r));
  return getRemitente();
}
