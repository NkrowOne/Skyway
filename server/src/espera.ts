/**
 * Servidor en espera: la marca y lo que se puede hacer mientras está puesta.
 *
 * Con dos copias de Skyway en marcha a la vez, las dos emitirían la misma
 * factura, renovarían el mismo dominio y escribirían al mismo cliente. Pasa al
 * restaurar una copia en otro servidor, y cuando el servidor anterior vuelve
 * después de una avería. Un servidor en espera enseña el panel y sigue sirviendo
 * las webs, pero no trabaja: ni cobra, ni factura, ni renueva, ni envía correos
 * o avisos, hasta que una persona lo activa (`esperavigia.ts`).
 *
 * La marca es un fichero de la carpeta de datos y no un ajuste de la base:
 * - quien restaura la deja antes de arrancar Skyway, sin abrir la base;
 * - viaja en la copia: la de un servidor ya cerrado nace en espera;
 * - se lee en cada uso, así que ponerla o quitarla desde la terminal
 *   (`tools/espera.ts`) vale al momento, sin reiniciar.
 * Un fichero que no se entiende cuenta como marca: ante la duda, no se trabaja.
 *
 * Este módulo no importa la base de datos: lo usan `notify.ts` y `correo.ts`.
 */
import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { z } from 'zod';
import { config } from './config';

/** Identificador de este arranque. Solo está en memoria: la copia de una carpeta de datos no lo repite. */
export const INSTANCIA = crypto.randomBytes(8).toString('hex');

export const MOTIVOS_ESPERA = ['restauracion', 'mudanza', 'otro_servidor'] as const;
export type MotivoEspera = (typeof MOTIVOS_ESPERA)[number];

export interface Espera {
  motivo: MotivoEspera;
  /** Desde cuándo está en espera (ms). */
  desde: number;
  /** Ejecución de la copia externa de la que viene, si es una restauración. */
  copia: string | null;
}

/** Identificador de una copia externa: `20261222-235046`. Es también lo que admite la herramienta. */
export const COPIA_RE = /^[A-Za-z0-9._-]{1,64}$/;

const marcaSchema = z.object({
  formato: z.literal(1),
  motivo: z.enum(MOTIVOS_ESPERA),
  desde: z.number().int().positive(),
  copia: z.string().regex(COPIA_RE).nullable().default(null),
});

export function rutaMarcaEspera(): string {
  return path.join(config.dataDir, 'en-espera.json');
}

/** La marca vigente, o null si este servidor trabaja con normalidad. */
export function enEspera(): Espera | null {
  let texto: string;
  try {
    texto = fs.readFileSync(rutaMarcaEspera(), 'utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null;
    return { motivo: 'restauracion', desde: 0, copia: null };
  }
  try {
    const { motivo, desde, copia } = marcaSchema.parse(JSON.parse(texto));
    return { motivo, desde, copia };
  } catch {
    return { motivo: 'restauracion', desde: 0, copia: null };
  }
}

/**
 * Pone este servidor en espera. Repetirla conserva la fecha de la primera vez:
 * dice desde cuándo no se trabaja, y no cuándo se comprobó por última vez.
 */
export function ponerEnEspera(motivo: MotivoEspera, copia: string | null = null): Espera {
  const previa = enEspera();
  const espera: Espera = { motivo, desde: previa?.desde || Date.now(), copia: copia ?? previa?.copia ?? null };
  const destino = rutaMarcaEspera();
  // En dos pasos: un corte a mitad no deja media marca.
  const temporal = `${destino}.${process.pid}.tmp`;
  fs.writeFileSync(temporal, `${JSON.stringify({ formato: 1, ...espera })}\n`, { mode: 0o600 });
  fs.renameSync(temporal, destino);
  return espera;
}

export function quitarEspera(): void {
  fs.rmSync(rutaMarcaEspera(), { force: true });
}

// ---------- lo que se admite en espera ----------

/** `PROPFIND` es la lectura de WebDAV. */
const SOLO_LEEN = new Set(['GET', 'HEAD', 'OPTIONS', 'PROPFIND']);

/** Entrar, salir y recuperar el acceso: sin sesión nadie podría activar el servidor. */
const PARA_CUALQUIERA = ['/api/auth/', '/api/espera/'];

/**
 * Lo que un administrador necesita para comprobar una restauración y dejarla
 * lista: servicios, despliegues, ajustes del servidor, copias y conexiones.
 * Es lo que usa también `scripts/copias/copias.sh` al volver a crear los
 * servicios. Todo lo demás se rechaza, y una ruta nueva también: cobros,
 * facturas, presupuestos, altas, clientes, correos, el Área de clientes, las
 * claves de otros programas, la IA y los avisos de Stripe y GitHub.
 */
const PARA_ADMINISTRADORES = [
  '/api/services/',
  '/api/deployments/',
  '/api/projects',
  '/api/connectors/',
  '/api/conexiones/',
  '/api/system/',
  '/api/settings',
  '/api/servers',
  '/api/alerts/',
  '/api/tokens',
  '/api/security/',
  '/api/cloudflare/config',
  '/api/mailway/',
  '/api/cuenta/',
  '/api/domains/check',
  '/api/help/',
];

const empieza = (ruta: string, prefijos: readonly string[]) =>
  prefijos.some((p) => (p.endsWith('/') ? ruta.startsWith(p) : ruta === p || ruta.startsWith(`${p}/`)));

/**
 * ¿Se atiende esta petición con el servidor en espera? Se compara el patrón de
 * la ruta que resolvió Fastify, nunca la dirección que envía el cliente.
 */
export function admitidaEnEspera(metodo: string, patron: string, esAdministrador: () => boolean): boolean {
  if (SOLO_LEEN.has(metodo)) return true;
  if (empieza(patron, PARA_CUALQUIERA)) return true;
  return empieza(patron, PARA_ADMINISTRADORES) && esAdministrador();
}

/** Lo que se contesta a lo que no se admite. Stripe y otros programas repiten un 503 más tarde. */
export const RECHAZO_EN_ESPERA = {
  error:
    'Este servidor está en espera y no guarda cambios. Si hay un cambio de servidor en curso, vuelve a intentarlo en unos minutos.',
  code: 'en_espera',
} as const;
export const REINTENTAR_EN_S = 300;
