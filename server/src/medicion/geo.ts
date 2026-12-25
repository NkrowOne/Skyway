/**
 * País y provincia aproximados de una IP, sin salir del servidor.
 *
 * Se parte de «IP to City Lite» de DB-IP (CC BY 4.0: la pantalla que lo use
 * tiene que enlazar a db-ip.com), que trae las coordenadas pero no la provincia:
 * sale del municipio más cercano (`server/medicion/municipios.bin`, de GeoNames,
 * CC BY 4.0). El fichero completo ocupa cientos de MB, así que se reduce a
 * tramos de países y provincias (`tools/geo.ts`, una vez al mes) y el resultado
 * se consulta en memoria con una búsqueda binaria.
 *
 * Formato: «GEO1», nº de zonas (u16), nº de tramos IPv4 e IPv6 (u32), las zonas
 * en texto separadas por comas («ES-M», «FR», '' = desconocida) y las cuatro
 * columnas: inicios IPv4 (u32), zonas IPv4 (u16), inicios IPv6 (los 64 bits
 * altos, dos u32) y zonas IPv6 (u16). Cada tramo llega hasta el siguiente.
 */
import fs from 'node:fs';
import net from 'node:net';
import readline from 'node:readline';
import type { Readable } from 'node:stream';
import { PROVINCIAS } from './provincias';

export interface Zona {
  /** Código ISO de dos letras, o null. */
  pais: string | null;
  /** Código de la provincia (`provincias.ts`), solo en España. */
  provincia: string | null;
}

export type Localizador = (ip: string) => Zona;

const NINGUNA: Zona = { pais: null, provincia: null };
const MARCA = 'GEO1';
const CABECERA = 4 + 2 + 4 + 4 + 4;

const v4 = (ip: string): number => ip.split('.').reduce((n, p) => n * 256 + Number(p), 0);

/** Los 64 bits altos de una IPv6, en dos mitades: por debajo del /64 es siempre la misma conexión. */
export function mitadAlta(ip: string): [number, number] {
  const [antes, despues] = ip.split('%', 1)[0].split('::');
  const grupos = (t: string | undefined): number[] =>
    (t ?? '').split(':').filter(Boolean).flatMap((g) => (g.includes('.') ? [v4(g) >>> 16, v4(g) & 0xffff] : [parseInt(g, 16)]));
  const a = grupos(antes);
  const d = grupos(despues);
  const g = despues === undefined ? a : [...a, ...Array<number>(Math.max(0, 8 - a.length - d.length)).fill(0), ...d];
  return [((g[0] << 16) | g[1]) >>> 0, ((g[2] << 16) | g[3]) >>> 0];
}

// ---------- consultar ----------

export function localizador(datos: Buffer): Localizador {
  if (datos.toString('latin1', 0, 4) !== MARCA) throw new Error('No es un fichero de zonas');
  const [n4, n6, largo] = [datos.readUInt32LE(6), datos.readUInt32LE(10), datos.readUInt32LE(14)];
  const zonas = datos.toString('latin1', CABECERA, CABECERA + largo).split(',').map((z): Zona => {
    const [pais, provincia] = z.split('-');
    return { pais: pais || null, provincia: provincia || null };
  });
  const i4 = CABECERA + largo;
  const z4 = i4 + n4 * 4;
  const i6 = z4 + n4 * 2;
  const z6 = i6 + n6 * 8;
  if (zonas.length !== datos.readUInt16LE(4) || datos.length !== z6 + n6 * 2) throw new Error('Fichero de zonas incompleto');

  /** El último tramo que empieza en la dirección o antes. */
  const buscar = (n: number, posterior: (i: number) => boolean): number => {
    let desde = 0;
    let hasta = n;
    while (desde < hasta) {
      const m = (desde + hasta) >>> 1;
      if (posterior(m)) hasta = m;
      else desde = m + 1;
    }
    return desde - 1;
  };
  return (ip) => {
    if (net.isIPv4(ip)) {
      const n = v4(ip);
      const i = buscar(n4, (m) => datos.readUInt32LE(i4 + m * 4) > n);
      return i < 0 ? NINGUNA : zonas[datos.readUInt16LE(z4 + i * 2)];
    }
    if (!net.isIPv6(ip)) return NINGUNA;
    const [a, b] = mitadAlta(ip);
    const i = buscar(n6, (m) => {
      const x = datos.readUInt32LE(i6 + m * 8);
      return x > a || (x === a && datos.readUInt32LE(i6 + m * 8 + 4) > b);
    });
    return i < 0 ? NINGUNA : zonas[datos.readUInt16LE(z6 + i * 2)];
  };
}

export const SIN_ZONAS: Localizador = () => NINGUNA;

/** El localizador de un fichero, o uno que no sabe nada si no está o no se puede leer. */
export function abrirZonas(fichero: string): Localizador {
  try {
    return localizador(fs.readFileSync(fichero));
  } catch {
    return SIN_ZONAS;
  }
}

// ---------- reducir ----------

/** De unas coordenadas en España a su provincia: la del municipio más cercano. */
export function provinciaDe(municipios: Buffer): (lat: number, lon: number) => string {
  const vistas = new Map<string, string>();
  return (lat, lon) => {
    const clave = `${lat.toFixed(2)},${lon.toFixed(2)}`;
    const vista = vistas.get(clave);
    if (vista) return vista;
    const ancho = Math.cos((lat * Math.PI) / 180);
    let mejor = Infinity;
    let cual = 0;
    for (let i = 0; i < municipios.length; i += 5) {
      const y = municipios.readUInt16LE(i) / 1000 - lat;
      const x = (municipios.readInt16LE(i + 2) / 1000 - lon) * ancho;
      const d = x * x + y * y;
      if (d < mejor) [mejor, cual] = [d, municipios[i + 4]];
    }
    const codigo = PROVINCIAS[cual][0];
    vistas.set(clave, codigo);
    return codigo;
  };
}

/** Lee el CSV de DB-IP (ya descomprimido) y devuelve el fichero reducido. */
export async function reducir(csv: Readable, municipios: Buffer): Promise<Buffer> {
  const provincia = provinciaDe(municipios);
  const zonas = new Map<string, number>([['', 0]]);
  const tramos = { cuatro: [] as number[], seis: [] as number[] };
  const ultima = { cuatro: -1, seis: -1 };
  for await (const linea of readline.createInterface({ input: csv, crlfDelay: Infinity })) {
    // inicio,fin,continente,país,región,ciudad,latitud,longitud: la ciudad puede llevar comas.
    const [inicio, , , pais] = linea.split(',', 4);
    if (!/^[A-Z]{2}$/.test(pais ?? '')) continue;
    let zona = pais === 'ZZ' ? '' : pais;
    if (pais === 'ES') {
      const m = /,(-?[\d.]+),(-?[\d.]+)$/.exec(linea);
      if (m) zona = `ES-${provincia(Number(m[1]), Number(m[2]))}`;
    }
    let z = zonas.get(zona);
    if (z === undefined) zonas.set(zona, (z = zonas.size));
    if (inicio.includes(':')) {
      if (ultima.seis === z) continue;
      const [a, b] = mitadAlta(inicio);
      const t = tramos.seis;
      // Dos tramos dentro del mismo /64: vale el primero.
      if (t.length > 0 && t[t.length - 3] === a && t[t.length - 2] === b) continue;
      t.push(a, b, z);
      ultima.seis = z;
    } else {
      if (ultima.cuatro === z) continue;
      tramos.cuatro.push(v4(inicio), z);
      ultima.cuatro = z;
    }
  }
  const n4 = tramos.cuatro.length / 2;
  const n6 = tramos.seis.length / 3;
  const texto = Buffer.from([...zonas.keys()].join(','), 'latin1');
  const salida = Buffer.alloc(CABECERA + texto.length + n4 * 6 + n6 * 10);
  salida.write(MARCA, 0, 'latin1');
  salida.writeUInt16LE(zonas.size, 4);
  salida.writeUInt32LE(n4, 6);
  salida.writeUInt32LE(n6, 10);
  salida.writeUInt32LE(texto.length, 14);
  texto.copy(salida, CABECERA);
  const i4 = CABECERA + texto.length;
  const z4 = i4 + n4 * 4;
  const i6 = z4 + n4 * 2;
  const z6 = i6 + n6 * 8;
  for (let i = 0; i < n4; i++) {
    salida.writeUInt32LE(tramos.cuatro[i * 2], i4 + i * 4);
    salida.writeUInt16LE(tramos.cuatro[i * 2 + 1], z4 + i * 2);
  }
  for (let i = 0; i < n6; i++) {
    salida.writeUInt32LE(tramos.seis[i * 3], i6 + i * 8);
    salida.writeUInt32LE(tramos.seis[i * 3 + 1], i6 + i * 8 + 4);
    salida.writeUInt16LE(tramos.seis[i * 3 + 2], z6 + i * 2);
  }
  return salida;
}
