/**
 * Gestor de archivos de una web, al estilo de un cliente de FTP: árbol de
 * carpetas a la izquierda, lista de la carpeta abierta a la derecha, ruta,
 * selección múltiple, acciones y subidas con arrastrar y soltar.
 *
 * No depende de ningún marco: lo usan el panel de Skyway (React) y el Área de
 * clientes de Nubimio (Astro), cada uno con su `Fuente`. Los dos ficheros,
 * `gestor.ts` y `gestor.css`, son iguales en ambos repositorios.
 *
 * Los nombres de los archivos los pone quien los sube: solo se escriben con
 * `textContent`, nunca como HTML, y no se usa el atributo `style` (la política
 * de seguridad de las dos webs lo rechaza).
 */

export interface Archivo {
  ruta: string;
  bytes: number;
  /** Milisegundos. */
  fecha: number;
}

export interface Datos {
  carpetas: string[];
  archivos: Archivo[];
  /** Rutas que no se pueden cambiar (textos legales). */
  protegidos: string[];
  /** Página que se sirve en la raíz. */
  inicio?: string | null;
}

export interface Subida {
  /** Ruta dentro de la web. */
  ruta: string;
  archivo: File;
}

export interface Par {
  from: string;
  to: string;
}

export interface Fuente {
  listar(): Promise<Datos>;
  leer(ruta: string): Promise<string>;
  guardar(ruta: string, texto: string): Promise<void>;
  crearCarpeta(ruta: string): Promise<void>;
  mover(items: Par[], sobrescribir: boolean): Promise<void>;
  copiar(items: Par[], sobrescribir: boolean): Promise<void>;
  eliminar(rutas: string[]): Promise<void>;
  /** Sube los archivos. `progreso` recibe los que ya están arriba. */
  subir(archivos: Subida[], progreso: (hechos: number) => void): Promise<{ fallos: { ruta: string; motivo: string }[] }>;
  /** Extrae un ZIP en la carpeta. Sin ella, un ZIP se sube como un archivo más. */
  extraer?(carpeta: string, zip: File, sustituir: boolean): Promise<void>;
  /** En la carpeta principal, el ZIP puede sustituir toda la web. */
  puedeSustituir?: boolean;
  /** Carpetas en las que se puede extraer un ZIP. */
  puedeExtraer?(carpeta: string): boolean;
  /** Dirección de una imagen, para verla. */
  urlImagen?(ruta: string): string;
  /** Dirección para descargar: un archivo tal cual; varios o una carpeta, en un ZIP. */
  urlDescarga(rutas: string[], base: string, esCarpeta: boolean): string;
}

export interface Opciones {
  /** Nombre de la raíz en la ruta. */
  raiz?: string;
  /** Si está, no se puede cambiar nada y se explica por qué. */
  soloLectura?: string | null;
  maxArchivo?: number;
  /** Tras cualquier cambio. `subida` es true si han llegado archivos. */
  alCambiar?: (subida: boolean) => void;
  /** Recordar la carpeta abierta (en la dirección, por ejemplo). */
  alAbrir?: (carpeta: string) => void;
  carpeta?: string;
}

export interface Gestor {
  refrescar(): Promise<void>;
  opciones(o: Partial<Opciones>): void;
  destruir(): void;
}

interface Fila {
  nombre: string;
  ruta: string;
  carpeta: boolean;
  bytes: number;
  fecha: number;
  /** Archivos que contiene, contando los de sus subcarpetas. */
  dentro: number;
}

type Orden = 'nombre' | 'bytes' | 'fecha';

const TEXTOS = /\.(html?|css|js|mjs|json|txt|md|markdown|svg|xml|csv|yml|yaml|webmanifest|map)$/i;
const IMAGENES = /\.(png|jpe?g|gif|webp|avif|svg|ico)$/i;
/** Las que se ven en pantalla (un SVG se edita como texto). */
const VISIBLES = /\.(png|jpe?g|gif|webp|avif|ico)$/i;
const MAX_EDITABLE = 512 * 1024;
const TANDA = 300;

export const esEditable = (nombre: string, bytes: number): boolean => bytes <= MAX_EDITABLE && TEXTOS.test(nombre);

export function tamano(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  const kb = bytes / 1024;
  if (kb < 1024) return `${kb.toLocaleString('es-ES', { maximumFractionDigits: kb < 10 ? 1 : 0 })} KB`;
  const mb = kb / 1024;
  return `${mb.toLocaleString('es-ES', { maximumFractionDigits: mb < 10 ? 1 : 0 })} MB`;
}

const FECHA = new Intl.DateTimeFormat('es-ES', { day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit' });
export const fecha = (ms: number): string => (ms ? FECHA.format(ms) : '');

const padre = (ruta: string): string => ruta.slice(0, Math.max(0, ruta.lastIndexOf('/')));
const nombreDe = (ruta: string): string => ruta.slice(ruta.lastIndexOf('/') + 1);
const unir = (carpeta: string, nombre: string): string => (carpeta ? `${carpeta}/${nombre}` : nombre);
const dentroDe = (ruta: string, carpeta: string): boolean => ruta === carpeta || ruta.startsWith(`${carpeta}/`);
const plural = (n: number, uno: string, varios: string): string => `${n.toLocaleString('es-ES')} ${n === 1 ? uno : varios}`;

/** Un nombre de archivo o carpeta, o el motivo por el que no vale. */
export function nombreValido(nombre: string): string | null {
  if (!nombre.trim()) return 'Escribe un nombre.';
  if (nombre === '.' || nombre === '..' || /[\\/]/.test(nombre)) return 'El nombre no puede llevar barras.';
  if (nombre.length > 200) return 'El nombre es demasiado largo.';
  return null;
}

/** Índice de la web: las carpetas y archivos de cada carpeta. */
function indexar(datos: Datos): Map<string, Fila[]> {
  const filas = new Map<string, Fila>();
  const carpeta = (ruta: string): Fila | null => {
    if (!ruta) return null;
    let f = filas.get(ruta);
    if (!f) {
      f = { nombre: nombreDe(ruta), ruta, carpeta: true, bytes: 0, fecha: 0, dentro: 0 };
      filas.set(ruta, f);
      carpeta(padre(ruta));
    }
    return f;
  };
  datos.carpetas.forEach(carpeta);
  for (const a of datos.archivos) {
    filas.set(a.ruta, { nombre: nombreDe(a.ruta), ruta: a.ruta, carpeta: false, bytes: a.bytes, fecha: a.fecha, dentro: 0 });
    for (let p = padre(a.ruta); p; p = padre(p)) {
      const c = carpeta(p)!;
      c.bytes += a.bytes;
      c.dentro += 1;
      c.fecha = Math.max(c.fecha, a.fecha);
    }
  }
  const hijos = new Map<string, Fila[]>([['', []]]);
  for (const f of filas.values()) {
    if (f.carpeta && !hijos.has(f.ruta)) hijos.set(f.ruta, []);
    const p = padre(f.ruta);
    const lista = hijos.get(p);
    if (lista) lista.push(f);
    else hijos.set(p, [f]);
  }
  return hijos;
}

const comparar = new Intl.Collator('es', { numeric: true, sensitivity: 'base' });

/* ---------- piezas del DOM ---------- */

type Hijo = Node | string | null | undefined | false;

function el<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  attrs: Record<string, string | number | boolean | null | undefined> = {},
  ...hijos: Hijo[]
): HTMLElementTagNameMap[K] {
  const e = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v === null || v === undefined || v === false) continue;
    e.setAttribute(k, v === true ? '' : String(v));
  }
  for (const h of hijos) if (h || h === '') e.append(h);
  return e;
}

/** Iconos de trazo (24×24). */
const TRAZOS = {
  carpeta: 'M3 6.5A1.5 1.5 0 0 1 4.5 5h4l2 2.5h9A1.5 1.5 0 0 1 21 9v8.5a1.5 1.5 0 0 1-1.5 1.5h-15A1.5 1.5 0 0 1 3 17.5z',
  archivo: 'M6 3h8l4 4v14H6zM14 3v4h4',
  imagen: 'M4 5h16v14H4zM4 16l5-5 4 4 3-2.5 4 3.5M15.5 9.5h.01',
  codigo: 'M6 3h8l4 4v14H6zM14 3v4h4M10 12l-2 2.5 2 2.5M14 12l2 2.5-2 2.5',
  subir: 'M12 16V4M7 9l5-5 5 5M5 20h14',
  subirCarpeta: 'M3 6.5A1.5 1.5 0 0 1 4.5 5h4l2 2.5h9A1.5 1.5 0 0 1 21 9v8.5a1.5 1.5 0 0 1-1.5 1.5h-15A1.5 1.5 0 0 1 3 17.5zM12 16v-5M9.5 13.5 12 11l2.5 2.5',
  nueva: 'M3 6.5A1.5 1.5 0 0 1 4.5 5h4l2 2.5h9A1.5 1.5 0 0 1 21 9v8.5a1.5 1.5 0 0 1-1.5 1.5h-15A1.5 1.5 0 0 1 3 17.5zM12 11v5M9.5 13.5h5',
  descargar: 'M12 4v12M7 11l5 5 5-5M5 20h14',
  renombrar: 'M4 20l4-1 11-11-3-3L5 16zM14 7l3 3',
  mover: 'M3 12h14M12 6l6 6-6 6M21 4v16',
  copiar: 'M9 9h11v11H9zM5 15H4V4h11v1',
  eliminar: 'M5 7h14M10 7V4h4v3M7 7l1 13h8l1-13',
  editar: 'M4 20h16M6 15l9-9 3 3-9 9H6z',
  abrir: 'M5 12h14M13 6l6 6-6 6',
  recargar: 'M19 12a7 7 0 1 1-2-4.9M19 4v4h-4',
  buscar: 'M10.5 17a6.5 6.5 0 1 0 0-13 6.5 6.5 0 0 0 0 13zM15.5 15.5 20 20',
  flecha: 'M9 6l6 6-6 6',
  puntos: 'M12 6h.01M12 12h.01M12 18h.01',
  candado: 'M6 11h12v9H6zM8.5 11V8a3.5 3.5 0 0 1 7 0v3',
  cerrar: 'M6 6l12 12M18 6 6 18',
} as const;

function icono(nombre: keyof typeof TRAZOS, clase = ''): SVGSVGElement {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('class', `ga-icono ${clase}`);
  svg.setAttribute('aria-hidden', 'true');
  const p = document.createElementNS('http://www.w3.org/2000/svg', 'path');
  p.setAttribute('d', TRAZOS[nombre]);
  svg.append(p);
  return svg;
}

function boton(texto: string, ico: keyof typeof TRAZOS, clase = '', soloIcono = false): HTMLButtonElement {
  const b = el('button', { type: 'button', class: `ga-btn ${clase}`, title: texto, 'aria-label': soloIcono ? texto : null }, icono(ico));
  if (!soloIcono) b.append(el('span', {}, texto));
  return b;
}

/* ---------- recoger lo que se arrastra o se elige ---------- */

const seDescarta = (ruta: string): boolean => {
  const partes = ruta.split('/');
  const n = partes[partes.length - 1].toLowerCase();
  return partes[0] === '__MACOSX' || partes.includes('.git') || n === '.ds_store' || n === 'thumbs.db' || n === 'desktop.ini' || n.startsWith('._');
};

async function recorrer(e: FileSystemEntry, prefijo: string, out: Subida[]): Promise<void> {
  const ruta = unir(prefijo, e.name);
  if (seDescarta(ruta)) return;
  if (e.isFile) {
    out.push({ ruta, archivo: await new Promise<File>((ok, mal) => (e as FileSystemFileEntry).file(ok, mal)) });
  } else if (e.isDirectory) {
    const lector = (e as FileSystemDirectoryEntry).createReader();
    const tanda = () => new Promise<FileSystemEntry[]>((ok, mal) => lector.readEntries(ok, mal));
    for (let t = await tanda(); t.length > 0; t = await tanda()) for (const h of t) await recorrer(h, ruta, out);
  }
}

async function deArrastre(datos: DataTransfer): Promise<Subida[]> {
  // Las entradas se piden en el mismo instante del `drop`: después se vacían.
  const entradas = Array.from(datos.items ?? [])
    .filter((i) => i.kind === 'file')
    .map((i) => i.webkitGetAsEntry?.() ?? null);
  const sueltos = Array.from(datos.files ?? []);
  const out: Subida[] = [];
  if (entradas.length && entradas.every(Boolean)) for (const e of entradas) await recorrer(e!, '', out);
  else for (const f of sueltos) if (!seDescarta(f.name)) out.push({ ruta: f.name, archivo: f });
  return out;
}

const deInput = (lista: FileList | null): Subida[] =>
  Array.from(lista ?? [])
    .map((f) => ({ ruta: (f as File & { webkitRelativePath?: string }).webkitRelativePath || f.name, archivo: f }))
    .filter((s) => !seDescarta(s.ruta));

/** Si todo cuelga de una sola carpeta con páginas, se quita para que la web quede en la raíz. */
function sinCarpetaComun(entradas: Subida[]): Subida[] {
  const raiz = entradas[0]?.ruta.split('/')[0];
  const comun = entradas.every((e) => e.ruta.startsWith(`${raiz}/`));
  if (!comun || !entradas.some((e) => e.ruta.split('/').length === 2 && /\.html?$/i.test(e.ruta))) return entradas;
  return entradas.map((e) => ({ ...e, ruta: e.ruta.slice(raiz!.length + 1) }));
}

/* ---------- el gestor ---------- */

export function crearGestor(raizDom: HTMLElement, fuente: Fuente, iniciales: Opciones = {}): Gestor {
  let op: Opciones = { raiz: 'Web', ...iniciales };
  let datos: Datos = { carpetas: [], archivos: [], protegidos: [] };
  let indice = indexar(datos);
  let actual = op.carpeta ?? '';
  let orden: Orden = 'nombre';
  let inverso = false;
  let busqueda = '';
  let visibles = TANDA;
  let cargado = false;
  let fallo = '';
  const seleccion = new Set<string>();
  /** Última fila tocada, para seleccionar un tramo con Mayúsculas. */
  let ancla = '';
  const abiertas = new Set<string>(['']);
  const vida = new AbortController();

  const soloLectura = () => !!op.soloLectura;
  const protegido = (ruta: string) => datos.protegidos.some((p) => p.toLowerCase() === ruta.toLowerCase());
  /** ¿Esta fila o algo de dentro está protegido? */
  const intocable = (ruta: string) => datos.protegidos.some((p) => dentroDe(p.toLowerCase(), ruta.toLowerCase()));
  const nombreCarpeta = (ruta: string) => (ruta ? `/${ruta}` : `la carpeta principal`);
  const filaDe = (ruta: string) => indice.get(padre(ruta))?.find((f) => f.ruta === ruta);

  /* --- esqueleto --- */
  const inputArchivos = el('input', { type: 'file', multiple: true, hidden: true });
  const inputCarpeta = el('input', { type: 'file', multiple: true, hidden: true, webkitdirectory: true });
  const bSubir = boton('Subir archivos', 'subir', 'ga-principal');
  const bSubirCarpeta = boton('Subir carpeta', 'subirCarpeta', 'ga-solo-ancho');
  const bNueva = boton('Nueva carpeta', 'nueva');
  const bDescargar = boton('Descargar', 'descargar');
  const bRenombrar = boton('Renombrar', 'renombrar');
  const bMover = boton('Mover', 'mover');
  const bCopiar = boton('Copiar', 'copiar');
  const bEliminar = boton('Eliminar', 'eliminar', 'ga-peligro');
  const bRecargar = boton('Recargar', 'recargar', 'ga-llano', true);
  const cuenta = el('span', { class: 'ga-cuenta', 'aria-live': 'polite' });
  const bSoltarSeleccion = boton('Quitar selección', 'cerrar', 'ga-llano', true);
  const buscar = el('input', { type: 'search', class: 'ga-buscar', placeholder: 'Buscar en esta carpeta', 'aria-label': 'Buscar en esta carpeta y sus subcarpetas', autocomplete: 'off' });
  const barraGeneral = el('div', { class: 'ga-barra' }, bSubir, bSubirCarpeta, bNueva, el('span', { class: 'ga-estira' }), el('label', { class: 'ga-caja-buscar' }, icono('buscar'), buscar), bRecargar);
  const barraSeleccion = el('div', { class: 'ga-barra ga-barra-sel', hidden: true }, bSoltarSeleccion, cuenta, el('span', { class: 'ga-estira' }), bDescargar, bRenombrar, bMover, bCopiar, bEliminar);
  const aviso = el('p', { class: 'ga-aviso', role: 'status', hidden: true });
  const ruta = el('nav', { class: 'ga-ruta', 'aria-label': 'Carpeta abierta' });
  const arbol = el('nav', { class: 'ga-arbol', 'aria-label': 'Carpetas' });
  const cabecera = el('div', { class: 'ga-cab' });
  const lista = el('div', { class: 'ga-lista', tabindex: '-1' });
  const soltar = el('div', { class: 'ga-soltar', hidden: true }, icono('subir'), el('span'));
  const panel = el('div', { class: 'ga-panel' }, cabecera, lista, soltar);
  const pie = el('p', { class: 'ga-pie' });
  const progresoTexto = el('span');
  const progresoBarra = el('progress', { max: 100, value: 0 });
  const progreso = el('div', { class: 'ga-progreso', role: 'status', hidden: true }, progresoTexto, progresoBarra);
  const menu = el('div', { class: 'ga-menu', role: 'menu', hidden: true });
  const dialogo = el('dialog', { class: 'ga-dialogo' });
  const caja = el(
    'div',
    { class: 'ga' },
    barraGeneral,
    barraSeleccion,
    aviso,
    ruta,
    el('div', { class: 'ga-cuerpo' }, arbol, panel),
    progreso,
    pie,
    inputArchivos,
    inputCarpeta,
    menu,
    dialogo,
  );
  raizDom.replaceChildren(caja);

  /* --- el foco, en su sitio --- */
  /** Cómo encontrar, tras repintar, lo que tiene el foco ahora. */
  function recordarFoco(): (() => HTMLElement | null | undefined) | null {
    const a = document.activeElement as HTMLElement | null;
    if (!a || !caja.contains(a)) return null;
    const buscarEn = (donde: HTMLElement, selector: string, igual: (e: HTMLElement) => boolean) =>
      [...donde.querySelectorAll<HTMLElement>(selector)].find(igual);
    const fila = a.closest<HTMLElement>('.ga-fila');
    if (fila) {
      const de = fila.dataset.ruta;
      const cual = a.matches('.ga-check') ? '.ga-check' : a.matches('.ga-c-mas') ? '.ga-c-mas' : '.ga-nombre';
      return () => buscarEn(lista, '.ga-fila', (f) => f.dataset.ruta === de)?.querySelector<HTMLElement>(cual);
    }
    if (arbol.contains(a)) {
      const de = a.closest<HTMLElement>('.ga-nodo')?.dataset.destino;
      const cual = a.matches('.ga-plegar') ? '.ga-plegar' : '.ga-nodo-nombre';
      return () => buscarEn(arbol, '.ga-nodo', (n) => n.dataset.destino === de)?.querySelector<HTMLElement>(cual);
    }
    if (cabecera.contains(a)) {
      const i = [...cabecera.querySelectorAll('input, button')].indexOf(a);
      return () => cabecera.querySelectorAll<HTMLElement>('input, button')[i];
    }
    if (ruta.contains(a)) {
      const de = a.dataset.destino;
      return () => buscarEn(ruta, '.ga-miga', (m) => m.dataset.destino === de);
    }
    return () => a;
  }

  /** Repinta sin perder el foco: si lo que lo tenía ya no está, va a la primera fila o a la lista. */
  function conFoco(pintado: () => void): void {
    const volver = recordarFoco();
    pintado();
    if (!volver) return;
    const e = volver();
    const destino = e?.isConnected && !e.closest('[hidden]') ? e : (lista.querySelector<HTMLElement>('.ga-nombre') ?? lista);
    if (destino !== document.activeElement) destino.focus({ preventScroll: true });
  }

  function enfocarFila(de: string): void {
    [...lista.querySelectorAll<HTMLElement>('.ga-fila')].find((f) => f.dataset.ruta === de)?.querySelector<HTMLElement>('.ga-nombre')?.focus();
  }

  /* --- avisos y diálogos --- */
  let relojAviso = 0;
  function avisar(texto: string, mal = false): void {
    window.clearTimeout(relojAviso);
    aviso.textContent = texto;
    aviso.hidden = !texto;
    aviso.classList.toggle('ga-mal', mal);
    if (!mal && texto) relojAviso = window.setTimeout(() => (aviso.hidden = true), 5000);
  }
  const motivo = (e: unknown) => (e instanceof Error && e.message ? e.message : 'No se ha podido completar.');

  interface Opcion {
    texto: string;
    valor: string;
    clase?: string;
  }
  /** Un diálogo; devuelve el botón elegido, o '' al cerrarlo. */
  function preguntar(titulo: string, cuerpo: Hijo[], botones: Opcion[], alAbrir?: (f: HTMLFormElement) => void, validar?: (valor: string) => string | null): Promise<string> {
    return new Promise((resolve) => {
      const error = el('p', { class: 'ga-mal ga-error', role: 'alert', hidden: true });
      const pieBotones = el(
        'div',
        { class: 'ga-botones' },
        ...botones.map((b) => el('button', { type: 'submit', class: `ga-btn ${b.clase ?? ''}`, value: b.valor }, b.texto)),
      );
      const forma = el('form', { method: 'dialog' }, el('h2', {}, titulo), ...cuerpo, error, pieBotones);
      // Intro en un campo vale por el botón principal, no por el primero.
      forma.addEventListener('keydown', (e) => {
        if (e.key !== 'Enter' || !(e.target instanceof HTMLInputElement) || e.target.type === 'radio') return;
        e.preventDefault();
        forma.querySelector<HTMLButtonElement>('button.ga-principal')?.click();
      });
      let elegido = '';
      forma.addEventListener('submit', (e) => {
        e.preventDefault();
        const valor = ((e as SubmitEvent).submitter as HTMLButtonElement | null)?.value ?? '';
        const mal = valor && validar ? validar(valor) : null;
        if (mal) {
          error.textContent = mal;
          error.hidden = false;
          return;
        }
        elegido = valor;
        dialogo.close();
      });
      dialogo.replaceChildren(forma);
      dialogo.onclose = () => resolve(elegido);
      dialogo.showModal();
      alAbrir?.(forma);
    });
  }
  const CANCELAR = { texto: 'Cancelar', valor: '' };

  /* --- datos --- */
  async function refrescar(): Promise<void> {
    try {
      datos = await fuente.listar();
      indice = indexar(datos);
      fallo = '';
    } catch (e) {
      fallo = motivo(e);
    }
    cargado = true;
    while (actual && !indice.has(actual)) actual = padre(actual);
    for (const r of [...seleccion]) if (!filaDe(r)) seleccion.delete(r);
    pintar();
  }

  /** Ejecuta un cambio, avisa y vuelve a leer. */
  async function cambiar(hecho: string, accion: () => Promise<void>, subida = false): Promise<void> {
    caja.classList.add('ga-ocupado');
    try {
      await accion();
      avisar(hecho);
      seleccion.clear();
      op.alCambiar?.(subida);
    } catch (e) {
      avisar(motivo(e), true);
    } finally {
      caja.classList.remove('ga-ocupado');
      await refrescar();
    }
  }

  /* --- pintar --- */
  function abrir(carpeta: string): void {
    actual = carpeta;
    seleccion.clear();
    busqueda = '';
    buscar.value = '';
    visibles = TANDA;
    for (let p = carpeta; p; p = padre(p)) abiertas.add(p);
    op.alAbrir?.(carpeta);
    pintar();
    lista.scrollTop = 0;
  }

  function filasVisibles(): Fila[] {
    let filas: Fila[];
    if (busqueda) {
      const q = busqueda.toLocaleLowerCase('es');
      filas = [];
      for (const [p, hijos] of indice) {
        if (actual && !dentroDe(p, actual)) continue;
        for (const f of hijos) if (f.nombre.toLocaleLowerCase('es').includes(q)) filas.push(f);
      }
    } else filas = [...(indice.get(actual) ?? [])];
    const signo = inverso ? -1 : 1;
    return filas.sort((a, b) => {
      // Las carpetas, siempre antes.
      if (a.carpeta !== b.carpeta) return a.carpeta ? -1 : 1;
      const d = orden === 'nombre' ? 0 : a[orden] - b[orden];
      return signo * (d || comparar.compare(a.nombre, b.nombre));
    });
  }

  function pintarRuta(): void {
    const partes = actual ? actual.split('/') : [];
    const trozos: Node[] = [];
    let acumulado = '';
    for (let i = -1; i < partes.length; i += 1) {
      if (i >= 0) acumulado = unir(acumulado, partes[i]);
      const destino = acumulado;
      const texto = i < 0 ? op.raiz! : partes[i];
      const b = el('button', { type: 'button', class: 'ga-miga', 'aria-current': i === partes.length - 1 ? 'location' : null, 'data-destino': destino }, texto);
      b.addEventListener('click', () => abrir(destino));
      if (i >= 0) trozos.push(icono('flecha', 'ga-sep'));
      trozos.push(b);
    }
    ruta.replaceChildren(...trozos);
  }

  function nodoArbol(carpeta: string, nivel: number): HTMLElement {
    const hijas = (indice.get(carpeta) ?? []).filter((f) => f.carpeta).sort((a, b) => comparar.compare(a.nombre, b.nombre));
    const abierta = abiertas.has(carpeta);
    const plegar = el(
      'button',
      { type: 'button', class: 'ga-plegar', 'aria-expanded': abierta ? 'true' : 'false', 'aria-label': `${abierta ? 'Plegar' : 'Desplegar'} ${carpeta ? nombreDe(carpeta) : op.raiz}`, disabled: !hijas.length },
      hijas.length ? icono('flecha') : null,
    );
    plegar.addEventListener('click', () => {
      if (abierta) abiertas.delete(carpeta);
      else abiertas.add(carpeta);
      conFoco(pintarArbol);
    });
    const nombre = el(
      'button',
      { type: 'button', class: 'ga-nodo-nombre', 'aria-current': carpeta === actual ? 'true' : null, title: carpeta ? nombreDe(carpeta) : op.raiz },
      icono('carpeta', 'ga-ico-carpeta'),
      el('span', {}, carpeta ? nombreDe(carpeta) : op.raiz!),
    );
    nombre.addEventListener('click', () => abrir(carpeta));
    const fila = el('div', { class: 'ga-nodo', 'data-destino': carpeta }, plegar, nombre);
    fila.style.paddingLeft = `${nivel * 14 + 4}px`;
    const nodo = el('div', {}, fila);
    if (abierta) for (const h of hijas) nodo.append(nodoArbol(h.ruta, nivel + 1));
    return nodo;
  }

  function pintarArbol(): void {
    const y = arbol.scrollTop;
    arbol.replaceChildren(nodoArbol('', 0));
    arbol.scrollTop = y;
  }

  function pintarCabecera(filas: Fila[]): void {
    const todo = el('input', { type: 'checkbox', 'aria-label': 'Seleccionar todo' });
    todo.checked = filas.length > 0 && filas.every((f) => seleccion.has(f.ruta));
    todo.indeterminate = !todo.checked && seleccion.size > 0;
    todo.addEventListener('change', () => {
      if (todo.checked) filas.forEach((f) => seleccion.add(f.ruta));
      else seleccion.clear();
      pintarSeleccion();
    });
    const columna = (id: Orden, texto: string, clase: string) => {
      const b = el('button', { type: 'button', class: `ga-col ${clase}`, 'aria-pressed': orden === id ? 'true' : 'false' }, texto);
      if (orden === id) b.append(el('span', { class: 'ga-sentido', 'aria-hidden': 'true' }, inverso ? '↓' : '↑'));
      b.addEventListener('click', () => {
        if (orden === id) inverso = !inverso;
        else {
          orden = id;
          inverso = id !== 'nombre';
        }
        pintar();
      });
      return b;
    };
    cabecera.replaceChildren(el('label', { class: 'ga-marca' }, todo), columna('nombre', 'Nombre', 'ga-c-nombre'), columna('bytes', 'Tamaño', 'ga-c-tam'), columna('fecha', 'Modificado', 'ga-c-fecha'), el('span', { class: 'ga-c-mas' }));
  }

  function nodoFila(f: Fila): HTMLElement {
    const marca = el('input', { type: 'checkbox', 'aria-label': `Seleccionar ${f.nombre}`, class: 'ga-check' });
    marca.checked = seleccion.has(f.ruta);
    const tipo = f.carpeta ? 'carpeta' : IMAGENES.test(f.nombre) ? 'imagen' : TEXTOS.test(f.nombre) ? 'codigo' : 'archivo';
    const nombre = el('button', { type: 'button', class: 'ga-nombre', title: f.ruta }, icono(tipo, f.carpeta ? 'ga-ico-carpeta' : ''));
    const texto = el('span', { class: 'ga-texto' }, el('span', { class: 'ga-n' }, f.nombre));
    if (busqueda) texto.append(el('span', { class: 'ga-donde' }, `en ${nombreCarpeta(padre(f.ruta))}`));
    // En el móvil no hay columnas: el tamaño y la fecha van bajo el nombre.
    texto.append(el('span', { class: 'ga-detalle' }, f.carpeta ? plural(f.dentro, 'archivo', 'archivos') : `${tamano(f.bytes)} · ${fecha(f.fecha)}`));
    nombre.append(texto);
    if (!f.carpeta && protegido(f.ruta)) nombre.append(el('span', { class: 'ga-nota', title: 'Texto legal: no se puede cambiar' }, icono('candado'), 'Protegido'));
    if (f.ruta === datos.inicio) nombre.append(el('span', { class: 'ga-nota ga-inicio' }, 'Inicio'));
    const mas = boton(`Acciones para ${f.nombre}`, 'puntos', 'ga-llano ga-c-mas', true);
    mas.setAttribute('aria-haspopup', 'menu');
    const fila = el(
      'div',
      { class: 'ga-fila', 'data-ruta': f.ruta, 'data-destino': f.carpeta ? f.ruta : null, draggable: soloLectura() || intocable(f.ruta) ? null : 'true', 'aria-selected': seleccion.has(f.ruta) ? 'true' : 'false' },
      el('label', { class: 'ga-marca' }, marca),
      nombre,
      el('span', { class: 'ga-c-tam' }, f.carpeta ? plural(f.dentro, 'archivo', 'archivos') : tamano(f.bytes)),
      el('span', { class: 'ga-c-fecha' }, fecha(f.fecha)),
      mas,
    );
    return fila;
  }

  function pintarLista(): void {
    const filas = filasVisibles();
    pintarCabecera(filas);
    if (!cargado) lista.replaceChildren(el('p', { class: 'ga-vacio' }, 'Cargando…'));
    else if (fallo) lista.replaceChildren(el('p', { class: 'ga-vacio ga-mal' }, fallo));
    else if (!filas.length) {
      lista.replaceChildren(
        el('p', { class: 'ga-vacio' }, busqueda ? 'Sin resultados.' : soloLectura() ? 'Carpeta vacía.' : 'Carpeta vacía. Arrastra archivos aquí o usa «Subir archivos».'),
      );
    } else {
      const nodos: Node[] = filas.slice(0, visibles).map(nodoFila);
      if (filas.length > visibles) {
        const mas = el('button', { type: 'button', class: 'ga-btn ga-mas-filas' }, `Mostrar más (${(filas.length - visibles).toLocaleString('es-ES')})`);
        mas.addEventListener('click', () => {
          visibles += TANDA;
          pintarLista();
        });
        nodos.push(mas);
      }
      lista.replaceChildren(...nodos);
    }
    const bytes = filas.reduce((n, f) => n + f.bytes, 0);
    pie.textContent = cargado && !fallo ? `${plural(filas.length, 'elemento', 'elementos')} · ${tamano(bytes)}${soloLectura() ? '' : ` · Los archivos se subirán a ${nombreCarpeta(actual)}`}` : '';
  }

  /** Lo que cambia al seleccionar, sin volver a crear la lista. */
  function pintarSeleccion(): void {
    const n = seleccion.size;
    for (const fila of lista.querySelectorAll<HTMLElement>('.ga-fila')) {
      const si = seleccion.has(fila.dataset.ruta!);
      fila.setAttribute('aria-selected', si ? 'true' : 'false');
      fila.querySelector<HTMLInputElement>('.ga-check')!.checked = si;
    }
    conFoco(() => {
      pintarCabecera(filasVisibles());
      barraGeneral.hidden = n > 0;
      barraSeleccion.hidden = n === 0;
    });
    cuenta.textContent = plural(n, 'seleccionado', 'seleccionados');
    const rutas = [...seleccion];
    const tocable = !soloLectura() && !rutas.some(intocable);
    bRenombrar.hidden = soloLectura() || n !== 1;
    bRenombrar.disabled = !tocable;
    bMover.hidden = bEliminar.hidden = bCopiar.hidden = soloLectura();
    bMover.disabled = bEliminar.disabled = !tocable;
    const candado = !soloLectura() && !tocable ? 'Los textos legales no se pueden cambiar.' : '';
    for (const b of [bRenombrar, bMover, bEliminar]) b.title = candado || b.textContent || '';
  }

  function pintar(): void {
    for (const b of [bSubir, bSubirCarpeta, bNueva]) b.hidden = soloLectura();
    conFoco(() => {
      pintarRuta();
      pintarArbol();
      pintarLista();
      pintarSeleccion();
    });
  }

  /* --- acciones --- */
  function descargar(rutas: string[]): void {
    const unaCarpeta = rutas.length === 1 && !!filaDe(rutas[0])?.carpeta;
    const base = rutas.length === 1 ? padre(rutas[0]) : actual;
    const a = el('a', { href: fuente.urlDescarga(rutas, base, unaCarpeta), download: '' });
    caja.append(a);
    a.click();
    a.remove();
  }

  async function nuevaCarpeta(): Promise<void> {
    const campo = el('input', { type: 'text', class: 'ga-campo', 'aria-label': 'Nombre de la carpeta', autocomplete: 'off', spellcheck: 'false' });
    const existe = () => (indice.get(actual) ?? []).some((f) => f.nombre === campo.value.trim());
    const si = await preguntar(
      'Nueva carpeta',
      [el('p', {}, `Se crea dentro de ${nombreCarpeta(actual)}.`), campo],
      [CANCELAR, { texto: 'Crear', valor: 'si', clase: 'ga-principal' }],
      () => campo.focus(),
      () => nombreValido(campo.value) ?? (existe() ? 'Ya existe un archivo o una carpeta con ese nombre.' : null),
    );
    if (!si) return;
    const destino = unir(actual, campo.value.trim());
    await cambiar('Carpeta creada.', () => fuente.crearCarpeta(destino));
    enfocarFila(destino);
  }

  async function renombrar(origen: string): Promise<void> {
    const viejo = nombreDe(origen);
    const campo = el('input', { type: 'text', class: 'ga-campo', value: viejo, 'aria-label': 'Nombre nuevo', autocomplete: 'off', spellcheck: 'false' });
    const existe = () => (indice.get(padre(origen)) ?? []).some((f) => f.nombre === campo.value.trim() && f.ruta !== origen);
    const si = await preguntar(
      'Renombrar',
      [campo],
      [CANCELAR, { texto: 'Guardar', valor: 'si', clase: 'ga-principal' }],
      () => {
        campo.focus();
        const punto = viejo.lastIndexOf('.');
        campo.setSelectionRange(0, punto > 0 ? punto : viejo.length);
      },
      () => nombreValido(campo.value) ?? (existe() ? 'Ya existe un archivo o una carpeta con ese nombre.' : null),
    );
    const nuevo = campo.value.trim();
    if (!si || nuevo === viejo) return;
    const destino = unir(padre(origen), nuevo);
    await cambiar('Nombre cambiado.', () => fuente.mover([{ from: origen, to: destino }], false));
    enfocarFila(destino);
  }

  async function eliminar(rutas: string[]): Promise<void> {
    const filas = rutas.map(filaDe).filter((f): f is Fila => !!f);
    const dentro = filas.reduce((n, f) => n + (f.carpeta ? f.dentro : 1), 0);
    const si = await preguntar(
      rutas.length === 1 ? `¿Eliminar «${nombreDe(rutas[0])}»?` : `¿Eliminar ${plural(rutas.length, 'elemento', 'elementos')}?`,
      [
        filas.some((f) => f.carpeta) ? el('p', {}, `Las carpetas se eliminan con todo su contenido: ${plural(dentro, 'archivo', 'archivos')}.`) : el('p', {}, 'Antes se guarda una copia de la web.'),
        rutas.length > 1 ? el('ul', { class: 'ga-nombres' }, ...rutas.slice(0, 12).map((r) => el('li', {}, nombreDe(r))), rutas.length > 12 ? el('li', {}, `y ${rutas.length - 12} más`) : null) : null,
      ],
      [CANCELAR, { texto: 'Eliminar', valor: 'si', clase: 'ga-peligro' }],
    );
    if (si) await cambiar(rutas.length === 1 ? 'Eliminado.' : `${plural(rutas.length, 'elemento', 'elementos')} eliminados.`, () => fuente.eliminar(rutas));
  }

  /** Árbol de carpetas para elegir un destino. */
  async function elegirCarpeta(titulo: string, verbo: string, excluidas: string[]): Promise<string | null> {
    const todas = ['', ...[...indice.keys()].filter(Boolean).sort((a, b) => comparar.compare(a, b))];
    const validas = todas.filter((c) => !excluidas.some((x) => dentroDe(c, x)));
    const opciones = validas.map((c) => {
      const radio = el('input', { type: 'radio', name: 'destino', value: c, checked: c === actual });
      const linea = el('label', { class: 'ga-destino' }, radio, icono('carpeta', 'ga-ico-carpeta'), el('span', {}, c ? nombreDe(c) : op.raiz!));
      linea.style.paddingLeft = `${(c ? c.split('/').length : 0) * 16 + 6}px`;
      return linea;
    });
    let elegido: string | null = null;
    const si = await preguntar(
      titulo,
      [el('div', { class: 'ga-destinos' }, ...opciones)],
      [CANCELAR, { texto: verbo, valor: 'si', clase: 'ga-principal' }],
      // El foco, en la carpeta marcada y no en la primera: las flechas parten de ella.
      (f) => f.querySelector<HTMLInputElement>('input:checked')?.focus(),
      () => {
        elegido = dialogo.querySelector<HTMLInputElement>('input[name="destino"]:checked')?.value ?? null;
        return elegido === null ? 'Elige una carpeta.' : null;
      },
    );
    return si ? elegido : null;
  }

  /** «foto.jpg» → «foto (copia).jpg», sin pisar lo que ya hay. */
  function libre(carpeta: string, nombre: string): string {
    const ocupados = new Set((indice.get(carpeta) ?? []).map((f) => f.nombre));
    const punto = nombre.lastIndexOf('.');
    const [base, ext] = punto > 0 ? [nombre.slice(0, punto), nombre.slice(punto)] : [nombre, ''];
    for (let i = 1; ; i += 1) {
      const candidato = `${base} (copia${i > 1 ? ` ${i}` : ''})${ext}`;
      if (!ocupados.has(candidato)) return candidato;
    }
  }

  async function llevar(rutas: string[], destino: string, copia: boolean): Promise<void> {
    const items: Par[] = [];
    const chocan: string[] = [];
    let carpetaChoca = false;
    for (const origen of rutas) {
      if (dentroDe(destino, origen)) return avisar('No se puede poner una carpeta dentro de sí misma.', true);
      let to = unir(destino, nombreDe(origen));
      if (to === origen) {
        if (!copia) continue;
        to = unir(destino, libre(destino, nombreDe(origen)));
      } else if (filaDe(to)) {
        chocan.push(nombreDe(origen));
        if (filaDe(to)!.carpeta) carpetaChoca = true;
      }
      items.push({ from: origen, to });
    }
    if (!items.length) return;
    let sobrescribir = false;
    if (chocan.length) {
      const r = await preguntar(
        'Ya hay archivos con ese nombre',
        [
          el('p', {}, `En ${nombreCarpeta(destino)} ya existe: ${chocan.slice(0, 5).join(', ')}${chocan.length > 5 ? '…' : ''}`),
          carpetaChoca ? el('p', { class: 'ga-mal' }, 'Una carpeta se sustituye entera, con su contenido.') : null,
        ],
        [CANCELAR, { texto: 'Sustituir', valor: 'si', clase: 'ga-peligro' }],
      );
      if (!r) return;
      sobrescribir = true;
    }
    const que = plural(items.length, 'elemento', 'elementos');
    const hecho = `${copia ? 'copiado' : 'movido'}${items.length === 1 ? '' : 's'}`;
    await cambiar(`${que} ${hecho} a ${nombreCarpeta(destino)}.`, () =>
      copia ? fuente.copiar(items, sobrescribir) : fuente.mover(items, sobrescribir),
    );
  }

  async function moverOCopiar(rutas: string[], copia: boolean): Promise<void> {
    const carpetas = rutas.filter((r) => filaDe(r)?.carpeta);
    const destino = await elegirCarpeta(copia ? 'Copiar a…' : 'Mover a…', copia ? 'Copiar aquí' : 'Mover aquí', carpetas);
    if (destino !== null) await llevar(rutas, destino, copia);
  }

  async function editar(archivo: string): Promise<void> {
    let texto: string;
    try {
      texto = await fuente.leer(archivo);
    } catch (e) {
      return avisar(motivo(e), true);
    }
    const mirar = soloLectura() || protegido(archivo);
    const area = el('textarea', { class: 'ga-editor', spellcheck: 'false', 'aria-label': `Contenido de ${nombreDe(archivo)}`, readonly: mirar });
    area.value = texto;
    dialogo.classList.add('ga-ancho');
    // Cerrar con Escape o sin guardar no puede perder lo escrito sin avisar.
    const salir = (e: Event) => {
      if (!mirar && area.value !== texto && !window.confirm('¿Salir sin guardar los cambios?')) e.preventDefault();
    };
    dialogo.addEventListener('cancel', salir);
    const si = await preguntar(
      nombreDe(archivo),
      [area],
      mirar ? [{ texto: 'Cerrar', valor: '', clase: 'ga-principal' }] : [{ texto: 'Cerrar', valor: 'cerrar' }, { texto: 'Guardar', valor: 'si', clase: 'ga-principal' }],
      () => area.focus(),
      (v) => (v === 'cerrar' && area.value !== texto && !window.confirm('¿Salir sin guardar los cambios?') ? 'Los cambios siguen sin guardar.' : null),
    );
    dialogo.removeEventListener('cancel', salir);
    dialogo.classList.remove('ga-ancho');
    if (si === 'si' && area.value !== texto) await cambiar('Archivo guardado.', () => fuente.guardar(archivo, area.value));
  }

  /** Las imágenes de la carpeta, una detrás de otra. */
  async function ver(ruta: string): Promise<void> {
    const imagenes = filasVisibles().filter((f) => !f.carpeta && VISIBLES.test(f.nombre));
    let i = Math.max(0, imagenes.findIndex((f) => f.ruta === ruta));
    const img = el('img', { class: 'ga-imagen', alt: '' });
    const nota = el('p', { class: 'ga-tenue' });
    const poner = (n: number) => {
      i = (n + imagenes.length) % imagenes.length;
      const f = imagenes[i];
      img.src = fuente.urlImagen!(f.ruta);
      img.alt = f.nombre;
      nota.textContent = `${f.nombre} · ${tamano(f.bytes)}${imagenes.length > 1 ? ` · ${i + 1} de ${imagenes.length}` : ''}`;
    };
    const anterior = boton('Anterior', 'flecha', 'ga-anterior');
    const siguiente = boton('Siguiente', 'flecha');
    anterior.addEventListener('click', () => poner(i - 1));
    siguiente.addEventListener('click', () => poner(i + 1));
    poner(i);
    dialogo.classList.add('ga-ancho');
    const si = await preguntar(
      'Vista previa',
      [img, nota, imagenes.length > 1 ? el('div', { class: 'ga-botones' }, anterior, siguiente) : null],
      [{ texto: 'Cerrar', valor: '' }, { texto: 'Descargar', valor: 'si', clase: 'ga-principal' }],
    );
    dialogo.classList.remove('ga-ancho');
    if (si) descargar([imagenes[i].ruta]);
  }

  function abrirFila(f: Fila): void {
    if (f.carpeta) return abrir(f.ruta);
    if (fuente.urlImagen && VISIBLES.test(f.nombre)) return void ver(f.ruta);
    if (esEditable(f.nombre, f.bytes)) void editar(f.ruta);
    else descargar([f.ruta]);
  }

  /* --- subir --- */
  let subiendo = false;
  async function subir(entradas: Subida[], carpeta: string): Promise<void> {
    if (soloLectura() || !entradas.length) return;
    if (subiendo) return avisar('Espera a que termine la subida en curso.', true);
    if (entradas.length === 1 && /\.zip$/i.test(entradas[0].ruta) && fuente.extraer && (fuente.puedeExtraer?.(carpeta) ?? true)) {
      const zip = entradas[0].archivo;
      const sustituible = !carpeta && !!fuente.puedeSustituir && datos.archivos.length > 0;
      const r = await preguntar(
        `«${zip.name}» es un ZIP`,
        [el('p', {}, `Puedes extraer su contenido en ${nombreCarpeta(carpeta)} o guardar el ZIP sin extraer.`)],
        [
          CANCELAR,
          { texto: 'Guardar el ZIP', valor: 'tal' },
          ...(sustituible ? [{ texto: 'Sustituir toda la web', valor: 'sustituir', clase: 'ga-peligro' }] : []),
          { texto: 'Extraer', valor: 'extraer', clase: 'ga-principal' },
        ],
      );
      if (!r) return;
      if (r !== 'tal') return cambiar(`ZIP extraído en ${nombreCarpeta(carpeta)}.`, () => fuente.extraer!(carpeta, zip, r === 'sustituir'), true);
    }
    // En una web vacía, arrastrar la carpeta de la web sube su contenido, no la carpeta.
    if (!carpeta && !datos.archivos.length) entradas = sinCarpetaComun(entradas);
    const grandes = entradas.filter((e) => op.maxArchivo && e.archivo.size > op.maxArchivo);
    let porSubir = entradas.filter((e) => !grandes.includes(e)).map((e) => ({ ...e, ruta: unir(carpeta, e.ruta) }));
    const prot = porSubir.filter((e) => protegido(e.ruta));
    porSubir = porSubir.filter((e) => !prot.includes(e));
    const hay = new Set(datos.archivos.map((a) => a.ruta));
    const chocan = porSubir.filter((e) => hay.has(e.ruta));
    if (chocan.length) {
      const r = await preguntar(
        chocan.length === 1 ? 'Ya existe un archivo con ese nombre' : `Ya existen ${chocan.length} archivos`,
        [
          el('p', {}, `Carpeta de destino: ${nombreCarpeta(carpeta)}.`),
          el('ul', { class: 'ga-nombres' }, ...chocan.slice(0, 8).map((e) => el('li', {}, e.ruta)), chocan.length > 8 ? el('li', {}, `y ${chocan.length - 8} más`) : null),
        ],
        [CANCELAR, ...(chocan.length < porSubir.length ? [{ texto: 'Omitir', valor: 'omitir' }] : []), { texto: 'Sustituir', valor: 'si', clase: 'ga-principal' }],
      );
      if (!r) return;
      if (r === 'omitir') porSubir = porSubir.filter((e) => !hay.has(e.ruta));
    }
    const notas = [
      grandes.length ? `${plural(grandes.length, 'archivo supera', 'archivos superan')} el máximo de ${tamano(op.maxArchivo!)}` : '',
      prot.length ? `${plural(prot.length, 'texto legal no se cambia', 'textos legales no se cambian')}` : '',
    ].filter(Boolean);
    if (!porSubir.length) return avisar(notas.join('. ') || 'No hay archivos para subir.', true);
    subiendo = true;
    progreso.hidden = false;
    const contar = (hechos: number) => {
      progresoTexto.textContent = `Subiendo a ${nombreCarpeta(carpeta)}: ${hechos} de ${porSubir.length}`;
      progresoBarra.value = (hechos / porSubir.length) * 100;
    };
    contar(0);
    try {
      const { fallos } = await fuente.subir(porSubir, contar);
      const bien = porSubir.length - fallos.length;
      if (fallos.length) notas.unshift(`${plural(fallos.length, 'archivo no se ha subido', 'archivos no se han subido')} (${fallos[0].ruta}: ${fallos[0].motivo})`);
      avisar([`${plural(bien, 'archivo subido', 'archivos subidos')} a ${nombreCarpeta(carpeta)}`, ...notas].join('. ') + '.', fallos.length > 0 || notas.length > 0);
      if (bien > 0) op.alCambiar?.(true);
    } catch (e) {
      avisar(motivo(e), true);
    } finally {
      subiendo = false;
      progreso.hidden = true;
      await refrescar();
    }
  }

  /* --- menú de una fila --- */
  /** Lo que tenía el foco al abrir el menú: ahí vuelve al cerrarlo. */
  let origenMenu: HTMLElement | null = null;
  function cerrarMenu(): void {
    const volver = menu.contains(document.activeElement);
    menu.hidden = true;
    if (volver) origenMenu?.focus({ preventScroll: true });
  }
  function abrirMenu(x: number, y: number, rutas: string[]): void {
    const activo = document.activeElement as HTMLElement | null;
    if (!menu.contains(activo)) origenMenu = activo;
    const una = rutas.length === 1 ? filaDe(rutas[0]) : undefined;
    const tocable = !rutas.some(intocable);
    const opciones: [string, keyof typeof TRAZOS, () => void, boolean?][] = [];
    if (una?.carpeta) opciones.push(['Abrir', 'abrir', () => abrir(una.ruta)]);
    else if (una && fuente.urlImagen && VISIBLES.test(una.nombre)) opciones.push(['Ver', 'imagen', () => void ver(una.ruta)]);
    else if (una && esEditable(una.nombre, una.bytes)) opciones.push([soloLectura() || protegido(una.ruta) ? 'Ver' : 'Editar', 'editar', () => void editar(una.ruta)]);
    opciones.push(['Descargar', 'descargar', () => descargar(rutas)]);
    if (!soloLectura()) {
      if (una) opciones.push(['Renombrar', 'renombrar', () => void renombrar(una.ruta), !tocable]);
      opciones.push(['Mover a…', 'mover', () => void moverOCopiar(rutas, false), !tocable]);
      opciones.push(['Copiar a…', 'copiar', () => void moverOCopiar(rutas, true)]);
      opciones.push(['Eliminar', 'eliminar', () => void eliminar(rutas), !tocable]);
    }
    menu.replaceChildren(
      ...opciones.map(([texto, ico, hacer, apagado]) => {
        const b = boton(texto, ico, ico === 'eliminar' ? 'ga-peligro' : '');
        b.setAttribute('role', 'menuitem');
        b.disabled = !!apagado;
        b.addEventListener('click', () => {
          cerrarMenu();
          hacer();
        });
        return b;
      }),
    );
    menu.hidden = false;
    const marco = caja.getBoundingClientRect();
    menu.style.left = `${Math.max(4, Math.min(x - marco.left, marco.width - menu.offsetWidth - 4))}px`;
    const abajo = y + menu.offsetHeight > window.innerHeight - 8;
    menu.style.top = `${Math.max(0, y - marco.top - (abajo ? menu.offsetHeight : 0))}px`;
    menu.querySelector<HTMLButtonElement>('button:not(:disabled)')?.focus();
  }
  menu.addEventListener('keydown', (e) => {
    if (e.key === 'Tab') return cerrarMenu(); // El foco vuelve a la fila y el tabulador sigue desde ella.
    if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(e.key)) return;
    e.preventDefault();
    const botones = [...menu.querySelectorAll<HTMLButtonElement>('button:not(:disabled)')];
    const i = botones.indexOf(document.activeElement as HTMLButtonElement);
    const paso = e.key === 'Home' ? 0 : e.key === 'End' ? botones.length - 1 : (i + (e.key === 'ArrowDown' ? 1 : -1) + botones.length) % botones.length;
    botones[paso]?.focus();
  });

  /* --- eventos --- */
  const { signal } = vida;
  const elegidas = (origen: string): string[] => (seleccion.has(origen) ? [...seleccion] : [origen]);

  function marcar(rutaFila: string, e: MouseEvent | null): void {
    const enPantalla = filasVisibles().map((f) => f.ruta);
    if (e?.shiftKey && ancla && enPantalla.includes(ancla)) {
      const [a, b] = [enPantalla.indexOf(ancla), enPantalla.indexOf(rutaFila)].sort((x, y) => x - y);
      enPantalla.slice(a, b + 1).forEach((r) => seleccion.add(r));
    } else {
      if (seleccion.has(rutaFila)) seleccion.delete(rutaFila);
      else seleccion.add(rutaFila);
      ancla = rutaFila;
    }
    pintarSeleccion();
  }

  lista.addEventListener('click', (e) => {
    const objetivo = e.target as Element;
    const nodo = objetivo.closest<HTMLElement>('.ga-fila');
    if (!nodo) return;
    const f = filaDe(nodo.dataset.ruta!);
    if (!f) return;
    const conTecla = e.ctrlKey || e.metaKey || e.shiftKey;
    if (objetivo.closest('.ga-btn.ga-c-mas')) {
      const r = objetivo.closest('button')!.getBoundingClientRect();
      abrirMenu(r.right, r.bottom, elegidas(f.ruta));
    } else if (objetivo.matches('.ga-check')) marcar(f.ruta, e as MouseEvent);
    else if (objetivo.closest('.ga-marca')) return; // La etiqueta reenvía la pulsación a la casilla.
    else if (conTecla) marcar(f.ruta, e as MouseEvent);
    else if (objetivo.closest('.ga-nombre')) abrirFila(f);
    else marcar(f.ruta, null);
  });
  lista.addEventListener('dblclick', (e) => {
    const nodo = (e.target as Element).closest<HTMLElement>('.ga-fila');
    if (!nodo || (e.target as Element).closest('button, .ga-marca')) return;
    const f = filaDe(nodo.dataset.ruta!);
    if (f) abrirFila(f);
  });
  lista.addEventListener('contextmenu', (e) => {
    const nodo = (e.target as Element).closest<HTMLElement>('.ga-fila');
    if (!nodo) return;
    e.preventDefault();
    abrirMenu(e.clientX, e.clientY, elegidas(nodo.dataset.ruta!));
  });
  caja.addEventListener('keydown', (e) => {
    // Escape cierra lo del gestor, no el cajón o la ventana que lo contiene.
    if (dialogo.open) {
      if (e.key === 'Escape') e.stopPropagation();
      return;
    }
    const k = e.key;
    if (k === 'Escape') {
      if (!menu.hidden || seleccion.size) e.stopPropagation();
      if (!menu.hidden) cerrarMenu();
      else if (seleccion.size) {
        seleccion.clear();
        pintarSeleccion();
      }
      return;
    }
    if (e.target instanceof HTMLInputElement && e.target.type !== 'checkbox') return;
    const enFila = (e.target as Element).closest<HTMLElement>('.ga-fila');
    if ((k === 'ArrowDown' || k === 'ArrowUp') && (enFila || e.target === lista)) {
      e.preventDefault();
      const filas = [...lista.querySelectorAll<HTMLElement>('.ga-fila')];
      const i = enFila ? filas.indexOf(enFila) + (k === 'ArrowDown' ? 1 : -1) : 0;
      filas[Math.max(0, Math.min(filas.length - 1, i))]?.querySelector<HTMLButtonElement>('.ga-nombre')?.focus();
    } else if (k === 'Delete' && !soloLectura()) {
      const rutas = seleccion.size ? [...seleccion] : enFila ? [enFila.dataset.ruta!] : [];
      if (rutas.length && !rutas.some(intocable)) void eliminar(rutas);
    } else if (k === 'F2' && !soloLectura() && enFila && !intocable(enFila.dataset.ruta!)) void renombrar(enFila.dataset.ruta!);
    else if (k === 'Backspace' && actual && (enFila || e.target === lista)) abrir(padre(actual));
    else if ((e.ctrlKey || e.metaKey) && k.toLowerCase() === 'a' && (enFila || e.target === lista)) {
      e.preventDefault();
      filasVisibles().forEach((f) => seleccion.add(f.ruta));
      pintarSeleccion();
    }
  });
  document.addEventListener('click', (e) => {
    if (!menu.hidden && !menu.contains(e.target as Node) && !(e.target as Element).closest?.('.ga-c-mas')) cerrarMenu();
  }, { signal });
  window.addEventListener('resize', cerrarMenu, { signal });

  bSubir.addEventListener('click', () => inputArchivos.click());
  bSubirCarpeta.addEventListener('click', () => inputCarpeta.click());
  for (const input of [inputArchivos, inputCarpeta]) {
    input.addEventListener('change', () => {
      const entradas = deInput(input.files);
      input.value = '';
      void subir(entradas, actual);
    });
  }
  bNueva.addEventListener('click', () => void nuevaCarpeta());
  bRecargar.addEventListener('click', () => void refrescar());
  bSoltarSeleccion.addEventListener('click', () => {
    seleccion.clear();
    pintarSeleccion();
  });
  bDescargar.addEventListener('click', () => descargar([...seleccion]));
  bRenombrar.addEventListener('click', () => void renombrar([...seleccion][0]));
  bMover.addEventListener('click', () => void moverOCopiar([...seleccion], false));
  bCopiar.addEventListener('click', () => void moverOCopiar([...seleccion], true));
  bEliminar.addEventListener('click', () => void eliminar([...seleccion]));
  buscar.addEventListener('input', () => {
    busqueda = buscar.value.trim();
    visibles = TANDA;
    seleccion.clear();
    pintarLista();
    pintarSeleccion();
  });

  /* --- arrastrar y soltar --- */
  let arrastradas: string[] = [];
  const conArchivos = (e: DragEvent) => !!e.dataTransfer && Array.from(e.dataTransfer.types).includes('Files');
  /** La carpeta sobre la que se está: una fila, un nodo del árbol, una miga o la abierta. */
  const destinoDe = (e: Event) => (e.target as Element).closest<HTMLElement>('[data-destino]')?.dataset.destino ?? actual;
  let marcado: Element | null = null;
  const limpiarArrastre = () => {
    soltar.hidden = true;
    marcado?.classList.remove('ga-encima');
    marcado = null;
  };
  lista.addEventListener('dragstart', (e) => {
    const nodo = (e.target as Element).closest<HTMLElement>('.ga-fila');
    if (!nodo || !e.dataTransfer) return;
    arrastradas = elegidas(nodo.dataset.ruta!).filter((r) => !intocable(r));
    e.dataTransfer.setData('text/plain', arrastradas.join('\n'));
    e.dataTransfer.effectAllowed = 'copyMove';
  });
  caja.addEventListener('dragend', () => {
    arrastradas = [];
    limpiarArrastre();
  });
  caja.addEventListener('dragover', (e) => {
    if (soloLectura() || dialogo.open || (!conArchivos(e) && !arrastradas.length)) return;
    const enZona = (e.target as Element).closest('.ga-panel, .ga-arbol, .ga-ruta');
    if (!enZona) return;
    e.preventDefault();
    const destino = destinoDe(e);
    const nodo = (e.target as Element).closest('[data-destino]');
    if (nodo !== marcado) {
      marcado?.classList.remove('ga-encima');
      nodo?.classList.add('ga-encima');
      marcado = nodo;
    }
    soltar.hidden = !conArchivos(e);
    soltar.lastElementChild!.textContent = `Soltar para subir a ${nombreCarpeta(destino)}`;
    e.dataTransfer!.dropEffect = !conArchivos(e) && (e.ctrlKey || e.altKey) ? 'copy' : conArchivos(e) ? 'copy' : 'move';
  });
  caja.addEventListener('dragleave', (e) => {
    if (!caja.contains(e.relatedTarget as Node | null)) limpiarArrastre();
  });
  caja.addEventListener('drop', (e) => {
    if (soloLectura() || (!conArchivos(e) && !arrastradas.length)) return;
    e.preventDefault();
    const destino = destinoDe(e);
    limpiarArrastre();
    if (conArchivos(e)) void deArrastre(e.dataTransfer!).then((s) => subir(s, destino));
    else {
      const rutas = arrastradas.filter((r) => padre(r) !== destino);
      arrastradas = [];
      if (rutas.length) void llevar(rutas, destino, e.ctrlKey || e.altKey);
    }
  });
  // Soltar fuera de la lista no debe abrir el archivo y perder la página.
  for (const tipo of ['dragover', 'drop'] as const) {
    window.addEventListener(tipo, (e) => { if (conArchivos(e)) e.preventDefault(); }, { signal });
  }

  function aplicar(): void {
    bSubirCarpeta.hidden = soloLectura() || !('webkitdirectory' in inputCarpeta);
    if (op.soloLectura) avisar(op.soloLectura, true);
    pintar();
  }
  aplicar();
  void refrescar();

  return {
    refrescar,
    opciones(o) {
      const antes = op.soloLectura;
      op = { ...op, ...o };
      if (antes && !op.soloLectura) avisar('');
      aplicar();
    },
    destruir() {
      vida.abort();
      window.clearTimeout(relojAviso);
      if (dialogo.open) dialogo.close();
      raizDom.replaceChildren();
    },
  };
}
