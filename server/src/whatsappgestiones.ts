/**
 * Lo que un cliente puede consultar y solicitar por WhatsApp además de sus
 * facturas, sus dominios y su correo: sus cuotas, los cambios que tiene
 * incluidos, su tienda, sus traslados y si su web responde; y tres solicitudes
 * más (soporte, cambios de la tienda y baja).
 *
 * - Todo recibe la cuenta ya resuelta por el número verificado (`whatsapp.ts`);
 *   aquí nunca llega un id de cuenta de una petición.
 * - Son las mismas funciones del Área de clientes: ningún precio ni regla propia.
 * - Ninguna solicitud ejecuta nada: la lee una persona. La baja se registra como la
 *   del Área (`gestioncontrato.ts`), que además detiene los cobros automáticos.
 * - De cada solicitud se avisa por correo al titular: si alguien usa su teléfono, se entera.
 */
import { createHash } from 'node:crypto';
import { portalPublicUrl, saludoCorreo, sendBrandMail } from './brandmail';
import { cobroPrevisto } from './cobroprevisto';
import { META_BAJA, bajaDeCuentaPedida } from './cuotavigente';
import { getProduct, listInvoices, listServicesForProjects, listSubscriptions, listWorkspaceProjects, negocioGet } from './db';
import { registrarDeclaracion } from './declaracioncambio';
import { finParaCliente } from './fincontrato';
import { CambiosSolicitud, META_TIENDA, cambiosDeMensaje, tiendaDeCuenta } from './gestiontienda';
import { tarifaCambios } from './minutoscuenta';
import { createRequest } from './requests';
import { accountCurrency } from './routes/launch';
import { claseDeServicio } from './servicioclase';
import { trasladosDeCuenta } from './trasladoentrada';
import { WorkspaceRow } from './types';
import { sondearWebLocal, type SondeoWeb } from './vigilaweb';
import { WhatsappError, contarIntentos, euros, registrarIntento } from './whatsapp';
import { mensaje } from './whatsappformato';

const HORA = 3_600_000;
const DIA = 24 * HORA;

const fecha = (ms: number) => new Intl.DateTimeFormat('es-ES', { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'Europe/Madrid' }).format(ms);

// ---------- lo que se consulta ----------

/** Lo que se añade a la ficha para el bot. Importes sin IVA, salvo los que dicen lo contrario. */
export function gestionDeCuenta(ws: WorkspaceRow, ahora = Date.now()) {
  const cambios = tarifaCambios(ws.id, ahora);
  const tienda = tiendaDeCuenta(ws.id, accountCurrency(ws), ahora);
  const fin = finParaCliente(ws.id);
  return {
    cuotas: listSubscriptions(ws.id)
      .filter((s) => s.status !== 'cancelled')
      .slice(0, 20)
      .map((s) => {
        const p = getProduct(s.product_id);
        return {
          nombre: p?.name ?? 'Cuota',
          cantidad: s.qty,
          precioCents: s.unit_cents ?? p?.price_cents ?? 0,
          periodo: s.interval === 'yearly' ? ('año' as const) : ('mes' as const),
          pausada: s.status === 'paused',
          ...(s.started_at > ahora ? { primerCobro: s.started_at } : {}),
        };
      }),
    /** Facturas que se cobrarán con la forma de pago guardada: el cliente no tiene que pagarlas. */
    cobrosPrevistos: listInvoices(ws.id).flatMap((i) => {
      const c = cobroPrevisto(i, ahora);
      return c?.estado === 'previsto' ? [{ facturaId: i.id, fecha: c.at }] : [];
    }),
    cambiosWeb: cambios && {
      minutosIncluidos: cambios.minutesLeft,
      incluidoEnConstruccion: cambios.included === 'build',
      tramoMinutos: cambios.blockMinutes,
      tramoCents: cambios.blockCents,
    },
    tienda: tienda && {
      gestionContratada: tienda.gestion,
      panel: tienda.url,
      cambios: tienda.changes && { incluidos: tienda.changes.included, usados: tienda.changes.used, quedan: tienda.changes.left, extraCents: tienda.changes.extraCents },
      gestionMensualCents: tienda.offer?.priceCents ?? null,
    },
    traslados: trasladosDeCuenta(ws, '').traslados.slice(0, 5).map((t) => ({ dominio: t.dominio, estado: t.estado, aceptarAntesDe: t.hasta })),
    finContrato: fin && { fecha: fin.at, terminado: fin.ended },
    bajaSolicitada: bajaDeCuentaPedida(ws.id, ahora),
  };
}

/** Comprobaciones de sus webs que una cuenta puede solicitar en una hora. */
export const ESTADOS_WEB_POR_HORA = 6;
const MAX_WEBS = 5;
let sonda: (host: string) => Promise<SondeoWeb> = (host) => sondearWebLocal(host, { plazoMs: 6_000 });
/** Solo para las pruebas. */
export function usarSondaDePrueba(s: typeof sonda): void {
  sonda = s;
}

export interface EstadoDeWeb {
  dominio: string;
  estado: 'responde' | 'no_responde' | 'sin_comprobar';
}

/**
 * ¿Responden ahora las webs de la cuenta? Solo sus dominios, a nuestro Traefik y
 * sin leer la página. Qué ha fallado no se dice: es un detalle técnico.
 */
export async function estadoDeWebs(ws: WorkspaceRow, ahora = Date.now()): Promise<{ webs: EstadoDeWeb[] }> {
  const servicios = [...listServicesForProjects(listWorkspaceProjects(ws.id).map((p) => p.id)).values()].flat();
  const dominios = servicios
    .filter((s) => claseDeServicio(s) !== 'database')
    .flatMap((s) => ((s.config as { domains?: string[] }).domains ?? []).map((d) => ({ dominio: d.toLowerCase(), detenido: !!s.stopped_at })));
  // «www» es la misma web: solo se dice si es el único nombre que tiene.
  const unicos = dominios.filter((d, i) => dominios.findIndex((x) => x.dominio === d.dominio) === i && !(d.dominio.startsWith('www.') && dominios.some((x) => x.dominio === d.dominio.slice(4)))).slice(0, MAX_WEBS);
  if (unicos.length === 0) return { webs: [] };
  if (contarIntentos('estado_web', ws.id, ahora - HORA) >= ESTADOS_WEB_POR_HORA) {
    throw new WhatsappError(409, 'tope_estado_web', 'Ya he comprobado tu web varias veces en la última hora. Vuelve a intentarlo más tarde.');
  }
  registrarIntento('estado_web', ws.id, ahora);
  const webs = await Promise.all(
    unicos.map(async ({ dominio, detenido }): Promise<EstadoDeWeb> => {
      if (detenido) return { dominio, estado: 'no_responde' };
      const { estado } = await sonda(dominio);
      return { dominio, estado: estado === 'ok' ? 'responde' : estado === 'mal' ? 'no_responde' : 'sin_comprobar' };
    }),
  );
  return { webs };
}

/** Información de saldo al preparar una solicitud web. No reserva minutos ni acepta un precio. */
export function condicionesCambioWeb(ws: WorkspaceRow, ahora = Date.now()): string {
  // Los mismos textos que enseña el Área antes de pedir un cambio (Editor y Legal, 1-1-2027).
  const confirmacion = 'antes de empezar te indicaremos el importe y solo continuaremos si lo aceptas';
  const confirmar = `${confirmacion[0]!.toUpperCase()}${confirmacion.slice(1)}.`;
  const tarifa = tarifaCambios(ws.id, ahora);
  if (!tarifa) return `La tarifa está pendiente de confirmación. ${confirmar}`;
  if (tarifa.included === 'build') return `Tienes un encargo pendiente de entrega. Revisaremos si esta solicitud está incluida en su ronda de ajustes; si no, ${confirmacion}.`;
  if (tarifa.minutesLeft > 0) {
    const quedan = tarifa.minutesLeft === 1 ? 'Te queda 1 minuto incluido' : `Te quedan ${tarifa.minutesLeft} minutos incluidos`;
    return `${quedan} este mes. Si el cambio requiere más, ${confirmacion}.`;
  }
  let importe = 'La tarifa está pendiente de confirmación.';
  if (tarifa.currency === accountCurrency(ws) && /^[A-Z]{3}$/.test(tarifa.currency)) {
    const cifra = new Intl.NumberFormat('es-ES', { minimumFractionDigits: 2, maximumFractionDigits: 2 }).format(tarifa.blockCents / 100);
    importe = `Tiempo adicional: ${cifra}\u00a0${tarifa.currency === 'EUR' ? '€' : tarifa.currency} + IVA cada ${tarifa.blockMinutes} minutos.`;
  }
  return `Este mes no te quedan minutos incluidos. ${importe} ${confirmar} Enviar la solicitud no genera ningún cargo.`;
}

// ---------- lo que se solicita ----------

export type TipoGestion = 'soporte' | 'cambio_tienda' | 'baja';

/** Aprobado por Legal (26-12-2026): qué cuenta como baja no se cambia solo aquí. */
export const TEXTO_BAJA =
  '*¿Quieres solicitar la baja de todo tu contrato?*\n\nLa solicitud cuenta desde hoy. El equipo te escribirá por correo con la fecha en la que termina cada servicio y con los pasos para conservar tu dominio y tus correos.\n\nDe momento no se interrumpe ningún servicio.';

/** Los cambios de la tienda, contados y con su precio como en el Área. Lanza si no los gestionamos nosotros. */
function cambiosDeTienda(ws: WorkspaceRow, texto: string, aceptado?: { extra: number; extraCents: number }): { cambios: CambiosSolicitud | null; extra: number; extraCents: number } {
  const t = tiendaDeCuenta(ws.id, accountCurrency(ws));
  if (!t) throw new WhatsappError(409, 'sin_tienda', 'Tu cuenta no tiene una tienda online.');
  if (!t.managed) {
    const oferta = t.offer ? ` Si prefieres que nos encarguemos nosotros, puedes contratar la gestión de la tienda por ${euros(t.offer.priceCents)} al mes, más IVA.` : '';
    throw new WhatsappError(409, 'tienda_sin_gestion', `Los productos y los precios se actualizan en «Mi tienda», el panel de tu tienda.${oferta}`);
  }
  // Sin límite de cambios: una cuenta que no se factura.
  if (!t.changes) return { cambios: null, extra: 0, extraCents: 0 };
  const visto = cambiosDeMensaje(t.changes, texto, aceptado);
  if (visto && !('error' in visto)) return { cambios: visto, extra: visto.extra, extraCents: visto.extraCents };
  if (!visto || visto.error === 'sin_precio' || t.changes.extraCents === null) {
    throw new WhatsappError(409, 'tope_tienda', 'Esta solicitud supera los cambios incluidos este mes. Puedes enviar menos cambios o esperar al mes siguiente.');
  }
  return { cambios: null, extra: visto.extra, extraCents: t.changes.extraCents };
}

/**
 * Valida la solicitud, sin efecto, y devuelve lo que se confirma con el botón.
 * `aceptado` se guarda con ella: al confirmar se cobra eso o no se registra.
 */
export function prepararGestion(ws: WorkspaceRow, tipo: TipoGestion, texto: string): { inicio: string; final: string; aceptado?: { extra: number; extraCents: number } } {
  if (tipo === 'soporte') return { inicio: '*Enviar una consulta*\n\nEnviaré este mensaje al equipo de Nubimio:', final: 'Te responderá por correo.' };
  if (tipo === 'cambio_tienda') {
    const { cambios, extra, extraCents } = cambiosDeTienda(ws, texto);
    const n = cambios?.cambios ?? 0;
    const cuenta =
      extra > 0
        ? `${extra === 1 ? 'Un cambio supera' : `${extra} cambios superan`} los incluidos este mes: ${extra === 1 ? 'cuesta' : 'cada uno cuesta'} ${euros(extraCents)}, más IVA. Tu próxima factura incluirá ${extra === 1 ? 'el cambio adicional' : 'los cambios adicionales'}.`
        : n > 0
          ? `${n === 1 ? 'Este cambio está incluido' : `Estos ${n} cambios están incluidos`} en tu contrato.`
          : 'Estos cambios están incluidos en tu contrato.';
    return { inicio: '🛍️ *Solicitar cambios en tu tienda*\n\nEnviaré estos cambios al equipo de Nubimio:', final: cuenta, aceptado: { extra, extraCents } };
  }
  const fin = finParaCliente(ws.id);
  if (fin) throw new WhatsappError(409, 'baja_con_fecha', fin.ended ? `Tu contrato terminó el ${fecha(fin.at)}.` : `Tu contrato ya tiene fecha de finalización: el ${fecha(fin.at)}.`);
  if (bajaDeCuentaPedida(ws.id, Date.now())) throw new WhatsappError(409, 'baja_ya_solicitada', 'Ya hemos recibido tu solicitud de baja. El equipo te responderá por correo.');
  return { inicio: '', final: TEXTO_BAJA };
}

const propietario = (ws: WorkspaceRow): string | null =>
  negocioGet<{ id: string }>("SELECT id FROM users WHERE workspace_id = ? AND role = 'owner' ORDER BY created_at LIMIT 1", ws.id)?.id ?? null;

/** Registra la solicitud confirmada. `accionId`: el mismo botón nunca crea dos. */
export function registrarGestion(o: {
  ws: WorkspaceRow;
  tipo: TipoGestion;
  texto: string;
  accionId: string;
  correo: string;
  waId: string;
  aceptado?: { extra: number; extraCents: number };
}): { id: string; numero: string | null } {
  const { ws, tipo } = o;
  const comun = { source: 'portal' as const, name: (ws.contact_name || ws.name).slice(0, 120), company: ws.name.slice(0, 160), email: o.correo, workspaceId: ws.id, userEmail: o.correo };
  if (tipo === 'baja') {
    prepararGestion(ws, tipo, '');
    const message = 'Solicitud de baja del contrato, enviada y confirmada por WhatsApp desde un número verificado de la cuenta.';
    const dueno = propietario(ws);
    // Sin un usuario del Área no hay a nombre de quién registrarla como gestión: vale igual y detiene los mismos cobros.
    return dueno
      ? createRequest({
          ...comun,
          kind: 'support',
          externalId: `gestion-${createHash('sha256').update(`whatsapp:${o.accionId}`).digest('hex')}`,
          message,
          meta: { gestionPortal: 'finalizar', objetivoTipo: 'cuenta' },
          gestionOwnerId: dueno,
        })
      : createRequest({ ...comun, kind: 'support', externalId: `whatsapp:${o.accionId}`, subject: 'Baja del contrato', message, meta: { canal: 'WhatsApp', [META_BAJA]: 'completo' } });
  }
  if (tipo === 'soporte') {
    return createRequest({ ...comun, kind: 'support', externalId: `whatsapp:${o.accionId}`, subject: 'Consulta por WhatsApp', message: o.texto, meta: { canal: 'WhatsApp' } });
  }
  const { cambios, extra, extraCents } = cambiosDeTienda(ws, o.texto, o.aceptado);
  if (extra > 0 && (!cambios || o.aceptado?.extra !== extra || o.aceptado.extraCents !== extraCents)) {
    throw new WhatsappError(409, 'tienda_ha_cambiado', 'Los cambios incluidos de este mes han variado desde que te mostré el resumen. Envíame de nuevo los cambios para ver el precio actual.');
  }
  const r = createRequest({ ...comun, kind: 'change', externalId: `whatsapp:${o.accionId}`, subject: 'Cambios en la tienda', message: o.texto, meta: { canal: 'WhatsApp', tienda: META_TIENDA }, tienda: cambios });
  registrarDeclaracion({ workspaceId: ws.id, solicitudId: r.id, numero: o.waId });
  return r;
}

export const TEXTO_HECHA: Record<TipoGestion, (numero: string | null) => string> = {
  soporte: (n) => mensaje('*Consulta recibida*', [['Número', n]], '¡Gracias! El equipo de Nubimio la revisará y te responderá por correo.'),
  cambio_tienda: (n) => mensaje('✅ *Cambios recibidos*', [['Número', n]], '¡Gracias! El equipo de Nubimio los revisará y te avisaremos por correo cuando estén realizados.'),
  baja: (n) =>
    mensaje('*Solicitud de baja recibida*', [['Número', n]], `Cuenta desde hoy, ${fecha(Date.now())}. El equipo te escribirá con la fecha en la que termina cada servicio.`, 'De momento no se interrumpe ningún servicio.'),
};

const QUE_ES = { soporte: 'Consulta', cambio_tienda: 'Cambios en la tienda', baja: 'Baja del contrato', cambio_web: 'Cambio en la página web' } as const;

/** Constancia al titular de lo que se ha solicitado desde su WhatsApp. Sin el texto: lo tiene en su Área. */
export async function avisarAlTitular(ws: WorkspaceRow, correo: string, tipo: keyof typeof QUE_ES, solicitud: { id: string; numero: string | null }, coste?: { extra: number; extraCents: number }): Promise<void> {
  const web = portalPublicUrl();
  await sendBrandMail({
    to: correo,
    kind: 'request_whatsapp',
    workspaceId: ws.id,
    label: 'Solicitud',
    idempotencyKey: `solicitud-whatsapp:${solicitud.id}`,
    subject: `Hemos recibido tu solicitud${solicitud.numero ? ` ${solicitud.numero}` : ''}`,
    preheader: 'Enviada por WhatsApp desde un número de tu cuenta.',
    heading: 'Hemos recibido tu solicitud',
    paragraphs: [
      saludoCorreo(ws.contact_name || ws.name),
      `Hemos recibido por WhatsApp una solicitud de tu cuenta.${tipo === 'baja' ? '' : ' El equipo de Nubimio la revisará y te responderá por correo.'}`,
      ...(tipo === 'baja'
        ? [
            'La solicitud cuenta desde hoy. Te escribiremos con la fecha en la que termina cada servicio y con los pasos para conservar tu dominio y tus correos. De momento no se interrumpe ningún servicio.',
            'Si no la has enviado tú, responde a este correo y la retiraremos. Si has cambiado de idea, puedes retirarla respondiendo antes de que termine cada servicio.',
          ]
        : ['Si no la has enviado tú, responde a este correo.']),
    ],
    details: [
      { label: 'Solicitud', value: QUE_ES[tipo] },
      ...(solicitud.numero ? [{ label: 'Número', value: solicitud.numero }] : []),
      { label: 'Fecha', value: fecha(Date.now()) },
      ...(tipo === 'cambio_tienda' && coste && coste.extra > 0 ? [{ label: 'Importe', value: `${euros(coste.extra * coste.extraCents)}, más IVA, en tu próxima factura` }] : []),
    ],
    ...(web ? { action: { label: 'Ver mis solicitudes', url: `${web}/clientes/solicitudes` } } : {}),
  });
}

/** Lo que se guarda la conversación de quien nunca ha sido cliente ni es un negocio con propuesta. */
export const RETENCION_SIN_CUENTA_MS = 30 * DIA;
