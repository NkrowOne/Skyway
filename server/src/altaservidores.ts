/**
 * Dominio propio de un cliente cuyo DNS pasa a Nubimio: el cliente cambia los
 * servidores DNS en la empresa donde contrató el dominio y nosotros ponemos los
 * registros. Es la alternativa a que los añada él uno a uno (`altaweb.ts`).
 *
 * Antes de darle los servidores se copian sus registros a la zona nueva, para que
 * su web y su correo sigan igual al cambiarlos. Si no se puede leer todo, no se
 * dan. El correo no se mueve al cambiar los servidores: solo cuando él lo pide,
 * con sus buzones ya creados.
 */
import { AltaError, AltaRow, RegistroDns, actualizarAlta, enlaceAlta, enviar, getAlta, registrarEventoAlta } from './altaweb';
import { notifyAdmin } from './brandmail';
import { COMENTARIO_SKYWAY, CloudflareClient, CloudflareError } from './cloudflare';
import { tokenCloudflareGuardado } from './cloudflareconfig';
import { DnsPropioError, ProveedorDns, RegistroCopiado, asegurarTxt, copiarEnZona, leerRegistros, leerServidores, quitarWebAnterior, servidoresActuales, tieneDnssec, usaServidores } from './dnspropio';
import { REGISTRADO_POR_OTRA, constaEnOtraCuenta, registradoPorOtra, zonaAsignada } from './dominiodeotra';
import { DominioDeCuenta, dominioDeCuenta, dominiosDeCuenta } from './dnssec';
import { alertaAbierta, negocioAll, negocioGet } from './db';
import { fechaLargaMadrid } from './fechamadrid';
import { MailwayError, applyCloudflare } from './mailway';
import { RegistradorError, abrirZonaCliente, comprobarZonaCliente, eliminarZonaPendiente, registradorConfigurado, zonaClienteActiva } from './registrador';
import { cederZona, dominiosDelTraslado, zonaDelTraslado } from './trasladodns';
import { safeParse } from './util';

interface Servidores {
  nameServers: string[];
  copiados: { tipo: RegistroCopiado['tipo']; nombre: string; valor: string; prioridad?: number }[];
  copiadoAt: number;
}

const DIA = 86_400_000;
const servidoresDe = (a: AltaRow): Servidores | null => (a.servidores ? safeParse<Servidores | null>(a.servidores, null) : null);

/** Tiene los dos servidores que hay que poner, y falta que el cambio se vea. */
export const esperaServidores = (a: AltaRow): boolean => a.estado === 'esperando_dns' && a.servidores_at === null && servidoresDe(a) !== null;

/** Veces que un alta puede preparar una zona, contando los dominios que corrige. */
const MAX_ZONAS = 5;
const zonasPedidas = (a: AltaRow): number => negocioGet<{ n: number }>("SELECT COUNT(*) AS n FROM altas_web_eventos WHERE alta_id = ? AND tipo = 'servidores_pedidos'", a.id)!.n;

/** El dominio ya usa los servidores de Nubimio y es de esta cuenta: los registros los ponemos nosotros. */
export const servidoresActivos = (a: AltaRow): boolean => a.servidores_at !== null && !registradoPorOtra(a.id);

const noDisponibles = (): AltaError => new AltaError(409, 'servidores_no_disponibles', 'En este dominio no se pueden cambiar los servidores DNS. Añade los registros uno a uno.');

/** Lo decide una persona. Un aviso por dominio y alta mientras siga abierto. */
function avisarDominioDudoso(a: AltaRow, dominio: string, motivo: string): void {
  const dedupeKey = `dominio_dudoso:${a.id}:${dominio}`;
  if (alertaAbierta(dedupeKey)) return;
  void notifyAdmin({
    subject: `Alta de ${a.negocio}: comprueba de quién es ${dominio}`,
    label: 'Alta web',
    heading: 'Un cliente quiere usar un dominio que puede ser de otro',
    paragraphs: [motivo, 'Skyway no ha añadido ningún registro. Comprueba de quién es el dominio antes de dar a nadie los servidores DNS.'],
    details: [{ label: 'Negocio', value: a.negocio }, { label: 'Dominio', value: dominio }],
    workspaceId: a.workspace_id,
    type: 'alta_web',
    dedupeKey,
  });
}

function avisarZonaRechazada(a: AltaRow, dominio: string, motivo: string): void {
  const dedupeKey = `zona_rechazada:${a.id}`;
  if (alertaAbierta(dedupeKey)) return;
  void notifyAdmin({
    subject: `Cloudflare no admite ${dominio}`,
    label: 'Alta web',
    heading: 'No se han podido dar los servidores DNS a un cliente',
    paragraphs: [`Cloudflare ha rechazado la zona de ${dominio}: ${motivo}`, 'El cliente puede añadir los registros uno a uno. Si la cuenta tiene más zonas pendientes que activas, elimina las que no se utilizan.'],
    details: [{ label: 'Negocio', value: a.negocio }, { label: 'Dominio', value: dominio }],
    workspaceId: a.workspace_id,
    type: 'alta_web',
    dedupeKey,
  });
}

/** No se ofrece con el DNS en Cloudflare: allí se ven direcciones de su proxy, y copiarlas dejaría la web sin servicio. */
const puedePedirlos = (a: AltaRow, proveedor: ProveedorDns | null): boolean =>
  a.modo === 'propio' && a.estado === 'esperando_dns' && !!a.dominio && !servidoresActivos(a) && (proveedor !== 'cloudflare' || zonaDelTraslado(a.workspace_id, a.dominio) !== null) && !!tokenCloudflareGuardado() && registradorConfigurado('com');

const clienteCf = (): CloudflareClient => {
  const token = tokenCloudflareGuardado();
  if (!token) throw new AltaError(503, 'servidores_no_disponibles', 'Ahora mismo no se pueden preparar los servidores DNS. Añade los registros uno a uno o inténtalo más tarde.');
  return new CloudflareClient(token);
};

const guardar = (a: AltaRow, s: Pick<Servidores, 'nameServers'>, registros: RegistroCopiado[]): AltaRow =>
  actualizarAlta(a.id, {
    servidores: JSON.stringify({
      nameServers: s.nameServers,
      copiados: registros.map(({ tipo, nombre, valor, prioridad }) => ({ tipo, nombre, valor, ...(prioridad === undefined ? {} : { prioridad }) })),
      copiadoAt: Date.now(),
    } satisfies Servidores),
  });

const preparando = new Map<string, Promise<AltaRow>>();

/** Prepara la zona con la copia de sus registros y devuelve el alta con los servidores que tiene que poner. */
export async function pedirServidores(a: AltaRow, proveedor: ProveedorDns | null): Promise<AltaRow> {
  if (!puedePedirlos(a, proveedor)) throw noDisponibles();
  if (servidoresDe(a)) return a;
  // Otra pulsación mientras se copian: la misma respuesta, sin empezar otra vez.
  const enCurso = preparando.get(a.id) ?? prepararZona(a).finally(() => preparando.delete(a.id));
  preparando.set(a.id, enCurso);
  return enCurso;
}

async function prepararZona(a: AltaRow): Promise<AltaRow> {
  const dominio = a.dominio!;
  try {
    if (constaEnOtraCuenta(dominio, a.workspace_id)) {
      avisarDominioDudoso(a, dominio, 'Ha solicitado cambiar los servidores DNS, y otra cuenta tiene ese dominio o lo ha solicitado.');
      throw noDisponibles();
    }
    // Está trasladando ese mismo dominio y sus registros ya están aquí: los pone él desde su Área, no se copian otra vez.
    const suya = zonaDelTraslado(a.workspace_id, dominio);
    if (suya?.activa) {
      cederZona(a.workspace_id, dominio, a.id);
      registrarEventoAlta(a.id, 'servidores', `${dominio} ya tiene su DNS en Nubimio por su traslado.`);
      return actualizarAlta(a.id, { zona_id: suya.id, servidores: JSON.stringify({ nameServers: suya.nameServers, copiados: suya.copiados, copiadoAt: Date.now() } satisfies Servidores) });
    }
    if (zonasPedidas(a) >= MAX_ZONAS) throw noDisponibles();
    const cf = clienteCf();
    if (await tieneDnssec(dominio)) {
      throw new AltaError(409, 'dominio_con_dnssec', `${dominio} tiene DNSSEC activado. Desactívalo en tu proveedor, espera 48 horas y vuelve a intentarlo: si cambias antes los servidores, el dominio dejaría de funcionar.`);
    }
    const registros = await leerRegistros(dominio);
    // Una zona que ya existe y que no abrió esta alta es de otro: nunca se toca.
    const zona = await abrirZonaCliente(dominio, {
      zonaId: a.zona_id ?? suya?.id ?? null,
      pedida: a.zona_pedida === dominio,
      anotar: (pedida) => void actualizarAlta(a.id, { zona_pedida: pedida ? dominio : null }),
      ajena: (zonaId) => zonaAsignada(zonaId, a.id),
    });
    if (!zona) {
      avisarDominioDudoso(a, dominio, 'Ha solicitado cambiar los servidores DNS, y ya existe una zona con ese nombre en la cuenta de Cloudflare de Nubimio.');
      throw noDisponibles();
    }
    // Corrigió el dominio mientras se copiaba: esta zona ya no vale.
    if (getAlta(a.id)?.dominio !== dominio) {
      await eliminarZonaPendiente(dominio, zona.id).catch(() => undefined);
      throw new AltaError(409, 'servidores_en_curso', 'El dominio ha cambiado. Vuelve a intentarlo.');
    }
    if (!a.zona_id) registrarEventoAlta(a.id, 'servidores_pedidos', `Zona creada en Cloudflare para ${dominio}.`);
    actualizarAlta(a.id, { zona_id: zona.id });
    if (suya) cederZona(a.workspace_id, dominio, a.id);
    await copiarEnZona(cf, zona.id, registros);
    registrarEventoAlta(a.id, 'servidores', `El cliente elige cambiar los servidores DNS de ${dominio}. Copiados ${registros.length} registros.`);
    return guardar(a, zona, registros);
  } catch (err) {
    if (err instanceof DnsPropioError) throw new AltaError(502, 'dns_sin_respuesta', 'No se han podido leer todos los registros de tu dominio, así que no hemos preparado el cambio. Inténtalo de nuevo en unos minutos.');
    if (err instanceof CloudflareError || err instanceof RegistradorError) {
      // Cloudflare no admite otra zona (por ejemplo, con más pendientes que activas): esperar no lo arregla.
      if (err instanceof RegistradorError && err.code !== 'red') avisarZonaRechazada(a, dominio, err.message);
      throw new AltaError(502, 'servidores_sin_respuesta', 'No se han podido preparar los servidores DNS. Inténtalo de nuevo en unos minutos o añade los registros uno a uno.');
    }
    throw err;
  }
}

/** Comprueba si ya ha cambiado los servidores. Hasta entonces, la copia se repasa cada día. */
export async function comprobarServidores(a: AltaRow): Promise<AltaRow> {
  const s = servidoresDe(a);
  if (!s || !a.zona_id || servidoresActivos(a)) return a;
  // Otra cuenta lo ha pedido o lo ha registrado después: apuntar aquí no dice de cuál de las dos es.
  if (constaEnOtraCuenta(a.dominio!, a.workspace_id)) {
    avisarDominioDudoso(a, a.dominio!, 'Tiene preparado el cambio de servidores DNS, y ahora otra cuenta tiene ese dominio o lo ha solicitado.');
    return a;
  }
  // Cloudflare lo mira por su cuenta: si ya lo ha visto, no se espera a que lo vea también este servidor.
  if (usaServidores(await servidoresActuales(a.dominio!), s.nameServers) || (await zonaClienteActiva(a.dominio!, a.zona_id).catch(() => false))) {
    // Cloudflare da la zona por activa cuando lo comprueba: se le pide ahora.
    await comprobarZonaCliente(a.zona_id).catch(() => undefined);
    registrarEventoAlta(a.id, 'servidores', `${a.dominio} ya usa los servidores DNS de Nubimio.`);
    return actualizarAlta(a.id, { servidores_at: Date.now() });
  }
  if (Date.now() - s.copiadoAt < DIA) return a;
  try {
    const registros = await leerRegistros(a.dominio!);
    await copiarEnZona(clienteCf(), a.zona_id, registros);
    return guardar(a, s, registros);
  } catch {
    // La copia anterior sigue valiendo: se repite en la comprobación siguiente.
    return a;
  }
}

/** El correo que cada proveedor pone de serie en un dominio recién contratado, lo utilice alguien o no. */
const MX_DE_SERIE = /(^|\.)(ionos\.\w+|1and1\.\w+|kundenserver\.de|perfora\.net|arsys\.(es|net)|serviciodecorreo\.es|dondominio\.com|dinahosting\.com|cdmon\.(com|net)|ovh\.net|hostinger\.com|rzone\.de|secureserver\.net)$/i;

/**
 * ¿Se cambia el correo sin preguntar más? Sí cuando nadie lo recibe hoy: no hay MX y no ha dicho que tenga correo, o el cliente ha dicho que no
 * tiene correo y el MX es el que su proveedor pone de serie. Con el de otro servicio, lo confirma antes.
 */
const cambiaElCorreo = (a: AltaRow): boolean => {
  if (a.correo_cambio_at !== null) return true;
  if (a.correo_fuera_at !== null) return false;
  const mx = servidoresDe(a)?.copiados.filter((x) => x.tipo === 'MX' && x.nombre === a.dominio) ?? [];
  // Dice que tiene correo y no se ha encontrado dónde lo recibe: también lo confirma antes.
  if (mx.length === 0) return a.correo_previo !== 'si';
  return a.correo_previo === 'no' && mx.every((x) => MX_DE_SERIE.test(x.valor));
};

/**
 * Pone en la zona los registros que en la guía añade el cliente: la prueba de
 * propiedad y, con los buzones creados, los del correo. Si recibe correo en otro
 * sitio, estos esperan a que él lo pida. Devuelve si ha cambiado algo.
 */
export async function ponerRegistros(a: AltaRow, registros: RegistroDns[]): Promise<boolean> {
  if (!servidoresActivos(a) || !a.zona_id) return false;
  const faltan = registros.filter((r) => r.para === 'correo' && !r.listo);
  if (faltan.length === 0) return false;
  try {
    if (a.fase === 'preparar') {
      let puesto = false;
      for (const r of faltan) if (r.tipo === 'TXT' && (await asegurarTxt(clienteCf(), a.zona_id, r.nombre, r.valor, COMENTARIO_SKYWAY))) puesto = true;
      return puesto;
    }
    if (!a.mail_domain_id || !cambiaElCorreo(a)) return false;
    const r = await applyCloudflare(a.mail_domain_id, { replaceConflicts: true });
    if (r.errors?.length) registrarEventoAlta(a.id, 'correo_dns', `Mailway no ha podido cambiar todos los registros del correo en Cloudflare (${r.errors.length}).`);
    return (r.applied?.length ?? 0) > 0;
  } catch (err) {
    if (!(err instanceof CloudflareError) && !(err instanceof MailwayError) && !(err instanceof AltaError)) throw err;
    registrarEventoAlta(a.id, 'correo_dns', `No se han podido poner los registros de ${a.dominio}: ${err.message}`);
    return false;
  }
}

/** La web nueva ocupa el sitio de la anterior, que se copió con el resto. */
export async function prepararSitioWeb(a: AltaRow): Promise<void> {
  if (servidoresActivos(a) && a.zona_id) await quitarWebAnterior(clienteCf(), a.zona_id, a.dominio!);
}

/** Tiene sus buzones y recibe el correo en otro sitio: falta que pida el cambio. */
export const faltaPasarCorreo = (a: AltaRow): boolean => servidoresActivos(a) && a.estado === 'esperando_dns' && a.fase === 'cambiar' && !!a.mail_domain_id && !cambiaElCorreo(a);

/** El cliente solicita recibir el correo en Nubimio: a partir de aquí se cambia el MX. */
export function pasarCorreo(a: AltaRow): AltaRow {
  if (!faltaPasarCorreo(a)) throw new AltaError(409, 'correo_no_disponible', 'En este momento no se puede cambiar el correo.');
  registrarEventoAlta(a.id, 'correo_cambio', `El cliente solicita recibir en Nubimio el correo de ${a.dominio}.`);
  return actualizarAlta(a.id, { correo_cambio_at: Date.now(), correo_fuera_at: null });
}

/** Prefiere dejarlo en su proveedor. Solo con una web que publicar: en «Solo correo» no quedaría nada. */
export const puedeDejarCorreo = (a: AltaRow): boolean => a.tipo === 'web' && a.correo_fuera_at === null && faltaPasarCorreo(a);

export function dejarCorreoFuera(a: AltaRow): void {
  if (!puedeDejarCorreo(a)) throw new AltaError(409, 'correo_no_disponible', 'En este momento no se puede cambiar el correo.');
  registrarEventoAlta(a.id, 'correo_fuera', `El cliente prefiere seguir recibiendo el correo de ${a.dominio} en su proveedor.`);
  actualizarAlta(a.id, { correo_fuera_at: Date.now() });
}

/** Si ya ha cambiado los servidores y Cloudflare aún no lo sabe, eliminarla dejaría su dominio sin servicio. */
async function quitarZona(dominio: string, zonaId: string, nameServers: string[]): Promise<void> {
  if (nameServers.length > 0 && usaServidores(await servidoresActuales(dominio), nameServers)) return;
  await eliminarZonaPendiente(dominio, zonaId);
}

/** Otro dominio: la zona del anterior sobra, si nadie ha llegado a usarla. */
export function olvidarServidores(a: AltaRow): Partial<AltaRow> {
  if (a.zona_id && a.dominio) void quitarZona(a.dominio, a.zona_id, servidoresDe(a)?.nameServers ?? []).catch(() => undefined);
  return { zona_id: null, zona_pedida: null, servidores: null, servidores_at: null, correo_cambio_at: null, correo_fuera_at: null };
}

/** Días que espera una zona a que el cliente cambie los servidores: el alta ya ha avisado a los 14. */
const ZONA_SIN_USAR_DIAS = 30;
/** Días que pasan, como poco, entre avisarle de que se van a retirar y retirarlos. */
const ZONA_AVISO_DIAS = 7;

/** Los servidores ya no responden: si los pusiera después, su dominio se quedaría sin web y sin correo. */
async function avisarRetirada(a: AltaRow, nameServers: string[]): Promise<void> {
  const avisado = await enviar(
    a,
    {
      subject: `Los servidores DNS de ${a.dominio} ya no están disponibles`,
      label: 'Dominio',
      preheader: 'Los servidores DNS que te facilitamos ya no están disponibles.',
      heading: 'Los servidores DNS ya no están disponibles',
      paragraphs: [
        `Los dos servidores DNS que te facilitamos para conectar ${a.dominio} ya no están disponibles. **No los indiques en tu proveedor:** tu web y tu correo dejarían de funcionar.`,
        'Si no hiciste el cambio, tu dominio sigue como antes. Para conectarlo, responde a este correo y te facilitaremos otros.',
      ],
      details: [{ label: 'Dominio', value: a.dominio! }, ...nameServers.map((n, k) => ({ label: `Servidor DNS ${k + 1} (retirado)`, value: n }))],
    },
    `servidores-retirados:${a.zona_id}`,
  );
  void notifyAdmin({
    subject: `Servidores DNS retirados: ${a.dominio}`,
    label: 'Alta web',
    heading: 'Se han retirado los servidores DNS de un cliente',
    paragraphs: [
      `El cliente no ha cambiado los servidores DNS de ${a.dominio} en ${ZONA_SIN_USAR_DIAS} días y su zona se ha eliminado de Cloudflare.`,
      avisado ? 'El cliente ya está avisado por correo de que no los utilice.' : 'No se ha podido avisar al cliente por correo: llámale para que no los utilice.',
    ],
    details: [{ label: 'Negocio', value: a.negocio }, { label: 'Dominio', value: a.dominio! }],
    workspaceId: a.workspace_id,
    type: 'alta_web',
    dedupeKey: `zona_retirada:${a.id}:${a.zona_id}`,
  });
}

/** Le dice hasta cuándo puede utilizarlos. Si el correo no sale, se repite en la pasada siguiente y no se retiran. */
async function avisarPlazo(a: AltaRow, hasta: number): Promise<void> {
  const enlace = enlaceAlta(a);
  const fecha = fechaLargaMadrid(hasta);
  const enviado = await enviar(
    a,
    {
      subject: `Tienes hasta el ${fecha} para cambiar los servidores DNS de ${a.dominio}`,
      label: 'Dominio',
      preheader: 'Todavía no has cambiado los servidores DNS de tu dominio.',
      heading: 'Falta conectar tu dominio',
      paragraphs: [
        `Te facilitamos dos servidores DNS para conectar ${a.dominio} y todavía no los has indicado en tu proveedor de dominio. Puedes utilizarlos hasta el ${fecha}. Después dejarán de estar disponibles.`,
        'Si no haces el cambio, tu dominio seguirá como ahora. Si necesitas ayuda, responde a este correo.',
      ],
      details: [{ label: 'Dominio', value: a.dominio! }],
      action: enlace ? { label: 'Gestionar dominio', url: enlace } : undefined,
    },
    `servidores-plazo:${a.zona_id}`,
  );
  if (enviado) registrarEventoAlta(a.id, `servidores_plazo:${a.zona_id}`, `Avisado de que los servidores DNS de ${a.dominio} se retiran si no los cambia antes del ${fecha}.`);
}

/**
 * Quita las zonas que se prepararon y nadie llegó a usar: Cloudflare no admite más si hay más pendientes que
 * activas. Antes se avisa al cliente, y no se retira ninguna sin que haya pasado una semana desde ese aviso. Con el
 * DNS sin respuesta no se toca nada: podría haberlos cambiado ya. Al azar: unas que fallen siempre no tapan a las demás.
 */
export async function retirarZonasSinUsar(now = Date.now()): Promise<void> {
  const viejas = negocioAll<AltaRow & { pedida_at: number }>(
    `SELECT * FROM (SELECT altas_web.*, (SELECT MAX(created_at) FROM altas_web_eventos e WHERE e.alta_id = altas_web.id AND e.tipo = 'servidores_pedidos') AS pedida_at
       FROM altas_web WHERE zona_id IS NOT NULL AND servidores IS NOT NULL AND servidores_at IS NULL AND dominio IS NOT NULL)
     WHERE pedida_at < ? ORDER BY RANDOM() LIMIT 5`,
    now - (ZONA_SIN_USAR_DIAS - ZONA_AVISO_DIAS) * DIA,
  );
  for (const a of viejas) {
    const avisado = negocioGet<{ created_at: number }>('SELECT created_at FROM altas_web_eventos WHERE alta_id = ? AND tipo = ?', a.id, `servidores_plazo:${a.zona_id}`)?.created_at;
    const caduca = Math.max(a.pedida_at + ZONA_SIN_USAR_DIAS * DIA, (avisado ?? now) + ZONA_AVISO_DIAS * DIA);
    if (avisado && now < caduca) continue;
    const nuestros = servidoresDe(a)?.nameServers ?? [];
    const actuales = await leerServidores(a.dominio!);
    if (actuales === null || actuales.some((n) => nuestros.includes(n))) continue;
    if (!avisado) {
      await avisarPlazo(a, caduca);
      continue;
    }
    try {
      await eliminarZonaPendiente(a.dominio!, a.zona_id!);
    } catch {
      continue;
    }
    actualizarAlta(a.id, { zona_id: null, zona_pedida: null, servidores: null });
    registrarEventoAlta(a.id, 'servidores', `Retirada la zona de ${a.dominio}: no ha cambiado los servidores DNS en ${ZONA_SIN_USAR_DIAS} días.`);
    await avisarRetirada(a, nuestros);
  }
}

export function vistaServidores(a: AltaRow, proveedor: ProveedorDns | null) {
  const s = servidoresDe(a);
  if (a.modo !== 'propio' || (!s && !puedePedirlos(a, proveedor))) return null;
  return {
    nameServers: s?.nameServers ?? [],
    copiados: s?.copiados ?? [],
    activos: servidoresActivos(a),
    puedePasarCorreo: faltaPasarCorreo(a) && a.correo_fuera_at === null,
    puedeDejarCorreo: puedeDejarCorreo(a),
  };
}

// ---------- el Área de clientes ----------

type FilaConectado = Pick<AltaRow, 'id' | 'dominio'>;
const CONECTADOS = `SELECT id, dominio FROM altas_web WHERE workspace_id = ? AND modo = 'propio' AND servidores_at IS NOT NULL AND mail_domain_id IS NOT NULL AND estado <> 'cancelada' AND NOT ${REGISTRADO_POR_OTRA}`;
const comoDominio = (f: Pick<FilaConectado, 'id'> & { dominio: string | null }) => ({ id: f.id, dominio: f.dominio!, dnssec: { activado: false, estado: 'no_disponible' as const }, externo: true });

/** Los dominios de la cuenta: los registrados con Nubimio y los propios con el DNS aquí (`externo`), cuya propiedad se comprobó. */
export function dominiosConDns(workspaceId: string): (DominioDeCuenta & { externo?: boolean })[] {
  const suyos = dominiosDeCuenta(workspaceId);
  const conectados = negocioAll<FilaConectado>(CONECTADOS, workspaceId).filter((f) => !suyos.some((d) => d.dominio === f.dominio));
  // Los que está trasladando y ya usan estos servidores: hasta que lleguen también administra sus registros.
  const enCamino = dominiosDelTraslado(workspaceId).filter((t) => ![...suyos, ...conectados].some((d) => d.dominio === t.dominio));
  return [...suyos, ...[...conectados, ...enCamino].map(comoDominio)];
}

export function dominioConDns(workspaceId: string, id: string): DominioDeCuenta | undefined {
  const d = dominioDeCuenta(workspaceId, id);
  if (d) return d;
  const f = negocioGet<FilaConectado>(`${CONECTADOS} AND id = ?`, workspaceId, id) ?? dominiosDelTraslado(workspaceId).find((t) => t.id === id);
  return f && comoDominio(f);
}
