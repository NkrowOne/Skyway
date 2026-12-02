/**
 * DNS falso para todas las pruebas (lo instala `setup.ts`): ninguna depende
 * del DNS real, que en otra máquina daría otras respuestas (o ninguna). Se
 * sustituyen los métodos del resolutor de Node que usa Skyway (`domains.ts`):
 * A, AAAA, MX, CAA, NS y CNAME. Un resolutor con `setServers` hace de servidor
 * DNS del dominio (la consulta sin caché): responde con `autoritativo` si hay
 * entrada y, si no, con lo mismo que el resto. Un nombre sin entrada
 * responde «no existe» (ENOTFOUND); uno de `fallan`, «no se pudo consultar»
 * (ETIMEOUT).
 */
import dns from 'dns';
import { vi } from 'vitest';

export interface CaaFalso {
  critical: number;
  issue?: string;
  issuewild?: string;
  iodef?: string;
}

export const dnsFalso = {
  a: new Map<string, string[]>(),
  aaaa: new Map<string, string[]>(),
  mx: new Map<string, { exchange: string; priority: number }[]>(),
  caa: new Map<string, CaaFalso[]>(),
  ns: new Map<string, string[]>(),
  cname: new Map<string, string[]>(),
  /**
   * Lo que publican los servidores DNS del dominio cuando no coincide con la
   * caché (el registro se acaba de cambiar). Un nombre de `autoritativo.cname`
   * es un CNAME: su A y su AAAA responden «sin datos» y hay que seguirlo.
   */
  autoritativo: {
    a: new Map<string, string[]>(),
    aaaa: new Map<string, string[]>(),
    cname: new Map<string, string[]>(),
  },
  /** Servidores a los que se ha preguntado sin caché, en orden. */
  servidores: [] as string[][],
  /**
   * Consultas que fallan (sin respuesta del servidor DNS): «nombre» para
   * todas las de ese nombre, o «TIPO:nombre» (A, AAAA, MX, CAA) para una.
   */
  fallan: new Set<string>(),
};

export function reiniciarDns(): void {
  dnsFalso.a.clear();
  dnsFalso.aaaa.clear();
  dnsFalso.mx.clear();
  dnsFalso.caa.clear();
  dnsFalso.ns.clear();
  dnsFalso.cname.clear();
  dnsFalso.autoritativo.a.clear();
  dnsFalso.autoritativo.aaaa.clear();
  dnsFalso.autoritativo.cname.clear();
  dnsFalso.servidores = [];
  dnsFalso.fallan.clear();
}

/** ¿Es el resolutor de una consulta sin caché (le han dado servidores)? */
const directo = (r: any): boolean => Array.isArray(r?.__servidoresFalsos);

/** Respuesta de un servidor DNS del dominio: lo publicado, un CNAME («sin datos») o lo de siempre. */
function responderDirecto(tabla: Map<string, string[]>, tipo: string, nombre: string, general: Map<string, string[]>): string[] {
  const n = nombre.toLowerCase().replace(/\.$/, '');
  if (tabla.has(n)) return responder(tabla, tipo, n);
  if (dnsFalso.autoritativo.cname.has(n)) {
    throw Object.assign(new Error(`query${tipo} ENODATA ${n}`), { code: 'ENODATA' });
  }
  return responder(general, tipo, n);
}

function responder<T>(tabla: Map<string, T[]>, tipo: string, nombre: string): T[] {
  const n = nombre.toLowerCase().replace(/\.$/, '');
  const consulta = `query${tipo}`;
  if (dnsFalso.fallan.has(n) || dnsFalso.fallan.has(`${tipo}:${n}`)) {
    throw Object.assign(new Error(`${consulta} ETIMEOUT ${n}`), { code: 'ETIMEOUT' });
  }
  const v = tabla.get(n);
  if (!v) throw Object.assign(new Error(`${consulta} ENOTFOUND ${n}`), { code: 'ENOTFOUND' });
  if (v.length === 0) throw Object.assign(new Error(`${consulta} ENODATA ${n}`), { code: 'ENODATA' });
  return v;
}

// El cuerpo de los métodos del resolutor es frontera con Node: se sustituye sin tipar.
const resolutor = dns.promises.Resolver.prototype as any;
vi.spyOn(resolutor, 'setServers').mockImplementation(function (this: any, servidores: unknown) {
  this.__servidoresFalsos = [...(servidores as string[])];
  dnsFalso.servidores.push(this.__servidoresFalsos);
});
vi.spyOn(resolutor, 'resolve4').mockImplementation(async function (this: any, n: unknown) {
  return directo(this)
    ? responderDirecto(dnsFalso.autoritativo.a, 'A', String(n), dnsFalso.a)
    : responder(dnsFalso.a, 'A', String(n));
});
vi.spyOn(resolutor, 'resolve6').mockImplementation(async function (this: any, n: unknown) {
  return directo(this)
    ? responderDirecto(dnsFalso.autoritativo.aaaa, 'AAAA', String(n), dnsFalso.aaaa)
    : responder(dnsFalso.aaaa, 'AAAA', String(n));
});
vi.spyOn(resolutor, 'resolveNs').mockImplementation(async (n: unknown) => responder(dnsFalso.ns, 'NS', String(n)));
vi.spyOn(resolutor, 'resolveCname').mockImplementation(async function (this: any, n: unknown) {
  return directo(this) ? responder(dnsFalso.autoritativo.cname, 'CNAME', String(n)) : responder(dnsFalso.cname, 'CNAME', String(n));
});
vi.spyOn(resolutor, 'resolveMx').mockImplementation(async (n: unknown) => responder(dnsFalso.mx, 'MX', String(n)));
vi.spyOn(resolutor, 'resolveCaa').mockImplementation(async (n: unknown) => responder(dnsFalso.caa, 'CAA', String(n)));
