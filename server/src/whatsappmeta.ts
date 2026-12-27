/**
 * WhatsApp en Meta: comprobar la conexión y dejarla preparada desde Skyway.
 *
 * Meta reparte esto por varias pantallas y una parte solo existe en su API. Aquí
 * se comprueba cada pieza (token, secreto, número, avisos y plantilla) y se
 * configuran las que se pueden repetir sin consecuencias: la dirección que recibe
 * los avisos, la suscripción de la cuenta y la plantilla.
 *
 * Registrar el número va aparte (`registrarNumero`; `retirarNumero` lo deshace) y nunca sin fijar antes el
 * almacenamiento en Alemania: Meta solo deja elegirlo con el número sin registrar.
 * Es la condición de Legal; si Meta no lo confirma, no se registra.
 *
 * El token y el secreto van en la cabecera (Meta solo admite en la dirección el
 * token que se comprueba) y nunca salen en una respuesta ni en un error: de Meta
 * se repite el código, no su mensaje, que puede llevar parte de la petición.
 */
import { asegurarVerifyToken, leerAjustesWhatsapp, secretosWhatsapp } from './whatsappavisos';
import { PLANTILLAS_MENSAJE, estadoPlantillas, guardarEstadoPlantillas } from './whatsappplantillas';

const GRAPH = 'https://graph.facebook.com';
const PLAZO_MS = 15_000;
/** Lo que contesta una persona pasadas 24 horas: también a quien no tiene cuenta, así que no habla de «tu servicio». */
export const PLANTILLA_RESPUESTA = 'respuesta_nubimio';
/** A la administración: abre el chat, y los avisos salen después como mensajes normales. */
export const PLANTILLA_ADMINISTRACION = 'nubimio_alerta_cuenta';
export const BOTON_AVISOS = 'Ver los avisos';

interface PlantillaMeta {
  nombre: string;
  texto: string;
  /** Uno por variable: Meta los exige para revisar el texto. */
  ejemplos?: readonly string[];
  boton?: string;
}
/**
 * Las de la administración y el equipo; las de los clientes, en `PLANTILLAS_MENSAJE`
 * (`whatsappplantillas.ts`). Meta trata como publicidad un texto que no dice de qué
 * es, y la cobra más cara: el texto va cerrado y solo cambian los datos que lo concretan.
 * La de la administración dice cuándo, cuántos y que se han solicitado, porque la primera
 * (`nubimio_avisos`, «hay avisos pendientes») pasó a publicidad el 27-12-2026.
 */
const PLANTILLAS: readonly PlantillaMeta[] = [
  { nombre: PLANTILLA_RESPUESTA, texto: 'El equipo de Nubimio ha respondido a tu consulta:\n\n{{1}}\n\nPuedes responder en este chat.', ejemplos: ['El cambio de horario ya se ha publicado en tu web.'] },
  {
    nombre: PLANTILLA_ADMINISTRACION,
    texto: `Alerta de tu cuenta de administración de Nubimio, registrada el {{1}}.\n\nAvisos pendientes de revisar: {{2}}.\n\nRecibes este mensaje porque has solicitado las alertas del servicio en este número. Pulsa «${BOTON_AVISOS}» para consultarlos en este chat.`,
    ejemplos: ['27 de diciembre a las 09:21', '3'],
    boton: BOTON_AVISOS,
  },
  ...Object.values(PLANTILLAS_MENSAJE).map((p) => ({ nombre: p.nombre, texto: p.texto, ejemplos: ['Panadería Sol'] })),
];
/** Lo que el bot necesita del token. */
const PERMISOS = ['whatsapp_business_messaging', 'whatsapp_business_management'];
const DIA_MS = 86_400_000;
/** Alemania: donde Meta guarda los mensajes en la Unión Europea. */
const REGION = 'DE';
/** Error de Meta al registrar con un PIN que no es el del número. */
const PIN_DISTINTO = 133005;
/** Estado de un número retirado. Su `platform_type` puede seguir en CLOUD_API: no dice si está en marcha. */
const RETIRADO = 'DISCONNECTED';

export type EstadoPunto = 'bien' | 'falta' | 'aviso';
export interface Punto {
  id: 'datos' | 'token' | 'secreto' | 'numero' | 'envio' | 'nombre' | 'almacenamiento' | 'webhook' | 'suscripcion' | 'plantilla';
  titulo: string;
  estado: EstadoPunto;
  detalle: string;
}

type Json = Record<string, unknown>;
type Respuesta = { ok: true; datos: Json } | { ok: false; codigo: number | null };

const objeto = (v: unknown): Json => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Json) : {});
const lista = (v: unknown): Json[] => (Array.isArray(v) ? v.map(objeto) : []);
const cadena = (v: unknown): string => (typeof v === 'string' ? v : typeof v === 'number' ? String(v) : '');

async function graph(version: string, camino: string, token: string, cuerpo?: Json): Promise<Respuesta> {
  try {
    const r = await fetch(`${GRAPH}/${version}/${camino}`, {
      method: cuerpo ? 'POST' : 'GET',
      headers: { Authorization: `Bearer ${token}`, ...(cuerpo ? { 'Content-Type': 'application/json' } : {}) },
      ...(cuerpo ? { body: JSON.stringify(cuerpo) } : {}),
      redirect: 'error',
      signal: AbortSignal.timeout(PLAZO_MS),
    });
    const datos = objeto(await r.json().catch(() => null));
    if (r.ok && !datos.error) return { ok: true, datos };
    const codigo = objeto(datos.error).code;
    return { ok: false, codigo: typeof codigo === 'number' ? codigo : r.status };
  } catch {
    return { ok: false, codigo: null };
  }
}

const fallo = (r: { codigo: number | null }): string => (r.codigo === null ? 'Meta no responde. Inténtalo de nuevo más tarde.' : `Meta ha respondido con el error ${r.codigo}.`);

interface Contexto {
  version: string;
  token: string;
  /** Token de la aplicación (identificador y secreto), o null si el secreto no vale. */
  tokenApp: string | null;
  appId: string;
  phoneNumberId: string;
  wabaId: string;
  webhookUrl: string | null;
}

/** Comprueba los datos, el token y el secreto; sin ellos no se puede mirar nada más. */
async function abrir(webhookUrl: string | null): Promise<{ puntos: Punto[]; ctx: Contexto | null }> {
  const a = leerAjustesWhatsapp();
  const { token, appSecret } = secretosWhatsapp();
  const faltan = [
    !token && 'el token de acceso',
    !appSecret && 'el secreto de la aplicación',
    !a.phoneNumberId && 'el identificador del número',
    !a.wabaId && 'el identificador de la cuenta',
  ].filter((x): x is string => typeof x === 'string');
  if (faltan.length || !token || !appSecret) {
    return { puntos: [{ id: 'datos', titulo: 'Datos de Meta', estado: 'falta', detalle: `Falta ${faltan.join(', ')}. Complétalo y guarda los ajustes.` }], ctx: null };
  }
  const puntos: Punto[] = [{ id: 'datos', titulo: 'Datos de Meta', estado: 'bien', detalle: 'Completos.' }];
  const app = await graph(a.graphVersion, 'app?fields=id', token);
  const appId = app.ok ? cadena(app.datos.id) : '';
  if (!app.ok || !/^\d+$/.test(appId)) {
    const detalle = app.ok || app.codigo === null ? fallo({ codigo: null }) : `El token no es válido o ha caducado (error ${app.codigo}).`;
    return { puntos: [...puntos, { id: 'token', titulo: 'Token de acceso', estado: 'falta', detalle }], ctx: null };
  }
  const candidato = `${appId}|${appSecret}`;
  const info = await graph(a.graphVersion, `debug_token?input_token=${encodeURIComponent(token)}`, candidato);
  if (info.ok) {
    const d = objeto(info.datos.data);
    const scopes = Array.isArray(d.scopes) ? d.scopes : [];
    const sin = PERMISOS.filter((p) => !scopes.includes(p));
    const caduca = typeof d.expires_at === 'number' ? d.expires_at * 1000 : 0;
    const dias = Math.floor((caduca - Date.now()) / DIA_MS);
    puntos.push(
      sin.length
        ? { id: 'token', titulo: 'Token de acceso', estado: 'falta', detalle: sin.length > 1 ? `Le faltan los permisos ${sin.join(' y ')}.` : `Le falta el permiso ${sin[0]}.` }
        : caduca && dias < 30
          ? { id: 'token', titulo: 'Token de acceso', estado: 'aviso', detalle: dias < 1 ? 'Caduca en menos de un día. Es válido para pruebas; después, sustitúyelo por el de un usuario del sistema.' : `Caduca dentro de ${dias} ${dias === 1 ? 'día' : 'días'}.` }
          : { id: 'token', titulo: 'Token de acceso', estado: 'bien', detalle: 'Válido y con los permisos necesarios.' },
      { id: 'secreto', titulo: 'Secreto de la aplicación', estado: 'bien', detalle: 'Corresponde a la aplicación del token.' },
    );
  } else {
    puntos.push({
      id: 'secreto',
      titulo: 'Secreto de la aplicación',
      estado: 'falta',
      detalle: info.codigo === null ? fallo(info) : `No corresponde a la aplicación del token (error ${info.codigo}).`,
    });
  }
  return { puntos, ctx: { version: a.graphVersion, token, tokenApp: info.ok ? candidato : null, appId, phoneNumberId: a.phoneNumberId, wabaId: a.wabaId, webhookUrl } };
}

/** ¿Guarda Meta los mensajes de este número en Alemania? `null`: no se ha podido leer. */
async function enAlemania(c: Contexto): Promise<{ si: boolean } | { si: null; codigo: number | null }> {
  const r = await graph(c.version, `${c.phoneNumberId}/settings`, c.token);
  if (!r.ok) return { si: null, codigo: r.codigo };
  const s = objeto(r.datos.storage_configuration);
  // La guía de Meta escribe el estado en mayúsculas y su referencia, en minúsculas.
  return { si: cadena(s.status).toUpperCase() === 'IN_COUNTRY_STORAGE_ENABLED' && cadena(s.data_localization_region) === REGION };
}

/** Las piezas de las que depende un envío, tal y como las nombra Meta. */
const PIEZAS_ENVIO: Record<string, { de: string; en: string }> = {
  PHONE_NUMBER: { de: 'del número', en: 'en el número' },
  WABA: { de: 'de la cuenta de mensajes', en: 'en la cuenta de mensajes' },
  BUSINESS: { de: 'de la empresa', en: 'en la empresa' },
  APP: { de: 'de la aplicación', en: 'en la aplicación' },
};

/** Errores de las llamadas por SIP, que Nubimio no utiliza: Meta los incluye entre los del número aunque no afecten a los mensajes. */
const ERRORES_DE_LLAMADAS = ['138024', '138025'];
/** «The Business has not passed business verification»: limita a cuántos se escribe primero, no las respuestas. */
const SIN_VERIFICAR = '141010';

/**
 * Si Meta deja enviar mensajes. Un número puede constar como conectado y tener la
 * cuenta limitada o bloqueada. El motivo llega en texto libre: aquí se dice qué
 * pieza es y su código, y el texto se lee en el administrador de WhatsApp.
 */
function puntoEnvio(r: Respuesta): Punto {
  const base = { id: 'envio', titulo: 'Envío de mensajes' } as const;
  if (!r.ok) return { ...base, estado: 'aviso', detalle: `No se ha podido comprobar si Meta limita los envíos. ${fallo(r)}` };
  const salud = objeto(r.datos.health_status);
  const estado = cadena(salud.can_send_message);
  if (estado === 'AVAILABLE') return { ...base, estado: 'bien', detalle: 'Meta no limita los envíos.' };
  if (estado !== 'LIMITED' && estado !== 'BLOCKED') return { ...base, estado: 'aviso', detalle: 'Meta no indica si limita los envíos.' };
  const afectadas = lista(salud.entities).filter((e) => cadena(e.can_send_message) === estado);
  const piezas = afectadas.map((e) => PIEZAS_ENVIO[cadena(e.entity_type)]).filter((x) => x !== undefined);
  const codigos = [...new Set(afectadas.flatMap((e) => lista(e.errors)).map((e) => cadena(e.error_code)))].filter((x) => /^\d{1,10}$/.test(x) && !ERRORES_DE_LLAMADAS.includes(x));
  const donde = (clave: 'de' | 'en') => `${piezas.length ? ` ${new Intl.ListFormat('es').format(piezas.map((p) => p[clave]))}` : ''}${codigos.length ? ` (${codigos.length > 1 ? 'errores' : 'error'} ${codigos.join(', ')})` : ''}`;
  if (estado === 'LIMITED' && codigos.length === 1 && codigos[0] === SIN_VERIFICAR) {
    return { ...base, estado: 'aviso', detalle: `Meta limita los envíos${donde('de')}: falta verificar la empresa. Se puede responder con normalidad a quien escribe.` };
  }
  return estado === 'BLOCKED'
    ? { ...base, estado: 'falta', detalle: `Meta ha bloqueado los envíos${donde('en')}. El motivo se encuentra en el administrador de WhatsApp.` }
    : { ...base, estado: 'aviso', detalle: `Meta limita los envíos${donde('de')}. El motivo se encuentra en el administrador de WhatsApp.` };
}

/** Hasta que Meta aprueba el nombre, en la lista de chats de los clientes sale el teléfono. */
function puntoNombre(estado: string, limite: string): Punto {
  const base = { id: 'nombre', titulo: 'Nombre en los chats' } as const;
  const clientes = /^TIER_(\d+K?|UNLIMITED)$/.exec(limite)?.[1];
  const tope = clientes ? ` Límite actual: ${clientes === 'UNLIMITED' ? 'sin límite de' : clientes.replace('K', '.000')} clientes nuevos al día.` : '';
  if (estado === 'APPROVED') return { ...base, estado: 'bien', detalle: `Aprobado por Meta.${tope}` };
  // Así lo deja Meta sin revisarlo: el nombre vale, pero la lista de chats no lo enseña hasta verificar la empresa.
  if (estado === 'AVAILABLE_WITHOUT_REVIEW') return { ...base, estado: 'aviso', detalle: `Meta lo admite sin revisión. En la lista de chats se muestra el teléfono hasta que Meta verifique la empresa.${tope}` };
  if (estado === 'DECLINED' || estado === 'REJECTED') return { ...base, estado: 'falta', detalle: `Meta lo ha rechazado. Revísalo en el administrador de WhatsApp.${tope}` };
  return { ...base, estado: 'aviso', detalle: `Meta todavía no lo ha aprobado (estado: ${/^[A-Z_]{1,40}$/.test(estado) ? estado : 'desconocido'}). Mientras tanto, se muestra el teléfono.${tope}` };
}

async function mirarNumero(c: Contexto): Promise<Punto[]> {
  const titulo = 'Número';
  const [n, nombre, limite, salud, enCuenta, guardado] = await Promise.all([
    graph(c.version, `${c.phoneNumberId}?fields=status,platform_type`, c.token),
    // Aparte: si Meta cambia uno de estos campos, el resto se sigue comprobando.
    graph(c.version, `${c.phoneNumberId}?fields=name_status`, c.token),
    graph(c.version, `${c.phoneNumberId}?fields=whatsapp_business_manager_messaging_limit`, c.token),
    graph(c.version, `${c.phoneNumberId}?fields=health_status`, c.token),
    graph(c.version, `${c.wabaId}/phone_numbers?fields=id&limit=100`, c.token),
    enAlemania(c),
  ]);
  if (!n.ok) return [{ id: 'numero', titulo, estado: 'falta', detalle: `No se puede leer el número. ${fallo(n)}` }];
  const puntos: Punto[] = [];
  const estado = cadena(n.datos.status);
  if (enCuenta.ok && !lista(enCuenta.datos.data).some((x) => cadena(x.id) === c.phoneNumberId)) {
    puntos.push({ id: 'numero', titulo, estado: 'falta', detalle: 'El número no pertenece a la cuenta indicada. Revisa los dos identificadores.' });
  } else if (estado === 'CONNECTED') {
    puntos.push({ id: 'numero', titulo, estado: 'bien', detalle: 'Registrado y listo para enviar y recibir.' });
    puntos.push(puntoEnvio(salud));
    puntos.push(puntoNombre(nombre.ok ? cadena(nombre.datos.name_status) : '', limite.ok ? cadena(limite.datos.whatsapp_business_manager_messaging_limit) : ''));
  } else {
    puntos.push({ id: 'numero', titulo, estado: 'aviso', detalle: `Todavía no está preparado para su uso (estado de Meta: ${/^[A-Z_]{1,40}$/.test(estado) ? estado : 'desconocido'}).` });
  }
  const base = { id: 'almacenamiento', titulo: 'Almacenamiento' } as const;
  if (guardado.si === null) puntos.push({ ...base, estado: 'aviso', detalle: `No se ha podido leer. ${fallo(guardado)}` });
  else if (guardado.si) puntos.push({ ...base, estado: 'bien', detalle: 'Los mensajes se guardan en Alemania.' });
  else puntos.push({ ...base, estado: 'aviso', detalle: 'No está fijado en Alemania. En un número de prueba es normal; en el definitivo, se fija al registrarlo.' });
  return puntos;
}

async function mirarWebhook(c: Contexto): Promise<Punto> {
  const base = { id: 'webhook', titulo: 'Dirección de los avisos' } as const;
  if (!c.webhookUrl) return { ...base, estado: 'falta', detalle: 'El servicio del bot no tiene dominio.' };
  if (!c.tokenApp) return { ...base, estado: 'falta', detalle: 'Es necesario el secreto correcto de la aplicación para comprobarla.' };
  const r = await graph(c.version, `${c.appId}/subscriptions`, c.tokenApp);
  if (!r.ok) return { ...base, estado: 'falta', detalle: fallo(r) };
  const s = lista(r.datos.data).find((x) => x.object === 'whatsapp_business_account');
  const campos = lista(s?.fields).map((f) => cadena(f.name));
  if (!s || s.active === false || s.callback_url !== c.webhookUrl) return { ...base, estado: 'falta', detalle: 'Meta no envía los mensajes al bot.' };
  if (!campos.includes('messages')) return { ...base, estado: 'falta', detalle: 'Falta activar el aviso de mensajes («messages»).' };
  return { ...base, estado: 'bien', detalle: 'Meta envía los mensajes al bot.' };
}

async function mirarSuscripcion(c: Contexto): Promise<Punto> {
  const base = { id: 'suscripcion', titulo: 'Cuenta unida a la aplicación' } as const;
  const r = await graph(c.version, `${c.wabaId}/subscribed_apps`, c.token);
  if (!r.ok) return { ...base, estado: 'falta', detalle: fallo(r) };
  const unida = lista(r.datos.data).some((x) => cadena(objeto(x.whatsapp_business_api_data).id) === c.appId);
  return unida ? { ...base, estado: 'bien', detalle: 'La aplicación recibe los avisos de esta cuenta.' } : { ...base, estado: 'falta', detalle: 'La aplicación no recibe los avisos de esta cuenta.' };
}

type Cuenta = Pick<Contexto, 'version' | 'token' | 'wabaId'>;

/** Las plantillas, o el fallo al leerlas. Anota cuáles se pueden utilizar. */
async function leerPlantillas(c: Cuenta): Promise<{ ok: true; plantillas: (Json | undefined)[] } | { ok: false; codigo: number | null }> {
  const r = await graph(c.version, `${c.wabaId}/message_templates?name=nubimio&fields=name,status,language,category&limit=50`, c.token);
  if (!r.ok) return r;
  // El filtro de Meta busca por parte del nombre: se compara entero.
  const plantillas = PLANTILLAS.map((p) => lista(r.datos.data).find((x) => x.name === p.nombre && x.language === 'es'));
  guardarEstadoPlantillas({ ...estadoPlantillas(), utiles: PLANTILLAS.filter((_, i) => plantillas[i]?.status === 'APPROVED' && plantillas[i]?.category === 'UTILITY').map((p) => p.nombre) });
  return { ok: true, plantillas };
}

async function crearPlantilla(c: Cuenta, p: PlantillaMeta): Promise<Respuesta> {
  const r = await graph(c.version, `${c.wabaId}/message_templates`, c.token, {
    name: p.nombre,
    language: 'es',
    category: 'UTILITY',
    components: [
      { type: 'BODY', text: p.texto, ...(p.ejemplos ? { example: { body_text: [p.ejemplos] } } : {}) },
      ...(p.boton ? [{ type: 'BUTTONS', buttons: [{ type: 'QUICK_REPLY', text: p.boton }] }] : []),
    ],
  });
  const e = estadoPlantillas();
  const { [p.nombre]: _, ...fallos } = e.fallos;
  guardarEstadoPlantillas({ ...e, fallos: r.ok ? fallos : { ...fallos, [p.nombre]: r.codigo } });
  return r;
}

const CADA_HORA_MS = 3_600_000;

/**
 * Cada hora: qué plantillas admite Meta como de servicio, porque puede cambiarlas
 * de categoría, y de precio, sin preguntar. Crea las que faltan, cada una una sola
 * vez: si Meta no la admite, la revisa una persona.
 */
export async function vigilarPlantillas(ahora = Date.now()): Promise<void> {
  const a = leerAjustesWhatsapp();
  const { token } = secretosWhatsapp();
  if (!a.activo || !token || !a.wabaId || ahora - estadoPlantillas().revisado < CADA_HORA_MS) return;
  const c: Cuenta = { version: a.graphVersion, token, wabaId: a.wabaId };
  const r = await leerPlantillas(c);
  if (!r.ok) return;
  guardarEstadoPlantillas({ ...estadoPlantillas(), revisado: Date.now() });
  for (const [i, p] of PLANTILLAS.entries()) {
    const marca = `${a.wabaId}:${p.nombre}`;
    const e = estadoPlantillas();
    if (r.plantillas[i] || e.creadas.includes(marca)) continue;
    // Antes de enviarla: una respuesta perdida no la crea dos veces.
    guardarEstadoPlantillas({ ...e, creadas: [...e.creadas, marca] });
    const x = await crearPlantilla(c, p);
    // Sin respuesta de Meta no se sabe si está: la próxima revisión lo ve y, si falta, la crea.
    if (!x.ok && x.codigo === null) guardarEstadoPlantillas({ ...estadoPlantillas(), creadas: e.creadas });
  }
}

async function mirarPlantilla(c: Contexto): Promise<Punto> {
  const base = { id: 'plantilla', titulo: 'Plantillas de los avisos y las respuestas' } as const;
  const r = await leerPlantillas(c);
  if (!r.ok) return { ...base, estado: 'falta', detalle: fallo(r) };
  const { plantillas } = r;
  if (plantillas.some((p) => p && p.status !== 'APPROVED' && p.status !== 'PENDING')) return { ...base, estado: 'falta', detalle: 'Meta no ha aprobado alguna. Revísala en el administrador de WhatsApp.' };
  const { fallos } = estadoPlantillas();
  const faltan = PLANTILLAS.filter((_, k) => !plantillas[k]).map((p) => `${p.nombre}${fallos[p.nombre] ? ` (error ${fallos[p.nombre]} de Meta)` : ''}`);
  if (faltan.length) return { ...base, estado: 'falta', detalle: faltan.length === plantillas.length ? 'No están creadas.' : `Falta crear ${faltan.join(', ')}.` };
  const publicidad = PLANTILLAS.filter((_, k) => plantillas[k]?.category !== 'UTILITY').map((p) => p.nombre);
  const pendientes = PLANTILLAS.filter((_, k) => plantillas[k]?.status === 'PENDING').map((p) => p.nombre);
  if (publicidad.length) return { ...base, estado: 'aviso', detalle: `Meta considera publicidad ${publicidad.length === 1 ? 'la plantilla' : 'las plantillas'} ${publicidad.join(', ')}, por lo que Skyway no ${publicidad.length === 1 ? 'la' : 'las'} envía.${pendientes.length ? ` ${pendientes.length === 1 ? 'Plantilla' : 'Plantillas'} en revisión por Meta: ${pendientes.join(', ')}.` : ''}` };
  if (pendientes.length) return { ...base, estado: 'aviso', detalle: 'En revisión por Meta.' };
  return { ...base, estado: 'bien', detalle: 'Aprobadas por Meta.' };
}

async function mirarTodo(puntos: Punto[], ctx: Contexto): Promise<Punto[]> {
  const [numero, webhook, suscripcion, plantilla] = await Promise.all([mirarNumero(ctx), mirarWebhook(ctx), mirarSuscripcion(ctx), mirarPlantilla(ctx)]);
  return [...puntos, ...numero, webhook, suscripcion, plantilla];
}

/** Solo lee: qué está bien y qué falta en Meta. */
export async function comprobarMeta(webhookUrl: string | null): Promise<Punto[]> {
  const { puntos, ctx } = await abrir(webhookUrl);
  return ctx ? mirarTodo(puntos, ctx) : puntos;
}

/**
 * Configura en Meta lo que falta de la dirección de los avisos, la suscripción
 * de la cuenta y la plantilla, y devuelve el estado final. Se puede repetir.
 */
export async function prepararMeta(webhookUrl: string | null): Promise<{ puntos: Punto[]; hechos: Punto['id'][]; errores: string[] }> {
  const { puntos, ctx } = await abrir(webhookUrl);
  const hechos: Punto['id'][] = [];
  const errores: string[] = [];
  if (!ctx || !ctx.tokenApp || !ctx.webhookUrl) return { puntos: ctx ? await mirarTodo(puntos, ctx) : puntos, hechos, errores };
  const [webhook, suscripcion, creadas] = await Promise.all([mirarWebhook(ctx), mirarSuscripcion(ctx), leerPlantillas(ctx)]);
  const hacer = async (id: Punto['id'], que: string, r: Promise<Respuesta>) => {
    const x = await r;
    if (!x.ok) errores.push(`${que} ${fallo(x)}`);
    else if (!hechos.includes(id)) hechos.push(id);
  };
  if (webhook.estado !== 'bien') {
    // Meta llama en ese momento al bot para comprobar el token de verificación.
    await hacer(
      'webhook',
      'No se ha podido configurar la dirección de los avisos: comprueba que el servicio del bot está en marcha.',
      graph(ctx.version, `${ctx.appId}/subscriptions`, ctx.tokenApp, { object: 'whatsapp_business_account', callback_url: ctx.webhookUrl, verify_token: asegurarVerifyToken(), fields: 'messages' }),
    );
  }
  if (suscripcion.estado !== 'bien') await hacer('suscripcion', 'No se ha podido unir la cuenta a la aplicación.', graph(ctx.version, `${ctx.wabaId}/subscribed_apps`, ctx.token, {}));
  // Solo las que faltan: una rechazada no se envía otra vez sin que una persona la revise.
  if (creadas.ok) {
    for (const [i, p] of PLANTILLAS.entries()) {
      if (creadas.plantillas[i]) continue;
      await hacer('plantilla', 'No se ha podido crear una plantilla.', crearPlantilla(ctx, p));
    }
  }
  return { puntos: await mirarTodo(puntos, ctx), hechos, errores };
}

/**
 * Registra el número en la API, con el almacenamiento ya fijado en Alemania.
 * El PIN es la verificación en dos pasos del número: se envía a Meta y no se
 * guarda ni se registra. Un número que ya funciona no se toca.
 */
export async function registrarNumero(pin: string, webhookUrl: string | null): Promise<{ puntos: Punto[]; registrado: boolean; error: string | null }> {
  const { puntos, ctx } = await abrir(webhookUrl);
  const fin = async (registrado: boolean, error: string | null) => ({ puntos: ctx ? await mirarTodo(puntos, ctx) : puntos, registrado, error });
  if (!ctx) return fin(false, 'Completa antes los datos de Meta.');
  const n = await graph(ctx.version, `${ctx.phoneNumberId}?fields=status,code_verification_status,platform_type`, ctx.token);
  if (!n.ok) return fin(false, `No se puede leer el número. ${fallo(n)}`);
  // Solo un número que todavía no está en ninguna API: registrar otra vez uno en marcha lo interrumpe.
  const retirado = n.datos.status === RETIRADO;
  const libre = retirado || (n.datos.platform_type === 'NOT_APPLICABLE' && n.datos.status !== 'CONNECTED');
  if (!libre) return fin(false, 'El número ya está registrado. No se ha cambiado nada.');
  // Uno retirado ya se verificó en su día y Meta no lo pide otra vez; si lo pidiera, lo dice al registrarlo.
  if (!retirado && n.datos.code_verification_status !== 'VERIFIED') return fin(false, 'Verifica antes el número en Meta con el código que recibe por SMS o por llamada.');
  let alemania = await enAlemania(ctx);
  if (alemania.si === false) {
    const r = await graph(ctx.version, `${ctx.phoneNumberId}/settings`, ctx.token, {
      storage_configuration: { status: 'IN_COUNTRY_STORAGE_ENABLED', data_localization_region: REGION },
    });
    if (!r.ok) return fin(false, `No se ha podido fijar el almacenamiento en Alemania y el número no se ha registrado. ${fallo(r)}`);
    alemania = await enAlemania(ctx);
  }
  if (alemania.si !== true) return fin(false, 'Meta no confirma el almacenamiento en Alemania y el número no se ha registrado.');
  const registrar = () => graph(ctx.version, `${ctx.phoneNumberId}/register`, ctx.token, { messaging_product: 'whatsapp', pin });
  let r = await registrar();
  // El número ya tenía otro PIN, por ejemplo el del asistente de Meta: se fija el que acaba de escribir la persona.
  if (!r.ok && r.codigo === PIN_DISTINTO && (await graph(ctx.version, ctx.phoneNumberId, ctx.token, { pin })).ok) r = await registrar();
  return r.ok ? fin(true, null) : fin(false, `El almacenamiento está en Alemania, pero no se ha podido registrar el número. ${fallo(r)}`);
}

/**
 * Vuelta atrás: retira el número de la API para poder usarlo otra vez en la
 * aplicación de WhatsApp Business. Deja de atender el bot en ese momento.
 */
export async function retirarNumero(webhookUrl: string | null): Promise<{ puntos: Punto[]; retirado: boolean; error: string | null }> {
  const { puntos, ctx } = await abrir(webhookUrl);
  const fin = async (retirado: boolean, error: string | null) => ({ puntos: ctx ? await mirarTodo(puntos, ctx) : puntos, retirado, error });
  if (!ctx) return fin(false, 'Completa antes los datos de Meta.');
  const n = await graph(ctx.version, `${ctx.phoneNumberId}?fields=status,platform_type`, ctx.token);
  if (!n.ok) return fin(false, `No se puede leer el número. ${fallo(n)}`);
  if (n.datos.platform_type !== 'CLOUD_API' || n.datos.status === RETIRADO) return fin(false, 'El número no está registrado. No se ha cambiado nada.');
  const r = await graph(ctx.version, `${ctx.phoneNumberId}/deregister`, ctx.token, {});
  return r.ok ? fin(true, null) : fin(false, `No se ha podido retirar el número. ${fallo(r)}`);
}
