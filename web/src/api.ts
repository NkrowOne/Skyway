import { Project } from './types';

export class ApiError extends Error {
  status: number;
  /** Código estable del error, si el servidor lo envía (p. ej. `image_purged`). */
  code?: string;
  /** Segundos que pide esperar el servidor (`Retry-After` de un 429). */
  retryAfter?: number;
  /** Errores por campo de una validación (`400 validation`), si el servidor los envía. */
  errors?: Record<string, string>;
  /** El cuerpo entero, para los errores que llevan algo que enseñar además del mensaje. */
  cuerpo?: unknown;
  constructor(status: number, message: string, code?: string, retryAfter?: number, errors?: Record<string, string>, cuerpo?: unknown) {
    super(message);
    this.status = status;
    this.code = code;
    this.retryAfter = retryAfter;
    this.errors = errors;
    this.cuerpo = cuerpo;
  }
}

/**
 * Una lectura se repite una vez si no ha llegado o el servidor ha fallado. Con un 4xx (no existe, sin
 * permiso, no válido) repetirla da lo mismo y retrasa un segundo el aviso de error.
 */
export const reintentarLectura = (fallos: number, error: Error): boolean =>
  fallos < 1 && !(error instanceof ApiError && error.status >= 400 && error.status < 500);

/**
 * Aviso de sesión caducada.
 *
 * Un 401 no es un error de la pantalla que lo recibe: es que la sesión ya no
 * vale. Sin tratarlo en un sitio, cada consulta fallaba por su cuenta y el
 * panel se quedaba lleno de errores rojos en vez de llevar al login —que es lo
 * único que se puede hacer—. El manejador lo registra `main.tsx`.
 */
let onUnauthorized: (() => void) | null = null;

export function setUnauthorizedHandler(fn: () => void): void {
  onUnauthorized = fn;
}

/**
 * Las rutas de sesión devuelven 401 como respuesta legítima (contraseña
 * incorrecta, passkey rechazada); ahí el 401 lo trata la propia pantalla.
 */
const AUTH_PATHS = /^\/auth\//;

async function request<T>(path: string, options: RequestInit = {}): Promise<T> {
  const res = await fetch(`/api${path}`, {
    credentials: 'same-origin',
    headers: options.body ? { 'Content-Type': 'application/json' } : undefined,
    ...options,
  }).catch((err: unknown) => {
    // El navegador lo dice en inglés («Failed to fetch»). Una petición cancelada sigue siendo eso.
    if (err instanceof TypeError) throw new Error('No se ha podido conectar con Skyway. Comprueba la conexión.');
    throw err;
  });
  let body: any = null;
  const text = await res.text();
  if (text) {
    try {
      body = JSON.parse(text);
    } catch {
      body = null;
    }
  }
  if (!res.ok) {
    if (res.status === 401 && !AUTH_PATHS.test(path)) onUnauthorized?.();
    const retryAfter = Number(res.headers.get('Retry-After'));
    throw new ApiError(
      res.status,
      body?.error || `Error ${res.status}`,
      typeof body?.code === 'string' ? body.code : undefined,
      Number.isFinite(retryAfter) && retryAfter > 0 ? retryAfter : undefined,
      body?.errors && typeof body.errors === 'object' ? (body.errors as Record<string, string>) : undefined,
      body ?? undefined,
    );
  }
  return body as T;
}

export const api = {
  get: <T>(path: string) => request<T>(path),
  post: <T>(path: string, body?: unknown) =>
    request<T>(path, { method: 'POST', body: body === undefined ? '{}' : JSON.stringify(body) }),
  /** Un envío que no debe repetirse: con el mismo `envio` (un UUID), el servidor lo hace una sola vez. */
  postUnaVez: <T>(path: string, body: unknown, envio: string) =>
    request<T>(path, { method: 'POST', headers: { 'Content-Type': 'application/json', 'Idempotency-Key': envio }, body: JSON.stringify(body) }),
  put: <T>(path: string, body: unknown) => request<T>(path, { method: 'PUT', body: JSON.stringify(body) }),
  patch: <T>(path: string, body: unknown) => request<T>(path, { method: 'PATCH', body: JSON.stringify(body) }),
  /** `body`: para los borrados que piden confirmación en el cuerpo (p. ej. `{ confirm }`). */
  del: <T>(path: string, body?: unknown) =>
    request<T>(path, body === undefined ? { method: 'DELETE' } : { method: 'DELETE', body: JSON.stringify(body) }),
};

/**
 * Lista de proyectos del panel, sin la configuración completa de cada servicio.
 * Todas las pantallas comparten la clave `['projects']`, así que la piden igual.
 */
export const listarProyectos = () => api.get<{ projects: Project[] }>('/projects?resumen=1');

/** Abre un EventSource contra la API (cookies incluidas por same-origin). */
export function openStream(path: string): EventSource {
  return new EventSource(`/api${path}`);
}
