/**
 * Lo que la administración consulta desde su WhatsApp (docs/FUNCIONALIDAD.md §6.13).
 * `texto` se entiende solo; `filas`, `enlace` y `botones` son el siguiente paso, que se pulsa.
 * Sin PIN solo salen el resumen, que son recuentos, y quién espera a una persona.
 */
import { listAltas, type EstadoAlta } from './altaweb';
import { portalPublicUrl } from './brandmail';
import { getWorkspace, getWorkspaceByClientCode, listWorkspaces, negocioAll, negocioGet } from './db';
import { listQuotes, quoteSummary } from './quotes';
import { saldoDondominio } from './registrador';
import { countNewRequests, listRequests, type CanalSolicitud } from './requests';
import { pendienteDeFactura } from './saldofacturas';
import { enLlano } from './textocorreo';
import type { InvoiceRow } from './types';
import { CITAR, ConversacionRow, ESPERA_PERSONA, botonFinalizar, enVentana, esNumeroAdmin, euros, fechaLarga, fichaComun, getConversacion, mensajesDe, normalizarCodigoCliente, quienEs, quienEsResaltado, tituloDe, venceDe } from './whatsapp';
import { Boton, avisarAdminWhatsapp, leerAjustesWhatsapp } from './whatsappavisos';

export const CONSULTAS = ['resumen', 'pendientes', 'conversacion', 'impagadas', 'presupuestos', 'solicitudes', 'altas', 'saldo', 'buscar', 'cliente'] as const;
export type Consulta = (typeof CONSULTAS)[number];
export const CONSULTAS_SIN_PIN: readonly Consulta[] = ['resumen', 'pendientes'];

interface Fila {
  id: string;
  titulo: string;
  descripcion?: string;
}
export interface RespuestaAdmin {
  texto: string;
  botones?: Boton[];
  filas?: Fila[];
  enlace?: { titulo: string; url: string };
  /** Lo que se ha solicitado va por la cola de salida: hay que vaciarla ahora. */
  encolado?: boolean;
}

/** Lo que se pulsa para pedir una consulta: el mensaje firmado tiene que traer exactamente esto. */
export const idConsulta = (que: Consulta, valor?: string): string => `admin:${que}${valor ? `:${valor}` : ''}`;

/** Una lista de WhatsApp admite diez filas; una es para volver al menú. */
const FILAS = 9;
/** El cuerpo de un mensaje con botones admite 1.024 caracteres. */
const LINEAS = 8;
const MAX_LINEA = 110;
const MAX_CONVERSACION = 900;

/** Título con su emoji, y lo demás debajo, separado por una línea en blanco. */
const vista = (titulo: string, ...bloques: (string | string[])[]): string => [titulo, ...bloques.map((b) => (Array.isArray(b) ? b.join('\n') : b))].filter(Boolean).join('\n\n');
const cuantas = (n: number, una: string, varias: string): string => `*${n} ${n === 1 ? una : varias}*`;
const lineas = (filas: string[]): string[] => [...filas.slice(0, LINEAS).map((l) => `• ${l.length > MAX_LINEA ? `${l.slice(0, MAX_LINEA - 1)}…` : l}`), ...(filas.length > LINEAS ? [`Y ${filas.length - LINEAS} más.`] : [])];
/** Primero quién, en negrita, y detrás sus datos. */
const linea = (quien: string, ...datos: (string | number | null | undefined | false)[]): string => {
  const resto = datos.filter(Boolean).join(', ');
  return `*${quien}*${resto ? `: ${resto}` : ''}`;
};
const enlaceA = (titulo: string, ruta: string): Pick<RespuestaAdmin, 'enlace'> => {
  const base = portalPublicUrl();
  return base ? { enlace: { titulo, url: `${base.replace(/\/+$/, '')}${ruta}` } } : {};
};

const ESTADO_ALTA: Partial<Record<EstadoAlta, string>> = {
  esperando_dominio: 'falta elegir el dominio',
  esperando_pago_extra: 'falta un pago',
  registrando: 'registrando el dominio',
  esperando_dns: 'falta configurar el DNS',
  publicando: 'publicando la web',
  atencion: 'necesita tu revisión',
};
const CANAL: Record<CanalSolicitud, string> = { web: 'desde la web', area: 'desde el Área de clientes', nubi: 'desde Nubi', whatsapp: 'por WhatsApp', panel: 'desde el panel' };

const altasAbiertas = () => listAltas().filter((a) => !['hecho', 'cancelada'].includes(a.estado));
const esperanPersona = () => negocioAll<ConversacionRow>(`SELECT * FROM whatsapp_conversations WHERE ${ESPERA_PERSONA} ORDER BY derivada_at DESC LIMIT 50`);

/** Emitidas sin cobrar, primero las que vencen antes. */
function porCobrar(ahora: number): { factura: InvoiceRow; cents: number; vence: number; vencida: boolean }[] {
  return negocioAll<InvoiceRow>("SELECT * FROM workspace_invoices WHERE status = 'issued' AND total_cents > 0 LIMIT 1000")
    .map((factura) => ({ factura, cents: pendienteDeFactura(factura), vence: venceDe(factura) ?? Infinity }))
    .filter((f) => f.cents > 0)
    .map((f) => ({ ...f, vencida: f.vence < ahora }))
    .sort((a, b) => a.vence - b.vence);
}

function resumen(ahora: number): RespuestaAdmin {
  const conversaciones = esperanPersona().length;
  const solicitudes = countNewRequests();
  const facturas = porCobrar(ahora);
  const vencidas = facturas.filter((f) => f.vencida).length;
  const presupuestos = listQuotes({ status: 'sent' }).length;
  const altas = altasAbiertas().filter((a) => a.estado === 'atencion').length;
  const puntos = [
    conversaciones && `${cuantas(conversaciones, 'conversación', 'conversaciones')} por atender`,
    solicitudes && `${cuantas(solicitudes, 'solicitud nueva', 'solicitudes nuevas')}`,
    facturas.length && `${cuantas(facturas.length, 'factura', 'facturas')} por cobrar${vencidas ? ` (${vencidas} ${vencidas === 1 ? 'vencida' : 'vencidas'})` : ''}`,
    presupuestos && `${cuantas(presupuestos, 'presupuesto', 'presupuestos')} sin respuesta del cliente`,
    altas && `${cuantas(altas, 'alta', 'altas')} por revisar`,
  ].filter((x): x is string => !!x);
  return { texto: puntos.length ? ['*Asuntos pendientes*', ...lineas(puntos)].join('\n') : 'No hay nada pendiente.' };
}

function pendientes(): RespuestaAdmin {
  const convs = esperanPersona();
  if (!convs.length) return { texto: 'No hay conversaciones pendientes de respuesta.' };
  return {
    texto: vista(
      `💬 ${cuantas(convs.length, 'conversación pendiente de respuesta', 'conversaciones pendientes de respuesta')}`,
      lineas(convs.map((c) => `${quienEsResaltado(c)}: ${c.motivo ?? 'sin motivo'}`)),
      'Elige una para leerla y responder.',
    ),
    filas: convs.slice(0, FILAS).map((c) => ({ id: idConsulta('conversacion', c.id), titulo: c.workspace_id ? (getWorkspace(c.workspace_id)?.name ?? quienEs(c)) : quienEs(c), descripcion: c.motivo ?? undefined })),
  };
}

/**
 * Los últimos mensajes de una conversación. Va por la cola, como un aviso más: así
 * se le puede contestar citándolo, igual que a los otros.
 */
function conversacion(id: string | undefined, ahora: number): RespuestaAdmin {
  const conv = id ? getConversacion(id) : undefined;
  if (!conv || esNumeroAdmin(conv.wa_id)) return { texto: 'No se ha encontrado esa conversación.' };
  const autores: Record<string, string> = { cliente: 'Cliente', bot: 'Asistente', persona: 'Tú' };
  // Lo de antes de cambiar de cuenta o de manos es de quien lo tenía.
  const desde = negocioGet<{ desde: number | null }>('SELECT historial_desde AS desde FROM whatsapp_conversations WHERE id = ?', conv.id)?.desde ?? 0;
  const mensajes = mensajesDe(conv.id, 20).filter((m) => autores[m.autor] && m.fecha >= desde).slice(-4);
  const resumen = negocioGet<{ resumen: string | null }>('SELECT resumen FROM whatsapp_bandeja WHERE conversation_id = ? AND resumen_at >= ?', conv.id, Math.max(desde, ahora - 24 * 3_600_000))?.resumen;
  const cabecera = vista(tituloDe(conv, '💬'), resumen ? `*Resumen:* ${resumen}` : '');
  const abierta = enVentana(conv, ahora);
  const final = abierta ? '' : 'Han pasado más de 24 horas desde su último mensaje. Escríbele por correo o desde la bandeja de WhatsApp de Skyway.';
  let hueco = MAX_CONVERSACION - cabecera.length - final.length;
  const textos: string[] = [];
  // De lo último hacia atrás: si no cabe todo, se quita lo más antiguo.
  for (const m of mensajes.reverse()) {
    const t = `*${autores[m.autor]}:* ${m.texto.length > 400 ? `${m.texto.slice(0, 399)}…` : m.texto}`;
    if (t.length + 2 > hueco) break;
    hueco -= t.length + 2;
    textos.unshift(t);
  }
  const encolado = avisarAdminWhatsapp({ urgente: true, conversationId: conv.id, texto: vista(cabecera, ...textos, final), pie: abierta ? CITAR : undefined, botones: [botonFinalizar(conv)] });
  return encolado ? { texto: 'Aquí tienes la conversación:', encolado } : { texto: 'No se ha podido abrir la conversación.' };
}

function impagadas(ahora: number): RespuestaAdmin {
  const facturas = porCobrar(ahora);
  if (!facturas.length) return { texto: 'No hay facturas por cobrar.' };
  const vencidas = facturas.filter((f) => f.vencida).length;
  const porCuenta = new Map<string, { n: number; cents: number }>();
  for (const f of facturas) {
    const c = porCuenta.get(f.factura.workspace_id) ?? { n: 0, cents: 0 };
    porCuenta.set(f.factura.workspace_id, { n: c.n + 1, cents: c.cents + f.cents });
  }
  return {
    texto: vista(
      `🧾 ${cuantas(facturas.length, 'factura por cobrar', 'facturas por cobrar')}`,
      [`*Total:* ${euros(facturas.reduce((s, f) => s + f.cents, 0))}`, `*Vencidas:* ${vencidas || 'ninguna'}`],
      lineas(facturas.map((f) => linea(getWorkspace(f.factura.workspace_id)?.name ?? f.factura.number ?? 'Factura', euros(f.cents), Number.isFinite(f.vence) && `${f.vencida ? 'venció' : 'vence'} el ${fechaLarga(f.vence)}`))),
      'Elige un cliente para ver su ficha.',
    ),
    filas: [...porCuenta].slice(0, FILAS).flatMap(([cuenta, c]) => {
      const ws = getWorkspace(cuenta);
      return ws?.client_code ? [{ id: idConsulta('cliente', ws.client_code), titulo: ws.name, descripcion: `${euros(c.cents)} en ${c.n} ${c.n === 1 ? 'factura' : 'facturas'}` }] : [];
    }),
  };
}

function presupuestos(ahora: number): RespuestaAdmin {
  const enviados = listQuotes({ status: 'sent' }).map(quoteSummary);
  if (!enviados.length) return { texto: 'No hay presupuestos esperando una respuesta.' };
  const importe = (q: (typeof enviados)[number]) =>
    [q.onceTotalCents && euros(q.onceTotalCents), q.monthlyTotalCents && `${euros(q.monthlyTotalCents)} al mes`, q.yearlyTotalCents && `${euros(q.yearlyTotalCents)} al año`].filter(Boolean).join(' + ');
  return {
    texto: vista(
      `📄 ${cuantas(enviados.length, 'presupuesto sin respuesta', 'presupuestos sin respuesta')}`,
      lineas(enviados.map((q) => linea(q.workspaceName ?? q.customerName, importe(q), q.validUntil && q.validUntil < ahora ? 'caducado' : q.viewedAt ? 'lo ha abierto' : 'sin abrir'))),
    ),
    ...enlaceA('Ver presupuestos', '/panel/presupuestos'),
  };
}

function solicitudes(): RespuestaAdmin {
  const nuevas = listRequests({ status: 'new' });
  if (!nuevas.length) return { texto: 'No hay solicitudes nuevas.' };
  return {
    texto: vista(
      `📥 ${cuantas(countNewRequests(), 'solicitud nueva', 'solicitudes nuevas')}`,
      lineas(nuevas.map((s) => linea(s.workspaceName ?? (s.company || s.name), s.subject.slice(0, 60), CANAL[s.canal]))),
    ),
    ...enlaceA('Ver solicitudes', '/panel/solicitudes'),
  };
}

function altas(): RespuestaAdmin {
  const abiertas = altasAbiertas();
  if (!abiertas.length) return { texto: 'No hay altas en curso.' };
  return {
    texto: vista(
      `🚀 ${cuantas(abiertas.length, 'alta en curso', 'altas en curso')}`,
      lineas(abiertas.map((a) => linea(a.negocio, a.dominio, ESTADO_ALTA[a.estado] ?? a.estado.replace(/_/g, ' ')))),
    ),
    ...enlaceA('Ver altas', '/panel/altas'),
  };
}

async function saldo(): Promise<RespuestaAdmin> {
  const cents = await saldoDondominio();
  if (cents === null) return { texto: 'No se ha podido consultar el saldo de Dondominio.' };
  const umbral = leerAjustesWhatsapp().dondominioUmbralCents;
  const bajo = umbral > 0 && cents < umbral;
  return {
    texto: vista(
      `${bajo ? '⚠️' : '💶'} *Saldo de Dondominio: ${euros(cents)}*`,
      umbral > 0 ? `Se encuentra por ${bajo ? 'debajo' : 'encima'} del aviso, fijado en ${euros(umbral)}.` : '',
    ),
  };
}

const NO_HAY = 'No hay ningún cliente con ese código.';

async function cliente(codigo: string | undefined): Promise<RespuestaAdmin> {
  const c = codigo ? normalizarCodigoCliente(codigo) : null;
  const ws = c ? getWorkspaceByClientCode(c) : undefined;
  const ficha = ws && (await fichaComun(ws.id));
  if (!ws || !ficha) return { texto: NO_HAY };
  const porPagar = ficha.facturas.filter((f) => f.pagable);
  return {
    texto: vista(
      `👤 *${ficha.nombre}* (${ficha.codigo})`,
      [
        ficha.contacto.nombre && `*Contacto:* ${ficha.contacto.nombre}`,
        ficha.contacto.correo && `*Correo:* ${ficha.contacto.correo}`,
        ficha.contacto.telefono && `*Teléfono:* ${ficha.contacto.telefono}`,
      ].filter((x): x is string => !!x),
      [
        `*Facturas por cobrar:* ${porPagar.length ? `${porPagar.length} (${euros(porPagar.reduce((s, f) => s + f.pendienteCents, 0))})` : 'ninguna'}`,
        ficha.dominios.length ? `*Dominios:* ${ficha.dominios.map((d) => d.nombre).join(', ')}` : '',
        ficha.correo ? `*Buzones:* ${ficha.correo.buzones.length}${ficha.correo.plan ? `, plan ${ficha.correo.plan}` : ''}` : '',
        ficha.altas.length ? `*Altas:* ${ficha.altas.map((a) => `${a.dominio ?? 'sin dominio'} (${ESTADO_ALTA[a.estado as EstadoAlta] ?? 'terminada'})`).join(', ')}` : '',
      ].filter(Boolean),
    ),
    ...enlaceA('Abrir su ficha', `/panel/clientes/${encodeURIComponent(ws.id)}`),
  };
}

/** Por nombre, contacto, correo, dominio o código, sin tildes ni mayúsculas. */
async function buscar(termino: string | undefined): Promise<RespuestaAdmin> {
  const palabras = enLlano(termino ?? '').split(/\s+/).filter(Boolean);
  if (!palabras.length) return { texto: 'Escribe el nombre, el correo, el dominio o el código del cliente.' };
  const dominios = new Map<string, string>();
  for (const d of negocioAll<{ workspace_id: string; dominio: string }>("SELECT workspace_id, dominio FROM registros_dominio WHERE workspace_id IS NOT NULL AND estado = 'hecho'")) {
    dominios.set(d.workspace_id, `${dominios.get(d.workspace_id) ?? ''} ${d.dominio}`);
  }
  const encontrados = listWorkspaces().filter((ws) => {
    const pajar = enLlano([ws.name, ws.client_code, ws.contact_name, ws.billing_email, dominios.get(ws.id)].filter(Boolean).join(' '));
    return !!ws.client_code && palabras.every((p) => pajar.includes(p));
  });
  if (encontrados.length === 1) return cliente(encontrados[0].client_code!);
  if (!encontrados.length) return { texto: `No hay ningún cliente que coincida con «${(termino ?? '').slice(0, 60)}».` };
  return {
    texto: vista(`👤 ${cuantas(encontrados.length, 'cliente coincide', 'clientes coinciden')}`, encontrados.length > FILAS ? `Se muestran los ${FILAS} primeros. Escribe algo más para concretar.` : 'Elige uno.'),
    filas: encontrados.slice(0, FILAS).map((ws) => ({ id: idConsulta('cliente', ws.client_code!), titulo: ws.name, descripcion: ws.client_code! })),
  };
}

export async function consultaAdmin(que: Consulta, valor: string | undefined, ahora = Date.now()): Promise<RespuestaAdmin> {
  switch (que) {
    case 'resumen':
      return resumen(ahora);
    case 'pendientes':
      return pendientes();
    case 'conversacion':
      return conversacion(valor, ahora);
    case 'impagadas':
      return impagadas(ahora);
    case 'presupuestos':
      return presupuestos(ahora);
    case 'solicitudes':
      return solicitudes();
    case 'altas':
      return altas();
    case 'saldo':
      return saldo();
    case 'buscar':
      return buscar(valor);
    case 'cliente':
      return cliente(valor);
  }
}
