/**
 * El DNS de una mudanza: qué registros llevan al servidor anterior, cuáles
 * corresponden a la pieza que se traslada (el correo, un proyecto, todo) y su
 * cambio a la dirección del servidor nuevo, con vuelta atrás.
 *
 * Lo usan las herramientas de terminal `tools/mudanza.ts` (`dns`) y
 * `tools/copias.ts` (`repuntar`), nunca una ruta del panel. Reglas:
 *
 *  - Solo se toca un registro A cuyo destino es exactamente la IP anterior, o
 *    un AAAA cuya dirección es la IPv6 anterior. Lo que apunta a otro sitio lo
 *    ha puesto alguien a propósito: se avisa y se deja.
 *  - Se cambia solo el destino: el proxy, el TTL y el comentario se conservan.
 *  - Un nombre sin registro propio, cubierto por un comodín (`*.sky.ejemplo.es`),
 *    no se puede trasladar cambiando el comodín, que lleva también a los demás:
 *    se crea su registro, que gana al comodín. Al revés igual: si el comodín se
 *    traslada, el nombre que se queda recibe su registro con la IP anterior.
 *  - Un CNAME sigue a su destino: si este se traslada no hay nada que hacer, y
 *    si no, se indica para que lo decida una persona.
 *  - Un AAAA que se olvida es un fallo difícil de ver (quien navega por IPv6
 *    sigue en el servidor anterior): el plan lo cambia, lo elimina si el
 *    servidor nuevo no tiene IPv6 o, si no se le ha dicho, lo señala.
 *  - Antes de aplicar se guarda en la carpeta de datos (`dns/`, que entra en las
 *    copias externas) la lista exacta de cambios, con lo que había. Con ella se
 *    deshace, aunque el proceso se corte a la mitad.
 *
 * Los ficheros de `dns/` no llevan secretos: son los registros, que ya son
 * públicos.
 */
import fs from 'fs';
import path from 'path';
import { CfRegistro, CfZona, CloudflareClient, CloudflareError, ERRORES_GLOBALES } from './cloudflare';
import { tokenCloudflareGuardado } from './cloudflareconfig';
import { config } from './config';
import { listDomainRedirects, listPrepublished, listProjects, listServicesForProjects, repuntarRegistroCloudflare } from './db';
import { mismaIpv6 } from './domains';
import { mailwayProject, mailwayReservedHosts } from './mailway';
import { mailwayPublishedHosts, mailwayWhitelabelHosts } from './mailwaytraefik';
import { panelDomains } from './paneldomain';
import { id } from './util';

/** Qué se traslada. `skyway` es todo menos el correo. */
export type Pieza = 'todo' | 'correo' | 'skyway' | `proyecto:${string}`;

export const PIEZA_RE = /^(todo|correo|skyway|proyecto:[a-z0-9][a-z0-9-]*)$/;

export interface Direcciones {
  ipAnterior: string;
  ipNueva: string;
  ipv6Anterior: string | null;
  /** `ninguna`: el servidor nuevo no tiene IPv6 y los AAAA se eliminan. `null`: no se ha indicado. */
  ipv6Nueva: string | 'ninguna' | null;
}

export type TipoRegistro = 'A' | 'AAAA';
export type EstadoCambio = 'pendiente' | 'cambiado' | 'error';

export interface CambioDns {
  accion: 'cambiar' | 'crear' | 'eliminar';
  tipo: TipoRegistro;
  zonaId: string;
  zona: string;
  nombre: string;
  /** null hasta que se crea. */
  registroId: string | null;
  antes: string | null;
  despues: string | null;
  proxied: boolean;
  ttl: number;
  comentario: string | null;
  estado: EstadoCambio;
  error?: string;
}

/** Nombre que no se puede cambiar desde aquí, con su motivo. */
export interface CambioAMano {
  nombre: string;
  motivo: string;
}

export interface PlanDns {
  configurado: boolean;
  /** Lo que no se ha podido consultar: la lista puede estar incompleta. */
  error: string | null;
  cambios: CambioDns[];
  aMano: CambioAMano[];
  avisos: string[];
}

const COMENTARIO = 'Skyway · traslado de servidor';

const esErrorGlobal = (err: unknown) => err instanceof CloudflareError && ERRORES_GLOBALES.has(err.code);
const mensaje = (err: unknown) => (err instanceof Error && err.message ? err.message : 'Error inesperado.');

/* ------------------------------ Nombres ------------------------------- */

function dominiosDeProyecto(projectId: string): string[] {
  const nombres = new Set<string>();
  for (const s of listServicesForProjects([projectId]).get(projectId) ?? []) {
    const { domains } = s.config as { domains?: unknown };
    if (Array.isArray(domains)) for (const d of domains) if (typeof d === 'string') nombres.add(d.trim().toLowerCase());
  }
  for (const r of listDomainRedirects()) if (r.project_id === projectId) nombres.add(r.host);
  for (const r of listPrepublished()) if (r.project_id === projectId) nombres.add(r.host);
  nombres.delete('');
  return [...nombres];
}

/** Nombres que sirve el correo: los de la instancia, los de marca blanca y los del panel de Mailway. */
export function nombresDelCorreo(): string[] {
  const proyecto = mailwayProject();
  return ordenar([
    ...mailwayReservedHosts(),
    ...mailwayWhitelabelHosts(),
    ...mailwayPublishedHosts(),
    ...(proyecto ? dominiosDeProyecto(proyecto.id) : []),
  ]);
}

function ordenar(nombres: Iterable<string>): string[] {
  return [...new Set(nombres)].filter(Boolean).sort((a, b) => a.localeCompare(b));
}

/** Todo lo que atiende este servidor: el panel, las webs y el correo. */
export function nombresServidos(): string[] {
  return ordenar([...panelDomains(), ...listProjects().flatMap((p) => dominiosDeProyecto(p.id)), ...nombresDelCorreo()]);
}

/** Nombres de la pieza, o null con un slug que no existe. */
export function nombresDePieza(pieza: Pieza): string[] | null {
  if (pieza === 'correo') return nombresDelCorreo();
  if (pieza === 'todo') return nombresServidos();
  if (pieza === 'skyway') {
    const correo = new Set(nombresDelCorreo());
    return nombresServidos().filter((n) => !correo.has(n));
  }
  const slug = pieza.slice('proyecto:'.length);
  const proyecto = listProjects().find((p) => p.slug === slug);
  return proyecto ? ordenar(dominiosDeProyecto(proyecto.id)) : null;
}

/* ------------------------------- Zonas -------------------------------- */

interface ZonaLeida {
  zona: CfZona;
  registros: CfRegistro[];
}

interface Lectura {
  zonas: ZonaLeida[];
  /** Zonas visibles que no se han podido leer. */
  sinLeer: string[];
  error: string | null;
}

/**
 * Todos los registros de todas las zonas que ve el token. Una zona que no se
 * puede leer no impide cambiar las demás; un fallo del token o de la conexión
 * sí corta: con la siguiente pasaría lo mismo.
 */
async function leerZonas(cliente: CloudflareClient): Promise<Lectura> {
  const errores: string[] = [];
  let lista: CfZona[] = [];
  try {
    lista = (await cliente.listZones()).sort((a, b) => a.name.localeCompare(b.name));
  } catch (err) {
    return { zonas: [], sinLeer: [], error: `No se han podido consultar las zonas: ${mensaje(err)}` };
  }
  const zonas: ZonaLeida[] = [];
  const sinLeer: string[] = [];
  for (const [i, zona] of lista.entries()) {
    try {
      zonas.push({ zona, registros: await cliente.listRecords(zona.id) });
    } catch (err) {
      const restantes = lista.slice(i + 1);
      const corta = esErrorGlobal(err) && restantes.length > 0;
      sinLeer.push(zona.name);
      errores.push(
        `No se han podido leer los registros de la zona ${zona.name}: ${mensaje(err)}` +
          (corta ? ` No se han revisado las ${restantes.length} zona(s) siguientes.` : ''),
      );
      if (corta) {
        sinLeer.push(...restantes.map((z) => z.name));
        break;
      }
    }
  }
  return { zonas, sinLeer, error: errores.length > 0 ? errores.join(' ') : null };
}

const cuelgaDe = (nombre: string, zona: string) => nombre === zona || nombre.endsWith(`.${zona}`);

/** La zona más concreta que contiene el nombre. */
function zonaDe(nombre: string, zonas: readonly ZonaLeida[]): ZonaLeida | null {
  return zonas.filter((z) => cuelgaDe(nombre, z.zona.name)).sort((a, b) => b.zona.name.length - a.zona.name.length)[0] ?? null;
}

/**
 * Registros del comodín que responde por un nombre sin registros propios, o
 * vacío. Se sube nivel a nivel, y un nivel que existe corta la búsqueda (RFC
 * 4592): con `api.sky.ejemplo.es` creado, `x.api.sky.ejemplo.es` ya no lo
 * responde `*.sky.ejemplo.es`.
 */
function comodinDe(nombre: string, { zona, registros }: ZonaLeida): CfRegistro[] {
  const existe = (n: string) => registros.some((r) => r.name === n || r.name.endsWith(`.${n}`));
  if (existe(nombre)) return [];
  for (let padre = nombre.slice(nombre.indexOf('.') + 1); cuelgaDe(padre, zona.name); padre = padre.slice(padre.indexOf('.') + 1)) {
    const comodin = registros.filter((r) => r.name === `*.${padre}`);
    if (comodin.length > 0) return comodin;
    if (existe(padre) || padre === zona.name) return [];
  }
  return [];
}

/* -------------------------------- Plan -------------------------------- */

/** ¿Este registro lleva al servidor anterior? */
function esDelAnterior(r: CfRegistro, d: Direcciones): boolean {
  const destino = r.content.trim();
  return (r.type === 'A' && destino === d.ipAnterior) || (r.type === 'AAAA' && !!d.ipv6Anterior && mismaIpv6(destino, d.ipv6Anterior));
}

class Constructor {
  readonly cambios = new Map<string, CambioDns>();
  readonly aMano = new Map<string, string>();
  readonly avisos: string[] = [];
  /** Nombres cuyo AAAA seguirá en el servidor anterior por no haber indicado la IPv6 nueva. */
  readonly ipv6SinCambiar = new Set<string>();

  constructor(private readonly d: Direcciones) {}

  /** Lleva al servidor nuevo un registro que apunta al anterior. */
  trasladar({ zona }: ZonaLeida, r: CfRegistro): void {
    const { ipNueva, ipv6Nueva } = this.d;
    const despues = r.type === 'A' ? ipNueva : ipv6Nueva;
    if (despues === null) {
      this.ipv6SinCambiar.add(r.name);
      return;
    }
    this.cambios.set(r.id, {
      accion: despues === 'ninguna' ? 'eliminar' : 'cambiar',
      tipo: r.type as TipoRegistro,
      zonaId: zona.id,
      zona: zona.name,
      nombre: r.name,
      registroId: r.id,
      antes: r.content,
      despues: despues === 'ninguna' ? null : despues,
      proxied: r.proxied,
      ttl: r.ttl,
      comentario: r.comment,
      estado: 'pendiente',
    });
  }

  /** Registro propio para un nombre al que respondía un comodín. */
  crear({ zona }: ZonaLeida, nombre: string, modelo: CfRegistro, destino: string): void {
    this.cambios.set(`${modelo.type}:${nombre}`, {
      accion: 'crear',
      tipo: modelo.type as TipoRegistro,
      zonaId: zona.id,
      zona: zona.name,
      nombre,
      registroId: null,
      antes: null,
      despues: destino,
      proxied: modelo.proxied,
      ttl: modelo.ttl,
      comentario: COMENTARIO,
      estado: 'pendiente',
    });
  }
}

/** Un nombre de la pieza que se traslada por separado. */
function planearNombre(c: Constructor, d: Direcciones, nombre: string, mueven: ReadonlySet<string>, lectura: Lectura): void {
  const leida = zonaDe(nombre, lectura.zonas);
  if (!leida || lectura.sinLeer.some((z) => cuelgaDe(nombre, z) && z.length > leida.zona.name.length)) {
    // Una zona que no se ha podido leer ya sale en el error de la lectura.
    if (!lectura.error) c.aMano.set(nombre, 'Su zona no está en la cuenta de Cloudflare conectada.');
    return;
  }
  const propios = leida.registros.filter((r) => r.name === nombre && ['A', 'AAAA', 'CNAME'].includes(r.type));
  const cname = propios.find((r) => r.type === 'CNAME');
  if (cname) {
    const destino = cname.content.trim().toLowerCase().replace(/\.$/, '');
    if (!mueven.has(destino)) c.aMano.set(nombre, `Es un CNAME a ${destino}, que no forma parte de este traslado.`);
    return;
  }
  if (propios.length > 0) {
    for (const r of propios) {
      if (esDelAnterior(r, d)) c.trasladar(leida, r);
      else if (r.content.trim() !== d.ipNueva && !(d.ipv6Nueva && mismaIpv6(r.content.trim(), d.ipv6Nueva))) {
        c.aMano.set(nombre, `Su registro ${r.type} apunta a ${r.content}, que no es el servidor anterior.`);
      }
    }
    return;
  }
  const comodin = comodinDe(nombre, leida);
  if (comodin.length === 0) {
    c.aMano.set(nombre, 'No tiene ningún registro en Cloudflare.');
    return;
  }
  const delAnterior = comodin.filter((r) => esDelAnterior(r, d));
  for (const r of delAnterior) {
    if (r.type === 'A') c.crear(leida, nombre, r, d.ipNueva);
    // Con registro propio, el AAAA del comodín deja de responder por él: sin IPv6 nueva no hay nada que eliminar.
    else if (d.ipv6Nueva && d.ipv6Nueva !== 'ninguna') c.crear(leida, nombre, r, d.ipv6Nueva);
  }
  if (delAnterior.length === 0) c.aMano.set(nombre, `Lo cubre ${comodin[0].name}, que no apunta al servidor anterior.`);
}

/**
 * Cambios de DNS para trasladar la pieza. Con `todo` y `skyway` se parte de los
 * registros (cualquiera que lleve al servidor anterior, también los que Skyway
 * no conoce); con `correo` y un proyecto, de sus nombres.
 */
export function planear(pieza: Pieza, d: Direcciones, lectura: Lectura): Omit<PlanDns, 'configurado'> {
  const c = new Constructor(d);
  const nombres = nombresDePieza(pieza) ?? [];
  if (pieza === 'todo' || pieza === 'skyway') {
    const seQuedan = new Set(pieza === 'skyway' ? nombresDelCorreo() : []);
    for (const z of lectura.zonas) {
      for (const r of z.registros) if (esDelAnterior(r, d) && !seQuedan.has(r.name)) c.trasladar(z, r);
    }
    for (const nombre of seQuedan) {
      const z = zonaDe(nombre, lectura.zonas);
      if (!z) continue;
      for (const r of comodinDe(nombre, z)) if (esDelAnterior(r, d)) c.crear(z, nombre, r, r.content);
    }
    if (!lectura.error) {
      for (const n of nombres) if (!zonaDe(n, lectura.zonas)) c.aMano.set(n, 'Su zona no está en la cuenta de Cloudflare conectada.');
    }
  } else {
    const mueven = new Set(nombres);
    for (const nombre of nombres) planearNombre(c, d, nombre, mueven, lectura);
  }

  const conLaIpEscrita = lectura.zonas
    .flatMap((z) => z.registros)
    .filter((r) => (r.type === 'TXT' || r.type === 'SPF') && r.content.includes(d.ipAnterior) && !/[\d.]/.test(r.content.charAt(r.content.indexOf(d.ipAnterior) + d.ipAnterior.length)))
    .map((r) => r.name);
  if (conLaIpEscrita.length > 0) {
    c.avisos.push(`La IP anterior aparece escrita en registros TXT, que hay que revisar manualmente: ${ordenar(conLaIpEscrita).join(', ')}.`);
  }
  if (c.ipv6SinCambiar.size > 0) {
    c.avisos.push(
      `Estos nombres conservan una dirección IPv6 del servidor anterior: ${ordenar(c.ipv6SinCambiar).join(', ')}. ` +
        'Indica la del servidor nuevo con --ipv6-nueva, o «--ipv6-nueva ninguna» para eliminarlas.',
    );
  }
  const porNombre = (a: { nombre: string }, b: { nombre: string }) => a.nombre.localeCompare(b.nombre);
  return {
    error: lectura.error,
    cambios: [...c.cambios.values()].sort((a, b) => a.zona.localeCompare(b.zona) || porNombre(a, b) || a.tipo.localeCompare(b.tipo)),
    aMano: [...c.aMano].map(([nombre, motivo]) => ({ nombre, motivo })).sort(porNombre),
    avisos: c.avisos,
  };
}

function clienteGuardado(): CloudflareClient | null {
  const token = tokenCloudflareGuardado();
  return token ? new CloudflareClient(token) : null;
}

/** Plan con el token de Ajustes → Cloudflare. Solo lee. */
export async function planDns(pieza: Pieza, d: Direcciones): Promise<PlanDns> {
  const cliente = clienteGuardado();
  if (!cliente) {
    return {
      configurado: false,
      error: null,
      cambios: [],
      aMano: (nombresDePieza(pieza) ?? []).map((nombre) => ({ nombre, motivo: 'No hay ningún token de Cloudflare configurado (Ajustes → Cloudflare).' })),
      avisos: [],
    };
  }
  return { configurado: true, ...planear(pieza, d, await leerZonas(cliente)) };
}

/* ------------------------- Aplicar y deshacer ------------------------- */

const ID_RE = /^dns_[0-9a-f]{16}$/;

export interface CambioGuardado {
  formato: 1;
  id: string;
  creado: string;
  pieza: Pieza;
  direcciones: Direcciones;
  cambios: CambioDns[];
}

export function carpetaDns(): string {
  return path.join(config.dataDir, 'dns');
}

/** Se escribe aparte y se renombra: un corte no deja a medias la lista con la que se deshace. */
function escribir(fichero: string, texto: string): void {
  fs.mkdirSync(path.dirname(fichero), { recursive: true, mode: 0o700 });
  const temporal = `${fichero}.tmp`;
  fs.writeFileSync(temporal, texto, { mode: 0o600 });
  fs.renameSync(temporal, fichero);
}

const ficheroDe = (referencia: string) => path.join(carpetaDns(), `${referencia}.json`);
const guardar = (g: CambioGuardado) => escribir(ficheroDe(g.id), JSON.stringify(g, null, 2));

export function leerCambio(referencia: string): CambioGuardado | null {
  if (!ID_RE.test(referencia)) return null;
  try {
    return JSON.parse(fs.readFileSync(ficheroDe(referencia), 'utf8')) as CambioGuardado;
  } catch {
    return null;
  }
}

async function aplicarUno(cliente: CloudflareClient, c: CambioDns): Promise<void> {
  if (c.accion === 'crear') {
    const r = await cliente.createRecord(c.zonaId, {
      type: c.tipo,
      name: c.nombre,
      content: c.despues!,
      ttl: c.ttl,
      proxied: c.proxied,
      comment: COMENTARIO,
    });
    c.registroId = r.id;
  } else if (c.accion === 'eliminar') {
    await cliente.deleteRecord(c.zonaId, c.registroId!);
  } else {
    const r = await cliente.cambiarContenido(c.zonaId, c.registroId!, c.despues!);
    c.proxied = r.proxied;
    repuntarRegistroCloudflare(c.zonaId, c.registroId!, c.antes!, c.despues!);
  }
}

/**
 * Aplica un plan. Cada cambio es correcto por sí solo: un registro que
 * Cloudflare rechaza no impide los demás, y repetir la orden solo encuentra lo
 * que falta. Un fallo del token o de la conexión corta el resto. Devuelve el
 * identificador con el que se deshace, o null si no había nada que cambiar.
 */
export async function aplicarPlan(pieza: Pieza, d: Direcciones, plan: PlanDns): Promise<string | null> {
  const cliente = clienteGuardado();
  if (!cliente || plan.cambios.length === 0) return null;
  const g: CambioGuardado = {
    formato: 1,
    id: id('dns'),
    creado: new Date().toISOString(),
    pieza,
    direcciones: d,
    cambios: plan.cambios,
  };
  guardar(g);
  let corte: string | null = null;
  for (const c of g.cambios) {
    if (corte === null) {
      try {
        await aplicarUno(cliente, c);
        c.estado = 'cambiado';
      } catch (err) {
        if (esErrorGlobal(err)) corte = mensaje(err);
        c.estado = 'error';
        c.error = mensaje(err);
      }
    } else {
      c.estado = 'error';
      c.error = corte;
    }
    guardar(g);
  }
  return g.id;
}

/** Deja un registro como estaba; el texto dice por qué no se ha tocado, y null que ya está. */
async function deshacerUno(cliente: CloudflareClient, c: CambioDns): Promise<string | null> {
  const mismo = (r: CfRegistro, destino: string | null) =>
    destino !== null && (c.tipo === 'AAAA' ? mismaIpv6(r.content.trim(), destino) : r.content.trim() === destino);
  if (c.accion === 'eliminar') {
    const iguales = await cliente.listRecords(c.zonaId, { type: c.tipo, name: c.nombre });
    if (iguales.some((r) => mismo(r, c.antes))) return null;
    await cliente.createRecord(c.zonaId, {
      type: c.tipo,
      name: c.nombre,
      content: c.antes!,
      ttl: c.ttl,
      proxied: c.proxied,
      ...(c.comentario ? { comment: c.comentario } : {}),
    });
    return null;
  }
  let actual = c.registroId ? await cliente.getRecord(c.zonaId, c.registroId) : null;
  // La conexión pudo cortarse con el registro ya creado y sin saber su identificador.
  if (c.accion === 'crear' && !c.registroId) {
    actual = (await cliente.listRecords(c.zonaId, { type: c.tipo, name: c.nombre })).find((r) => mismo(r, c.despues)) ?? null;
  }
  if (!actual) return c.accion === 'crear' ? null : 'El registro ya no existe en Cloudflare.';
  if (c.accion === 'cambiar' && mismo(actual, c.antes)) return null;
  if (!mismo(actual, c.despues)) return `Alguien lo ha cambiado después (ahora apunta a ${actual.content}).`;
  if (c.accion === 'crear') await cliente.deleteRecord(c.zonaId, actual.id);
  else {
    await cliente.cambiarContenido(c.zonaId, actual.id, c.antes!);
    repuntarRegistroCloudflare(c.zonaId, actual.id, c.despues!, c.antes!);
  }
  return null;
}

/**
 * Devuelve cada registro a lo que había, empezando por el último. Un cambio que
 * terminó en error también se comprueba: la conexión pudo cortarse con el
 * registro ya cambiado. Lo que alguien haya tocado después no se pisa.
 */
export async function deshacerCambio(g: CambioGuardado): Promise<{ cambios: CambioDns[]; ok: boolean }> {
  const cliente = clienteGuardado();
  if (!cliente) throw new Error('No hay ningún token de Cloudflare configurado (Ajustes → Cloudflare).');
  const cambios: CambioDns[] = [];
  for (const c of [...g.cambios].reverse()) {
    const vuelta: CambioDns = { ...c, antes: c.despues, despues: c.antes, estado: 'cambiado' };
    delete vuelta.error;
    try {
      const motivo = await deshacerUno(cliente, c);
      if (motivo) Object.assign(vuelta, { estado: 'error', error: motivo });
    } catch (err) {
      Object.assign(vuelta, { estado: 'error', error: mensaje(err) });
    }
    cambios.push(vuelta);
  }
  return { cambios, ok: cambios.every((c) => c.estado === 'cambiado') };
}

/* ------------------------- Copia de las zonas ------------------------- */

const DIAS_DE_COPIA = 14;
const FECHA_RE = /^\d{4}-\d{2}-\d{2}$/;

/**
 * Copia diaria de las zonas en el formato de Cloudflare (BIND, con el estado
 * del proxy), para que las copias externas lleven también el DNS: si se perdiera
 * la cuenta de Cloudflare, se importan en otra. Una vez al día: con la de hoy
 * hecha, no consulta nada. Devuelve cuántas zonas ha guardado, o null.
 */
export async function copiarZonasDeHoy(hoy = new Date().toISOString().slice(0, 10)): Promise<number | null> {
  const carpeta = path.join(carpetaDns(), 'zonas');
  const destino = path.join(carpeta, hoy);
  if (fs.existsSync(destino)) return null;
  const cliente = clienteGuardado();
  if (!cliente) return null;
  const zonas = await cliente.listZones();
  if (zonas.length === 0) return null;
  // Se monta aparte: una copia a medias no cuenta como la del día.
  const temporal = `${destino}.tmp`;
  fs.rmSync(temporal, { recursive: true, force: true });
  let guardadas = 0;
  let fallo: unknown = null;
  for (const z of zonas) {
    try {
      escribir(path.join(temporal, `${z.name.replace(/[^a-z0-9.-]/g, '_')}.txt`), await cliente.exportarZona(z.id));
      guardadas++;
    } catch (err) {
      // Sin permiso sobre una zona, las demás se guardan; sin conexión, se repite más tarde.
      if (esErrorGlobal(err)) throw err;
      fallo = err;
    }
  }
  if (guardadas === 0) throw fallo;
  fs.renameSync(temporal, destino);
  const viejas = fs.readdirSync(carpeta).filter((f) => FECHA_RE.test(f)).sort().slice(0, -DIAS_DE_COPIA);
  for (const f of viejas) fs.rmSync(path.join(carpeta, f), { recursive: true, force: true });
  return guardadas;
}

let copiando = false;

/** Desde el planificador: nunca lanza. Si falla, se repite en el ciclo siguiente. */
export async function copiaZonasTick(avisar: (mensaje: string) => void): Promise<void> {
  if (copiando) return;
  copiando = true;
  try {
    await copiarZonasDeHoy();
  } catch (err) {
    avisar(`Copia del DNS: ${mensaje(err)}`);
  } finally {
    copiando = false;
  }
}
