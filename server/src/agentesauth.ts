/**
 * Clave de los agentes (`ska_`): la credencial de las sesiones de IA que operan
 * la plataforma. Sustituye al token `sky_` de un administrador, que abre las
 * bases, los ficheros, la consola y los datos de todos los clientes. El modelo
 * común está en `clavecerrada.ts`; lo propio de esta (docs/AGENTES.md):
 *
 * - No es una persona ni tiene rol: `currentUser` devuelve null, así que ningún
 *   `role === 'admin'` del código le abre nada.
 * - Solo abre `RUTAS_AGENTES`, que viven en `routes/agentes.ts` y, las del correo
 *   propio, en `routes/correoagentes.ts`, y las listas de la captación y de los
 *   encargos web. Las rutas del panel no saben que existe.
 * - Cada ruta es de una sola clase (`ClaseRuta`), y la clase dice qué puede
 *   contestar. `test/aislamiento-rutas.test.ts` lo comprueba con datos marcados.
 * - Lleva el único proyecto cuyas webs puede publicar y el dominio del que
 *   cuelgan. En los demás proyectos solo despliega, vuelve atrás y reinicia.
 * - Crearla y revocarla exige la sesión del navegador de un administrador.
 *
 * Este módulo no importa `auth.ts` (que lo usa en `currentUser`).
 */
import { RUTAS_CAPTACION } from './captacionauth';
import { claveCerrada, ClaveGuardada, nuevoSecreto } from './clavecerrada';
import { negocioAll, negocioGet, negocioRun } from './db';
import { RUTAS_ENCARGOS } from './encargoswebauth';
import { id as newId } from './util';

const PREFIJO = 'ska_';

/** Ciberseguridad: 90 días como mucho, sin excepciones. */
export const AGENTES_DIAS = 90;

/**
 * - `nadie`: no contesta datos de ninguna persona ni de ningún cliente.
 * - `propias`: solo las webs subidas del proyecto que lleva la clave y, para ver qué
 *   falla, las aplicaciones de la empresa (`esProyectoPropio`). Lo de un cliente, 404.
 * - `clientes`: puede hablar de un cliente, con los campos de `agentesvistas.ts`
 *   (códigos, estados, fechas e importes) y nada más.
 * - `correo`: los buzones de la empresa, con las reglas de `correoagentes.ts`.
 * - `captacion` y `encargos`: las de otra clave de agentes (`skc_` y `ske_`), con
 *   lo mismo que ve esa clave.
 */
export type ClaseRuta = 'nadie' | 'propias' | 'clientes' | 'correo' | 'captacion' | 'encargos';

/**
 * Lo único que abre una clave `ska_`. Fuera, siempre: consola de bases, `exec`,
 * ficheros, variables, descargas, documentos, mensajes, buzones de clientes, visitas una a
 * una, usuarios, tokens y destinos del dinero. Una línea nueva la revisa
 * Ciberseguridad antes de fusionarse.
 */
export const RUTAS_AGENTES = {
  'GET /api/health': 'nadie',
  'GET /api/agentes': 'nadie',
  'GET /api/agentes/estado': 'nadie',
  'GET /api/agentes/metricas': 'nadie',
  'GET /api/agentes/copias': 'nadie',
  'POST /api/agentes/copias': 'nadie',
  'POST /api/agentes/correos': 'nadie',
  'GET /api/agentes/correos/:id': 'nadie',
  'GET /api/agentes/configuracion': 'nadie',
  'GET /api/agentes/conexiones': 'nadie',
  'GET /api/agentes/visitas': 'nadie',
  'GET /api/agentes/captacion': 'nadie',
  'GET /api/agentes/planes': 'nadie',
  'GET /api/agentes/catalogo': 'nadie',
  'POST /api/agentes/catalogo': 'nadie',
  'PATCH /api/agentes/catalogo/:id': 'nadie',
  'GET /api/agentes/ordenes': 'nadie',
  'POST /api/agentes/ordenes': 'nadie',
  'PUT /api/agentes/redes/:lote/:archivo': 'nadie',
  'GET /api/agentes/redes/:lote': 'nadie',

  'GET /api/agentes/webs': 'propias',
  'POST /api/agentes/webs': 'propias',
  'GET /api/agentes/webs/:id': 'propias',
  'PUT /api/agentes/webs/:id/archivos': 'propias',
  'POST /api/agentes/webs/:id/archivos/eliminar': 'propias',
  'POST /api/agentes/webs/:id/publicar': 'propias',
  'POST /api/agentes/webs/:id/arrancar': 'propias',
  'POST /api/agentes/webs/:id/detener': 'propias',
  'DELETE /api/agentes/webs/:id': 'propias',
  'GET /api/agentes/servicios/:id/errores': 'propias',

  'GET /api/agentes/servicios': 'clientes',
  'GET /api/agentes/servicios/:id': 'clientes',
  'GET /api/agentes/servicios/:id/despliegues': 'clientes',
  'POST /api/agentes/servicios/:id/desplegar': 'clientes',
  'POST /api/agentes/servicios/:id/reiniciar': 'clientes',
  'GET /api/agentes/despliegues/:id': 'clientes',
  'GET /api/agentes/despliegues/:id/registro': 'clientes',
  'POST /api/agentes/despliegues/:id/volver': 'clientes',
  'GET /api/agentes/alertas': 'clientes',
  'GET /api/agentes/pendientes': 'clientes',
  'GET /api/agentes/envios': 'clientes',
  'GET /api/agentes/cuentas': 'clientes',
  'GET /api/agentes/cuentas/:id/minutos': 'clientes',
  'POST /api/agentes/cuentas/:id/minutos': 'clientes',
  'GET /api/agentes/presupuestos': 'clientes',
  'GET /api/agentes/facturas': 'clientes',
  'GET /api/agentes/solicitudes': 'clientes',
  'GET /api/agentes/altas': 'clientes',
  'GET /api/agentes/trabajos': 'clientes',
  'GET /api/agentes/actividad': 'clientes',
  'GET /api/agentes/encargos': 'clientes',
  'POST /api/agentes/encargos': 'clientes',

  'GET /api/agentes/correo': 'correo',
  'GET /api/agentes/correo/:id': 'correo',
  'POST /api/agentes/correo/:id/clasificar': 'correo',
  'POST /api/agentes/correo/:id/atendido': 'correo',
  'GET /api/agentes/solicitudes/:id/cambio': 'correo',
  'GET /api/agentes/solicitudes/:id/imagenes/:numero': 'correo',
} as const satisfies Record<string, ClaseRuta>;

const conClase = (rutas: ReadonlySet<string>, clase: ClaseRuta) => Object.fromEntries([...rutas].map((r) => [r, clase]));

/**
 * Todo lo que abre la clave, con su clase. En una sesión de agentes la credencial
 * la pone la red, y solo hay una por dirección: sin la captación y los encargos
 * aquí, esas herramientas tendrían que volver al token de administrador.
 * `test/aislamiento-rutas.test.ts` compara lo que ve en ellas con lo que ve la
 * clave de cada una.
 */
export const TODAS_LAS_RUTAS: Readonly<Record<string, ClaseRuta>> = {
  ...RUTAS_AGENTES,
  ...conClase(RUTAS_CAPTACION, 'captacion'),
  ...conClase(RUTAS_ENCARGOS, 'encargos'),
};

export const PERFILES_AGENTES = ['operacion', 'consulta'] as const;
export type PerfilAgente = (typeof PERFILES_AGENTES)[number];

// Este resumen agregado pertenece a la integración de consulta. No amplía
// las rutas de las claves de operación, ni abre el inventario de administración.
const RUTAS_SOLO_CONSULTA = {
  'GET /api/ai/gateway/lifecycle/summary': 'nadie',
  'GET /api/cloudflare/diagnostic/summary': 'nadie',
} as const satisfies Record<string, ClaseRuta>;
const mapaConsulta = { ...RUTAS_AGENTES, ...RUTAS_SOLO_CONSULTA };

/** Lista POSITIVA de GET para integraciones que solo observan. Una nueva ruta de
 * operación no se abre automáticamente, aunque sea GET. No hay correos, logs,
 * ficheros, imágenes, URLs de clientes ni listas de captación/encargos con texto.
 */
export const RUTAS_CONSULTA = [
  'GET /api/health',
  'GET /api/agentes',
  'GET /api/agentes/estado',
  'GET /api/agentes/metricas',
  'GET /api/agentes/copias',
  'GET /api/agentes/configuracion',
  'GET /api/agentes/conexiones',
  'GET /api/agentes/captacion',
  'GET /api/agentes/planes',
  'GET /api/agentes/catalogo',
  'GET /api/agentes/servicios',
  'GET /api/agentes/servicios/:id',
  'GET /api/agentes/servicios/:id/despliegues',
  'GET /api/agentes/despliegues/:id',
  'GET /api/agentes/alertas',
  'GET /api/agentes/pendientes',
  'GET /api/agentes/envios',
  'GET /api/agentes/cuentas',
  'GET /api/agentes/cuentas/:id/minutos',
  'GET /api/agentes/presupuestos',
  'GET /api/agentes/facturas',
  'GET /api/agentes/solicitudes',
  'GET /api/agentes/altas',
  'GET /api/agentes/trabajos',
  'GET /api/agentes/actividad',
  'GET /api/agentes/encargos',
  'GET /api/ai/gateway/lifecycle/summary',
  'GET /api/cloudflare/diagnostic/summary',
] as const satisfies readonly Extract<keyof typeof mapaConsulta, `GET ${string}`>[];
const rutasConsulta: Readonly<Record<string, ClaseRuta>> = Object.fromEntries(RUTAS_CONSULTA.map((r) => [r, mapaConsulta[r]]));

/** Lista efectiva: los valores desconocidos no abren ninguna ruta. */
export function rutasDeAgente(perfil: PerfilAgente): Readonly<Record<string, ClaseRuta>> {
  if (perfil === 'consulta') return rutasConsulta;
  if (perfil === 'operacion') return TODAS_LAS_RUTAS;
  return {};
}

/**
 * Las órdenes del servidor que puede pedir la clave, aparte de `ORDENES`
 * (`ordenes.ts`): una orden nueva del panel no se abre sola a los agentes.
 */
const ORDENES_AGENTES: Record<string, readonly string[]> = {
  actualizar: ['skyway', 'mailway'],
  reiniciar: ['skyway', 'traefik', 'mailway'],
  activar: ['parches'],
};

export function ordenDeAgentes(cuerpo: unknown): boolean {
  const { accion, pieza } = (cuerpo ?? {}) as { accion?: unknown; pieza?: unknown };
  return typeof accion === 'string' && typeof pieza === 'string' && Object.hasOwn(ORDENES_AGENTES, accion) && ORDENES_AGENTES[accion].includes(pieza);
}

export interface AgentesKeyRow extends ClaveGuardada {
  key_hash: string;
  prefix: string;
  perfil: PerfilAgente;
  /** Proyecto cuyas webs publica; null = ninguno (o se eliminó). */
  project_id: string | null;
  /** Las webs que crea son `<nombre>.<dominio>`. */
  dominio: string | null;
  created_by: string | null;
  created_at: number;
}

declare module 'fastify' {
  interface FastifyRequest {
    /** La clave de los agentes comprobada en `app.ts`; sin definir si la petición no trae una. */
    agente?: AgentesKeyRow;
  }
}

export const claveAgentes = claveCerrada<AgentesKeyRow>({
  prefijo: PREFIJO,
  codigo: 'agentes',
  nombre: 'de los agentes',
  rutas: new Set([...Object.keys(TODAS_LAS_RUTAS), ...Object.keys(RUTAS_SOLO_CONSULTA)]),
  permite: (key, ruta) => Object.hasOwn(rutasDeAgente(key.perfil), ruta),
  // Publicar una web sube sus archivos uno a uno: unos cien en ráfaga.
  porMinuto: 1200,
  buscar: (hash, ahora) =>
    negocioGet<AgentesKeyRow>('SELECT * FROM agentes_keys WHERE key_hash = ? AND revoked_at IS NULL AND expires_at > ?', hash, ahora),
  tocar: (id, ahora) => {
    negocioRun('UPDATE agentes_keys SET last_used_at = ? WHERE id = ?', ahora, id);
  },
});

export function crearClaveAgentes(input: { name: string; projectId: string | null; dominio: string | null; createdBy: string | null; perfil?: PerfilAgente }): {
  key: AgentesKeyRow;
  secret: string;
} {
  const t = Date.now();
  const s = nuevoSecreto(PREFIJO, AGENTES_DIAS, t);
  const id = newId('akey');
  const perfil = input.perfil ?? 'operacion';
  negocioRun(
    'INSERT INTO agentes_keys (id, name, key_hash, prefix, project_id, dominio, perfil, created_by, created_at, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
    id,
    input.name,
    s.hash,
    s.prefijoVisible,
    perfil === 'consulta' ? null : input.projectId,
    perfil === 'consulta' ? null : input.dominio,
    perfil,
    input.createdBy,
    t,
    s.caduca,
  );
  return { key: getClaveAgentes(id)!, secret: s.secreto };
}

export function getClaveAgentes(id: string): AgentesKeyRow | undefined {
  return negocioGet<AgentesKeyRow>('SELECT * FROM agentes_keys WHERE id = ?', id);
}

export function listarClavesAgentes(): AgentesKeyRow[] {
  return negocioAll<AgentesKeyRow>('SELECT * FROM agentes_keys ORDER BY created_at DESC LIMIT 100');
}

export function revocarClaveAgentes(id: string): void {
  negocioRun('UPDATE agentes_keys SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL', Date.now(), id);
}
