/**
 * El DNS de un .com antes de trasladarlo automáticamente (`trasladocom.ts`): Cloudflare solo admite el traslado
 * si el dominio ya usa los servidores DNS de su zona. Se prepara antes de cobrar, para que nadie pague un
 * traslado que no se puede hacer.
 *
 * Es la misma vía que «cambiar los servidores DNS» de un alta (`altaservidores.ts`): se crea la zona, se copian
 * los registros del dominio y el cliente pone los dos servidores en su empresa actual. Lo que no se puede copiar
 * con seguridad (el DNS en otra cuenta de Cloudflare, una zona que no es suya) lo hace una persona: `motivo`
 * queda puesto y la web vuelve al presupuesto de siempre, sin decirle por qué.
 */
import { AltaRow } from './altaweb';
import { type BrandMail, brandName, notifyAdmin, saludoCorreo, sendBrandMail } from './brandmail';
import { CloudflareClient, CloudflareError } from './cloudflare';
import { tokenCloudflareGuardado } from './cloudflareconfig';
import { negocioAll, negocioGet, negocioRun, getWorkspace } from './db';
import { direccionDeAviso } from './direccionaviso';
import { DnsPropioError, RegistroCopiado, copiarEnZona, leerRegistros, leerServidores, proveedorDe, servidoresActuales, sigueFirmado, tieneDnssec, usaServidores } from './dnspropio';
import { constaEnOtraCuenta } from './dominiodeotra';
import type { DatosDominio, EmpresaDominio } from './empresadominio';
import { fechaLargaMadrid } from './fechamadrid';
import { RegistradorError, abrirZonaCliente, comprobarZonaCliente, eliminarZonaPendiente, registradorConfigurado, zonaClienteActiva } from './registrador';
import { TrasladoError, enlaceGuia, enEmpresa, preparadoDe, releerPreparado, trasladoAbierto } from './trasladoentrada';
import type { WorkspaceRow } from './types';
import { id as newId, safeParse } from './util';

const DIA = 86_400_000;
const NOMBRE_DNS_RE = /^(?:[a-z0-9_](?:[a-z0-9_-]{0,61}[a-z0-9_])?\.)*[a-z0-9_](?:[a-z0-9_-]{0,61}[a-z0-9_])?$/;
/** Las que no dejan cambiar los servidores DNS (Wix, Shopify) y la que ya es el registrador de destino. */
const SIN_SERVIDORES_PROPIOS: EmpresaDominio[] = ['wix', 'shopify', 'cloudflare'];
/** Zonas sin activar a la vez por cuenta: Cloudflare no admite más si hay más pendientes que activas. */
const MAX_ZONAS = 5;
/** Lo que espera una zona a que el cliente cambie los servidores, y lo que pasa desde que se le avisa. Como en un alta. */
const ZONA_SIN_USAR_DIAS = 30;
const ZONA_AVISO_DIAS = 7;
/** Cloudflare solo admite solicitar la comprobación de una zona gratuita una vez cada hora. */
const ACTIVACION_CADA_MS = 3_600_000;
/** Mientras el cliente está con ello, se mira en cada pasada; después, cada media hora. */
const RECIENTE_MS = 2 * 3_600_000;
/** Lo que los demás servidores DNS recuerdan el DNSSEC de un .com después de retirarlo: un día (el TTL de su registro DS). */
const OLVIDO_DNSSEC_MS = DIA;
/** Nombres que puede añadir el cliente a los que se buscan. */
const MAX_NOMBRES = 20;
/** Si lo ha dejado a medias hace este tiempo, se le escribe cuando ya puede continuar. */
const AUSENTE_MS = 15 * 60_000;

interface Servidores {
  nameServers: string[];
  copiados: { tipo: RegistroCopiado['tipo']; nombre: string; valor: string; prioridad?: number }[];
  copiadoAt: number;
  creadaAt: number;
  /** Cuándo se ha visto el cambio en el registro: Cloudflare puede tardar en dar la zona por activa. */
  vistoAt?: number;
  comprobadaAt?: number;
  /** Han salido después de esperar a DNSSEC, y el cliente no lo sabe: se le escribe si no vuelve antes. */
  porDecir?: boolean;
  /** Los que ha añadido el cliente: el DNS no da la lista entera y solo se encuentran los que se preguntan. */
  nombres?: string[];
  /** Cuándo ha dado por buena la copia. Hasta entonces no se le enseñan los servidores. */
  revisadaAt?: number;
}

/** Lo que dice el cliente de la copia de sus registros: que falta un nombre, o que está completa. */
export interface RevisionDns {
  nombre?: string;
  revisada?: boolean;
}

interface FilaDns {
  id: string;
  workspace_id: string;
  dominio: string;
  alta_id: string | null;
  zona_pedida: number;
  zona_id: string | null;
  servidores: string | null;
  activa_at: number | null;
  dnssec: 'activo' | 'quitando' | null;
  dnssec_fuera_at: number | null;
  motivo: string | null;
  avisado: 'listo' | 'plazo' | null;
  avisado_at: number | null;
  created_at: number;
  updated_at: number;
}

/** Lo que ve el cliente de la preparación de un .com. */
export interface PreparadoCom {
  /** `activo`: lo desactiva él en su empresa. `quitando`: ya lo ha hecho y falta un día para que lo olviden los demás servidores. */
  dnssec: 'activo' | 'quitando' | null;
  /** Con `quitando`, cuándo podrá continuar. */
  dnssecHasta: string | null;
  /** Los dos servidores que tiene que poner. Vacío mientras tenga DNSSEC. */
  nameServers: string[];
  copiados: Servidores['copiados'];
  /** Ha comprobado que en `copiados` están todos. */
  revisada: boolean;
  /** `visto`: ya los ha cambiado y Cloudflare lo está comprobando. */
  cambio: 'pendiente' | 'visto' | 'activo';
}

const dnsDe = (workspaceId: string, dominio: string): FilaDns | undefined => negocioGet<FilaDns>('SELECT * FROM traslados_dns WHERE workspace_id = ? AND dominio = ?', workspaceId, dominio);
const servidoresDe = (f: Pick<FilaDns, 'servidores'>): Servidores | null => safeParse<Servidores | null>(f.servidores, null);

function cambiar(f: FilaDns, c: Partial<Omit<FilaDns, 'id' | 'workspace_id' | 'dominio'>>): FilaDns {
  const campos = Object.keys(c) as (keyof typeof c)[];
  negocioRun(`UPDATE traslados_dns SET ${campos.map((k) => `${k} = ?`).join(', ')} WHERE id = ?`, ...campos.map((k) => c[k] as string | number | null), f.id);
  return { ...f, ...c };
}

const guardar = (f: FilaDns, s: Servidores): FilaDns => cambiar(f, { servidores: JSON.stringify(s) });
const resumen = (rs: RegistroCopiado[]): Servidores['copiados'] => rs.map(({ tipo, nombre, valor, prioridad }) => ({ tipo, nombre, valor, ...(prioridad === undefined ? {} : { prioridad }) }));

/** La preparación de un .com, o null si su traslado lo hace una persona. */
export function preparadoCom(workspaceId: string, dominio: string, empresa: EmpresaDominio | null, datos: Partial<DatosDominio>): PreparadoCom | null {
  if (!dominio.endsWith('.com') || !registradorConfigurado('com') || !tokenCloudflareGuardado()) return null;
  if (empresa && SIN_SERVIDORES_PROPIOS.includes(empresa)) return null;
  const f = dnsDe(workspaceId, dominio);
  if (f?.motivo) return null;
  const s = f && servidoresDe(f);
  return {
    dnssec: f ? f.dnssec : datos.com?.dnssec ? 'activo' : null,
    dnssecHasta: f?.dnssec === 'quitando' && f.dnssec_fuera_at !== null ? new Date(f.dnssec_fuera_at + OLVIDO_DNSSEC_MS).toISOString() : null,
    nameServers: s?.nameServers ?? [],
    copiados: s?.copiados ?? [],
    revisada: s?.revisadaAt !== undefined,
    cambio: f?.activa_at ? 'activo' : s?.vistoAt ? 'visto' : 'pendiente',
  };
}

const clienteCf = (): CloudflareClient => {
  const token = tokenCloudflareGuardado();
  if (!token) throw new RegistradorError('Falta el token de Cloudflare.', 'no_configurado', false);
  return new CloudflareClient(token);
};

/** El cliente vuelve a escribir el dominio: lo que lo impedía puede haber cambiado. */
export function reintentarDns(workspaceId: string, dominio: string): void {
  negocioRun('DELETE FROM traslados_dns WHERE workspace_id = ? AND dominio = ? AND motivo IS NOT NULL AND zona_id IS NULL', workspaceId, dominio);
  // Con la zona ya preparada continúa por donde iba, salvo que otra cuenta siga teniéndolo.
  if (!constaEnOtraCuenta(dominio, workspaceId)) negocioRun('UPDATE traslados_dns SET motivo = NULL WHERE workspace_id = ? AND dominio = ? AND motivo IS NOT NULL', workspaceId, dominio);
}

/** Constaba en el registro la última vez que se miró y ya no: se apunta aunque todavía no se le esté preparando nada. */
export function dnssecRetirado(workspaceId: string, dominio: string, ahora: number): void {
  const f = asegurarFila(workspaceId, dominio);
  if (f.dnssec_fuera_at === null) cambiar(f, { dnssec: 'quitando', dnssec_fuera_at: ahora });
}

/** A partir de aquí lo hace una persona. Si puede hacer algo antes de que el cliente lo solicite, se la avisa. */
export async function pasarAPersona(ws: WorkspaceRow, dominio: string, motivo: string, aviso?: string): Promise<void> {
  const f = asegurarFila(ws.id, dominio);
  cambiar(f, { motivo });
  if (!aviso) return;
  await notifyAdmin({
    subject: `Traslado de un .com sin automatizar: ${dominio}`,
    label: 'Dominio',
    heading: 'Un traslado necesita a una persona',
    paragraphs: [aviso, 'El cliente puede solicitarlo con un presupuesto, y el traslado lo hace una persona cuando lo pague.'],
    details: [{ label: 'Cuenta', value: ws.name }, { label: 'Dominio', value: dominio }],
    workspaceId: ws.id,
    dedupeKey: `traslado-com-manual:${ws.id}:${dominio}:${motivo}`,
  });
}

function asegurarFila(workspaceId: string, dominio: string): FilaDns {
  const ahora = Date.now();
  negocioRun('INSERT INTO traslados_dns (id, workspace_id, dominio, created_at, updated_at) VALUES (?, ?, ?, ?, ?) ON CONFLICT (workspace_id, dominio) DO NOTHING', newId('tdn'), workspaceId, dominio, ahora, ahora);
  return dnsDe(workspaceId, dominio)!;
}

/** Una sola operación de preparación por dominio, incluidas las revisiones de la copia y el repaso periódico. */
const enMarcha = new Map<string, Promise<void>>();

async function enSerie<T>(dominio: string, tarea: () => Promise<T>): Promise<T> {
  const turno = (enMarcha.get(dominio) ?? Promise.resolve()).then(tarea);
  // Un error no impide que se atienda la siguiente petición.
  const fin = turno.then(() => undefined, () => undefined);
  enMarcha.set(dominio, fin);
  try {
    return await turno;
  } finally {
    if (enMarcha.get(dominio) === fin) enMarcha.delete(dominio);
  }
}

/** Una revisión se refiere a los registros disponibles al solicitarla, no a otra copia. */
const firmaCopia = (copiados: Servidores['copiados']): string =>
  JSON.stringify(copiados.map((r) => JSON.stringify([r.tipo, r.nombre, r.valor, r.prioridad ?? null])).sort());

function guardarCopia(f: FilaDns, s: Servidores, registros: RegistroCopiado[], ahora: number, nombres = s.nombres): FilaDns {
  const copiados = resumen(registros);
  const revisadaAt = firmaCopia(copiados) === firmaCopia(s.copiados) ? s.revisadaAt : undefined;
  return guardar(f, { ...s, nombres, copiados, copiadoAt: ahora, revisadaAt });
}

/** El cliente quiere saber cómo va: prepara la zona si falta y mira si ya ha cambiado los servidores. */
export async function prepararDns(ws: WorkspaceRow, dominio: string, datos: DatosDominio, revision: RevisionDns = {}, copiaVista?: Servidores['copiados']): Promise<void> {
  try {
    await enSerie(dominio, async () => {
      if (!preparadoDe(ws.id, dominio)) throw new TrasladoError(404, 'transfer_not_found', 'Ese dominio no se está preparando para un traslado automático.');
      if (trasladoAbierto(ws, dominio)) throw new TrasladoError(409, 'transfer_exists', 'El traslado de ese dominio ya está solicitado.');
      const ahora = Date.now();
      const f = cambiar(asegurarFila(ws.id, dominio), { updated_at: ahora });
      if (f.motivo) return;
      await avanzar(ws, f, datos, ahora);
      if (revision.nombre) await buscarNombre(ws.id, dominio, revision.nombre);
      if (revision.revisada && copiaVista) revisarCopia(ws.id, dominio, ahora, firmaCopia(copiaVista));
      const hoy = dnsDe(ws.id, dominio);
      const s = hoy && servidoresDe(hoy);
      if (hoy && s?.porDecir) guardar(hoy, { ...s, porDecir: undefined });
    });
  } catch (e) {
    if (e instanceof DnsPropioError) throw new TrasladoError(502, 'transfer_dns_failed', 'No se han podido leer todos los registros de tu dominio. Inténtalo de nuevo en unos minutos.');
    if (e instanceof RegistradorError || e instanceof CloudflareError) throw new TrasladoError(502, 'transfer_unavailable', 'El registrador no responde. Vuelve a intentarlo en unos minutos.');
    throw e;
  }
}

/**
 * Que un servidor DNS ya no lo vea no dice nada de los demás: cada uno lo recuerda un día desde que lo leyó, y durante
 * ese tiempo rechazaría los servidores nuevos. Se cuenta desde que deja de constar en el registro.
 */
async function dnssecDe(f: FilaDns, com: DatosDominio['com'], ahora: number): Promise<Pick<FilaDns, 'dnssec' | 'dnssec_fuera_at'>> {
  if (com?.dnssec) return { dnssec: 'activo', dnssec_fuera_at: null };
  const seRecuerda = await tieneDnssec(f.dominio);
  const fuera = f.dnssec_fuera_at ?? (f.dnssec || seRecuerda ? ahora : await retiradoAntes(f, com?.cambiadoMs ?? null, ahora));
  if (fuera === null || (!seRecuerda && ahora - fuera >= OLVIDO_DNSSEC_MS)) return { dnssec: null, dnssec_fuera_at: null };
  return { dnssec: 'quitando', dnssec_fuera_at: fuera };
}

/**
 * Lo retiró antes de escribir aquí su dominio: nunca se ha visto publicado. Se sospecha con el registro cambiado hace
 * menos de un día y sus servidores firmando todavía. Con los nuestros ya dados no se mira: el último cambio sería ese.
 */
async function retiradoAntes(f: FilaDns, cambiadoMs: number | null, ahora: number): Promise<number | null> {
  if (cambiadoMs === null || ahora - cambiadoMs >= OLVIDO_DNSSEC_MS || f.activa_at !== null || servidoresDe(f)) return null;
  return (await sigueFirmado(f.dominio)) ? cambiadoMs : null;
}

async function avanzar(ws: WorkspaceRow, leida: FilaDns, datos: DatosDominio, ahora: number): Promise<void> {
  const { dominio } = leida;
  const { dnssec, dnssec_fuera_at } = await dnssecDe(leida, datos.com, ahora);
  let f = cambiar(dnsDe(ws.id, dominio) ?? leida, { dnssec, dnssec_fuera_at });
  // El alta ha soltado su zona (otro dominio, o retirada por no usarse). Si el dominio ya la usa, sigue siendo la de este traslado.
  if (f.alta_id && !negocioGet('SELECT 1 FROM altas_web WHERE id = ? AND zona_id = ? AND lower(dominio) = ?', f.alta_id, f.zona_id, dominio)) {
    const enUso = f.zona_id !== null && !zonaDeOtro(f.zona_id, ws.id) && (await zonaClienteActiva(dominio, f.zona_id));
    f = cambiar(f, enUso ? { alta_id: null, activa_at: f.activa_at ?? ahora } : { alta_id: null, zona_id: null, zona_pedida: 0, servidores: null, activa_at: null });
  }
  if (f.activa_at !== null) return;
  if (!servidoresDe(f)) {
    // Con DNSSEC, el dominio dejaría de funcionar al cambiar los servidores: no se le dan.
    if (dnssec) return;
    const nueva = await prepararZona(ws, f);
    if (!nueva) return;
    f = leida.dnssec ? guardar(nueva, { ...servidoresDe(nueva)!, porDecir: true }) : nueva;
  }
  await comprobarCambio(f);
}

/** El cliente dice que falta un nombre: se busca con los demás y se añade a la zona, y desde aquí también en los repasos. */
async function buscarNombre(workspaceId: string, dominio: string, escrito: string): Promise<void> {
  const nombre = escrito.trim().toLowerCase().replace(/\.$/, '').replace(new RegExp(`(^|\\.)${dominio.replaceAll('.', '\\.')}$`), '');
  if (!NOMBRE_DNS_RE.test(nombre) || nombre.length + dominio.length > 250) throw new TrasladoError(400, 'transfer_dns_name', 'Escribe solo el nombre, sin el dominio: por ejemplo, «tienda».');
  const f = dnsDe(workspaceId, dominio);
  const s = f && servidoresDe(f);
  if (!f?.zona_id || !s || f.motivo || f.alta_id || s.vistoAt || f.activa_at !== null) throw new TrasladoError(409, 'transfer_dns_closed', 'Los servidores DNS ya se han cambiado. Añade el registro desde «Dominios».');
  const nombres = [...new Set([...(s.nombres ?? []), nombre])];
  if (nombres.length > MAX_NOMBRES) throw new TrasladoError(409, 'transfer_dns_limit', 'Has añadido muchos nombres. Escríbenos desde «Ayuda» y copiamos el resto.');
  const registros = await leerRegistros(dominio, nombres);
  if (!registros.some((r) => r.nombre === `${nombre}.${dominio}`)) throw new TrasladoError(409, 'transfer_dns_name_empty', `No hay ningún registro propio para «${nombre}». Comprueba cómo aparece en tu proveedor.`);
  await copiarEnZona(clienteCf(), f.zona_id, registros);
  const hoy = dnsDe(workspaceId, dominio);
  const deHoy = hoy?.id === f.id ? servidoresDe(hoy) : null;
  if (hoy && deHoy) guardarCopia(hoy, deHoy, registros, Date.now(), nombres);
}

function revisarCopia(workspaceId: string, dominio: string, ahora: number, firma: string): void {
  const f = dnsDe(workspaceId, dominio);
  const s = f && servidoresDe(f);
  if (f && s && s.revisadaAt === undefined && firmaCopia(s.copiados) === firma) guardar(f, { ...s, revisadaAt: ahora });
}

/** Zonas que cada cuenta tiene creándose: dos dominios a la vez no pasan los dos del máximo. */
const creando = new Map<string, number>();

async function prepararZona(ws: WorkspaceRow, f: FilaDns): Promise<FilaDns | null> {
  const { dominio } = f;
  if (constaEnOtraCuenta(dominio, ws.id)) {
    await pasarAPersona(ws, dominio, 'otra_cuenta', 'Quiere trasladar un dominio que otra cuenta tiene o ha solicitado. Comprueba de quién es antes de seguir.');
    return null;
  }
  const alta = negocioGet<Pick<AltaRow, 'id' | 'zona_id' | 'servidores'>>(
    "SELECT id, zona_id, servidores FROM altas_web WHERE workspace_id = ? AND lower(dominio) = ? AND zona_id IS NOT NULL AND servidores IS NOT NULL AND estado <> 'cancelada' ORDER BY updated_at DESC LIMIT 1",
    ws.id, dominio,
  );
  if (alta) {
    const s = safeParse<Partial<Servidores>>(alta.servidores, {});
    if (s.nameServers?.length) {
      const ahora = Date.now();
      return cambiar(f, { alta_id: alta.id, zona_id: alta.zona_id, servidores: JSON.stringify({ nameServers: s.nameServers, copiados: s.copiados ?? [], copiadoAt: s.copiadoAt ?? ahora, creadaAt: ahora } satisfies Servidores) });
    }
  }
  const actuales = await leerServidores(dominio);
  if (actuales === null) throw new DnsPropioError('El registro no contesta.');
  if (!f.zona_id && proveedorDe(actuales) === 'cloudflare') {
    // Allí se ven las direcciones de su proxy: copiarlas dejaría la web sin servicio.
    await pasarAPersona(ws, dominio, 'dns_en_cloudflare');
    return null;
  }
  const enCamino = creando.get(ws.id) ?? 0;
  if (!f.zona_id && enCamino + negocioGet<{ n: number }>('SELECT COUNT(*) AS n FROM traslados_dns WHERE workspace_id = ? AND zona_id IS NOT NULL AND activa_at IS NULL', ws.id)!.n >= MAX_ZONAS) {
    throw new TrasladoError(409, 'transfer_too_many', 'Tienes varios dominios a medio preparar. Termina o descarta uno antes de empezar otro.');
  }
  creando.set(ws.id, enCamino + 1);
  try {
    return await crearZona(ws, f);
  } finally {
    const quedan = (creando.get(ws.id) ?? 1) - 1;
    if (quedan > 0) creando.set(ws.id, quedan);
    else creando.delete(ws.id);
  }
}

async function crearZona(ws: WorkspaceRow, f: FilaDns): Promise<FilaDns | null> {
  const { dominio } = f;
  const registros = await leerRegistros(dominio);
  let zona: { id: string; nameServers: string[] } | null;
  try {
    zona = await abrirZonaCliente(dominio, {
      zonaId: f.zona_id,
      pedida: f.zona_pedida === 1,
      anotar: (pedida) => void cambiar(f, { zona_pedida: pedida ? 1 : 0 }),
      ajena: (zonaId) => zonaDeOtro(zonaId, ws.id),
    });
  } catch (e) {
    if (!(e instanceof RegistradorError) || e.code === 'red') throw e;
    await pasarAPersona(ws, dominio, 'zona_rechazada', `Cloudflare ha rechazado la zona de ${dominio}: ${e.message} Si la cuenta tiene más zonas pendientes que activas, elimina las que no se utilizan.`);
    return null;
  }
  if (!zona) {
    await pasarAPersona(ws, dominio, 'zona_existente', 'Quiere trasladar un dominio que ya tiene una zona en la cuenta de Cloudflare de Nubimio. Comprueba de quién es antes de seguir.');
    return null;
  }
  // Lo ha descartado mientras se creaba.
  if (dnsDe(ws.id, dominio)?.id !== f.id) {
    await eliminarZonaPendiente(dominio, zona.id).catch(() => undefined);
    return null;
  }
  const conZona = cambiar(f, { zona_id: zona.id, zona_pedida: 1 });
  await copiarEnZona(clienteCf(), zona.id, registros);
  // Los servidores se enseñan cuando la copia está completa.
  return guardar(conZona, { nameServers: zona.nameServers, copiados: resumen(registros), copiadoAt: Date.now(), creadaAt: Date.now() });
}

const zonaDeOtro = (zonaId: string, workspaceId: string): boolean =>
  !!negocioGet(
    `SELECT 1 FROM altas_web WHERE zona_id = ? AND workspace_id IS NOT ? UNION ALL SELECT 1 FROM registros_dominio WHERE zona_id = ?
     UNION ALL SELECT 1 FROM traslados_dns WHERE zona_id = ? AND workspace_id IS NOT ? LIMIT 1`,
    zonaId, workspaceId, zonaId, zonaId, workspaceId,
  );

/** Vale cuando Cloudflare da la zona por activa: es lo que exige para trasladar. Hasta entonces, la copia se repasa cada día. */
async function comprobarCambio(f: FilaDns): Promise<void> {
  const { dominio } = f;
  const s = servidoresDe(f)!;
  const zonaId = f.zona_id!;
  if (constaEnOtraCuenta(dominio, f.workspace_id)) {
    const ws = getWorkspace(f.workspace_id);
    if (ws) await pasarAPersona(ws, dominio, 'otra_cuenta', 'Está preparando su traslado y ahora otra cuenta tiene ese dominio o lo ha solicitado. Comprueba de quién es antes de seguir.');
    return;
  }
  const ahora = Date.now();
  if (await zonaClienteActiva(dominio, zonaId)) {
    cambiar(f, { activa_at: ahora });
    return;
  }
  if (usaServidores(await servidoresActuales(dominio), s.nameServers)) {
    if (ahora - (s.comprobadaAt ?? 0) < ACTIVACION_CADA_MS) return;
    await comprobarZonaCliente(zonaId).catch(() => undefined);
    guardar(f, { ...s, vistoAt: s.vistoAt ?? ahora, comprobadaAt: ahora });
    return;
  }
  if (f.alta_id || s.vistoAt || ahora - s.copiadoAt < DIA) return;
  const registros = await leerRegistros(dominio, s.nombres);
  await copiarEnZona(clienteCf(), zonaId, registros);
  guardarCopia(f, s, registros, ahora);
}

/** Con el DNS ya aquí, eliminar la zona dejaría su dominio sin servicio: solo se quita la que nadie usa. */
async function quitarZona(f: FilaDns): Promise<boolean> {
  if (!f.zona_id || f.alta_id) return true;
  const nuestros = servidoresDe(f)?.nameServers ?? [];
  const actuales = await leerServidores(f.dominio);
  if (actuales === null || actuales.some((n) => nuestros.includes(n))) return false;
  await eliminarZonaPendiente(f.dominio, f.zona_id);
  return true;
}

/** El cliente deja de prepararlo. Si ya ha cambiado los servidores, la zona se queda y sigue administrando sus registros. */
export function olvidarDns(workspaceId: string, dominio: string): void {
  const f = dnsDe(workspaceId, dominio);
  if (!f || f.activa_at !== null || servidoresDe(f)?.vistoAt) return;
  negocioRun('DELETE FROM traslados_dns WHERE id = ?', f.id);
  void quitarZona(f).catch((e) => console.error('[traslados] No se ha podido eliminar una zona sin usar:', (e as Error).message));
}

/**
 * Una persona cierra la preparación. Con el dominio ya en estos servidores no se toca: se quedaría sin web y sin correo,
 * y su cuenta sigue administrando los registros. Devuelve si había algo.
 */
export async function retirarDns(workspaceId: string, dominio: string): Promise<boolean> {
  const f = dnsDe(workspaceId, dominio);
  if (!f) return false;
  if (f.activa_at !== null || servidoresDe(f)?.vistoAt) return true;
  try {
    if (!(await quitarZona(f))) return true;
  } catch (e) {
    if (e instanceof RegistradorError || e instanceof CloudflareError) throw new TrasladoError(502, 'transfer_unavailable', 'Cloudflare no responde. Vuelve a intentarlo en unos minutos.');
    throw e;
  }
  negocioRun('DELETE FROM traslados_dns WHERE id = ?', f.id);
  if (servidoresDe(f) && !f.alta_id) await avisarRetirada(f);
  return true;
}

/** Los que tienen una zona sin terminar y los que otra cuenta también quiere, para la administración. */
export const dnsEnPreparacion = (): { dominio: string; cuenta: string; motivo: string | null; desde: number }[] =>
  negocioAll("SELECT dominio, workspace_id AS cuenta, motivo, created_at AS desde FROM traslados_dns WHERE (zona_id IS NOT NULL AND activa_at IS NULL) OR motivo = 'otra_cuenta' ORDER BY created_at DESC LIMIT 200");

/** La cuenta se suprime: se van también las zonas que nadie llegó a usar. */
export function olvidarDnsDeCuenta(workspaceId: string): void {
  const filas = negocioAll<FilaDns>('SELECT * FROM traslados_dns WHERE workspace_id = ?', workspaceId);
  negocioRun('DELETE FROM traslados_dns WHERE workspace_id = ?', workspaceId);
  for (const f of filas) if (f.activa_at === null) void quitarZona(f).catch(() => undefined);
}

/** El dominio ya consta en la cuenta: su zona pasa con él y termina la preparación. */
export function dnsAlLlegar(workspaceId: string, dominio: string): void {
  const f = dnsDe(workspaceId, dominio);
  if (!f) return;
  if (f.zona_id && f.activa_at !== null) negocioRun('UPDATE registros_dominio SET zona_id = ? WHERE workspace_id = ? AND dominio = ? AND zona_id IS NULL', f.zona_id, workspaceId, dominio);
  negocioRun('DELETE FROM traslados_dns WHERE id = ?', f.id);
}

/** La zona que ha preparado el traslado de esta misma cuenta, para que un alta no cree otra (`altaservidores.ts`). */
export function zonaDelTraslado(workspaceId: string, dominio: string): { id: string; nameServers: string[]; copiados: Servidores['copiados']; activa: boolean } | null {
  const f = dnsDe(workspaceId, dominio);
  const s = f && servidoresDe(f);
  return f?.zona_id && s ? { id: f.zona_id, nameServers: s.nameServers, copiados: s.copiados, activa: f.activa_at !== null } : null;
}

export const cederZona = (workspaceId: string, dominio: string, altaId: string): void => {
  negocioRun('UPDATE traslados_dns SET alta_id = ? WHERE workspace_id = ? AND dominio = ? AND zona_id IS NOT NULL', altaId, workspaceId, dominio);
};

/** Los que ya tienen aquí su DNS y todavía no han llegado: el cliente administra sus registros mientras tanto. */
export const dominiosDelTraslado = (workspaceId: string): { id: string; dominio: string }[] =>
  negocioAll('SELECT id, dominio FROM traslados_dns WHERE workspace_id = ? AND activa_at IS NOT NULL', workspaceId);

export const enTraslado = (workspaceId: string, id: string): boolean => dominiosDelTraslado(workspaceId).some((t) => t.id === id);

// ---------- la pasada periódica ----------

async function escribir(f: FilaDns, clave: string, m: Omit<BrandMail, 'to' | 'label' | 'workspaceId' | 'idempotencyKey'>): Promise<boolean> {
  const ws = getWorkspace(f.workspace_id);
  const correo = ws && (await direccionDeAviso(ws)).correo;
  if (!ws || !correo) return false;
  const r = await sendBrandMail({ ...m, paragraphs: [saludoCorreo(ws.contact_name?.trim() || ws.name), ...m.paragraphs], to: correo, label: 'Dominio', workspaceId: ws.id, idempotencyKey: `traslado-dns:${f.id}:${clave}` });
  return r.ok;
}

/** Lo dejó a medias y ya puede continuar. */
async function avisarListo(f: FilaDns): Promise<void> {
  const url = enlaceGuia(f.dominio);
  const enviado = await escribir(f, 'listo', {
    subject: `${f.dominio} ya está preparado para el traslado`,
    preheader: 'Ya puedes solicitarlo desde tu Área de clientes.',
    heading: 'Tu dominio está preparado',
    paragraphs: [`Hemos comprobado ${f.dominio} y ya se puede trasladar a ${brandName()}. **Solo falta que lo solicites.**`, 'Antes de solicitarlo, comprueba que tu web y tu correo funcionan tras el cambio de servidores DNS. Si algo no funciona, escríbenos desde «Ayuda».'],
    details: [{ label: 'Dominio', value: f.dominio }],
    action: url ? { label: 'Solicitar el traslado', url } : undefined,
    kind: 'domain_transfer_ready',
  });
  if (enviado) cambiar(f, { avisado: 'listo', avisado_at: Date.now() });
}

/** Tuvo que esperar a que DNSSEC dejara de verse: ya puede cambiar los servidores. */
async function avisarServidores(f: FilaDns, s: Servidores): Promise<void> {
  const url = enlaceGuia(f.dominio);
  const enviado = await escribir(f, 'servidores', {
    subject: `Ya puedes cambiar los servidores DNS de ${f.dominio}`,
    preheader: 'DNSSEC ya no aparece en tu dominio.',
    heading: 'Cambia los servidores DNS',
    paragraphs: [
      `DNSSEC ya no aparece en ${f.dominio}. **El siguiente paso para trasladarlo es cambiar sus servidores DNS en ${enEmpresa(f)}.** En tu Área de clientes tienes los dos que debes utilizar y cómo hacerlo.`,
      'Antes, revisa allí la copia de sus registros: de ella depende que tu web y tu correo sigan funcionando.',
    ],
    details: [{ label: 'Dominio', value: f.dominio }],
    action: url ? { label: 'Continuar con el traslado', url } : undefined,
    kind: 'domain_transfer_ready',
  });
  if (enviado) guardar(f, { ...s, porDecir: undefined });
}

async function avisarPlazo(f: FilaDns, hasta: number, ahora: number): Promise<void> {
  const url = enlaceGuia(f.dominio);
  const fecha = fechaLargaMadrid(hasta);
  const enviado = await escribir(f, 'plazo', {
    subject: `Tienes hasta el ${fecha} para cambiar los servidores DNS de ${f.dominio}`,
    preheader: 'Todavía no has cambiado los servidores DNS de tu dominio.',
    heading: 'Falta cambiar los servidores DNS',
    paragraphs: [
      `Para trasladar ${f.dominio}, tienes que indicar en ${enEmpresa(f)} los dos servidores DNS que te facilitamos. Puedes utilizarlos hasta el ${fecha}. Después dejarán de estar disponibles.`,
      'Si no haces el cambio, tu dominio seguirá sin cambios. Si necesitas ayuda, responde a este correo.',
    ],
    details: [{ label: 'Dominio', value: f.dominio }],
    action: url ? { label: 'Continuar con el traslado', url } : undefined,
    kind: 'domain_transfer_dns_deadline',
  });
  if (enviado) cambiar(f, { avisado: 'plazo', avisado_at: ahora });
}

/** Los servidores ya no responden: si los pusiera después, su dominio se quedaría sin web y sin correo. */
async function avisarRetirada(f: FilaDns): Promise<void> {
  const nameServers = servidoresDe(f)?.nameServers ?? [];
  await escribir(f, 'retirada', {
    subject: `Los servidores DNS de ${f.dominio} ya no están disponibles`,
    preheader: 'No los indiques en tu proveedor.',
    heading: 'Los servidores DNS ya no están disponibles',
    paragraphs: [
      `Los dos servidores DNS que te facilitamos para trasladar ${f.dominio} ya no están disponibles. **No los indiques en ${enEmpresa(f)}:** tu web y tu correo dejarían de funcionar.`,
      'Si no hiciste el cambio, tu dominio no ha cambiado. Puedes volver a empezar el traslado desde «Dominios», en tu Área de clientes.',
    ],
    details: [{ label: 'Dominio', value: f.dominio }, ...nameServers.map((n, k) => ({ label: `Servidor DNS ${k + 1} (retirado)`, value: n }))],
    kind: 'domain_transfer_dns_removed',
  });
}

/** Cloudflare no admite más zonas si hay más pendientes que activas: la que nadie usa se retira, con aviso. */
async function retirarSinUsar(f: FilaDns, ahora: number): Promise<boolean> {
  const s = servidoresDe(f);
  if (!s || f.alta_id || s.vistoAt || ahora < s.creadaAt + (ZONA_SIN_USAR_DIAS - ZONA_AVISO_DIAS) * DIA) return false;
  const avisado = f.avisado === 'plazo' ? f.avisado_at : null;
  const caduca = Math.max(s.creadaAt + ZONA_SIN_USAR_DIAS * DIA, (avisado ?? ahora) + ZONA_AVISO_DIAS * DIA);
  if (avisado === null) await avisarPlazo(f, caduca, ahora);
  if (avisado === null || ahora < caduca || !(await quitarZona(f))) return false;
  negocioRun('DELETE FROM traslados_dns WHERE id = ?', f.id);
  await avisarRetirada(f);
  return true;
}

/**
 * Los que esperan a una persona. Si ninguna otra cuenta tiene ya el dominio, el cliente puede continuar; y la zona que
 * nadie usa se retira igual que las demás, para que no lo retenga.
 */
async function repasarApartados(ahora: number): Promise<void> {
  for (const leida of negocioAll<FilaDns>('SELECT * FROM traslados_dns WHERE motivo IS NOT NULL ORDER BY RANDOM() LIMIT 40')) {
    try {
      await enSerie(leida.dominio, async () => {
        const f = dnsDe(leida.workspace_id, leida.dominio);
        if (!f || f.id !== leida.id || !f.motivo) return;
        const ws = getWorkspace(f.workspace_id);
        if (!ws || trasladoAbierto(ws, f.dominio)) return;
        if (f.motivo === 'otra_cuenta' && !constaEnOtraCuenta(f.dominio, ws.id)) reintentarDns(ws.id, f.dominio);
        else if (f.zona_id && f.activa_at === null) await retirarSinUsar(f, ahora);
      });
    } catch (e) {
      console.error('[traslados] No se ha podido repasar el DNS de un dominio:', (e as Error).message);
    }
  }
}

/**
 * Mira los que están a medio preparar. `completa`: todos; si no, solo los que el cliente ha mirado hace poco.
 * Con el traslado ya solicitado no hay nada que preparar.
 */
export async function trasladosDnsTick(ahora: number, completa: boolean): Promise<void> {
  if (completa) await repasarApartados(ahora);
  const filas = negocioAll<FilaDns>(
    `SELECT * FROM traslados_dns WHERE motivo IS NULL AND avisado IS NOT 'listo' ${completa ? '' : 'AND updated_at > ?'} ORDER BY RANDOM() LIMIT 40`,
    ...(completa ? [] : [ahora - RECIENTE_MS]),
  );
  for (const leida of filas) {
    try {
      await enSerie(leida.dominio, async () => {
        const f = dnsDe(leida.workspace_id, leida.dominio);
        if (!f || f.id !== leida.id || f.motivo || f.avisado === 'listo') return;
        const ws = getWorkspace(f.workspace_id);
        if (!ws || trasladoAbierto(ws, f.dominio)) return;
        if (completa && f.activa_at === null && (await retirarSinUsar(f, ahora))) return;
        const preparado = preparadoDe(ws.id, f.dominio);
        // Dejó de prepararlo hace tiempo. Si además se ha llevado el DNS, ya no hay nada suyo aquí.
        if (!preparado) {
          const nuestros = servidoresDe(f)?.nameServers ?? [];
          const actuales = completa && f.activa_at !== null ? await leerServidores(f.dominio) : null;
          if (actuales && actuales.length > 0 && !actuales.some((n) => nuestros.includes(n))) negocioRun('DELETE FROM traslados_dns WHERE id = ?', f.id);
          return;
        }
        const datos = await releerPreparado(ws, f.dominio, ahora);
        const vigente = dnsDe(ws.id, f.dominio);
        if (!vigente || vigente.id !== f.id) return;
        await avanzar(ws, vigente, datos, ahora);
        const hoy = dnsDe(ws.id, f.dominio);
        if (!hoy || hoy.dnssec || hoy.motivo || ahora - hoy.updated_at <= AUSENTE_MS) return;
        const s = servidoresDe(hoy);
        if (hoy.activa_at && !datos.bloqueado) await avisarListo(hoy);
        else if (!hoy.activa_at && s?.porDecir && !s.vistoAt) await avisarServidores(hoy, s);
      });
    } catch (e) {
      console.error('[traslados] No se ha podido revisar el DNS de un dominio:', (e as Error).message);
    }
  }
}

/** ¿Puede trasladarse ya? Lo que falte, con su motivo. */
export function exigirDnsListo(workspaceId: string, dominio: string): void {
  const f = dnsDe(workspaceId, dominio);
  if (f?.dnssec) throw conDnssec();
  if (!f?.activa_at || f.motivo) throw sinServidores();
}

export const conDnssec = () => new TrasladoError(409, 'transfer_dnssec', 'El dominio tiene DNSSEC activado. Desactívalo en tu proveedor y vuelve a intentarlo cuando ya no aparezca.');
export const sinServidores = () => new TrasladoError(409, 'transfer_dns_pending', 'El dominio todavía no utiliza los servidores DNS que te hemos facilitado. El cambio puede tardar unas horas.');
