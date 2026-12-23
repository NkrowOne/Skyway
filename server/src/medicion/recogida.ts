/**
 * Qué hace el medidor con cada envío (docs/ANALITICA.md).
 *
 * - Sin un permiso que exista y siga vigente no se guarda nada: el número lo
 *   crea el servidor, y uno que no haya creado él no vale.
 * - La IP se usa aquí para los topes y para el país y la provincia. No se guarda.
 * - Las páginas y las acciones esperan en memoria y se guardan por lotes. Aceptar
 *   y rechazar, en el momento: son la prueba del permiso.
 * - Nada se rechaza a la vista: quien envía no sabe si se ha guardado.
 */
import crypto from 'node:crypto';
import { HOST_RE, ORIGEN_DIRECTO, ROBOT_RE, diaDe, origenDe, rutaPublica, textoPublico } from '../visitasdatos';
import { Almacen, bytesUsados } from './almacen';
import type { Localizador, Zona } from './geo';
import { mitadAlta } from './geo';
import { CONTACTOS, Medida, mensajeSchema } from './mensajes';
import { Equipo, equipoDe, idiomaDe, pantallaDe } from './navegador';
import { FIN_DE_VISITA_MS, PLAZOS_MEDICION, TOPES } from './topes';

/** Una web que mide, tal como la publica Skyway en `webs.json`. */
export interface WebMedida {
  id: string;
  cuenta: string | null;
  hosts: string[];
  /** Rutas que se miden (`visitasSolo`); vacío = toda la web. */
  rutas: string[];
  /** Guarda la prueba del permiso de cookies (`prueba.ts`). */
  prueba?: true;
  /** Solo la prueba: sin analítica completa. */
  soloPrueba?: true;
}

export interface Envio {
  web: WebMedida;
  ip: string;
  navegador: string;
  /** Número de la cookie de medición, si trae una. */
  numero: string | null;
  cuerpo: string;
}

export interface Respuesta {
  /** Solo para «Preferencias de cookies»: el número de quien pregunta. */
  json?: { n: string | null };
  /** Cookie nueva (el número) o `null` para borrarla. */
  cookie?: string | null;
}

export const NUMERO_RE = /^[0-9a-f]{32}$/;
/** Lo que pasa del tope de valores distintos. */
export const OTRAS = '';

const HORA_MADRID = new Intl.DateTimeFormat('es-ES', { timeZone: 'Europe/Madrid', hour: 'numeric', hourCycle: 'h23' });

/** ¿Se mide esa ruta? La misma regla que el recuento básico: `/` es solo la portada. */
export function rutaMedida(ruta: string, rutas: readonly string[]): boolean {
  if (rutas.length === 0) return true;
  return rutas.some((r) => (r === '/' ? ruta === '/' : ruta === r || ruta.startsWith(r.endsWith('/') ? r : `${r}/`)));
}

/** Cuenta por IP dentro de una ventana de tiempo, en memoria y con tope de direcciones. */
export class PorIp {
  private cuentas = new Map<string, number>();
  private desde = 0;

  constructor(
    private readonly max: number,
    private readonly ventanaMs: number,
  ) {}

  admite(ip: string, ahora: number): boolean {
    if (ahora - this.desde >= this.ventanaMs) {
      this.cuentas.clear();
      this.desde = ahora;
    }
    const clave = ip.includes(':') ? mitadAlta(ip).join(':') : ip;
    const n = this.cuentas.get(clave) ?? 0;
    // Con demasiadas direcciones a la vez, las nuevas esperan a la ventana siguiente.
    if (n >= this.max || (n === 0 && this.cuentas.size >= TOPES.ips)) return false;
    this.cuentas.set(clave, n + 1);
    return true;
  }
}

interface EnCola {
  web: WebMedida;
  numero: string;
  m: Medida;
  ms: number;
  equipo: Equipo;
  zona: Zona;
}

type Distintos = 'ruta' | 'origen' | 'campana' | 'nombre';
type Total = 'aceptados' | 'rechazados' | 'retirados' | 'visitantes' | 'nuevos' | 'visitas' | 'paginas' | 'contactos';

interface VisitaAbierta {
  id: number;
  dia: string;
  pasos: number;
}

export class Recogida {
  private readonly envios = new PorIp(TOPES.enviosMinuto, 60_000);
  private readonly permisos = new PorIp(TOPES.permisosHora, 3_600_000);
  private cola: EnCola[] = [];
  private valores = new Map<string, Set<string>>();
  private diaDeValores = '';
  /** Alguno de los ficheros ha llegado a su tamaño máximo. */
  lleno = false;
  /** Envíos descartados por la cola llena desde que arrancó. */
  descartados = 0;

  constructor(
    private readonly a: Almacen,
    private zonas: Localizador,
  ) {
    this.revisarTamano();
  }

  usarZonas(zonas: Localizador): void {
    this.zonas = zonas;
  }

  revisarTamano(): void {
    this.lleno = bytesUsados(this.a.recorridos) >= TOPES.bytesRecorridos || bytesUsados(this.a.medicion) >= TOPES.bytesMedicion;
  }

  recibir(e: Envio, ms = Date.now()): Respuesta {
    // Con el tope agotado, un «no» de quien había aceptado se atiende igual: su navegador lo da por hecho.
    const admitido = this.envios.admite(e.ip, ms);
    if (!admitido && !(e.numero && NUMERO_RE.test(e.numero))) return {};
    let crudo: unknown;
    try {
      crudo = JSON.parse(e.cuerpo);
    } catch {
      return {};
    }
    const r = mensajeSchema.safeParse(crudo);
    if (!r.success) return {};
    const m = r.data;
    if (!admitido && m.t !== 'no') return {};
    const vigente = this.permisoVigente(e.web.id, e.numero, ms);
    if (!admitido && !vigente) return {};
    if (m.t === 'numero') return { json: { n: vigente?.numero ?? null } };
    if (m.t === 'no') return this.rechazar(e, vigente?.numero ?? null, ms);
    if (!e.navegador || ROBOT_RE.test(e.navegador)) return {};
    if (m.t === 'si') return this.aceptar(e, m.v, vigente, ms);
    if (!vigente || this.lleno) return {};
    if (this.cola.length >= TOPES.cola) {
      this.descartados += 1;
      return {};
    }
    this.cola.push({
      web: e.web,
      numero: vigente.numero,
      m,
      ms,
      // Solo se miran al abrir una visita.
      equipo: equipoDe(m.t === 'p' ? e.navegador : ''),
      zona: m.t === 'p' ? this.zonas(e.ip) : { pais: null, provincia: null },
    });
    return {};
  }

  // ---------- el permiso ----------

  private permisoVigente(web: string, numero: string | null, ms: number): { numero: string; version: string } | null {
    if (!numero || !NUMERO_RE.test(numero)) return null;
    return (
      (this.a.medicion
        .prepare('SELECT numero, version FROM permisos WHERE numero = ? AND web = ? AND retirado_at IS NULL AND at > ?')
        .get(numero, web, ms - PLAZOS_MEDICION.permisoMs) as { numero: string; version: string } | undefined) ?? null
    );
  }

  private aceptar(e: Envio, version: string, vigente: { version: string } | null, ms: number): Respuesta {
    // Ya lo tiene: ni otra prueba ni una cookie que dure más.
    if (vigente?.version === version) return {};
    const dia = diaDe(ms);
    if (this.lleno || !this.permisos.admite(e.ip, ms) || this.total(e.web.id, dia, 'aceptados') >= TOPES.permisosDia) return {};
    const numero = crypto.randomBytes(16).toString('hex');
    this.a.medicion.transaction(() => {
      this.a.medicion.prepare('INSERT INTO permisos (numero, web, cuenta, version, at) VALUES (?, ?, ?, ?, ?)').run(numero, e.web.id, e.web.cuenta, version, ms);
      this.sumar(e.web, dia, 'aceptados');
    })();
    return { cookie: numero };
  }

  private rechazar(e: Envio, numero: string | null, ms: number): Respuesta {
    const dia = diaDe(ms);
    if (numero) {
      // Retirar el permiso: la prueba queda con su fecha y el recorrido se borra ya.
      this.cola = this.cola.filter((c) => c.numero !== numero);
      this.a.medicion.transaction(() => {
        this.a.medicion.prepare('UPDATE permisos SET retirado_at = ? WHERE numero = ?').run(ms, numero);
        this.sumar(e.web, dia, 'retirados');
      })();
      this.a.recorridos.prepare('DELETE FROM visitas WHERE numero = ?').run(numero);
    } else if (this.permisos.admite(e.ip, ms)) {
      this.sumar(e.web, dia, 'rechazados');
    }
    return e.numero === null ? {} : { cookie: null };
  }

  // ---------- los totales por día ----------

  private total(web: string, dia: string, campo: Total): number {
    const f = this.a.medicion.prepare(`SELECT ${campo} AS n FROM totales_dia WHERE web = ? AND dia = ?`).get(web, dia) as { n: number } | undefined;
    return f?.n ?? 0;
  }

  private sumar(web: WebMedida, dia: string, campo: Total, n = 1): void {
    this.a.medicion
      .prepare(`INSERT INTO totales_dia (web, dia, cuenta, ${campo}) VALUES (?, ?, ?, ?) ON CONFLICT (web, dia) DO UPDATE SET ${campo} = ${campo} + excluded.${campo}`)
      .run(web.id, dia, web.cuenta, n);
  }

  // ---------- los recorridos ----------

  /** Guarda lo que espera en memoria, en una transacción por fichero. */
  guardar(): number {
    const lote = this.cola;
    if (lote.length === 0) return 0;
    this.cola = [];
    // Los totales se suman a la vez que los recorridos: si algo falla, ninguno.
    // `immediate`: quien retire un permiso desde Skyway espera a este lote y borra después lo que haya dejado.
    this.a.medicion.transaction(() => this.a.recorridos.transaction(() => lote.forEach((c) => this.guardarUno(c)))()).immediate();
    return lote.length;
  }

  private guardarUno(c: EnCola): void {
    // El permiso se ha podido retirar desde el panel, en otro proceso, mientras esto esperaba.
    if (!this.permisoVigente(c.web.id, c.numero, c.ms)) return;
    if (c.m.t === 'p') this.pagina(c, c.m);
    else if (c.m.t === 'f') this.finDePagina(c, c.m);
    else this.accion(c, c.m);
  }

  private pagina(c: EnCola, m: Extract<Medida, { t: 'p' }>): void {
    if (!rutaMedida(m.r, c.web.rutas) || this.paginaDe(c, m.i)) return;
    const { recorridos: db } = this.a;
    const dia = diaDe(c.ms);
    const ruta = this.distinto(c.web.id, dia, 'ruta', rutaPublica(m.r));
    let v = db
      .prepare('SELECT id, dia, pasos FROM visitas WHERE numero = ? AND web = ? AND fin > ? ORDER BY fin DESC LIMIT 1')
      .get(c.numero, c.web.id, c.ms - FIN_DE_VISITA_MS) as VisitaAbierta | undefined;
    v ??= this.abrirVisita(c, m, dia, ruta);
    if (!v || !this.paso(v, 'pagina', m.i, ruta, '')) return;
    db.prepare('UPDATE visitas SET paginas = paginas + 1, salida = ?, fin = ? WHERE id = ?').run(ruta, c.ms, v.id);
    this.sumar(c.web, v.dia, 'paginas');
  }

  private abrirVisita(c: EnCola, m: Extract<Medida, { t: 'p' }>, dia: string, ruta: string): VisitaAbierta | undefined {
    if (this.total(c.web.id, dia, 'visitas') >= TOPES.visitasDia) return undefined;
    const { recorridos: db } = this.a;
    const antes = db.prepare('SELECT MAX(dia) AS dia FROM visitas WHERE numero = ?').get(c.numero) as { dia: string | null };
    const host = HOST_RE.test(m.o.toLowerCase()) ? origenDe(`https://${m.o}`) : ORIGEN_DIRECTO;
    const { s = '', m: medio = '', n = '' } = m.c;
    // Los tres datos de una campaña cuentan juntos: o caben los tres, o ninguno.
    const campana = [s, medio, n].map((t) => textoPublico(t, TOPES.texto).replaceAll('|', ' '));
    const cabe = campana.join('') === '' || this.distinto(c.web.id, dia, 'campana', campana.join('|')) !== OTRAS;
    const [fuente, med, nombre] = cabe ? campana : ['…', '', ''];
    const { lastInsertRowid } = db
      .prepare(
        `INSERT INTO visitas (web, cuenta, numero, dia, hora, inicio, fin, nueva, entrada, salida, origen, fuente, medio, campana,
           dispositivo, navegador, sistema, idioma, pantalla, pais, provincia)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        c.web.id, c.web.cuenta, c.numero, dia, Number(HORA_MADRID.format(c.ms)), c.ms, c.ms, antes.dia === null ? 1 : 0, ruta, ruta,
        this.distinto(c.web.id, dia, 'origen', host), fuente, med, nombre,
        c.equipo.dispositivo, c.equipo.navegador, c.equipo.sistema, idiomaDe(m.l), pantallaDe(m.w), c.zona.pais, c.zona.provincia,
      );
    this.sumar(c.web, dia, 'visitas');
    if (antes.dia !== dia) this.sumar(c.web, dia, 'visitantes');
    if (antes.dia === null) this.sumar(c.web, dia, 'nuevos');
    return { id: Number(lastInsertRowid), dia, pasos: 0 };
  }

  private paso(v: VisitaAbierta, tipo: string, pagina: string, ruta: string, nombre: string): boolean {
    if (v.pasos >= TOPES.pasosVisita) return false;
    this.a.recorridos.prepare('INSERT INTO pasos (visita, n, tipo, pagina, ruta, nombre) VALUES (?, ?, ?, ?, ?, ?)').run(v.id, v.pasos + 1, tipo, pagina, ruta, nombre);
    this.a.recorridos.prepare('UPDATE visitas SET pasos = pasos + 1 WHERE id = ?').run(v.id);
    return true;
  }

  /** La página a la que se refiere un envío, solo si es de quien lo manda. */
  private paginaDe(c: EnCola, id: string): { visita: number; n: number; ruta: string; segundos: number; dia: string; pasos: number } | undefined {
    return this.a.recorridos
      .prepare(
        `SELECT p.visita, p.n, p.ruta, p.segundos, v.dia, v.pasos FROM pasos p JOIN visitas v ON v.id = p.visita
          WHERE p.pagina = ? AND p.tipo = 'pagina' AND v.numero = ? AND v.web = ?`,
      )
      .get(id, c.numero, c.web.id) as ReturnType<Recogida['paginaDe']>;
  }

  /** Tiempo y desplazamiento hasta ahora. Se repite: vale el mayor. */
  private finDePagina(c: EnCola, m: Extract<Medida, { t: 'f' }>): void {
    const p = this.paginaDe(c, m.i);
    if (!p) return;
    const { recorridos: db } = this.a;
    const mas = Math.max(0, m.s - p.segundos);
    db.prepare('UPDATE pasos SET segundos = segundos + ?, bajado = MAX(bajado, ?) WHERE visita = ? AND n = ?').run(mas, m.h, p.visita, p.n);
    // Una pestaña olvidada que se cierra horas después no alarga la visita.
    db.prepare('UPDATE visitas SET segundos = segundos + ?, fin = CASE WHEN fin > ? THEN MAX(fin, ?) ELSE fin END WHERE id = ?').run(
      mas, c.ms - FIN_DE_VISITA_MS, c.ms, p.visita,
    );
  }

  private accion(c: EnCola, m: Extract<Medida, { t: 'a' }>): void {
    const p = this.paginaDe(c, m.i);
    if (!p) return;
    const nombre = m.e ? this.distinto(c.web.id, diaDe(c.ms), 'nombre', textoPublico(m.e, TOPES.texto)) || '…' : '';
    if (!this.paso({ id: p.visita, dia: p.dia, pasos: p.pasos }, m.k, m.i, p.ruta, nombre)) return;
    const contacto = CONTACTOS.includes(m.k) ? 1 : 0;
    this.a.recorridos.prepare('UPDATE visitas SET contactos = contactos + ?, fin = MAX(fin, ?) WHERE id = ?').run(contacto, c.ms, p.visita);
    if (contacto) this.sumar(c.web, p.dia, 'contactos');
  }

  /** El valor, o `OTRAS` si esa web ya tiene hoy demasiados distintos. */
  private distinto(web: string, dia: string, que: Distintos, valor: string): string {
    if (this.diaDeValores !== dia) {
      this.valores.clear();
      this.diaDeValores = dia;
    }
    const clave = `${web}|${que}`;
    let vistos = this.valores.get(clave);
    if (!vistos) this.valores.set(clave, (vistos = this.valoresGuardados(web, dia, que)));
    if (vistos.has(valor)) return valor;
    const max = { ruta: TOPES.rutasDia, origen: TOPES.origenesDia, campana: TOPES.campanasDia, nombre: TOPES.nombresDia }[que];
    if (vistos.size >= max) return OTRAS;
    vistos.add(valor);
    return valor;
  }

  /** Tras un reinicio, los topes del día siguen contando lo que ya había. */
  private valoresGuardados(web: string, dia: string, que: Distintos): Set<string> {
    const sql = {
      ruta: "SELECT DISTINCT p.ruta AS v FROM pasos p JOIN visitas x ON x.id = p.visita WHERE x.web = ? AND x.dia = ? AND p.tipo = 'pagina'",
      origen: 'SELECT DISTINCT origen AS v FROM visitas WHERE web = ? AND dia = ?',
      campana: "SELECT DISTINCT fuente || '|' || medio || '|' || campana AS v FROM visitas WHERE web = ? AND dia = ? AND fuente || medio || campana <> ''",
      nombre: "SELECT DISTINCT p.nombre AS v FROM pasos p JOIN visitas x ON x.id = p.visita WHERE x.web = ? AND x.dia = ? AND p.nombre <> ''",
    }[que];
    return new Set((this.a.recorridos.prepare(sql).all(web, dia) as { v: string }[]).map((f) => f.v).filter((v) => v !== OTRAS));
  }
}
