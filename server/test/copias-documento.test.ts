/**
 * `copias documento`: el ensayo de las copias externas lee un documento guardado
 * con la clave de la copia, comprueba su huella y no enseña nada de él.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { archivoCifrado } from '../src/archivocifrado';
import { config } from '../src/config';
import { closeDb, initDb, negocioRun } from '../src/db';
import { ejecutarCopias } from '../src/tools/copias';

const PDF = Buffer.from('%PDF-1.4\ncontenido-privado\n%%EOF\n', 'latin1');
const HUELLA = crypto.createHash('sha256').update(PDF).digest('hex');
const fichero = () => path.join(config.dataDir, 'documentos', 'doc_a-original.enc');

async function copias(argv: string[]) {
  const out: string[] = [];
  const err: string[] = [];
  const code = await ejecutarCopias(argv, { out: (l) => out.push(l), err: (l) => err.push(l) });
  return { code, out: out.join('\n'), err: err.join('\n') };
}

beforeAll(async () => {
  initDb();
  negocioRun(
    "INSERT INTO documentos (id, referencia, tipo, titulo, origen, estado, created_at, updated_at) VALUES ('doc_a', 'DOC20260004', 'proveedor', 'Título privado', 'subido', 'archivado', 1, 1)",
  );
  negocioRun("INSERT INTO documento_ficheros (id, documento_id, clase, sha256, bytes, created_at) VALUES ('dfi_a', 'doc_a', 'original', ?, ?, 1)", HUELLA, PDF.length);
  // Se guarda con el mismo nombre y contexto que usa `documentos.ts`.
  const archivo = archivoCifrado({ carpeta: 'documentos', clave: 'documentos.key', hayFicheros: () => false, errorClave: (m) => new Error(m) });
  await archivo.guardar('doc_a-original', 'doc_a:original', PDF);
});
afterAll(() => closeDb());

describe('copias documento', () => {
  it('lee el documento y da su tamaño y su huella, sin título ni contenido', async () => {
    const r = await copias(['documento', 'DOC20260004']);
    expect(r.code, r.err).toBe(0);
    expect(JSON.parse(r.out)).toEqual({ referencia: 'DOC20260004', ficheros: [{ clase: 'original', bytes: PDF.length, sha256: HUELLA }] });
    expect(r.out).not.toMatch(/privado/i);
  });

  it('un documento que no está o una referencia que no es válida fallan', async () => {
    expect((await copias(['documento', 'DOC20260099'])).err).toContain('no está en esta base');
    for (const mala of [[], ['../x'], ['DOC20260004', 'otra']]) expect((await copias(['documento', ...mala])).code).toBe(1);
  });

  it('un fichero cambiado o sin su clave falla', async () => {
    const bueno = fs.readFileSync(fichero());
    const roto = Buffer.from(bueno);
    roto[roto.length - 1] ^= 1;
    fs.writeFileSync(fichero(), roto);
    expect((await copias(['documento', 'DOC20260004'])).code).toBe(1);
    fs.writeFileSync(fichero(), bueno);
    expect((await copias(['documento', 'DOC20260004'])).code).toBe(0);
    const clave = path.join(config.dataDir, 'documentos.key');
    fs.renameSync(clave, `${clave}.fuera`);
    const r = await copias(['documento', 'DOC20260004']);
    expect(r.code).toBe(1);
    expect(r.err).toContain('documentos.key');
    fs.renameSync(`${clave}.fuera`, clave);
  });
});
