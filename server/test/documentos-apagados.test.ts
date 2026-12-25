/**
 * Skyway se apaga de golpe mientras el cliente rechaza un documento o sube el
 * que ha firmado (`apagados.ts`). Ninguna de las dos cosas se puede repetir: si
 * el documento ha cambiado de estado, el aviso a la administración tiene que
 * haber quedado guardado con él.
 */
import './apagados';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { buildApp } from '../src/app';
import { hashApiToken } from '../src/auth';
import { savePortalSettings } from '../src/brandmail';
import { DEFAULT_PROFILE, setBillingProfile, setSmtpSettings } from '../src/company';
import { closeDb, createUser, createWorkspaceRow, initDb, insertPortalKey, negocioGet, updateWorkspace } from '../src/db';
import { getDocumento } from '../src/documentos';
import { generatePortalKey } from '../src/portalauth';
import { hashPassword } from '../src/util';
import { arrancarCon, cortesDe } from './apagados';
import { configurarLegal } from './legal-helper';

vi.mock('../src/mailer', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/mailer')>()),
  sendMail: async () => undefined,
}));

const FIRMANTE = { nombre: 'Ana García', nif: '12345678Z', calidad: 'Representante legal' } as const;
const PDF = Buffer.from('%PDF-1.4\n1 0 obj\n<< /Type /Catalog >>\nendobj\ntrailer\n<< >>\n%%EOF\n', 'latin1');

let app: FastifyInstance;
let portal: Record<string, string> = {};
let ruta = '';
let documento = '';
let inicial: Buffer;

async function pedir(url: string, headers: Record<string, string>, body: unknown) {
  const r = await app.inject({ method: 'POST', url, headers: { ...headers, 'content-type': 'application/json' }, payload: JSON.stringify(body) });
  expect(r.statusCode, r.body).toBeLessThan(300);
  return r;
}

beforeAll(async () => {
  initDb();
  createUser('admin@test.local', hashPassword('secreto123'), 'admin');
  setBillingProfile({ ...DEFAULT_PROFILE, companyName: 'Titular de Prueba', taxId: '12345678Z', address: 'Calle de Ejemplo, 1\n28001 Madrid', email: 'hola@nubimio.test' });
  setSmtpSettings({ host: '127.0.0.1', port: 25, from: 'hola@nubimio.test' });
  savePortalSettings({ publicUrl: 'https://www.nubimio.test', brandName: 'Nubimio' });
  configurarLegal();
  const ws = createWorkspaceRow('Cliente de Prueba');
  updateWorkspace(ws.id, { billing_tax_id: 'B12345674', billing_address: 'Calle Mayor, 1', billing_email: 'ana@cliente.test' });
  const ana = createUser('ana@cliente.test', hashPassword('secreto123'), 'owner', ws.id);
  const clave = generatePortalKey();
  insertPortalKey({ name: 'Nubimio', key_hash: hashApiToken(clave), prefix: clave.slice(0, 12), created_by: null });
  portal = { authorization: `Bearer ${clave}`, 'x-portal-user': ana.id };
  app = buildApp();
  await app.ready();

  const mismo = { 'sec-fetch-site': 'same-origin' };
  const entrada = await pedir('/api/auth/login', mismo, { email: 'admin@test.local', password: 'secreto123' });
  const sesion = { ...mismo, cookie: String([entrada.headers['set-cookie']].flat()[0]).split(';')[0] };
  documento = (await pedir('/api/documentos/generar', sesion, { workspaceId: ws.id, tipo: 'encargo', ...FIRMANTE, campos: { subencargados: 'Servidor: Ejemplo, Alemania' } })).json().documento.id;
  await pedir(`/api/documentos/${documento}/enviar`, sesion, { firmo: true });
  ruta = `/api/portal/accounts/${ws.id}/documentos/${documento}`;
  inicial = (await cortesDe(async () => undefined))[0].base;
});
afterAll(async () => {
  await app.close();
  closeDb();
});

/** El aviso está por enviar o ya ha salido. */
const avisado = () =>
  negocioGet<{ n: number }>("SELECT (SELECT COUNT(*) FROM avisos_por_enviar) + (SELECT COUNT(*) FROM mail_log WHERE kind = 'admin_notice' AND status = 'sent') AS n")!.n > 0;

describe('Skyway se apaga a mitad de lo que el cliente hace con un documento', () => {
  it.each([
    ['lo rechaza', 'rechazar', { motivo: 'Falta un dato.' }, 'rechazado'],
    ['sube el que ha firmado', 'firmado', { ...FIRMANTE, metodo: 'papel', acepto: true, pdf: PDF.toString('base64') }, 'firma'],
  ] as const)('%s', async (_, que, cuerpo, hecho) => {
    arrancarCon(inicial);
    expect(avisado()).toBe(false);
    const cortes = await cortesDe(async () => {
      await pedir(`${ruta}/${que}`, portal, cuerpo);
      await new Promise((r) => setTimeout(r, 30));
    });
    expect(cortes.length).toBeGreaterThan(2);
    const queda = cortes.map((c) => {
      arrancarCon(c.base);
      const esta = hecho === 'firma' ? !!negocioGet("SELECT 1 FROM documento_firmas WHERE documento_id = ? AND parte = 'cliente'", documento) : getDocumento(documento).estado === hecho;
      return { tras: c.tras, esta, avisado: avisado() };
    });
    expect(queda.filter((q) => q.esta !== q.avisado)).toEqual([]);
    expect(queda.at(-1)!.avisado).toBe(true);
  });
});
