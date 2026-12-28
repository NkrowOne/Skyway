/**
 * Compra automática de dominios para el alta de la web (`altaweb.ts`).
 *
 * - `.com` por la API de Cloudflare Registrar (a precio de coste) y `.es` por
 *   la de Dondominio: Cloudflare no vende `.es`. Si Cloudflare no está
 *   configurado o no admite la extensión por la API, el `.com` también va a
 *   Dondominio. El DNS de los dos queda en Cloudflare: antes de comprar un
 *   dominio en Dondominio se crea su zona y se registra con sus servidores.
 * - Comprar es gastar dinero y no se devuelve. Por eso:
 *   1. Una fila `en_curso` en `registros_dominio` ANTES de llamar a comprar.
 *      La clave única del dominio impide que dos pasadas lo paguen dos veces.
 *   2. Justo antes de comprar se vuelven a comprobar disponibilidad y precio,
 *      y se corta si el precio supera el máximo que pasa quien llama (el tope
 *      que autorizó Eduardo, o lo que pagó el cliente de más).
 *   3. Un fallo de red durante la compra deja la fila `en_curso` (no se sabe si
 *      se ha cobrado): la siguiente llamada pregunta al registrador antes de
 *      hacer nada, nunca vuelve a comprar a ciegas.
 * - Las claves de los registradores se guardan cifradas (fichero de clave
 *   aparte en la carpeta de datos) y nunca salen de este módulo: hacia fuera
 *   solo `configurado`.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { config } from './config';
import { getSetting, negocioGet, negocioRun, resolveAlertsByDedupe, setSetting } from './db';
import {
  CfContacto,
  CfCredenciales,
  CfRegistrarError,
  RegistroDs,
  asegurarZonaCf,
  comprobarActivacionCf,
  eliminarZonaPendienteCf,
  buscarZonaCf,
  caducidadCf,
  cambiarDnssecCf,
  CfEstadoTraslado,
  comprobarCf,
  consultarRenovacionAutomaticaCf,
  comprobarTrasladoCf,
  dnssecCf,
  dominioEnCuentaCf,
  estadoRegistroCf,
  estadoTrasladoCf,
  registrarCf,
  renovacionAutomaticaCf,
  trasladarCf,
} from './registradores/cloudflare';
import {
  DdCredenciales,
  DdError,
  DdTitular,
  vigenciaDd,
  verificacionTitularDd,
  DdVerificacion,
  codigoTrasladoDd,
  comprobarDd,
  dnssecDd,
  dominioEnCuentaDd,
  estaEnCuentaDd,
  registrarDd,
  trasladableDd,
  trasladarDd,
  historialDd,
  reiniciarTrasladoDd,
  renovacionManualDd,
  nameserversDd,
  ponerNameserversDd,
  publicarDsDd,
  renovarDd,
  retirarDsDd,
  reenviarVerificacionDd,
  saldoDd,
} from './registradores/dondominio';
import { fireAlert } from './alerts';
import { avisarAdminWhatsapp, leerAjustesWhatsapp, olvidarAviso } from './whatsappavisos';
import { WorkspaceRow } from './types';
import { id as newId, safeParse } from './util';

// ---------------------------------------------------------------------------
// Tipos públicos
// ---------------------------------------------------------------------------

export type NombreRegistrador = 'cloudflare' | 'dondominio';

export interface Disponibilidad {
  dominio: string;
  libre: boolean;
  /** Precio del primer año en céntimos de euro (null si no se sabe). */
  precioCents: number | null;
  registrador: NombreRegistrador | null;
  premium: boolean;
  motivo?: string;
}

export interface Titular {
  nombre: string;
  organizacion?: string;
  nif: string;
  email: string;
  telefono: string;
  direccion: string;
  codigoPostal: string;
  ciudad: string;
  provincia: string;
  /** ISO 3166-1 alfa-2. */
  pais: string;
}

export type CodigoRegistrador = 'no_configurado' | 'no_disponible' | 'precio' | 'en_curso' | 'titular' | 'red' | 'proveedor' | 'no_en_cuenta' | 'saldo';

export class RegistradorError extends Error {
  constructor(
    message: string,
    readonly code: CodigoRegistrador,
    /** ¿Tiene sentido volver a intentarlo solo, más tarde? */
    readonly reintentable: boolean,
  ) {
    super(message);
  }
}

// ---------------------------------------------------------------------------
// Ajustes y secretos
// ---------------------------------------------------------------------------

const AJUSTES = 'registrador.ajustes';
export const SECRETO = { cloudflare: 'registrador.cloudflareToken', dondominio: 'registrador.dondominioClave' } as const;

/** Decisión de Eduardo (21-12-2026): hasta 15 € por dominio sin preguntar. */
export const TOPE_POR_DEFECTO_CENTS = 1500;
/** Céntimos de euro por dólar; Cloudflare cobra en USD. Se redondea hacia arriba. */
export const USD_EUR_POR_DEFECTO = 95;

interface AjustesGuardados {
  topeCents?: number;
  usdEurCents?: number;
  cloudflareAccountId?: string;
  dondominioUsuario?: string;
}

export interface VistaAjustesRegistrador {
  topeCents: number;
  usdEurCents: number;
  cloudflare: { configurado: boolean; accountId: string | null };
  /** `saldo`: la última lectura que salió bien; null si no ha habido ninguna. */
  dondominio: { configurado: boolean; usuario: string | null; saldo: { cents: number; leidoAt: number } | null; /** Por qué falló la última consulta; null si salió bien. */ saldoError: string | null };
}

function ajustes(): AjustesGuardados {
  const a = safeParse<AjustesGuardados>(getSetting(AJUSTES), {});
  return a && typeof a === 'object' ? a : {};
}

export function topeDominioCents(): number {
  const t = ajustes().topeCents;
  return typeof t === 'number' && Number.isInteger(t) && t > 0 ? t : TOPE_POR_DEFECTO_CENTS;
}

function usdEur(): number {
  const t = ajustes().usdEurCents;
  return typeof t === 'number' && Number.isInteger(t) && t > 0 ? t : USD_EUR_POR_DEFECTO;
}

/** USD (céntimos) → EUR (céntimos), siempre hacia arriba: mejor pasarse que comprar por encima del tope. */
export function usdAEur(usdCents: number): number {
  return Math.ceil((usdCents * usdEur()) / 100);
}

const CLAVE_FICHERO = 'registrador-secrets.key';

function claveDeCifrado(crear: boolean): Buffer | null {
  const file = path.join(config.dataDir, CLAVE_FICHERO);
  try {
    const hex = fs.readFileSync(file, 'utf8').trim();
    if (/^[0-9a-f]{64}$/.test(hex)) return Buffer.from(hex, 'hex');
  } catch {
    /* todavía no existe */
  }
  if (!crear) return null;
  const nueva = crypto.randomBytes(32);
  try {
    fs.writeFileSync(file, nueva.toString('hex'), { mode: 0o600, flag: 'wx' });
    return nueva;
  } catch {
    const hex = fs.readFileSync(file, 'utf8').trim();
    return /^[0-9a-f]{64}$/.test(hex) ? Buffer.from(hex, 'hex') : null;
  }
}

/** Cifra un secreto de este módulo, de `respuestascorreo.ts`, de Qonto (`qonto.ts`) o de los avisos por GitHub (`notify.ts`) con AES-256-GCM. */
export function cifrarSecreto(texto: string): string {
  const clave = claveDeCifrado(true);
  if (!clave) throw new Error('No se ha podido crear la clave de cifrado de los registradores.');
  const iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv('aes-256-gcm', clave, iv);
  const ct = Buffer.concat([c.update(texto, 'utf8'), c.final()]);
  return `v1.${Buffer.concat([iv, c.getAuthTag(), ct]).toString('base64url')}`;
}

export function descifrarSecreto(enc: string | null): string | null {
  if (!enc || !enc.startsWith('v1.')) return null;
  const clave = claveDeCifrado(false);
  if (!clave) return null;
  try {
    const raw = Buffer.from(enc.slice(3), 'base64url');
    const d = crypto.createDecipheriv('aes-256-gcm', clave, raw.subarray(0, 12));
    d.setAuthTag(raw.subarray(12, 28));
    return Buffer.concat([d.update(raw.subarray(28)), d.final()]).toString('utf8');
  } catch {
    return null;
  }
}

function credCloudflare(): CfCredenciales | null {
  const accountId = ajustes().cloudflareAccountId;
  const token = descifrarSecreto(getSetting(SECRETO.cloudflare));
  return accountId && token ? { accountId, token } : null;
}

function credDondominio(): DdCredenciales | null {
  const usuario = ajustes().dondominioUsuario;
  const clave = descifrarSecreto(getSetting(SECRETO.dondominio));
  return usuario && clave ? { usuario, clave } : null;
}

function cfConfigurado(): CfCredenciales {
  const cf = credCloudflare();
  if (!cf) throw new RegistradorError('Cloudflare no está configurado.', 'no_configurado', false);
  return cf;
}

function ddConfigurado(): DdCredenciales {
  const dd = credDondominio();
  if (!dd) throw new RegistradorError('Dondominio no está configurado.', 'no_configurado', false);
  return dd;
}

/** Comprueba el token de registro preguntando por un dominio que no es de nadie. No compra ni cambia nada. */
export async function probarRegistroCloudflare(): Promise<void> {
  const cf = credCloudflare();
  if (cf) await dominioEnCuentaCf(cf, 'example.com');
}

export function vistaAjustesRegistrador(): VistaAjustesRegistrador {
  const a = ajustes();
  return {
    topeCents: topeDominioCents(),
    usdEurCents: usdEur(),
    cloudflare: { configurado: !!credCloudflare(), accountId: a.cloudflareAccountId ?? null },
    dondominio: { configurado: !!credDondominio(), usuario: a.dondominioUsuario ?? null, saldo: ultimoSaldo(), saldoError: (credDondominio() && lecturaSaldo().error) || null },
  };
}

export interface CambioAjustesRegistrador {
  topeCents?: number;
  usdEurCents?: number;
  cloudflare?: { accountId: string; token?: string | null } | null;
  dondominio?: { usuario: string; clave?: string | null } | null;
}

/** Guarda los ajustes. Un secreto `undefined` se conserva; `null` o la sección a `null` lo borran. */
export function guardarAjustesRegistrador(c: CambioAjustesRegistrador): VistaAjustesRegistrador {
  const a = ajustes();
  if (c.topeCents !== undefined) a.topeCents = c.topeCents;
  if (c.usdEurCents !== undefined) a.usdEurCents = c.usdEurCents;
  if (c.cloudflare === null) {
    delete a.cloudflareAccountId;
    setSetting(SECRETO.cloudflare, null);
  } else if (c.cloudflare) {
    a.cloudflareAccountId = c.cloudflare.accountId;
    if (c.cloudflare.token === null) setSetting(SECRETO.cloudflare, null);
    else if (c.cloudflare.token) setSetting(SECRETO.cloudflare, cifrarSecreto(c.cloudflare.token));
  }
  // Credenciales nuevas: el saldo se vuelve a consultar en la próxima pasada (un minuto).
  if (c.dondominio !== undefined) setSetting(AJUSTE_SALDO, null);
  if (c.dondominio === null) {
    delete a.dondominioUsuario;
    setSetting(SECRETO.dondominio, null);
  } else if (c.dondominio) {
    a.dondominioUsuario = c.dondominio.usuario;
    if (c.dondominio.clave === null) setSetting(SECRETO.dondominio, null);
    else if (c.dondominio.clave) setSetting(SECRETO.dondominio, cifrarSecreto(c.dondominio.clave));
  }
  setSetting(AJUSTES, JSON.stringify(a));
  return vistaAjustesRegistrador();
}

// ---------------------------------------------------------------------------
// Qué registrador vende cada extensión
// ---------------------------------------------------------------------------

export function extensionDe(dominio: string): 'es' | 'com' | null {
  if (dominio.endsWith('.es')) return 'es';
  if (dominio.endsWith('.com')) return 'com';
  return null;
}

/** ¿Se puede comprar esa extensión? El `.es` necesita además Cloudflare para su zona. */
export function registradorConfigurado(ext: 'es' | 'com'): boolean {
  if (ext === 'es') return !!credDondominio() && !!credCloudflare();
  // Si la API de Cloudflare no admite el .com, se compra en Dondominio, pero la
  // zona sigue en Cloudflare: en los dos casos hace falta Cloudflare.
  return !!credCloudflare();
}

/** Lo que puede tardar una compra en saber a qué registrador va. */
const RESERVA_SIN_COMPRA_MS = 2 * 60_000;

const DOMINIO_RE = /^(?!-)[a-z0-9-]{1,63}(?<!-)\.(es|com)$/;

function limpiar(d: string): string {
  return d.trim().toLowerCase().replace(/\.$/, '');
}

// ---------------------------------------------------------------------------
// Disponibilidad y precio
// ---------------------------------------------------------------------------

function noDisponible(dominio: string, motivo: string): Disponibilidad {
  return { dominio, libre: false, precioCents: null, registrador: null, premium: false, motivo };
}

async function comprobarEnDondominio(dominio: string): Promise<Disponibilidad> {
  const dd = credDondominio();
  if (!dd) return noDisponible(dominio, 'no_configurado');
  try {
    const r = await comprobarDd(dd, dominio);
    return { dominio, libre: r.libre, precioCents: r.precioCents, registrador: 'dondominio', premium: r.premium, motivo: r.motivo };
  } catch {
    return noDisponible(dominio, 'error');
  }
}

/**
 * Disponibilidad y precio de cada dominio, en el mismo orden. Nunca lanza: lo
 * que no se puede saber sale como no disponible con su `motivo`. Hasta 40.
 */
export async function comprobarDominios(dominios: string[]): Promise<Disponibilidad[]> {
  const lista = [...new Set(dominios.map(limpiar))].slice(0, 40);
  const res = new Map<string, Disponibilidad>();
  const coms: string[] = [];
  for (const d of lista) {
    if (!DOMINIO_RE.test(d)) res.set(d, noDisponible(d, 'no_valido'));
    else if (extensionDe(d) === 'com') coms.push(d);
  }
  const cf = credCloudflare();
  const aDondominio: string[] = lista.filter((d) => DOMINIO_RE.test(d) && extensionDe(d) === 'es');
  if (coms.length && cf) {
    try {
      for (const r of await comprobarCf(cf, coms)) {
        // La beta no admite todas las extensiones por API: se pregunta a Dondominio.
        if (!r.libre && (r.motivo === 'extension_not_supported_via_api' || r.motivo === 'extension_not_supported')) {
          aDondominio.push(r.dominio);
          continue;
        }
        res.set(r.dominio, {
          dominio: r.dominio,
          libre: r.libre,
          precioCents: r.precioUsdCents === null ? null : usdAEur(r.precioUsdCents),
          registrador: 'cloudflare',
          premium: r.premium,
          motivo: r.motivo,
        });
      }
    } catch {
      for (const d of coms) res.set(d, noDisponible(d, 'error'));
    }
  } else {
    aDondominio.push(...coms);
  }
  // El .es se compra en Dondominio con la zona en Cloudflare: sin Cloudflare no se puede.
  for (const d of aDondominio) res.set(d, cf ? await comprobarEnDondominio(d) : noDisponible(d, 'no_configurado'));
  return lista.map((d) => res.get(d) ?? noDisponible(d, 'error'));
}

// ---------------------------------------------------------------------------
// Titular: los datos fiscales de la cuenta del cliente
// ---------------------------------------------------------------------------

/** Provincia por los dos primeros dígitos del código postal español. */
const PROVINCIAS: Record<string, string> = {
  '01': 'Álava', '02': 'Albacete', '03': 'Alicante', '04': 'Almería', '05': 'Ávila', '06': 'Badajoz', '07': 'Illes Balears',
  '08': 'Barcelona', '09': 'Burgos', '10': 'Cáceres', '11': 'Cádiz', '12': 'Castellón', '13': 'Ciudad Real', '14': 'Córdoba',
  '15': 'A Coruña', '16': 'Cuenca', '17': 'Girona', '18': 'Granada', '19': 'Guadalajara', '20': 'Gipuzkoa', '21': 'Huelva',
  '22': 'Huesca', '23': 'Jaén', '24': 'León', '25': 'Lleida', '26': 'La Rioja', '27': 'Lugo', '28': 'Madrid', '29': 'Málaga',
  '30': 'Murcia', '31': 'Navarra', '32': 'Ourense', '33': 'Asturias', '34': 'Palencia', '35': 'Las Palmas', '36': 'Pontevedra',
  '37': 'Salamanca', '38': 'Santa Cruz de Tenerife', '39': 'Cantabria', '40': 'Segovia', '41': 'Sevilla', '42': 'Soria',
  '43': 'Tarragona', '44': 'Teruel', '45': 'Toledo', '46': 'Valencia', '47': 'Valladolid', '48': 'Bizkaia', '49': 'Zamora',
  '50': 'Zaragoza', '51': 'Ceuta', '52': 'Melilla',
};

/**
 * Separa un domicilio de una sola línea («C/ Mayor 5, 2º B, 28013 Madrid
 * (Madrid)»). Sin un código postal de cinco cifras no se adivina nada: el
 * registro de un dominio con la dirección mal no se arregla después.
 */
export function partirDomicilio(texto: string): { direccion: string; codigoPostal: string; ciudad: string; provincia: string } | null {
  const plano = texto.replace(/\s+/g, ' ').trim();
  const m = /(?:^|[\s,])(\d{5})(?=[\s,]|$)/.exec(plano);
  if (!m) return null;
  const cp = m[1];
  const antes = plano.slice(0, m.index).replace(/[\s,;-]+$/, '').trim();
  const despues = plano.slice(m.index + m[0].length).trim();
  const entreParentesis = /\(([^)]+)\)/.exec(despues)?.[1]?.trim();
  const ciudad = despues.replace(/\([^)]*\)/g, '').split(/[,;]/)[0].trim();
  const resto = despues.replace(/\([^)]*\)/g, '').split(/[,;]/).slice(1).map((s) => s.trim()).filter(Boolean);
  const provincia = entreParentesis || resto[0] || PROVINCIAS[cp.slice(0, 2)] || '';
  if (!antes || !ciudad || !provincia) return null;
  return { direccion: antes, codigoPostal: cp, ciudad, provincia };
}

/** Un CIF (persona jurídica) empieza por letra de entidad; un NIF/NIE de persona, no. */
export function esPersonaJuridica(nif: string): boolean {
  return /^[ABCDEFGHJNPQRSUVW]\d{7}[0-9A-J]$/i.test(nif.trim());
}

/**
 * Qué se exige del registro público en el que consta el titular (Legal,
 * 22-12-2026; LSSI, artículo 10.1.b), por la letra de su NIF:
 * - `obligatorio`: sociedades mercantiles, cooperativas y entidades religiosas.
 * - `declarado`: asociaciones, fundaciones y otras (G y V), que pueden no estar
 *   inscritas: o dan los datos o dicen que no lo están.
 * - `opcional`: los demás.
 */
export type ExigeRegistro = 'obligatorio' | 'declarado' | 'opcional';
export function exigeRegistro(nif: string): ExigeRegistro {
  if (!esPersonaJuridica(nif)) return 'opcional';
  const letra = nif.trim()[0].toUpperCase();
  return 'ABCDFR'.includes(letra) ? 'obligatorio' : 'GV'.includes(letra) ? 'declarado' : 'opcional';
}

/** Prefijos telefónicos de los países con los que trabaja Nubimio (el resto no se adivina). */
const PREFIJOS: Record<string, string> = { ES: '34', PT: '351', FR: '33', AD: '376', DE: '49', IT: '39', GB: '44', IE: '353', NL: '31', BE: '32', US: '1' };

/** Teléfono al formato que piden los registradores: +34.600000000 */
export function telefonoRegistrador(texto: string, pais = 'ES'): string | null {
  const limpio = texto.replace(/[\s().-]/g, '');
  const internacional = /^(?:\+|00)(\d{7,17})$/.exec(limpio)?.[1];
  if (internacional) {
    // El prefijo del país de la cuenta primero; si no, el más largo que encaje.
    const candidatos = [PREFIJOS[pais], ...Object.values(PREFIJOS).sort((a, b) => b.length - a.length)].filter(Boolean) as string[];
    const p = candidatos.find((c) => internacional.startsWith(c) && internacional.length - c.length >= 6);
    return p ? `+${p}.${internacional.slice(p.length)}` : null;
  }
  if (pais === 'ES' && /^[6789]\d{8}$/.test(limpio)) return `+34.${limpio}`;
  return null;
}

export const MOTIVO_SIN_TELEFONO = 'Falta un teléfono válido del cliente para registrar el dominio.';
export const MOTIVO_SIN_DOMICILIO = 'No se ha podido leer el domicilio fiscal (dirección, código postal y ciudad) para registrar el dominio.';

export type DatoTitular = 'telefono' | 'domicilio';

const paisDe = (ws: WorkspaceRow): string => (ws.billing_country || 'ES').toUpperCase();

/**
 * Lo que exige el registrador y el presupuesto no garantiza: el teléfono es
 * opcional y el domicilio, texto libre. Se le pide al cliente antes de que elija
 * nombre; sin esto, el alta se detendría después de cobrarla.
 */
export function datosQueFaltan(ws: WorkspaceRow): DatoTitular[] {
  const faltan: DatoTitular[] = [];
  if (!telefonoRegistrador(ws.contact_phone ?? '', paisDe(ws))) faltan.push('telefono');
  if (!partirDomicilio(ws.billing_address ?? '')) faltan.push('domicilio');
  return faltan;
}

/**
 * El titular del dominio es SIEMPRE el cliente (sus datos fiscales y su correo):
 * el dominio es suyo y, para trasladarlo, el .es se confirma desde ese correo.
 */
export function titularDeCuenta(ws: WorkspaceRow, email: string, telefono?: string | null): Titular {
  const nif = (ws.billing_tax_id ?? '').replace(/[\s.-]/g, '').toUpperCase();
  if (!nif) throw new RegistradorError('La cuenta no tiene NIF: es necesario para registrar el dominio a nombre del cliente.', 'titular', false);
  const dom = partirDomicilio(ws.billing_address ?? '');
  if (!dom) throw new RegistradorError(MOTIVO_SIN_DOMICILIO, 'titular', false);
  const pais = paisDe(ws);
  const tel = telefonoRegistrador(telefono || ws.contact_phone || '', pais);
  if (!tel) throw new RegistradorError(MOTIVO_SIN_TELEFONO, 'titular', false);
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email.trim())) {
    throw new RegistradorError('Falta el correo del cliente para registrar el dominio.', 'titular', false);
  }
  const juridica = esPersonaJuridica(nif);
  const contacto = (ws.contact_name ?? '').trim();
  return {
    // Persona jurídica: figura la empresa y, como persona, quien la representa.
    nombre: juridica ? contacto || ws.name : ws.name,
    organizacion: juridica ? ws.name : undefined,
    nif,
    email: email.trim(),
    telefono: tel,
    ...dom,
    pais,
  };
}

function aTitularDd(t: Titular): DdTitular {
  const partes = t.nombre.trim().split(/\s+/);
  const nombre = partes.shift() ?? t.nombre;
  return {
    tipo: t.organizacion ? 'organization' : 'individual',
    nombre,
    // Dondominio pide los apellidos aparte; con una sola palabra se repite el nombre.
    apellidos: partes.join(' ') || nombre,
    organizacion: t.organizacion,
    nif: t.nif,
    email: t.email,
    telefono: t.telefono,
    direccion: t.direccion,
    codigoPostal: t.codigoPostal,
    ciudad: t.ciudad,
    provincia: t.provincia,
    pais: t.pais,
  };
}

function aContactoCf(t: Titular): CfContacto {
  return {
    email: t.email,
    phone: t.telefono,
    postal_info: {
      name: t.nombre,
      organization: t.organizacion,
      address: { street: t.direccion, city: t.ciudad, state: t.provincia, postal_code: t.codigoPostal, country_code: t.pais },
    },
  };
}

// ---------------------------------------------------------------------------
// Compra
// ---------------------------------------------------------------------------

interface FilaRegistro {
  id: string;
  dominio: string;
  /** `pendiente`: reservado, sin saber todavía a quién se compra. */
  registrador: NombreRegistrador | 'pendiente';
  estado: 'en_curso' | 'hecho' | 'fallido';
  precio_cents: number | null;
  referencia: string | null;
  zona_id: string | null;
  alta_id: string | null;
  created_at: number;
  updated_at: number;
}

export interface CompraHecha {
  registrador: NombreRegistrador;
  referencia: string | null;
  precioCents: number;
  zonaId: string | null;
}

function fila(dominio: string): FilaRegistro | undefined {
  return negocioGet<FilaRegistro>('SELECT * FROM registros_dominio WHERE dominio = ?', dominio);
}

function hecha(f: FilaRegistro): CompraHecha {
  return { registrador: f.registrador as NombreRegistrador, referencia: f.referencia, precioCents: f.precio_cents ?? 0, zonaId: f.zona_id };
}

function marcar(
  id: string,
  cambios: Partial<Pick<FilaRegistro, 'estado' | 'referencia' | 'zona_id' | 'precio_cents'>> & { ultimo_error?: string | null; expira_at?: number | null },
): void {
  const claves = Object.keys(cambios) as (keyof typeof cambios)[];
  if (!claves.length) return;
  negocioRun(
    `UPDATE registros_dominio SET ${claves.map((k) => `${k} = ?`).join(', ')}, updated_at = ? WHERE id = ?`,
    ...claves.map((k) => cambios[k] ?? null),
    Date.now(),
    id,
  );
}

/** Espera entre consultas del estado de un registro de Cloudflare (se cambia en las pruebas). */
export const sondeo = { intervaloMs: 3_000, maximoMs: 60_000 };
const dormir = (ms: number) => new Promise((r) => setTimeout(r, ms));

function errorDeProveedor(e: unknown): RegistradorError {
  if (e instanceof RegistradorError) return e;
  if (e instanceof CfRegistrarError || e instanceof DdError) {
    if (e.tipo === 'red') return new RegistradorError(e.message, 'red', true);
    return new RegistradorError(e.message, 'proveedor', false);
  }
  return new RegistradorError('Error inesperado al hablar con el registrador.', 'red', true);
}

/**
 * Pregunta al registrador por una compra que quedó `en_curso` (un corte de red
 * en mitad de la compra o un registro de Cloudflare que tardó). Devuelve la
 * compra si ya está hecha; si sigue sin saberse, lanza `en_curso`.
 */
async function reconciliar(f: FilaRegistro): Promise<CompraHecha> {
  try {
    if (f.registrador === 'cloudflare') {
      const cf = credCloudflare();
      if (!cf) throw new RegistradorError('Cloudflare no está configurado.', 'no_configurado', false);
      const { estado, error } = await estadoRegistroCf(cf, f.dominio);
      if (estado === 'succeeded') {
        const zona = await buscarZonaCf(cf, f.dominio).catch(() => null);
        marcar(f.id, { estado: 'hecho', zona_id: zona?.id ?? null, ultimo_error: null });
        return hecha(fila(f.dominio)!);
      }
      if (estado === 'failed') {
        marcar(f.id, { estado: 'fallido', ultimo_error: error ?? 'Cloudflare ha rechazado el registro.' });
        throw new RegistradorError(`Cloudflare no ha registrado el dominio: ${error ?? 'sin motivo'}.`, 'proveedor', false);
      }
      if (estado === 'action_required' || estado === 'blocked') {
        marcar(f.id, { ultimo_error: `Cloudflare pide una acción en el panel (${estado}).` });
        throw new RegistradorError(`El registro en Cloudflare necesita una acción en su panel (${estado}).`, 'en_curso', false);
      }
      if (estado === 'desconocido' && Date.now() - f.updated_at > 15 * 60_000) {
        // Cloudflare no sabe nada de este registro: la compra no llegó a hacerse.
        marcar(f.id, { estado: 'fallido', ultimo_error: 'El registro no consta en Cloudflare.' });
        throw new RegistradorError('La compra anterior no consta en Cloudflare: se puede volver a intentar.', 'red', true);
      }
      throw new RegistradorError('El registro del dominio sigue en curso en Cloudflare.', 'en_curso', true);
    }
    const dd = credDondominio();
    if (!dd) throw new RegistradorError('Dondominio no está configurado.', 'no_configurado', false);
    const r = await estaEnCuentaDd(dd, f.dominio);
    if (r.si) {
      marcar(f.id, { estado: 'hecho', referencia: r.referencia ?? f.referencia, ultimo_error: null });
      return hecha(fila(f.dominio)!);
    }
    // Dondominio no lo tiene. Si la compra se cortó hace poco, puede estar aún
    // en marcha; pasado un rato, se da por no hecha y se puede volver a intentar.
    if (Date.now() - f.updated_at > 15 * 60_000) {
      marcar(f.id, { estado: 'fallido', ultimo_error: 'La compra no consta en Dondominio.' });
      throw new RegistradorError('La compra anterior no consta en Dondominio: se puede volver a intentar.', 'red', true);
    }
    throw new RegistradorError('La compra del dominio sigue sin confirmar en Dondominio.', 'en_curso', true);
  } catch (e) {
    throw errorDeProveedor(e);
  }
}

/**
 * Compra el dominio a nombre del cliente. Idempotente: un dominio ya comprado
 * devuelve la compra guardada sin volver a pagar.
 */
export async function registrarDominio(i: {
  dominio: string;
  titular: Titular;
  maxCents: number;
  altaId: string;
  workspaceId: string;
}): Promise<CompraHecha> {
  const dominio = limpiar(i.dominio);
  const ext = extensionDe(dominio);
  if (!ext || !DOMINIO_RE.test(dominio)) throw new RegistradorError('El dominio no es válido (.es o .com).', 'no_disponible', false);
  if (!registradorConfigurado(ext)) throw new RegistradorError(`No hay ningún registrador configurado para .${ext}.`, 'no_configurado', false);
  if (!(i.maxCents > 0)) throw new RegistradorError('No hay un importe máximo para la compra.', 'precio', false);

  // Una sola compra por alta: si el alta ya tiene otro dominio comprado o en
  // curso, no se paga otro (dos elecciones cruzadas no compran dos nombres).
  const otra = negocioGet<{ dominio: string }>(
    "SELECT dominio FROM registros_dominio WHERE alta_id = ? AND dominio <> ? AND estado IN ('en_curso', 'hecho')",
    i.altaId,
    dominio,
  );
  if (otra) throw new RegistradorError(`Esta alta ya tiene comprado el dominio ${otra.dominio}.`, 'no_disponible', false);
  const previa = fila(dominio);
  // Lo comprado para otra alta no se entrega a esta.
  if (previa && previa.estado !== 'fallido' && previa.alta_id && previa.alta_id !== i.altaId) {
    throw new RegistradorError(`${dominio} ya se ha comprado para otro cliente.`, 'no_disponible', false);
  }
  if (previa?.estado === 'hecho') return hecha(previa);
  if (previa?.estado === 'en_curso') {
    if (previa.registrador !== 'pendiente') return reconciliar(previa);
    // Se cortó antes de saber a quién comprar: no se ha pagado nada y no hay a quién preguntar.
    if (Date.now() - previa.updated_at < RESERVA_SIN_COMPRA_MS) throw new RegistradorError('Otra pasada está comprando este dominio.', 'en_curso', true);
    marcar(previa.id, { estado: 'fallido', ultimo_error: 'La compra no llegó a empezar.' });
  }

  // 1. La reserva, antes de nada. La clave única del dominio y el UPDATE
  //    condicionado (`fallido` → `en_curso`) hacen que solo una pasada compre.
  const ahora = Date.now();
  let filaId: string;
  if (previa) {
    const n = negocioRun(
      `UPDATE registros_dominio SET estado = 'en_curso', alta_id = ?, workspace_id = ?, ultimo_error = NULL, updated_at = ?
       WHERE id = ? AND estado = 'fallido'`,
      i.altaId, i.workspaceId, ahora, previa.id,
    );
    if (n !== 1) throw new RegistradorError('Otra pasada está comprando este dominio.', 'en_curso', true);
    filaId = previa.id;
  } else {
    filaId = newId('dom');
    try {
      negocioRun(
        `INSERT INTO registros_dominio (id, dominio, alta_id, workspace_id, registrador, estado, moneda, created_at, updated_at)
         VALUES (?, ?, ?, ?, 'pendiente', 'en_curso', 'EUR', ?, ?)`,
        filaId, dominio, i.altaId, i.workspaceId, ahora, ahora,
      );
    } catch {
      throw new RegistradorError('Otra pasada está comprando este dominio.', 'en_curso', true);
    }
  }

  // 2. Disponibilidad y precio de nuevo, justo antes de pagar.
  const [disp] = await comprobarDominios([dominio]);
  const fallar = (msg: string, code: CodigoRegistrador, reintentable: boolean): never => {
    marcar(filaId, { estado: 'fallido', ultimo_error: msg });
    throw new RegistradorError(msg, code, reintentable);
  };
  if (!disp || disp.motivo === 'error') fallar('No se ha podido comprobar el dominio justo antes de comprarlo.', 'red', true);
  if (!disp.libre || !disp.registrador) {
    // Puede no estar libre porque una compra anterior de esta misma alta sí se hizo y tardó en constar.
    if (previa && previa.alta_id === i.altaId) {
      let nuestro: DominioEnCuenta | null = null;
      try {
        nuestro = await buscarEnRegistradores(dominio);
      } catch (e) {
        fallar(`No se ha podido comprobar si ${dominio} ya está comprado: ${(e as Error).message}`, 'red', true);
      }
      if (nuestro) {
        const cfPropio = credCloudflare();
        const zona = cfPropio ? await buscarZonaCf(cfPropio, dominio).catch(() => null) : null;
        negocioRun('UPDATE registros_dominio SET registrador = ? WHERE id = ?', nuestro.registrador, filaId);
        marcar(filaId, { estado: 'hecho', referencia: nuestro.referencia, zona_id: zona?.id ?? null, ultimo_error: null, ...(nuestro.expiraMs ? { expira_at: nuestro.expiraMs } : {}) });
        return hecha(fila(dominio)!);
      }
    }
    fallar('El dominio ya no está disponible.', 'no_disponible', false);
  }
  if (disp.precioCents === null || disp.precioCents > i.maxCents) {
    fallar(`El dominio cuesta más del máximo autorizado (${disp.precioCents ?? '¿?'} > ${i.maxCents} céntimos).`, 'precio', false);
  }
  const precio = disp.precioCents as number;
  const registrador = disp.registrador as NombreRegistrador;
  negocioRun('UPDATE registros_dominio SET registrador = ?, precio_cents = ?, updated_at = ? WHERE id = ?', registrador, precio, Date.now(), filaId);

  // 3. La compra. Desde aquí, un fallo de red NO marca `fallido`: puede que se
  //    haya cobrado. La fila queda `en_curso` y la próxima vez se reconcilia.
  try {
    if (registrador === 'cloudflare') {
      const cf = credCloudflare()!;
      let estado = await registrarCf(cf, dominio, aContactoCf(i.titular));
      const limite = Date.now() + sondeo.maximoMs;
      while (estado === 'in_progress' && Date.now() < limite) {
        await dormir(sondeo.intervaloMs);
        estado = (await estadoRegistroCf(cf, dominio)).estado;
      }
      if (estado === 'succeeded') {
        const zona = await buscarZonaCf(cf, dominio).catch(() => null);
        marcar(filaId, { estado: 'hecho', zona_id: zona?.id ?? null, ultimo_error: null });
        return hecha(fila(dominio)!);
      }
      if (estado === 'failed') fallar('Cloudflare ha rechazado el registro del dominio.', 'proveedor', false);
      marcar(filaId, { ultimo_error: `Registro en Cloudflare sin terminar (${estado}).` });
      throw new RegistradorError(`El registro en Cloudflare no ha terminado (${estado}).`, 'en_curso', estado === 'in_progress' || estado === 'desconocido');
    }
    const cf = credCloudflare()!;
    const dd = credDondominio()!;
    // Antes de pagar, el saldo: sin él, Dondominio rechaza la compra y el alta se queda esperando.
    const saldo = await saldoDondominio({ antesDeComprarCents: precio });
    const avisoCompra = `dondominio_compra:${dominio}`;
    if (saldo !== null && saldo < precio) {
      fireAlert({
        severity: 'critical',
        type: 'dondominio_saldo',
        title: `Compra de ${dominio} detenida por falta de saldo`,
        message: `El saldo de Dondominio es de ${euros(saldo)} y el dominio cuesta ${euros(precio)}. El cliente ya ha pagado. Recarga el saldo en el panel de Dondominio: la compra se intenta de nuevo cada media hora.`,
        dedupeKey: avisoCompra,
      });
      avisarAdminWhatsapp({
        clave: `dondominio:compra:${dominio}`,
        urgente: true,
        texto: `⚠️ *Compra detenida por falta de saldo*\n\n*Dominio:* ${dominio}\n*Precio:* ${euros(precio)}\n*Saldo de Dondominio:* ${euros(saldo)}\n\nRecarga el saldo: la compra se intenta de nuevo automáticamente.`,
      });
      fallar(`Saldo insuficiente en Dondominio para comprar ${dominio}.`, 'saldo', true);
    }
    resolveAlertsByDedupe(avisoCompra);
    const zona = await asegurarZonaCf(cf, dominio);
    marcar(filaId, { zona_id: zona.id });
    const r = await registrarDd(dd, { dominio, titular: aTitularDd(i.titular), nameServers: zona.nameServers, premium: disp.premium });
    // La caducidad que dé Dondominio; si no la da, `renovaciones.ts` la calcula (alta + un año).
    marcar(filaId, { estado: 'hecho', referencia: r.referencia, ultimo_error: null, ...(r.expiraMs ? { expira_at: r.expiraMs } : {}) });
    return hecha(fila(dominio)!);
  } catch (e) {
    if (e instanceof RegistradorError) throw e;
    const err = errorDeProveedor(e);
    // Un rechazo claro del registrador (no de la red) no ha cobrado nada.
    if (err.code === 'proveedor') marcar(filaId, { estado: 'fallido', ultimo_error: err.message });
    else marcar(filaId, { ultimo_error: err.message });
    throw err;
  }
}

// ---------------------------------------------------------------------------
// Traslado a otro proveedor
// ---------------------------------------------------------------------------

/**
 * Código de traslado (EPP). El .es también lo necesita desde el 19-11-2024: si
 * Dondominio no lo da por la API, se pide en su panel (`es_sin_codigo`). La API
 * de Cloudflare todavía no lo da: se obtiene en su panel.
 */
export async function obtenerCodigoTraslado(
  dominio: string,
): Promise<{ codigo: string | null; motivo: 'ok' | 'es_sin_codigo' | 'manual_cloudflare' | 'no_registrado' }> {
  const d = limpiar(dominio);
  const f = fila(d);
  if (!f || f.estado !== 'hecho') return { codigo: null, motivo: 'no_registrado' };
  const esEs = extensionDe(d) === 'es';
  if (f.registrador === 'cloudflare') return { codigo: null, motivo: 'manual_cloudflare' };
  const dd = credDondominio();
  if (!dd) throw new RegistradorError('Dondominio no está configurado.', 'no_configurado', false);
  try {
    const codigo = await codigoTrasladoDd(dd, d);
    return codigo ? { codigo, motivo: 'ok' } : { codigo: null, motivo: esEs ? 'es_sin_codigo' : 'no_registrado' };
  } catch (e) {
    if (esEs && e instanceof DdError && e.tipo === 'proveedor') return { codigo: null, motivo: 'es_sin_codigo' };
    throw errorDeProveedor(e);
  }
}

// ---------------------------------------------------------------------------
// Traslado a Nubimio: el dominio que ya tenía el cliente
// ---------------------------------------------------------------------------

export interface DominioEnCuenta {
  registrador: NombreRegistrador;
  /** El traslado ha terminado y el dominio está activo. */
  activo: boolean;
  estado: string;
  expiraMs: number | null;
  referencia: string | null;
  /** En qué punto está su traslado, con la palabra de Dondominio (`pending-auth`: falta un código válido). */
  traslado: string | null;
}

/**
 * Busca en las cuentas de Nubimio un dominio trasladado a mano. Solo lee: ni
 * traslada, ni renueva, ni gasta. null = no está en ninguna. Si un registrador
 * no contesta, lanza: «no está» y «no se sabe» no son lo mismo.
 */
export async function buscarEnRegistradores(dominio: string): Promise<DominioEnCuenta | null> {
  const d = limpiar(dominio);
  const ext = DOMINIO_RE.test(d) ? extensionDe(d) : null;
  if (!ext) throw new RegistradorError('El dominio no es válido (.es o .com).', 'no_disponible', false);
  const dd = credDondominio();
  // Cloudflare no admite los .es.
  const cf = ext === 'com' ? credCloudflare() : null;
  if (!dd && !cf) throw new RegistradorError(`No hay ningún registrador configurado para .${ext}.`, 'no_configurado', false);
  try {
    const enCf = cf ? await dominioEnCuentaCf(cf, d) : null;
    if (enCf) return { registrador: 'cloudflare', activo: enCf.estado === 'active', estado: enCf.estado, expiraMs: enCf.expiraMs, referencia: null, traslado: null };
    const enDd = dd ? await dominioEnCuentaDd(dd, d) : null;
    return enDd ? { registrador: 'dondominio', activo: enDd.estado === 'active', estado: enDd.estado, expiraMs: enDd.expiraMs, referencia: enDd.referencia, traslado: enDd.traslado } : null;
  } catch (e) {
    throw errorDeProveedor(e);
  }
}

/**
 * Pide a Dondominio el traslado de un .es del cliente, a su nombre y con sus
 * servidores DNS actuales. No se repite: si no contesta después de pedirlo, lanza
 * `en_curso`, porque puede estar hecho. El código no se guarda ni sale en un error.
 */
export async function trasladarADondominio(i: { dominio: string; codigo: string; titular: Titular }): Promise<{ costeCents: number | null; referencia: string | null }> {
  const d = limpiar(i.dominio);
  if (extensionDe(d) !== 'es' || !DOMINIO_RE.test(d)) throw new RegistradorError('Solo se trasladan así los dominios .es.', 'no_disponible', false);
  const dd = ddConfigurado();
  let trasladable: boolean;
  try {
    trasladable = await trasladableDd(dd, d);
  } catch (e) {
    throw errorDeProveedor(e);
  }
  if (!trasladable) throw new RegistradorError('El registrador no admite el traslado de este dominio.', 'no_disponible', false);
  try {
    return await trasladarDd(dd, { dominio: d, codigo: i.codigo, titular: aTitularDd(i.titular) });
  } catch (e) {
    if (e instanceof DdError && e.tipo === 'red') throw new RegistradorError('No se sabe si el traslado se ha pedido.', 'en_curso', false);
    throw errorDeProveedor(e);
  }
}

const dominioCom = (dominio: string): string => {
  const d = limpiar(dominio);
  if (extensionDe(d) !== 'com' || !DOMINIO_RE.test(d)) throw new RegistradorError('Solo se trasladan así los dominios .com.', 'no_disponible', false);
  return d;
};

/** ¿Admite Cloudflare el traslado de este .com? Solo lee. Sin el código dice lo demás que lo impide; `costeCents`, en euros. */
export async function comprobarTrasladoACloudflare(dominio: string, codigo?: string): Promise<{ trasladable: boolean; motivos: string[]; costeCents: number | null }> {
  try {
    const { precioUsdCents, ...r } = await comprobarTrasladoCf(cfConfigurado(), dominioCom(dominio), codigo);
    return { ...r, costeCents: precioUsdCents === null ? null : usdAEur(precioUsdCents) };
  } catch (e) {
    throw errorDeProveedor(e);
  }
}

/** Solicita a Cloudflare el traslado de un .com, a nombre del cliente. No se repite: sin respuesta lanza `en_curso`. */
export async function trasladarACloudflare(i: { dominio: string; codigo: string; titular: Titular }): Promise<void> {
  const d = dominioCom(i.dominio);
  try {
    await trasladarCf(cfConfigurado(), d, i.codigo, aContactoCf(i.titular));
  } catch (e) {
    if (e instanceof CfRegistrarError && e.tipo === 'red') throw new RegistradorError('No se sabe si el traslado se ha solicitado.', 'en_curso', false);
    throw errorDeProveedor(e);
  }
}

/** En qué punto está el traslado de un .com en Cloudflare. null: no tiene ninguno. */
export async function trasladoEnCloudflare(dominio: string): Promise<{ estado: CfEstadoTraslado; detalle: string } | null> {
  try {
    return await estadoTrasladoCf(cfConfigurado(), dominioCom(dominio));
  } catch (e) {
    throw errorDeProveedor(e);
  }
}

/** Otro código para un traslado que Dondominio ya tiene. Sin respuesta, `en_curso`: puede haberle llegado. */
export async function cambiarCodigoEnDondominio(dominio: string, codigo: string): Promise<{ costeCents: number | null; estado: string }> {
  try {
    return await reiniciarTrasladoDd(ddConfigurado(), limpiar(dominio), codigo);
  } catch (e) {
    if (e instanceof DdError && e.tipo === 'red') throw new RegistradorError('No se sabe si el código ha llegado.', 'en_curso', false);
    if (!(e instanceof DdError)) throw errorDeProveedor(e);
    // La cuenta, el saldo o el registro en mantenimiento (tabla de errores de su API): no es culpa del código.
    const n = e.errorCode ?? 0;
    const ajeno = e.tipo === 'auth' || n === 300 || (n >= 1000 && n <= 1100) || n === 2003;
    // Solo el número: su mensaje puede repetir el código.
    const texto = `Dondominio no ha recogido el código (error ${e.errorCode ?? 'sin número'}).`;
    throw new RegistradorError(texto, ajeno ? 'red' : 'proveedor', ajeno);
  }
}

/**
 * El texto de Dondominio puede repetir el código o una dirección de correo: solo pasan palabras corrientes,
 * fechas, horas, números cortos y el propio dominio.
 */
const PALABRA = /^(?:\p{L}?\p{Ll}+(?:[-/]\p{Ll}+)*|\p{Ll}+n't|.{1,3}|\d{1,4}|\d{4}-\d{2}-\d{2}|\d{2}:\d{2}(?::\d{2})?|[Aa]uth[Cc]ode|[Dd]on[Dd]ominio|MrDomain|[Dd]ominios\.es|[Rr]ed\.es)$/u;
/** Lo que puede ir detrás de «código» sin serlo: con cualquier otra palabra larga se tapa, por si es uno de solo letras. */
const TRAS_CODIGO = /^(?:.{1,4}|(?:in)?correcto|(?:in)?válido|aceptado|caducado|comunicado|enviado|erróneo|expirado|introducido|pendiente|recibido|rechazado|solicitado|traslado|transferencia|invalid|expired|rejected|accepted|pending)$/iu;
export function sinDatosReservados(texto: string, dominio: string): string {
  const sinCitas = texto.replace(/<[^>]*>/g, ' ').replace(/"[^"]*"|«[^»]*»|“[^”]*”|(?<!\p{L})'[^']*'/gu, (c) => (c.slice(1, -1).trim().toLowerCase() === dominio ? c : '···'));
  let trasCodigo = false;
  return sinCitas.split(/\s+/).filter(Boolean)
    .map((t) => {
      const [, antes, dentro, despues] = /^([("'«¿¡[]*)(.*?)([)"'».,:;?!\]]*)$/u.exec(t)!;
      const tapar = trasCodigo ? !TRAS_CODIGO.test(dentro) : !PALABRA.test(dentro);
      trasCodigo = /^(?:auth[- ]?code|c[oó]digo|code)$/iu.test(dentro);
      return dentro === '' || dentro.toLowerCase() === dominio || !tapar ? t : `${antes}···${despues}`;
    })
    .join(' ');
}

/** «AuthCode is invalid or hasn't been specified», lo que anotó de nbmio.es el 26-12-2026 al rechazar su código. */
const CODIGO_RECHAZADO = /\bauth[- ]?code (?:is |was )?(?:invalid|incorrect|not valid)\b|\binvalid auth[- ]?code\b/i;

/**
 * Lo que Dondominio ha anotado de un dominio después de `desde` (AAAA-MM-DD hh:mm:ss, hora de Madrid), sin datos
 * reservados. `rechazaCodigo`: esa línea dice que el código no vale; su API solo da «pendiente de authcode».
 */
export async function historialEnDondominio(dominio: string, desde: string | null, tope: number): Promise<{ cuando: string; texto: string; rechazaCodigo: boolean }[]> {
  const d = limpiar(dominio);
  const lineas = await historialDd(ddConfigurado(), d).catch((e) => Promise.reject(errorDeProveedor(e)));
  return lineas.filter((l) => desde === null || l.cuando > desde).slice(-tope).map((l) => ({ cuando: l.cuando, texto: sinDatosReservados(l.texto, d).slice(0, 300), rechazaCodigo: CODIGO_RECHAZADO.test(l.texto) }));
}

/** Dónde se gestiona el dominio en el panel del registrador (para la administración). */
export function panelRegistradorUrl(dominio: string): string | null {
  const f = fila(limpiar(dominio));
  if (!f || f.estado !== 'hecho') return null;
  if (f.registrador === 'cloudflare') {
    const accountId = ajustes().cloudflareAccountId;
    // SIN CONFIRMAR: ruta del registro en el panel de Cloudflare; la de la zona sí existe.
    return accountId ? `https://dash.cloudflare.com/${encodeURIComponent(accountId)}/${encodeURIComponent(f.dominio)}` : null;
  }
  return 'https://www.dondominio.com/';
}

// ---------------------------------------------------------------------------
// Renovación (solo tras cobrar; la decisión es de `renovaciones.ts`)
// ---------------------------------------------------------------------------

/**
 * Apaga la renovación automática del dominio en su registrador, para que no se
 * renueve a cargo de Nubimio si el cliente no paga.
 */
export async function desactivarRenovacionAutomatica(dominio: string): Promise<void> {
  const f = fila(limpiar(dominio));
  if (!f || f.estado !== 'hecho') throw new RegistradorError('El dominio no consta como registrado.', 'no_disponible', false);
  try {
    if (f.registrador === 'cloudflare') await renovacionAutomaticaCf(cfConfigurado(), f.dominio, false);
    else {
      const dd = ddConfigurado();
      if (f.referencia) {
        const v = await vigenciaDd(dd, f.dominio);
        if (v.referencia !== f.referencia) throw new RegistradorError('La referencia del dominio no coincide.', 'red', true);
        if (v.modo === 'manual' || v.modo === 'letexpire') return;
      }
      await renovacionManualDd(dd, f.dominio);
    }
  } catch (e) {
    throw errorDeProveedor(e);
  }
}

/**
 * La zona del dominio propio de un cliente. null: ya había una que no es suya. `pedida` dice que esta alta ya
 * empezó a crearla y se cortó sin saber si llegó a existir; `anotar` lo guarda antes de crearla y lo quita si
 * Cloudflare la rechaza. `ajena` dice si esa zona ya es de otra alta u otro dominio.
 */
export async function abrirZonaCliente(
  dominio: string,
  i: { zonaId: string | null; pedida: boolean; anotar: (pedida: boolean) => void; ajena: (zonaId: string) => boolean },
): Promise<{ id: string; nameServers: string[] } | null> {
  const cf = cfConfigurado();
  try {
    const ya = await buscarZonaCf(cf, dominio);
    // Una activa la utiliza alguien: la que se cortó al crearla todavía no la conoce nadie.
    if (ya && (i.ajena(ya.id) || (ya.id !== i.zonaId && (!i.pedida || ya.activa)))) return null;
    i.anotar(true);
    return await asegurarZonaCf(cf, dominio, true);
  } catch (e) {
    const err = errorDeProveedor(e);
    // Con un corte de red puede haberse creado; con un rechazo, la que aparezca después es de otro.
    if (err.code !== 'red' && !i.zonaId) i.anotar(false);
    throw err;
  }
}

export const comprobarZonaCliente = (zonaId: string): Promise<void> => comprobarActivacionCf(cfConfigurado(), zonaId);
/** ¿Ha dado Cloudflare la zona por activa? Solo lo hace cuando ve sus servidores en el registro del dominio. */
export async function zonaClienteActiva(dominio: string, zonaId: string): Promise<boolean> {
  const z = await buscarZonaCf(cfConfigurado(), dominio);
  return z?.id === zonaId && z.activa === true;
}
export const eliminarZonaPendiente = (dominio: string, zonaId: string): Promise<void> => eliminarZonaPendienteCf(cfConfigurado(), dominio, zonaId);

/** Lectura exclusiva para detectar cambios externos de la renovación automática. */
export async function renovacionAutomaticaEnRegistrador(dominio: string): Promise<boolean> {
  const f = fila(limpiar(dominio));
  if (!f || f.estado !== 'hecho') throw new RegistradorError('El dominio no consta como registrado.', 'no_disponible', false);
  try {
    if (f.registrador === 'cloudflare') return await consultarRenovacionAutomaticaCf(cfConfigurado(), f.dominio);
    const v = await vigenciaDd(ddConfigurado(), f.dominio);
    if ((f.referencia && v.referencia !== f.referencia) || v.modo === null) throw new RegistradorError('El registrador no confirma la referencia o el modo del dominio.', 'red', true);
    return v.modo === 'autorenew';
  } catch(e) { throw errorDeProveedor(e); }
}

/** Lo mismo con uno que ha llegado a Dondominio y todavía no consta aquí: mientras se revisa, no se renueva a cargo de Nubimio. */
export async function renovacionManualDondominio(dominio: string): Promise<void> {
  try {
    await renovacionManualDd(ddConfigurado(), limpiar(dominio));
  } catch (e) {
    throw errorDeProveedor(e);
  }
}

/**
 * Renueva un dominio de Cloudflare ya cobrado: enciende su renovación automática
 * y Cloudflare lo renueva en los 30 días anteriores a la caducidad. Repetirla no
 * paga dos veces.
 */
export async function activarRenovacionAutomatica(dominio: string): Promise<void> {
  const f = fila(limpiar(dominio));
  if (!f || f.estado !== 'hecho' || f.registrador !== 'cloudflare') throw new RegistradorError('El dominio no consta como registrado en Cloudflare.', 'no_disponible', false);
  try {
    await renovacionAutomaticaCf(cfConfigurado(), f.dominio, true);
  } catch (e) {
    throw errorDeProveedor(e);
  }
}

/**
 * Comprueba que un dominio comprado en Dondominio apunta a los servidores de
 * nombres de su zona de Cloudflare y, si no, los pone. La compra ya los manda,
 * pero si Dondominio no los aplicara la web y el correo no funcionarían y nadie
 * se enteraría. Devuelve:
 * - `no_aplica`: no es de Dondominio (la zona de Cloudflare Registrar ya es suya).
 * - `bien`: ya coinciden.
 * - `corregidos`: no coincidían y se han puesto (hay que volver a comprobar).
 * Con los servidores de antes y de después, para la auditoría.
 */
export async function asegurarNameservers(dominio: string): Promise<{ estado: 'no_aplica' | 'bien' | 'corregidos'; antes: string[]; despues: string[] }> {
  const f = fila(limpiar(dominio));
  if (!f || f.estado !== 'hecho') throw new RegistradorError('El dominio no consta como registrado.', 'no_disponible', false);
  if (f.registrador !== 'dondominio') return { estado: 'no_aplica', antes: [], despues: [] };
  const dd = credDondominio();
  const cf = credCloudflare();
  if (!dd || !cf) throw new RegistradorError('Dondominio o Cloudflare no están configurados.', 'no_configurado', false);
  try {
    const zona = await buscarZonaCf(cf, f.dominio);
    if (!zona || zona.nameServers.length < 2) throw new RegistradorError(`No se encuentra la zona de ${f.dominio} en Cloudflare.`, 'proveedor', true);
    const esperados = zona.nameServers.map((n) => n.trim().toLowerCase().replace(/\.$/, '')).sort();
    const actuales = (await nameserversDd(dd, f.dominio)).sort();
    if (esperados.length === actuales.length && esperados.every((n, i) => n === actuales[i])) return { estado: 'bien', antes: actuales, despues: actuales };
    await ponerNameserversDd(dd, f.dominio, esperados);
    return { estado: 'corregidos', antes: actuales, despues: esperados };
  } catch (e) {
    if (e instanceof RegistradorError) throw e;
    throw errorDeProveedor(e);
  }
}

/** Una zona recién activada se deja un rato antes de publicar su DS: todos los servidores tienen que servirla ya firmada. */
export const ESPERA_FIRMA_MS = 60 * 60_000;

/**
 * - `activo` / `quitado`: ya está como se pide.
 * - `activando` / `quitando`: el cambio sigue su curso (el DS tarda uno o dos días).
 * - `dns_ajeno`: el DNS no está en la zona de Cloudflare, así que no se puede firmar.
 * - `ds_ajeno`: hay un DS que no es de esta zona. No se toca: lo revisa una persona.
 */
export type EstadoDnssec = 'activo' | 'activando' | 'quitando' | 'quitado' | 'dns_ajeno' | 'ds_ajeno';

const mismoDs = (a: RegistroDs, b: RegistroDs): boolean =>
  a.keytag === b.keytag && a.algorithm === b.algorithm && a.digesttype === b.digesttype && a.digest.toLowerCase() === b.digest.toLowerCase();

/**
 * Da el siguiente paso para que el dominio tenga DNSSEC o deje de tenerlo. Se
 * puede repetir. En Cloudflare basta con la zona: publica y retira el DS por su
 * cuenta. En Dondominio el DS se pone y se quita aquí, y el orden importa: al
 * activar, la firma va antes que el DS; al quitar, el DS antes que la firma. Al
 * revés, el dominio dejaría de resolver.
 */
export async function ajustarDnssec(dominio: string, activar: boolean, ahora = Date.now()): Promise<EstadoDnssec> {
  const f = fila(limpiar(dominio));
  if (!f || f.estado !== 'hecho') throw new RegistradorError('El dominio no consta como registrado.', 'no_disponible', false);
  const cf = cfConfigurado();
  const dd = f.registrador === 'dondominio' ? ddConfigurado() : null;
  try {
    const zona = await buscarZonaCf(cf, f.dominio);
    if (!zona) return activar ? 'dns_ajeno' : 'quitado';
    let firma = await dnssecCf(cf, zona.id);
    if (firma.estado === 'desconocido') throw new RegistradorError('Cloudflare no ha devuelto el estado de DNSSEC.', 'red', true);
    const publicados = dd ? await dnssecDd(dd, f.dominio) : [];
    const propio = publicados.find((d) => !!firma.ds && mismoDs(d, firma.ds));

    if (activar && dd) {
      const esperados = zona.nameServers.map((n) => n.trim().toLowerCase().replace(/\.$/, ''));
      const actuales = await nameserversDd(dd, f.dominio);
      const enCloudflare = actuales.length > 0 && actuales.every((n) => esperados.includes(n));
      if (!enCloudflare) {
        // Con otro DNS, nuestro DS dejaría el dominio sin resolver.
        if (propio) await retirarDsDd(dd, f.dominio, propio);
        return 'dns_ajeno';
      }
      if (publicados.some((d) => d !== propio)) return 'ds_ajeno';
    }

    if (activar) {
      if (firma.estado !== 'active' && firma.estado !== 'pending') {
        await cambiarDnssecCf(cf, zona.id, true);
        return 'activando';
      }
      if (dd && !propio) {
        if (!firma.ds || firma.cambiadoMs === null || ahora - firma.cambiadoMs < ESPERA_FIRMA_MS) return 'activando';
        await publicarDsDd(dd, f.dominio, firma.ds);
        return 'activando';
      }
      return firma.estado === 'active' ? 'activo' : 'activando';
    }

    if (dd && propio) await retirarDsDd(dd, f.dominio, propio);
    if (firma.estado === 'active' || firma.estado === 'pending') firma = await cambiarDnssecCf(cf, zona.id, false);
    return firma.estado === 'disabled' && !propio ? 'quitado' : 'quitando';
  } catch (e) {
    if (e instanceof RegistradorError) throw e;
    throw errorDeProveedor(e);
  }
}

/**
 * Caducidad que da hoy el registrador, o null si no la da. `no_en_cuenta` si el
 * dominio ya no está allí: se ha trasladado a otro proveedor.
 */
export async function caducidadEnRegistrador(dominio: string): Promise<number | null> {
  const f = fila(limpiar(dominio));
  if (!f || f.estado !== 'hecho') return null;
  try {
    if (f.registrador === 'cloudflare') return await caducidadCf(cfConfigurado(), f.dominio);
    const v = await vigenciaDd(ddConfigurado(), f.dominio);
    return v.estado === 'active' ? v.expiraMs : null;
  } catch (e) {
    if (e instanceof CfRegistrarError && e.status === 404) throw new RegistradorError(e.message, 'no_en_cuenta', false);
    if (!(e instanceof DdError && e.tipo === 'proveedor')) throw errorDeProveedor(e);
    // Dondominio no distingue «no es tuyo» de otro rechazo (igual que `estaEnCuentaDd`): si tampoco da el saldo, lo que falla es el acceso.
    try {
      await saldoDd(ddConfigurado());
    } catch (acceso) {
      throw errorDeProveedor(acceso);
    }
    throw new RegistradorError(e.message, 'no_en_cuenta', false);
  }
}

/** Si el titular de un dominio de Dondominio ha confirmado su correo, y cuál es. */
export async function verificacionTitular(dominio: string): Promise<{ estado: DdVerificacion | null; correo: string | null }> {
  try {
    return await verificacionTitularDd(ddConfigurado(), limpiar(dominio));
  } catch (e) {
    throw errorDeProveedor(e);
  }
}

export async function reenviarVerificacionTitular(dominio: string): Promise<void> {
  try {
    await reenviarVerificacionDd(ddConfigurado(), limpiar(dominio));
  } catch (e) {
    throw errorDeProveedor(e);
  }
}

/** Los servidores DNS que Cloudflare asignó al dominio; vacío si no tiene zona en la cuenta. */
export async function servidoresDeSuZona(dominio: string): Promise<string[]> {
  try {
    return (await buscarZonaCf(cfConfigurado(), limpiar(dominio)))?.nameServers ?? [];
  } catch (e) {
    throw errorDeProveedor(e);
  }
}

/** Caducidad real y si está en plazo de renovación, justo antes de renovar en Dondominio. */
export async function vigenciaEnRegistrador(dominio: string): Promise<Awaited<ReturnType<typeof vigenciaDd>>> {
  const dd = credDondominio();
  if (!dd) throw new RegistradorError('Dondominio no está configurado.', 'no_configurado', false);
  try {
    return await vigenciaDd(dd, limpiar(dominio));
  } catch (e) {
    throw errorDeProveedor(e);
  }
}

/**
 * Renueva un año un dominio de Dondominio cuya caducidad vigente es
 * `expiraMs`. No decide nada: quien llama ya ha comprobado el cobro y ha
 * reservado el periodo. Un fallo de red lanza `red` (no se sabe si se ha
 * renovado: hay que preguntar antes de repetir).
 */
export async function renovarEnRegistrador(dominio: string, expiraMs: number): Promise<{ expiraMs: number | null }> {
  const f = fila(limpiar(dominio));
  if (!f || f.estado !== 'hecho') throw new RegistradorError('El dominio no consta como registrado.', 'no_disponible', false);
  if (f.registrador !== 'dondominio') throw new RegistradorError('Este registrador no permite renovar por la API.', 'proveedor', false);
  const dd = credDondominio();
  if (!dd) throw new RegistradorError('Dondominio no está configurado.', 'no_configurado', false);
  try {
    return await renovarDd(dd, f.dominio, expiraMs);
  } catch (e) {
    throw errorDeProveedor(e);
  }
}

// ---------------------------------------------------------------------------
// Saldo de Dondominio (alerta en Skyway y en sus canales y, si está activo, WhatsApp)
// ---------------------------------------------------------------------------

const AJUSTE_SALDO = 'registrador.saldo';
const AVISO_SALDO = 'dondominio:saldo_bajo';
const AVISO_SIN_SALDO = 'dondominio:saldo_ilegible';
const SALDO_CADA_MS = 6 * 60 * 60_000;
/** Tras un fallo se insiste antes: una autorización de IP recién dada se nota en una hora. */
const SALDO_TRAS_FALLO_MS = 60 * 60_000;

interface LecturaSaldo {
  /** Sin él, no se ha podido leer nunca. */
  cents?: number;
  leidoAt?: number;
  /** Cuándo se intentó, saliera o no. */
  intentoAt: number;
  /** El motivo del último fallo, tal como lo da Dondominio (nunca lleva la clave). */
  error?: string;
}

const lecturaSaldo = (): LecturaSaldo => safeParse<LecturaSaldo>(getSetting(AJUSTE_SALDO), { intentoAt: 0 });

function ultimoSaldo(): { cents: number; leidoAt: number } | null {
  const { cents, leidoAt } = lecturaSaldo();
  return credDondominio() && typeof cents === 'number' && typeof leidoAt === 'number' ? { cents, leidoAt } : null;
}

/** Consulta el saldo cada 6 h, también con WhatsApp apagado. Nunca lanza. */
export async function saldoDondominioTick(ahora = Date.now()): Promise<void> {
  const { intentoAt, error } = lecturaSaldo();
  if (!credDondominio() || ahora - intentoAt < (error ? SALDO_TRAS_FALLO_MS : SALDO_CADA_MS)) return;
  await saldoDondominio();
}

function euros(cents: number): string {
  return `${new Intl.NumberFormat('es-ES', { minimumFractionDigits: 2, maximumFractionDigits: 2 }).format(cents / 100)} €`;
}

/** Pregunta a Dondominio sin guardar nada ni avisar: lanza el motivo si no contesta bien (la IP sin autorizar, la clave…). */
export async function probarDondominio(): Promise<void> {
  const dd = credDondominio();
  if (!dd) return;
  try {
    await saldoDd(dd);
  } catch (e) {
    throw new Error((e instanceof Error ? e.message : 'Dondominio no ha respondido.').split(dd.clave).join('***'));
  }
}

/**
 * Consulta el saldo de Dondominio y avisa a la administración si está por
 * debajo del umbral de «WhatsApp» (una vez, hasta que vuelva a
 * subir). También avisa si Dondominio rechaza la consulta o si lleva un día sin
 * poder leerse. Devuelve el saldo en céntimos, o null si no hay Dondominio o no
 * responde. Nunca lanza.
 */
export async function saldoDondominio(opts: { antesDeComprarCents?: number } = {}): Promise<number | null> {
  const dd = credDondominio();
  if (!dd) return null;
  const ahora = Date.now();
  let saldo: number | null = null;
  let motivo = 'Dondominio ha respondido sin el saldo.';
  // Un rechazo (clave, IP sin autorizar) no se arregla esperando: se avisa ya.
  let rechazado = true;
  try {
    const r = await saldoDd(dd);
    if (r.moneda && r.moneda !== 'EUR') motivo = `Dondominio da el saldo en otra moneda (${r.moneda.slice(0, 10)}).`;
    else saldo = r.saldoCents;
  } catch (e) {
    motivo = (e instanceof Error ? e.message : 'Error desconocido.').split(dd.clave).join('***');
    rechazado = e instanceof DdError && e.tipo !== 'red';
  }
  if (saldo === null) {
    const antes = lecturaSaldo();
    // La primera vez, el día empieza a contar ahora.
    setSetting(AJUSTE_SALDO, JSON.stringify({ ...antes, leidoAt: antes.leidoAt ?? ahora, intentoAt: ahora, error: motivo } satisfies LecturaSaldo));
    if (rechazado || (antes.leidoAt && ahora - antes.leidoAt >= 24 * 60 * 60_000)) {
      fireAlert({
        severity: 'warning',
        type: 'dondominio_saldo',
        title: 'No se puede consultar el saldo de Dondominio',
        message: `${motivo} Comprueba en el panel de Dondominio que la API está activa y que admite la IP de este servidor. Sin esa conexión no se pueden comprar ni renovar dominios .es.`,
        dedupeKey: AVISO_SIN_SALDO,
      });
    }
    return null;
  }
  setSetting(AJUSTE_SALDO, JSON.stringify({ cents: saldo, leidoAt: ahora, intentoAt: ahora } satisfies LecturaSaldo));
  resolveAlertsByDedupe(AVISO_SIN_SALDO);
  const umbral = leerAjustesWhatsapp().dondominioUmbralCents;
  if (saldo < umbral) {
    fireAlert({
      severity: 'warning',
      type: 'dondominio_saldo',
      title: 'Saldo bajo en Dondominio',
      message: `El saldo es de ${euros(saldo)}, por debajo del aviso de ${euros(umbral)}. Recarga el saldo en el panel de Dondominio: sin él no se pueden comprar ni renovar dominios .es.`,
      dedupeKey: AVISO_SALDO,
    });
    avisarAdminWhatsapp({
      clave: AVISO_SALDO,
      urgente: opts.antesDeComprarCents !== undefined,
      texto: `⚠️ *Saldo bajo en Dondominio*\n\n*Saldo:* ${euros(saldo)}\n*Aviso fijado en:* ${euros(umbral)}\n\nRecárgalo para que las compras de dominios no se detengan.`,
    });
  } else {
    resolveAlertsByDedupe(AVISO_SALDO);
    olvidarAviso(AVISO_SALDO);
  }
  return saldo;
}
