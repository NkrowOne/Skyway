/**
 * Ajustes de la bandeja del WhatsApp: el recordatorio y el cierre automáticos, el
 * resumen y las respuestas rápidas. Aparte de `whatsappbandeja.ts` porque también
 * los lee `whatsapp.ts`, que aquella importa.
 */
import { z } from 'zod';
import { getSetting, setSetting } from './db';
import { safeParse } from './util';
import { retirarDatos } from './whatsappprivacidad';

const AJUSTE = 'whatsapp.bandeja';
const AJUSTE_RAPIDAS = 'whatsapp.respuestasRapidas';

/** El texto lo ha visto Legal: si se cambia, vuelve a verlo. */
export const TEXTO_RECORDATORIO =
  'Hola, {nombre}. ¿Necesitas ayuda con algo más de tu consulta? Si no recibimos respuesta, cerraremos la conversación. Puedes volver a escribirnos cuando quieras.';

const sinDatosReservados = (t: string) => retirarDatos(t) === t;
const DATO_NO_ADMITIDO = 'El texto contiene un dato que no se puede enviar por WhatsApp.';

export const ajustesBandejaSchema = z
  .object({
    cierreAutomatico: z.boolean(),
    recordatorio: z.boolean(),
    recordatorioHoras: z.number().int().min(4, 'El recordatorio debe salir entre 4 y 23 horas después.').max(23, 'El recordatorio debe salir entre 4 y 23 horas después.'),
    cierreHoras: z.number().int().min(24, 'El cierre debe estar entre 24 y 168 horas.').max(168, 'El cierre debe estar entre 24 y 168 horas.'),
    textoRecordatorio: z.string().trim().min(10, 'Escribe el texto del recordatorio.').max(600, 'El texto no puede pasar de 600 caracteres.').refine(sinDatosReservados, DATO_NO_ADMITIDO),
    resumenAutomatico: z.boolean(),
  })
  .strict();
export type AjustesBandeja = z.infer<typeof ajustesBandejaSchema>;

export const AJUSTES_BANDEJA_POR_DEFECTO: AjustesBandeja = {
  cierreAutomatico: true,
  recordatorio: true,
  recordatorioHoras: 20,
  cierreHoras: 48,
  textoRecordatorio: TEXTO_RECORDATORIO,
  resumenAutomatico: true,
};

export function leerAjustesBandeja(): AjustesBandeja {
  const r = ajustesBandejaSchema.safeParse({ ...AJUSTES_BANDEJA_POR_DEFECTO, ...safeParse<object>(getSetting(AJUSTE), {}) });
  return r.success ? r.data : AJUSTES_BANDEJA_POR_DEFECTO;
}

export function guardarAjustesBandeja(cambios: Partial<AjustesBandeja>): AjustesBandeja {
  const siguiente = { ...leerAjustesBandeja(), ...cambios };
  setSetting(AJUSTE, JSON.stringify(siguiente));
  return siguiente;
}

export const respuestasRapidasSchema = z
  .array(
    z
      .object({
        atajo: z.string().trim().toLowerCase().regex(/^[a-z0-9ñ-]{2,20}$/, 'El atajo admite de 2 a 20 letras, números y guiones, sin espacios ni tildes.'),
        titulo: z.string().trim().min(1, 'Escribe el título de la respuesta.').max(60),
        texto: z.string().trim().min(1, 'Escribe el texto de la respuesta.').max(1500).refine(sinDatosReservados, DATO_NO_ADMITIDO),
      })
      .strict(),
  )
  .max(50, 'No puede haber más de 50 respuestas rápidas.')
  .refine((l) => new Set(l.map((r) => r.atajo)).size === l.length, 'Hay dos respuestas con el mismo atajo.');
export type RespuestaRapida = z.infer<typeof respuestasRapidasSchema>[number];

const RAPIDAS_POR_DEFECTO: RespuestaRapida[] = [
  { atajo: 'revisando', titulo: 'Lo estamos revisando', texto: 'Gracias por escribirnos. Estamos revisando tu consulta y te responderemos cuando tengamos novedades.' },
  { atajo: 'detalles', titulo: 'Pedir más detalles', texto: '¿Puedes darnos algún detalle más? Si aparece un mensaje de error, copia aquí el texto exacto.' },
  { atajo: 'hecho', titulo: 'El cambio está hecho', texto: 'El cambio que solicitaste ya está realizado. Revísalo e indícanos si todo es correcto.' },
  { atajo: 'area', titulo: 'Área de clientes', texto: 'Puedes consultarlo en tu Área de clientes. Si necesitas ayuda para acceder, responde a este mensaje.' },
];

export function respuestasRapidas(): RespuestaRapida[] {
  const guardadas = getSetting(AJUSTE_RAPIDAS);
  const r = guardadas ? respuestasRapidasSchema.safeParse(safeParse<unknown>(guardadas, null)) : null;
  return r?.success ? r.data : RAPIDAS_POR_DEFECTO;
}

export function guardarRespuestasRapidas(lista: RespuestaRapida[]): RespuestaRapida[] {
  setSetting(AJUSTE_RAPIDAS, JSON.stringify(lista));
  return lista;
}
