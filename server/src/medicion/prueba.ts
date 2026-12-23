/**
 * La prueba del permiso de cookies de las webs que muestran contenido de otras
 * empresas: mapas, vídeos o reseñas (docs/ANALITICA.md, «Prueba del permiso de
 * cookies»). No depende de la analítica completa ni usa cookies.
 *
 * El número lo crea el navegador, al revés que en la analítica: por eso va en su
 * propia tabla y nunca vale como permiso para medir. La IP se usa aquí para los
 * topes y no se guarda; el navegador ni siquiera llega.
 */
import { createHash } from 'node:crypto';
import { z } from 'zod';
import type { Almacen } from './almacen';
import { NUMERO_RE, PorIp, type WebMedida } from './recogida';
import { TOPES } from './topes';

/** Las categorías del aviso que necesitan permiso, en el orden en que se guardan. */
export const OPCIONES = ['analitica', 'externo', 'preferencias', 'publicidad'] as const;

const numero = z.string().regex(NUMERO_RE);
const version = z.string().regex(/^[0-9a-f]{16}$/);

const mensajeSchema = z.discriminatedUnion('t', [
  z
    .object({
      t: z.literal('si'),
      n: numero,
      v: version,
      o: z.array(z.enum(OPCIONES)).min(1).max(OPCIONES.length),
      /** El botón de un contenido: vale solo para esa vez. */
      r: z.literal(1).optional(),
    })
    .strict(),
  z.object({ t: z.literal('no'), n: numero }).strict(),
  z.object({ t: z.literal('texto'), v: version, x: z.string().min(1) }).strict(),
]);
type Aceptacion = Extract<z.infer<typeof mensajeSchema>, { t: 'si' }>;

export interface EnvioDePrueba {
  web: WebMedida;
  /** El dominio por el que ha llegado: es lo que dirá de qué web era cuando ya no exista. */
  host: string;
  ip: string;
  cuerpo: string;
}

export const huellaDe = (texto: string): string => createHash('sha256').update(texto).digest('hex').slice(0, 16);

const DIA_MS = 86_400_000;
const MAX_WEBS_EN_TOPE = 20;

export class PruebaCookies {
  private readonly envios = new PorIp(TOPES.enviosMinuto, 60_000);
  private readonly aceptaciones = new PorIp(TOPES.pruebasHora, 3_600_000);

  /** Cuándo descartó algo cada web por su tope. */
  private readonly topes = new Map<string, number>();

  constructor(
    private readonly a: Almacen,
    private readonly lleno: () => boolean,
  ) {}

  /** Las webs que hoy han dejado algo sin guardar por su tope: Skyway avisa a la administración. */
  websEnTope(ms = Date.now()): string[] {
    for (const [web, at] of this.topes) if (ms - at > DIA_MS) this.topes.delete(web);
    return [...this.topes.keys()].slice(0, MAX_WEBS_EN_TOPE);
  }

  /**
   * `texto`: falta guardar el de esa versión del aviso. `repetir`: la aceptación
   * es válida y no se ha guardado; el navegador la conserva y la envía otra vez.
   * Lo demás que se descarta no se distingue.
   */
  recibir(e: EnvioDePrueba, ms = Date.now()): { texto?: true; repetir?: true } {
    const admitido = this.envios.admite(e.ip, ms);
    let crudo: unknown;
    try {
      crudo = JSON.parse(e.cuerpo);
    } catch {
      return {};
    }
    const r = mensajeSchema.safeParse(crudo);
    if (!r.success) return {};
    const m = r.data;
    if (m.t === 'no') {
      // Con el tope agotado o el fichero lleno se atiende igual: retirar es tan fácil como aceptar.
      this.a.medicion
        .prepare('UPDATE pruebas_cookies SET retirado_at = ? WHERE numero = ? AND web = ? AND retirado_at IS NULL AND una_vez = 0')
        .run(ms, m.n, e.web.id);
      return {};
    }
    const cabe = admitido && !this.lleno();
    if (m.t === 'texto') {
      if (cabe) this.guardarTexto(e.web.id, m.v, m.x, ms);
      return {};
    }
    const hecho = cabe ? this.aceptar(e, m, ms) : 'tope';
    if (hecho === 'tope') return { repetir: true };
    return hecho === 'guardada' && !this.hayTexto(e.web.id, m.v) ? { texto: true } : {};
  }

  /** Un número repetido no cambia nada: el navegador repite el envío si no tuvo respuesta. */
  private aceptar(e: EnvioDePrueba, m: Aceptacion, ms: number): 'guardada' | 'ajena' | 'tope' {
    const db = this.a.medicion;
    const previa = db.prepare('SELECT web FROM pruebas_cookies WHERE numero = ?').get(m.n) as { web: string } | undefined;
    if (previa) return previa.web === e.web.id ? 'guardada' : 'ajena';
    if (!this.aceptaciones.admite(e.ip, ms)) return 'tope';
    const desde = db.prepare('SELECT COUNT(*) AS n FROM pruebas_cookies WHERE web = ? AND at > ?');
    const van = (ventana: number): number => (desde.get(e.web.id, ms - ventana) as { n: number }).n;
    if (van(60_000) >= TOPES.pruebasWebMinuto || van(DIA_MS) >= TOPES.pruebasWebDia) {
      this.topes.set(e.web.id, ms);
      return 'tope';
    }
    const opciones = OPCIONES.filter((o) => m.o.includes(o)).join(',');
    db.prepare('INSERT INTO pruebas_cookies (numero, web, dominio, cuenta, version, opciones, una_vez, at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)').run(
      m.n, e.web.id, e.host, e.web.cuenta, m.v, opciones, m.r ?? 0, ms,
    );
    return 'guardada';
  }

  private hayTexto(web: string, v: string): boolean {
    return this.a.medicion.prepare('SELECT 1 FROM textos_aviso WHERE web = ? AND version = ?').get(web, v) !== undefined;
  }

  /**
   * Solo el texto de una versión que alguien ha aceptado, y solo si es el suyo.
   * Con el tope alcanzado no se guarda, pero nunca se borra otro: sería una prueba.
   */
  private guardarTexto(web: string, v: string, x: string, ms: number): void {
    if (Buffer.byteLength(x) > TOPES.bytesTexto || huellaDe(x) !== v || this.hayTexto(web, v)) return;
    const db = this.a.medicion;
    if (!db.prepare('SELECT 1 FROM pruebas_cookies WHERE web = ? AND version = ? LIMIT 1').get(web, v)) return;
    const { todos, hoy } = db.prepare('SELECT COUNT(*) AS todos, COALESCE(SUM(at > ?), 0) AS hoy FROM textos_aviso WHERE web = ?').get(ms - DIA_MS, web) as {
      todos: number;
      hoy: number;
    };
    if (todos >= TOPES.textosWeb || hoy >= TOPES.textosWebDia) return void this.topes.set(web, ms);
    db.prepare('INSERT INTO textos_aviso (web, version, texto, at) VALUES (?, ?, ?, ?)').run(web, v, x, ms);
  }
}

// ---------- para el panel ----------

const fecha = (ms: number | null): string | null => (ms === null ? null : new Date(ms).toISOString());

/** Cuántos permisos hay de cada versión del aviso y su texto (`null`: el navegador no lo ha enviado todavía). */
export function resumenDePruebas(a: Almacen, web: string) {
  const filas = a.medicion
    .prepare(
      `SELECT p.version, p.dominios, p.n, p.retiradas, p.desde, p.hasta, t.texto FROM (
         SELECT version, group_concat(DISTINCT dominio) AS dominios, COUNT(*) AS n, COUNT(retirado_at) AS retiradas, MIN(at) AS desde, MAX(at) AS hasta
           FROM pruebas_cookies WHERE web = ? GROUP BY version) p
         LEFT JOIN textos_aviso t ON t.web = ? AND t.version = p.version
        ORDER BY p.hasta DESC`,
    )
    .all(web, web) as { version: string; dominios: string; n: number; retiradas: number; desde: number; hasta: number; texto: string | null }[];
  return filas.map((f) => ({ version: f.version, domains: f.dominios.split(','), consents: f.n, withdrawn: f.retiradas, first: fecha(f.desde), last: fecha(f.hasta), text: f.texto }));
}

/** La prueba de un número: del aviso de cookies o, si no, de la analítica completa, que solo tiene esa opción. */
export function pruebaDe(a: Almacen, web: string, n: string) {
  const f = a.medicion
    .prepare(
      `SELECT dominio, version, opciones, una_vez, at, retirado_at FROM pruebas_cookies WHERE numero = @n AND web = @web
       UNION ALL SELECT dominio, version, 'analitica', 0, at, retirado_at FROM permisos WHERE numero = @n AND web = @web`,
    )
    .get({ n, web }) as { dominio: string | null; version: string; opciones: string; una_vez: number; at: number; retirado_at: number | null } | undefined;
  return f ? { domain: f.dominio, version: f.version, options: f.opciones.split(','), once: f.una_vez === 1, at: fecha(f.at), withdrawnAt: fecha(f.retirado_at) } : null;
}
