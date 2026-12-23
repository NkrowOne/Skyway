/**
 * Reseñas de Google en las webs (docs/RESENAS-GOOGLE.md). El recuadro es el de
 * Google y lo pinta el navegador de quien visita la web; aquí solo está qué
 * ficha es la de cada negocio, la clave de cada web y el recuento que impide
 * pasar de los usos gratuitos.
 */
import { fireAlert } from './alerts';
import { getProject, listProjects, listServicesForProjects, negocioAll, negocioGet, negocioRun } from './db';
import { urlDeErrores } from './paginaerrortraefik';
import type { ConfigTraefikMezclada } from './redirecciones';
import { cifrarSecreto, descifrarSecreto } from './registrador';
import { tlsEnabled } from './tls';
import type { ProjectRow, ServiceRow } from './types';
import { HOST_RE } from './visitasdatos';

/**
 * Usos al día entre todas las webs. Google regala 10.000 al mes para toda la
 * cuenta: con 200 no se pasa de 6.200. Finanzas no admite más de 300.
 */
export const TOPE_DIARIO = 200;
const DIAS_RECUENTO = 62;
export const RUTA_RESENAS = '/.nubimio/resenas';

/** La web muestra las reseñas ahora: las admite, tiene su clave y el negocio ha elegido su ficha. */
export const muestraResenas = (s: ServiceRow): boolean => admiteResenas(s) && fichaDe(s.id) !== undefined && claveDe(s.id) !== null;

/** Una clave de Google Maps. Solo se comprueba la forma: probarla gastaría un uso. */
export const CLAVE_MAPS_RE = /^AIza[A-Za-z0-9_-]{35}$/;

/**
 * Una clave por web, limitada en Google a su dominio (Finanzas y Legal): si una
 * se copia, se anula sin tocar las demás, y no viaja con la web de quien se va.
 * `null` si no hay o no se puede descifrar.
 */
export function claveDe(serviceId: string): string | null {
  const fila = negocioGet<{ clave_enc: string }>('SELECT clave_enc FROM resenas_google_claves WHERE service_id = ?', serviceId);
  return fila ? descifrarSecreto(fila.clave_enc) : null;
}

export function guardarClave(serviceId: string, clave: string): void {
  negocioRun(
    'INSERT INTO resenas_google_claves (service_id, clave_enc) VALUES (?, ?) ON CONFLICT(service_id) DO UPDATE SET clave_enc = excluded.clave_enc',
    serviceId, cifrarSecreto(clave),
  );
}

export const quitarClave = (serviceId: string): boolean => negocioRun('DELETE FROM resenas_google_claves WHERE service_id = ?', serviceId) > 0;

// ---------- qué webs ----------

const hostsDe = (s: ServiceRow): string[] =>
  [...new Set(((s.config as { domains?: string[] }).domains ?? []).map((d) => d.trim().toLowerCase()))].filter((d) => HOST_RE.test(d)).sort();

/** Lo activa un administrador en cada web: en salud, abogacía y otros sectores no se ponen reseñas. */
export function admiteResenas(s: Pick<ServiceRow, 'type' | 'config'>): boolean {
  return s.type !== 'database' && (s.config as { resenasGoogle?: boolean }).resenasGoogle === true;
}

export function websConResenas(projects: readonly ProjectRow[] = listProjects()): ServiceRow[] {
  return [...listServicesForProjects(projects.map((p) => p.id)).values()].flat().filter((s) => admiteResenas(s) && hostsDe(s).length > 0);
}

// ---------- la ficha de cada negocio ----------

export interface Ficha {
  place_id: string;
  elegida_at: number;
}

export const fichaDe = (serviceId: string): Ficha | undefined =>
  negocioGet<Ficha>('SELECT place_id, elegida_at FROM resenas_google WHERE service_id = ?', serviceId);

export function guardarFicha(serviceId: string, placeId: string, ahora = Date.now()): void {
  negocioRun(
    `INSERT INTO resenas_google (service_id, place_id, elegida_at) VALUES (?, ?, ?)
     ON CONFLICT(service_id) DO UPDATE SET place_id = excluded.place_id, elegida_at = excluded.elegida_at`,
    serviceId, placeId, ahora,
  );
}

/** La petición del cliente: su prueba no se edita ni se borra con la ficha. */
export function anotarPeticion(p: { workspaceId: string; serviceId: string; userId: string; textos: string }, ahora = Date.now()): void {
  negocioRun(
    'INSERT INTO resenas_google_peticiones (workspace_id, service_id, user_id, textos_version, at) VALUES (?, ?, ?, ?, ?)',
    p.workspaceId, p.serviceId, p.userId, p.textos, ahora,
  );
}

export const quitarFicha = (serviceId: string): boolean => negocioRun('DELETE FROM resenas_google WHERE service_id = ?', serviceId) > 0;

/** La ficha en Google Maps, para que el negocio compruebe que es la suya. */
export const enlaceDeFicha = (placeId: string): string =>
  `https://www.google.com/maps/search/?api=1&query=Google&query_place_id=${encodeURIComponent(placeId)}`;

export const webDeLaCuenta = (serviceId: string, workspaceId: string): ServiceRow | undefined =>
  websConResenas().find((s) => s.id === serviceId && getProject(s.project_id)?.workspace_id === workspaceId);

// ---------- recuento ----------

const diaDe = (ahora: number): string => new Date(ahora).toISOString().slice(0, 10);

export const usosDeHoy = (ahora = Date.now()): number =>
  negocioGet<{ usos: number }>('SELECT usos FROM resenas_google_usos WHERE dia = ?', diaDe(ahora))?.usos ?? 0;

/** Apunta un uso si queda sitio hoy. En una sola orden: dos a la vez no pasan del tope. */
function gastarUso(ahora: number): boolean {
  const dia = diaDe(ahora);
  const cabe =
    negocioRun(
      `INSERT INTO resenas_google_usos (dia, usos) VALUES (?, 1)
       ON CONFLICT(dia) DO UPDATE SET usos = usos + 1 WHERE usos < ?`,
      dia, TOPE_DIARIO,
    ) > 0;
  if (cabe) {
    const usos = usosDeHoy(ahora);
    if (usos === 1) negocioRun('DELETE FROM resenas_google_usos WHERE dia < ?', diaDe(ahora - DIAS_RECUENTO * 86_400_000));
    if (usos === TOPE_DIARIO) {
      fireAlert({
        severity: 'info',
        type: 'resenas',
        title: 'Las reseñas de Google han alcanzado el límite de hoy',
        message: `Se han mostrado ${TOPE_DIARIO} veces entre todas las webs. Hasta mañana, las webs muestran un enlace a Google.`,
        explanation: 'El límite evita los usos de pago. No es necesario hacer nada.',
        dedupeKey: `system:resenas-google:${dia}`,
      });
    }
  }
  return cabe;
}

/**
 * Lo que necesita la web para mostrar el recuadro. `null`: no hay nada que
 * mostrar. Con el límite del día alcanzado va solo el enlace a la ficha.
 */
export function resenasParaLaWeb(host: string, ahora = Date.now()): { placeId?: string; key?: string; url: string } | null {
  const h = host.toLowerCase().replace(/:\d+$/, '');
  const web = websConResenas().find((s) => hostsDe(s).includes(h));
  const ficha = web && fichaDe(web.id);
  const key = ficha ? claveDe(web.id) : null;
  if (!ficha || !key) return null;
  const url = enlaceDeFicha(ficha.place_id);
  return gastarUso(ahora) ? { placeId: ficha.place_id, key, url } : { url };
}

// ---------- Traefik ----------

/** Como la de la analítica: también durante un despliegue. */
const PRIORIDAD = 1_100_000;
const NOMBRE = 'skyway-resenas';

/** Una ruta exacta de cada web con la ficha elegida, hacia Skyway. */
export function configuracionDeResenas(): ConfigTraefikMezclada {
  if (!tlsEnabled()) return {};
  const elegidas = new Set(negocioAll<{ service_id: string }>('SELECT service_id FROM resenas_google').map((f) => f.service_id));
  const webs = websConResenas().filter((s) => elegidas.has(s.id) && claveDe(s.id) !== null);
  if (webs.length === 0) return {};
  const routers: Record<string, unknown> = {};
  for (const w of webs.sort((a, b) => a.id.localeCompare(b.id))) {
    routers[`${NOMBRE}-${w.id.replace(/[^A-Za-z0-9]/g, '')}`] = {
      rule: `(${hostsDe(w).map((h) => `Host(\`${h}\`)`).join(' || ')}) && Method(\`GET\`) && Path(\`${RUTA_RESENAS}\`)`,
      entryPoints: ['websecure'],
      priority: PRIORIDAD,
      service: NOMBRE,
      middlewares: [`${NOMBRE}-ritmo`, `${NOMBRE}-limpia`],
      tls: { certResolver: 'le' },
    };
  }
  return {
    http: {
      routers,
      services: { [NOMBRE]: { loadBalancer: { servers: [{ url: urlDeErrores() }] } } },
      middlewares: {
        [`${NOMBRE}-ritmo`]: { rateLimit: { average: 5, burst: 20 } },
        // Las cookies y las credenciales de la web del cliente no son para Skyway.
        [`${NOMBRE}-limpia`]: { headers: { customRequestHeaders: { Cookie: '', Authorization: '' } } },
      },
    },
  };
}
