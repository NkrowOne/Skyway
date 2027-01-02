/**
 * Retención de una anualidad por una intención individual, no baja de cuenta.
 * El registro es la solicitud verificada del Área; no una orden de proveedor.
 */
import { createHash } from 'node:crypto';
import { negocioAll } from './db';
import { mismaAnualidad } from './cuotaanual';
import { safeParse } from './util';

const hash = (v: unknown): v is string => typeof v === 'string' && /^[a-f0-9]{64}$/.test(v);
const identificador = (v: unknown): v is string => typeof v === 'string' && /^[A-Za-z0-9_-]{1,80}$/.test(v);
const fecha = (v: unknown): v is string => typeof v === 'string' && /^\d{1,15}$/.test(v) && Number.isSafeInteger(Number(v)) && Number(v) > 0;

export function huellaIntencionDominio(workspaceId:string, actor:string, registroId:string, mensaje:string, vista:string|null): string {
  return createHash('sha256').update(JSON.stringify([workspaceId,actor,'no_renovar','dominio',registroId,mensaje,vista])).digest('hex');
}

export function leerIntencionDominio(meta: unknown) {
  if (!meta || typeof meta !== 'object' || Array.isArray(meta)) return null;
  const m = meta as Record<string, unknown>;
  if (m.gestionPortal !== 'no_renovar' || m.objetivoTipo !== 'dominio' || m.gestionInternaVersion !== '2'
    || !identificador(m.objetivoId) || !identificador(m.gestionInternaCuotaDominio) || !identificador(m.gestionInternaActor)
    || !hash(m.gestionInternaHuella) || !hash(m.gestionInternaVistaDominio)
    || !fecha(m.gestionInternaAnualidadDominio) || !fecha(m.gestionInternaCaducidadDominio)) return null;
  return { registroId:m.objetivoId, cuotaId:m.gestionInternaCuotaDominio,
    anualidad:Number(m.gestionInternaAnualidadDominio), caducidad:Number(m.gestionInternaCaducidadDominio),
    vista:m.gestionInternaVistaDominio, actor:m.gestionInternaActor, huella:m.gestionInternaHuella };
}

/**
 * Aunque el registrador ya haya renovado, el cargo ORIGINAL queda pendiente de
 * revisión. No se retiene el año siguiente ni se cambia el vínculo. La cuota
 * y cuenta se acreditaron al registrar la solicitud; una salida del dominio
 * o pérdida posterior del vínculo no debe volver a activar el cargo antiguo.
 * No basta una etiqueta o una huella que no concuerde con lo que se registró.
 * Cerrar/archivar la solicitud no equivale a revocar su intención.
 */
export function intencionDominioPrevia(workspaceId: string, cuotaId: string, anualidad: number): string | null {
  for (const r of negocioAll<{ id:string; meta:string; message:string }>(
    "SELECT id,meta,message FROM requests WHERE workspace_id = ? AND source = 'portal' AND kind = 'support' AND CASE WHEN json_valid(meta) THEN json_extract(meta,'$.gestionInternaCuotaDominio') END = ?",
    workspaceId, cuotaId,
  )) {
    const i = leerIntencionDominio(safeParse(r.meta, {}));
    if (i && i.cuotaId === cuotaId && mismaAnualidad(i.anualidad, anualidad)
      && i.huella === huellaIntencionDominio(workspaceId,i.actor,i.registroId,r.message,i.vista)) return r.id;
  }
  return null;
}
