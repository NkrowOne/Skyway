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
import { AltaError, AltaRow, RegistroDns, actualizarAlta, getAlta, registrarEventoAlta } from './altaweb';
import { notifyAdmin } from './brandmail';
import { COMENTARIO_SKYWAY, CloudflareClient, CloudflareError } from './cloudflare';
import { tokenCloudflareGuardado } from './cloudflareconfig';
import { DnsPropioError, ProveedorDns, RegistroCopiado, asegurarTxt, copiarEnZona, leerRegistros, quitarWebAnterior, servidoresActuales, tieneDnssec, usaServidores } from './dnspropio';
import { DominioDeCuenta, dominioDeCuenta, dominiosDeCuenta } from './dnssec';
import { negocioAll, negocioGet } from './db';
import { MailwayError, applyCloudflare } from './mailway';
import { abrirZonaCliente, comprobarZonaCliente, eliminarZonaPendiente, registradorConfigurado } from './registrador';
import { safeParse } from './util';

interface Servidores {
  nameServers: string[];
  copiados: { tipo: RegistroCopiado['tipo']; nombre: string; valor: string; prioridad?: number }[];
  copiadoAt: number;
}

const DIA = 86_400_000;
const servidoresDe = (a: AltaRow): Servidores | null => (a.servidores ? safeParse<Servidores | null>(a.servidores, null) : null);

/** El dominio ya usa los servidores de Nubimio: los registros los ponemos nosotros. */
export const servidoresActivos = (a: AltaRow): boolean => a.servidores_at !== null;

/** No se ofrece con el DNS en Cloudflare: allí se ven direcciones de su proxy, y copiarlas dejaría la web sin servicio. */
const puedePedirlos = (a: AltaRow, proveedor: ProveedorDns | null): boolean =>
  a.modo === 'propio' && a.estado === 'esperando_dns' && !!a.dominio && !servidoresActivos(a) && proveedor !== 'cloudflare' && !!tokenCloudflareGuardado() && registradorConfigurado('com');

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

const preparando = new Set<string>();

/** Prepara la zona con la copia de sus registros y devuelve el alta con los servidores que tiene que poner. */
export async function pedirServidores(a: AltaRow, proveedor: ProveedorDns | null): Promise<AltaRow> {
  if (!puedePedirlos(a, proveedor)) throw new AltaError(409, 'servidores_no_disponibles', 'En este dominio no se pueden cambiar los servidores DNS. Añade los registros uno a uno.');
  if (servidoresDe(a)) return a;
  if (preparando.has(a.id)) throw new AltaError(409, 'servidores_en_curso', 'Se están copiando tus registros. Actualiza la página en un minuto.');
  preparando.add(a.id);
  const dominio = a.dominio!;
  try {
    const cf = clienteCf();
    if (await tieneDnssec(dominio)) {
      throw new AltaError(409, 'dominio_con_dnssec', `${dominio} tiene DNSSEC activado. Desactívalo en tu proveedor, espera 48 horas y vuelve a intentarlo: si cambias antes los servidores, el dominio dejaría de funcionar.`);
    }
    const registros = await leerRegistros(dominio);
    // Una zona que ya existe y que no abrió esta alta es de otro: nunca se toca.
    const zona = await abrirZonaCliente(dominio, a.zona_id, a.zona_pedida === dominio, () => void actualizarAlta(a.id, { zona_pedida: dominio }));
    if (!zona) {
      void notifyAdmin({
        subject: `Alta de ${a.negocio}: ${dominio} ya tiene una zona en Cloudflare`,
        label: 'Alta web',
        heading: 'Un cliente quiere usar un dominio que ya está en Cloudflare',
        paragraphs: ['Ha pedido cambiar los servidores DNS y ya existe una zona con ese nombre en la cuenta de Nubimio. No se ha tocado. Comprueba de quién es el dominio.'],
        details: [{ label: 'Negocio', value: a.negocio }, { label: 'Dominio', value: dominio }],
        workspaceId: a.workspace_id,
        type: 'alta_web',
        dedupeKey: `zona_ajena:${dominio}`,
      });
      throw new AltaError(409, 'servidores_no_disponibles', 'En este dominio no se pueden cambiar los servidores DNS. Añade los registros uno a uno.');
    }
    // Corrigió el dominio mientras se copiaba: esta zona ya no vale.
    if (getAlta(a.id)?.dominio !== dominio) {
      await eliminarZonaPendiente(dominio, zona.id).catch(() => undefined);
      throw new AltaError(409, 'servidores_en_curso', 'El dominio ha cambiado. Vuelve a intentarlo.');
    }
    actualizarAlta(a.id, { zona_id: zona.id });
    await copiarEnZona(cf, zona.id, registros);
    registrarEventoAlta(a.id, 'servidores', `El cliente elige cambiar los servidores DNS de ${dominio}. Copiados ${registros.length} registros.`);
    return guardar(a, zona, registros);
  } catch (err) {
    if (err instanceof DnsPropioError) throw new AltaError(502, 'dns_sin_respuesta', 'No se han podido leer todos los registros de tu dominio, así que no hemos preparado el cambio. Inténtalo de nuevo en unos minutos.');
    if (err instanceof CloudflareError) throw new AltaError(502, 'servidores_sin_respuesta', 'No se han podido preparar los servidores DNS. Inténtalo de nuevo en unos minutos.');
    throw err;
  } finally {
    preparando.delete(a.id);
  }
}

/** Comprueba si ya ha cambiado los servidores. Hasta entonces, la copia se repasa cada día. */
export async function comprobarServidores(a: AltaRow): Promise<AltaRow> {
  const s = servidoresDe(a);
  if (!s || !a.zona_id || servidoresActivos(a)) return a;
  if (usaServidores(await servidoresActuales(a.dominio!), s.nameServers)) {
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

const cambiaElCorreo = (a: AltaRow): boolean => a.correo_cambio_at !== null || !servidoresDe(a)?.copiados.some((x) => x.tipo === 'MX' && x.nombre === a.dominio);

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

/** El cliente pide recibir el correo en Nubimio: a partir de aquí se cambia el MX. */
export function pasarCorreo(a: AltaRow): AltaRow {
  if (!faltaPasarCorreo(a)) throw new AltaError(409, 'correo_no_disponible', 'En este momento no se puede cambiar el correo.');
  registrarEventoAlta(a.id, 'correo_cambio', `El cliente pide recibir en Nubimio el correo de ${a.dominio}.`);
  return actualizarAlta(a.id, { correo_cambio_at: Date.now() });
}

/** Otro dominio: la zona del anterior sobra, si nadie ha llegado a usarla. */
export function olvidarServidores(a: AltaRow): Partial<AltaRow> {
  if (a.zona_id && a.dominio) void eliminarZonaPendiente(a.dominio, a.zona_id).catch(() => undefined);
  return { zona_id: null, zona_pedida: null, servidores: null, servidores_at: null, correo_cambio_at: null };
}

export function vistaServidores(a: AltaRow, proveedor: ProveedorDns | null) {
  const s = servidoresDe(a);
  if (a.modo !== 'propio' || (!s && !puedePedirlos(a, proveedor))) return null;
  return {
    nameServers: s?.nameServers ?? [],
    copiados: s?.copiados ?? [],
    activos: servidoresActivos(a),
    puedePasarCorreo: faltaPasarCorreo(a),
  };
}

// ---------- el Área de clientes ----------

type FilaConectado = Pick<AltaRow, 'id' | 'dominio'>;
const CONECTADOS = "SELECT id, dominio FROM altas_web WHERE workspace_id = ? AND modo = 'propio' AND servidores_at IS NOT NULL AND mail_domain_id IS NOT NULL AND estado <> 'cancelada'";
const comoDominio = (f: FilaConectado) => ({ id: f.id, dominio: f.dominio!, dnssec: { activado: false, estado: 'no_disponible' as const }, externo: true });

/** Los dominios de la cuenta: los registrados con Nubimio y los propios con el DNS aquí (`externo`), cuya propiedad se comprobó. */
export function dominiosConDns(workspaceId: string): (DominioDeCuenta & { externo?: boolean })[] {
  const suyos = dominiosDeCuenta(workspaceId);
  const conectados = negocioAll<FilaConectado>(CONECTADOS, workspaceId).filter((f) => !suyos.some((d) => d.dominio === f.dominio));
  return [...suyos, ...conectados.map(comoDominio)];
}

export function dominioConDns(workspaceId: string, id: string): DominioDeCuenta | undefined {
  const d = dominioDeCuenta(workspaceId, id);
  if (d) return d;
  const f = negocioGet<FilaConectado>(`${CONECTADOS} AND id = ?`, workspaceId, id);
  return f && comoDominio(f);
}
