/**
 * La declaración de derechos de un cambio de la web pedido por WhatsApp (Legal,
 * 23-12-2026). Dice lo mismo que la del alta (`contenidos.ts`) y nombra también las
 * fotografías que llegarán después. Va en el mensaje que se confirma. Sin ella no se entrega a nadie ninguna fotografía de
 * esa petición (`cambiosweb.ts`).
 *
 * Las filas no se modifican: cuántas fotografías han llegado se anota en otra,
 * con el mismo identificador de solicitud.
 */
import { negocioGet, negocioRun } from './db';
import { id as newId } from './util';

/** El texto es de Legal. Al cambiarlo, versión nueva. */
export const DECLARACION_CAMBIO = {
  version: '2026-12-23-cambio',
  texto: 'Al confirmar, declaras que tienes derecho a utilizar en tu web este texto y las fotografías que envíes para este cambio, y que cuentas con el permiso de las personas que aparecen (de sus padres o tutores, si son menores).',
} as const;

interface Apunte {
  workspaceId: string;
  solicitudId: string;
  texto: string;
  ficheros: number;
  canal: 'whatsapp' | 'correo';
  numero: string;
}

function apuntar(a: Apunte): void {
  negocioRun(
    'INSERT INTO declaraciones_contenidos (id, workspace_id, alta_id, version, texto, ficheros, at, solicitud_id, canal, numero) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
    newId('dcl'),
    a.workspaceId,
    '',
    DECLARACION_CAMBIO.version,
    a.texto,
    a.ficheros,
    Date.now(),
    a.solicitudId,
    a.canal,
    a.numero,
  );
}

/** `numero`: el de WhatsApp, verificado, desde el que se pulsó «Confirmar». */
export function registrarDeclaracion(d: { workspaceId: string; solicitudId: string; numero: string }): void {
  apuntar({ ...d, texto: DECLARACION_CAMBIO.texto, ficheros: 0, canal: 'whatsapp' });
}

const cuentaDeclarada = (solicitudId: string): string | null =>
  negocioGet<{ ws: string }>("SELECT workspace_id AS ws FROM declaraciones_contenidos WHERE solicitud_id = ? AND canal = 'whatsapp'", solicitudId)?.ws ?? null;

export const hayDeclaracion = (solicitudId: string): boolean => cuentaDeclarada(solicitudId) !== null;

/** Han llegado `n` fotografías por correo para una petición con declaración. */
export function anotarFotografias(solicitudId: string, n: number): void {
  const workspaceId = n > 0 ? cuentaDeclarada(solicitudId) : null;
  if (workspaceId) apuntar({ workspaceId, solicitudId, texto: `Fotografías recibidas por correo: ${n}.`, ficheros: n, canal: 'correo', numero: '' });
}

const DIAS_GUARDADO = 90;
/** Lo que se vio de cada imagen se borra 90 días después de cerrar su petición (Legal). */
export function purgarImagenesDeCambios(ahora = Date.now()): number {
  return negocioRun(
    `DELETE FROM cambio_imagenes WHERE NOT EXISTS (SELECT 1 FROM requests r WHERE r.id = solicitud_id AND (r.status IN ('new', 'in_progress') OR r.updated_at >= ?))`,
    ahora - DIAS_GUARDADO * 86_400_000,
  );
}
