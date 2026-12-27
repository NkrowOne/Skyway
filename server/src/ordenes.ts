import path from 'path';
import { z } from 'zod';
import { config } from './config';
import { campo, dejarPeticion, fecha, leerJson, listarPeticiones, listaValida, PeticionDejada, texto } from './peticioneshost';

/**
 * Órdenes del servidor: actualizar y reiniciar Skyway y Mailway, y activar o
 * desactivar algunas de sus funciones, sin entrar en él
 * (`POST /api/system/ordenes`). El panel deja la petición y la ejecuta el host
 * con `scripts/ordenes/ordenes.sh`, que vuelve a comprobarlo todo con su propia
 * lista: aquí solo se rechaza antes lo que el host rechazaría.
 */

/**
 * Lista cerrada de lo que se puede pedir. Es la de `orden_de` en `ordenes.sh`:
 * una orden nueva va en los dos sitios (`test/ordenes.test.ts` lo exige).
 */
export const ORDENES = {
  actualizar: ['skyway', 'mailway'],
  // La máquina entera, nunca: si no vuelve a arrancar, solo se enciende en el panel del
  // proveedor. Se reinicia desde su consola («sudo skyway reiniciar servidor»).
  reiniciar: ['skyway', 'traefik', 'mailway'],
  // Parches de seguridad del sistema: solo se activan. Desactivarlos se hace en el servidor.
  // Traslado: traer el correo de otro proveedor desde «Mi buzón» (Mailway). Mientras está
  // activo lo ven todos los titulares, así que también se puede desactivar desde aquí.
  activar: ['parches', 'traslado'],
  desactivar: ['traslado'],
} as const;

export type AccionOrden = keyof typeof ORDENES;

/** El mismo tope que aplica el host (`MAX_POR_HORA`). */
export const MAX_ORDENES_HORA = 6;
/** Pausa entre el final de una orden y la siguiente (`PAUSA_S` en el host): un fallo no encadena reinicios. */
export const PAUSA_ORDENES_S = 120;
/** Pasado este plazo (el de la unidad de systemd, 3 h), una orden «en curso» se da por interrumpida. */
export const ORDEN_INTERRUMPIDA_MS = 3 * 3600_000;

const MAX_ESTADO = 256 * 1024;

export function carpetaOrdenes(): string {
  return path.join(config.dataDir, 'ordenes');
}

export const ordenSchema = z.strictObject({
    accion: z.enum(['actualizar', 'reiniciar', 'activar', 'desactivar'], { error: () => ({ message: 'Indica la acción: «actualizar», «reiniciar», «activar» o «desactivar».' }) }),
    pieza: z.enum(['skyway', 'traefik', 'mailway', 'parches', 'traslado'], { error: () => ({ message: 'Indica la pieza: «skyway», «traefik», «mailway», «parches» o «traslado».' }) }),
    // Queda en la auditoría y en el historial: quien lo lea después tiene que saber por qué se reinició.
    motivo: z
      .string({ error: (issue) => issue.code === 'invalid_type' ? (issue.input === undefined ? 'Indica el motivo.' : 'El motivo debe ser un texto.') : undefined })
      .transform((s) => s.replace(/[\u0000-\u001f\u007f]+/g, ' ').trim())
      .pipe(z.string().min(10, 'El motivo debe tener al menos 10 caracteres.').max(300, 'El motivo admite como mucho 300 caracteres.')),
  }, { error: (issue) => issue.code === 'unrecognized_keys' ? 'La orden solo admite la acción, la pieza y el motivo.' : undefined })
  .superRefine((o, ctx) => {
    if ((ORDENES[o.accion] as readonly string[]).includes(o.pieza)) return;
    const message =
      o.pieza === 'traefik' && o.accion === 'actualizar'
        ? 'Traefik se actualiza con Skyway: solo se puede reiniciar.'
        : `«${o.accion}» solo admite: ${ORDENES[o.accion].map((p) => `«${p}»`).join(', ')}.`;
    ctx.addIssue({ code: z.ZodIssueCode.custom, message });
  });

export type Orden = z.output<typeof ordenSchema>;

const ordenComun = {
  id: texto(40),
  accion: campo(texto(40)),
  pieza: campo(texto(40)),
  motivo: campo(texto(300)),
  solicitadoPor: campo(texto(200)),
  inicio: campo(fecha),
};

const versionSchema = campo(z.object({ version: campo(texto(40)), commit: campo(z.string().regex(/^[0-9a-f]{40,64}$/)) }));

const estadoSchema = z.object({
  formato: z.number().int().positive(),
  activas: campo(z.boolean()),
  enCurso: campo(z.object(ordenComun)),
  historial: listaValida(
    z.object({
      ...ordenComun,
      fin: campo(fecha),
      /** correcta, fallida, rechazada (no se ha ejecutado) o interrumpida. */
      resultado: campo(texto(40)),
      codigo: campo(z.number().int()),
      detalle: campo(texto(1000)),
    }),
    50,
  ),
  versiones: campo(z.object({ skyway: versionSchema, mailway: versionSchema, fecha: campo(fecha) })),
  actualizado: campo(fecha),
});

export type EstadoOrdenes = z.output<typeof estadoSchema>;

export interface SituacionOrdenes {
  /** El host atiende las órdenes: alguien las ha activado en el servidor. */
  activas: boolean;
  /** El host ya trae las órdenes, aunque nadie las haya activado. */
  instaladas: boolean;
  enCurso: EstadoOrdenes['enCurso'];
  /** Ids de las que el host aún no ha recogido. */
  pendientes: string[];
  historial: EstadoOrdenes['historial'];
  versiones: EstadoOrdenes['versiones'];
  actualizado: string | null;
}

export function situacionOrdenes(ahora = Date.now()): SituacionOrdenes {
  const { valor: estado, modificado } = leerJson(path.join(carpetaOrdenes(), 'estado.json'), MAX_ESTADO, estadoSchema);
  const inicio = estado?.enCurso ? (estado.enCurso.inicio ? Date.parse(estado.enCurso.inicio) : (modificado ?? 0)) : 0;
  return {
    activas: estado?.activas === true,
    instaladas: !!estado,
    enCurso: estado?.enCurso && ahora - inicio < ORDEN_INTERRUMPIDA_MS ? estado.enCurso : null,
    pendientes: listarPeticiones(carpetaOrdenes()).map((n) => n.slice(0, -'.json'.length)),
    historial: estado?.historial ?? [],
    versiones: estado?.versiones ?? null,
    actualizado: estado?.actualizado ?? null,
  };
}

/** Órdenes ejecutadas en la última hora: las rechazadas no cuentan. */
export function ordenesUltimaHora(situacion: SituacionOrdenes, ahora = Date.now()): number {
  return situacion.historial.filter((o) => o.resultado !== 'rechazada' && o.inicio && ahora - Date.parse(o.inicio) < 3600_000).length;
}

/** Segundos que faltan para poder pedir otra orden; 0 si ya se puede. */
export function pausaPendiente(situacion: SituacionOrdenes, ahora = Date.now()): number {
  const fines = situacion.historial.filter((o) => o.resultado !== 'rechazada' && o.fin).map((o) => Date.parse(o.fin!));
  return Math.max(0, Math.ceil(PAUSA_ORDENES_S - (ahora - Math.max(0, ...fines)) / 1000));
}

export function dejarOrden(orden: Orden, solicitadoPor: string): { id: string; contenido: PeticionDejada<Orden> } {
  return dejarPeticion(carpetaOrdenes(), orden, solicitadoPor);
}
