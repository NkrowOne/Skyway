/** Fin del contrato, copia y supresión de los datos de una cuenta: lo que decide la pestaña «Datos» (`supresion.ts` del servidor). */
import type { EstadoOfertas } from './types';
import { fmtDate, fmtMoney } from './utils';

export interface Exportacion {
  id: string;
  estado: 'preparando' | 'lista' | 'error' | 'caducada';
  motivo: string | null;
  bytes: number | null;
  pedidaEn: number;
  caduca: number | null;
}

export interface Supresion {
  estado: 'pendiente' | 'hecha';
  motivo: string | null;
  pasos: { correo?: { hecho: boolean }; proyectos?: { hecho: boolean }; datos?: { hecho: boolean } };
  deuda: boolean;
  anonimizada: boolean;
  pedidaEn: number;
  hechaEn: number | null;
  certificadoEn: number | null;
  /** Hecha y con el certificado sin enviar. */
  certificadoEnEspera: boolean;
  /** Cuándo se comprobó que los datos ya no están en ningún fichero, y qué falta si no. */
  borradoRealEn: number | null;
  borradoRealFalta: string | null;
  cobroCerradoEn: number | null;
  /** Ficha del cliente en Stripe; null si no tenía. */
  stripe: { eliminada: boolean; motivo: string | null } | null;
}

export interface Anualidad {
  nombre: string;
  venceAt: number;
  dominio: boolean;
  /** Un año, sin IVA. */
  anualCents: number;
  /** Número de su factura, si ya está emitida y sin cobrar. */
  facturada: string | null;
}

export interface EstadoDatos {
  finContrato: number | null;
  /** Contrato con fecha de fin que aún no ha llegado. */
  finPrevisto: number | null;
  /** Último día que se puede elegir, AAAA-MM-DD. */
  finMaximo: string;
  /** Lo que tiene la cuenta y retira el fin del contrato. */
  servicios: { web: boolean; correo: boolean; ia: boolean };
  /** El fin ya ha retirado la web y el correo. */
  retirados: boolean;
  /** Con el acceso al correo cerrado: desde cuándo sus buzones tampoco reciben (null, siguen recibiendo) y si Mailway ya lo ha aplicado. `cierreAt`: sus dominios ya reciben en otro proveedor, y ese día se cierran. */
  recepcion: { cerradaAt: number | null; aplicada: boolean; cierreAt?: number | null } | null;
  /** El cliente ha recibido el correo del fin (o de su fecha). */
  avisado: boolean;
  /** Hasta qué día tiene pagado el cliente, AAAA-MM-DD. */
  pagadoHasta: string | null;
  /** Fecha de fin que se propone, AAAA-MM-DD: el final de lo pagado y nunca menos de 30 días. Null, ninguna. */
  fechaPropuesta: string | null;
  /** A dónde irá el aviso del fin. `buzonPropio`: el correo de la cuenta es uno de los buzones que se cierran. */
  aviso: { correo: string | null; buzonPropio: boolean; elegida: string | null } | null;
  /** Cuotas anuales que vencen desde que se pidió la baja y antes de la última fecha posible. */
  anualidades: Anualidad[];
  /** Suspendida por impago. */
  impago: boolean;
  descargaHasta: number | null;
  deuda: boolean;
  /** Documentos archivados que no prueban un contrato ni un pago: se borran al suprimir. */
  archivadosQueSeBorran: number;
  supresion: Supresion | null;
}

export const SIN_INFORMAR: EstadoOfertas = { state: 'sin_informar', at: null };

export const ESTADO_OFERTAS = {
  informado: { tone: 'ok', label: 'Informado' },
  sin_ofertas: { tone: 'warn', label: 'Sin ofertas' },
  sin_informar: { tone: 'neutral', label: 'Sin informar' },
} as const;

/** Si se le pueden recomendar otros servicios, en una frase. */
export function textoOfertas({ state, at }: EstadoOfertas): string {
  if (state === 'sin_ofertas' && at !== null) return `El cliente pidió el ${fmtDate(at)} no recibir recomendaciones de otros servicios.`;
  if (state === 'informado' && at !== null) return `Informamos al cliente el ${fmtDate(at)}, así que podemos recomendarle otros servicios.`;
  return 'Todavía no hemos informado al cliente. Solo podemos recomendarle otros servicios si pregunta.';
}

export type Via = 'correo_cuenta' | 'sesion_cliente' | 'fin_contrato';

/** Durante el plazo de descarga solo se suprime si lo pide el cliente: «fin del plazo» no se ofrece. */
export function viasPosibles(e: EstadoDatos, ahora = Date.now()): { key: Via; label: string }[] {
  const vias: { key: Via; label: string }[] = [
    { key: 'correo_cuenta', label: 'El cliente, desde el correo de la cuenta' },
    { key: 'sesion_cliente', label: 'El cliente, con su sesión iniciada' },
  ];
  if (e.descargaHasta !== null && ahora >= e.descargaHasta) vias.unshift({ key: 'fin_contrato', label: 'Ha terminado el plazo de descarga' });
  return vias;
}

/** La renuncia a la copia solo hace falta mientras el cliente aún puede descargarla. */
export function pideRenuncia(e: EstadoDatos, ahora = Date.now()): boolean {
  return e.descargaHasta !== null && ahora < e.descargaHasta;
}

export function pasosDe(s: Supresion): { label: string; hecho: boolean }[] {
  return [
    { label: 'Correo', hecho: !!s.pasos.correo?.hecho },
    { label: 'Proyectos', hecho: !!s.pasos.proyectos?.hecho },
    { label: 'Datos personales', hecho: !!s.pasos.datos?.hecho },
  ];
}

/** Qué se conserva después: lo mismo que dice el certificado del cliente. */
export function queQueda(s: Supresion): string {
  if (s.deuda && !s.cobroCerradoEn) return 'Se conservan las facturas y, bloqueados, los datos necesarios para cobrar el importe pendiente.';
  return s.anonimizada ? 'Se conservan las facturas y la prueba del contrato durante los plazos legales.' : 'La cuenta se ha eliminado.';
}

/** Lo borrado sigue un tiempo en los ficheros del servicio: el certificado espera a que ya no esté. */
export function textoBorradoReal(s: Supresion): string | null {
  if (s.estado !== 'hecha' || !s.certificadoEnEspera) return null;
  if (s.borradoRealEn) return `Desde el ${fmtDate(s.borradoRealEn)}, los datos ya no están en ningún fichero del servicio.`;
  return s.borradoRealFalta ? `El certificado espera al borrado completo. ${s.borradoRealFalta}` : null;
}

/** Ficha de Stripe: se elimina aparte, cuando no queda ningún pago pendiente. */
export function textoStripe(s: Supresion): string | null {
  if (s.estado !== 'hecha' || !s.stripe) return null;
  if (s.stripe.eliminada) return 'La ficha del cliente en Stripe se ha eliminado. El historial de pagos se conserva 6 años.';
  return `La ficha del cliente en Stripe está pendiente de eliminar. ${s.stripe.motivo ?? ''} Skyway lo vuelve a intentar cada hora.`.replace(/ {2,}/g, ' ');
}

/** Aviso antes de confirmar: qué documentos archivados se van a borrar. */
export function avisoArchivados(n: number): string | null {
  if (n <= 0) return null;
  const cuantos = n === 1 ? 'Se elimina también 1 documento archivado que no prueba' : `Se eliminan también ${n} documentos archivados que no prueban`;
  return `${cuantos} un contrato ni un pago. Si hay que conservar alguno, súbelo antes con el tipo que le corresponde (por ejemplo, «Factura o justificante de pago»).`;
}

const DIA = 86_400_000;
/** Lo que tiene el cliente para descargar sus datos desde el fin (`DIAS_DESCARGA` del servidor). */
const DIAS_DESCARGA = 30;
/** Tras el vencimiento de una cuota anual, los días de traslado que no se cobran (`DIAS_TRASLADO` del servidor). */
const DIAS_TRASLADO = 30;

export function textoFin(e: EstadoDatos): string {
  if (e.finPrevisto !== null) return `El contrato termina el ${fmtDate(e.finPrevisto)}. Hasta ese día, los servicios siguen activos.`;
  if (e.finContrato === null) return 'El contrato sigue activo.';
  const fin = `Contrato terminado el ${fmtDate(e.finContrato)}.`;
  const servicios = e.retirados ? '' : hayServicios(e) ? ' Los servicios siguen activos.' : '';
  const plazo =
    e.descargaHasta === null ? '' : e.avisado ? ` Plazo de descarga del cliente: hasta el ${fmtDate(e.descargaHasta)}.` : ' El plazo de descarga empieza cuando el cliente reciba el aviso.';
  return `${fin}${servicios}${plazo}${textoRecepcion(e)}`;
}

/** Si los buzones de un contrato terminado siguen recibiendo correo. */
function textoRecepcion({ recepcion: r, descargaHasta, avisado }: EstadoDatos): string {
  if (!r) return '';
  const fuera = r.cierreAt ?? null;
  if (r.cerradaAt === null) {
    if (!r.aplicada) return ' La recepción de correo se está abriendo.';
    if (fuera !== null && (descargaHasta === null || fuera <= descargaHasta)) return ` Su dominio ya recibe el correo en otro proveedor: sus buzones dejarán de recibir correo el ${fmtDate(fuera)}.`;
    return descargaHasta === null ? '' : avisado ? ' Sus buzones reciben correo hasta esa fecha.' : ' Sus buzones reciben correo hasta que termine.';
  }
  if (!r.aplicada) return ' La recepción de correo se está cerrando.';
  return ` Sus buzones no reciben correo desde el ${fmtDate(r.cerradaAt)}${fuera !== null && r.cerradaAt >= fuera ? ', porque su dominio ya usa otro proveedor' : ''}.`;
}

/** Qué se puede hacer con la recepción de correo durante el plazo de descarga; después se cierra automáticamente. */
export function accionRecepcion(e: EstadoDatos, ahora = Date.now()): 'cerrar' | 'abrir' | null {
  if (!e.recepcion || e.descargaHasta === null || diaMadrid(ahora) > diaMadrid(e.descargaHasta)) return null;
  return e.recepcion.cerradaAt === null ? 'cerrar' : 'abrir';
}

/** Qué cambia para el cliente y para quien le escribe: se lee antes de confirmar. */
export function efectosDeLaRecepcion(accion: 'cerrar' | 'abrir', e: EstadoDatos): string[] {
  if (accion === 'abrir') {
    return [
      `Los buzones volverán a recibir correo hasta el ${fmtDate(e.descargaHasta!)}, para entregarlo al cliente.`,
      ...((e.recepcion?.cierreAt ?? null) !== null ? ['Si su dominio sigue en otro proveedor, los buzones volverán a cerrarse a los tres días.'] : []),
      'Los mensajes rechazados hasta ahora no se recuperan.',
    ];
  }
  return ['Los buzones rechazarán el correo que llegue y las personas que escriban recibirán un aviso de error.', 'Los mensajes ya recibidos se conservan y se entregan al cliente.'];
}

export const hayServicios = (e: EstadoDatos): boolean => e.servicios.web || e.servicios.correo || e.servicios.ia;

const mayuscula = (t: string): string => t.charAt(0).toUpperCase() + t.slice(1);
/** Terminado y avisado, el plazo ya corre desde entonces; si no, desde el día elegido. */
function descargaTrasElFin(e: EstadoDatos, fecha: number, ahora: number): string {
  // Con fecha, el contrato termina al acabar ese día y los 30 cuentan desde el siguiente.
  if (e.finContrato === null || !e.avisado || e.descargaHasta === null) return `El cliente puede descargar sus datos hasta el ${fmtDate(fecha + (DIAS_DESCARGA + (diaMadrid(fecha) > diaMadrid(ahora) ? 1 : 0)) * DIA)}.`;
  return e.descargaHasta > ahora ? `El cliente puede descargar sus datos hasta el ${fmtDate(e.descargaHasta)}.` : `El plazo del cliente para descargar sus datos terminó el ${fmtDate(e.descargaHasta)}.`;
}

const enumerar = (partes: string[]): string => (partes.length > 1 ? `${partes.slice(0, -1).join(', ')} y ${partes[partes.length - 1]}` : (partes[0] ?? ''));

/** Ayuda del selector de fecha: con una ya guardada, la que se ve es esa y no la propuesta. */
export function ayudaDeLaFecha(e: EstadoDatos): string {
  if (e.finPrevisto !== null) return `La fecha guardada es el ${fmtDate(e.finPrevisto)}. Sin fecha, el contrato termina ahora.`;
  if (e.fechaPropuesta === null || !hayServicios(e)) return 'Sin fecha, el contrato termina ahora. Como máximo, dentro de un año.';
  return e.fechaPropuesta === e.pagadoHasta
    ? 'La fecha propuesta es el final de lo que el cliente ha pagado. Sin fecha, el contrato termina ahora.'
    : 'La fecha propuesta da al cliente 30 días para el cambio de proveedor. Sin fecha, el contrato termina ahora.';
}

/** La fecha con la que se abre el selector: la guardada o la propuesta. Vacía, el contrato terminaría en el momento. */
export function fechaInicial(e: EstadoDatos): string {
  if (e.finPrevisto !== null) return diaMadrid(e.finPrevisto);
  return hayServicios(e) ? (e.fechaPropuesta ?? '') : '';
}

/** Qué se retira, en qué fecha y hasta cuándo se pueden descargar los datos: se lee antes de confirmar. `dia`, AAAA-MM-DD; null, ahora. */
export function efectosDelFin(e: EstadoDatos, dia: string | null, ahora = Date.now()): string[] {
  const { web, correo, ia } = e.servicios;
  const fecha = dia === null ? ahora : Date.parse(`${dia}T12:00:00Z`);
  const retira = enumerar([...(web ? ['la web deja de estar publicada'] : []), ...(correo ? ['se cierra el acceso a los buzones'] : []), ...(ia ? ['las claves de IA dejan de funcionar'] : [])]);
  const cuando = dia === null ? 'ahora' : `al terminar el ${fmtDate(fecha)}`;
  return [
    retira ? `${mayuscula(cuando)}, ${retira}. No se elimina nada.` : `El contrato termina ${cuando}. No se elimina nada.`,
    ...(correo ? ['Durante el plazo de descarga, los buzones siguen recibiendo mensajes para entregarlos al cliente. Después los rechazan.'] : []),
    descargaTrasElFin(e, fecha, ahora),
    e.finContrato !== null ? '' : 'Se cancelan el plan y todas las cuotas, y el cliente recibe un correo con estas fechas.',
    ...(e.pagadoHasta !== null && (dia ?? diaMadrid(ahora)) < e.pagadoHasta
      ? [`El cliente tiene pagado hasta el ${fmtDate(Date.parse(`${e.pagadoHasta}T12:00:00Z`))}. Termina antes solo si lo ha solicitado por escrito.`]
      : []),
    ...e.anualidades.map((a) => textoAnualidad(a, dia ?? diaMadrid(ahora))),
  ].filter(Boolean);
}

/** Qué ocurre con una cuota anual según la fecha de fin. La baja se ha pedido antes de que venza. */
function textoAnualidad(a: Anualidad, dia: string): string {
  const vence = `vence el ${fmtDate(a.venceAt)}`;
  const despues = diaMadrid(a.venceAt) > dia;
  if (a.dominio) {
    if (!despues) return `El dominio de la cuota «${a.nombre}» ${vence}: su renovación se factura, porque los servicios lo necesitan hasta la fecha de fin.`;
    return a.facturada ? `La renovación de «${a.nombre}» ya está en la factura ${a.facturada}. Si el cliente no quiere conservar el dominio, emite la rectificativa.` : '';
  }
  if (despues) return '';
  // El servicio llega hasta el final de ese día.
  const dias = Math.round((Date.parse(`${dia}T23:59:59Z`) - a.venceAt) / DIA) - DIAS_TRASLADO;
  if (dias <= 0) return `La cuota anual «${a.nombre}» ${vence}. No se factura, porque la baja se ha solicitado antes.`;
  return `La cuota anual «${a.nombre}» ${vence}. No se factura otro año: tras ${DIAS_TRASLADO} días sin coste, el cliente paga ${dias === 1 ? '1 día' : `${dias} días`}, ${fmtMoney(Math.round((a.anualCents * dias) / 365))} + IVA.`;
}

/** Con el correo del cliente entre los buzones que se cierran, hay que decir a dónde escribirle o por qué vía se le ha avisado. */
export const pideDireccion = (e: EstadoDatos): boolean => !!e.aviso && !e.avisado && (e.aviso.buzonPropio || e.aviso.correo === null);

/** El día en Madrid, AAAA-MM-DD: el mismo que cuenta el servidor. */
export const diaMadrid = (ms = Date.now()): string => new Intl.DateTimeFormat('sv-SE', { timeZone: 'Europe/Madrid' }).format(ms);

/** Qué vuelve al anular el fin. */
export function efectosDeAnular(e: EstadoDatos): string[] {
  const solo = 'Anula el fin solo si el cliente lo ha solicitado o si la fecha se puso por error.';
  if (e.finPrevisto !== null) return [solo, 'El contrato continúa sin fecha de fin, con el mismo plan y las mismas cuotas.', ...e.anualidades.filter((a) => a.venceAt <= Date.now() && !a.dominio).map((a) => `La cuota anual «${a.nombre}», que venció el ${fmtDate(a.venceAt)}, se factura completa.`)];
  const vuelve = [...(e.servicios.web ? ['la web'] : []), ...(e.servicios.correo ? ['el acceso al correo'] : [])];
  const verbo = vuelve.length > 1 ? 'se restablecen' : 'se restablece';
  return [
    solo,
    'La cuenta recupera su plan y sus cuotas. Desde el segundo día, los días sin servicio no se facturan.',
    ...(!e.retirados || vuelve.length === 0
      ? []
      : [e.impago ? `La cuenta está suspendida por impago: ${enumerar(vuelve)} ${verbo} al registrar el pago.` : `${mayuscula(enumerar(vuelve))} ${verbo} en unos minutos.`]),
  ];
}
