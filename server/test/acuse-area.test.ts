/** Constancia al titular de lo que envía desde su Área (`acusesolicitud.ts`, `acuseDelArea`). */
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const correo = vi.hoisted(() => ({ enviados: [] as { to: string; subject: string; text: string }[] }));
vi.mock('../src/mailer', async (importOriginal) => {
  const real = await importOriginal<typeof import('../src/mailer')>();
  return { ...real, sendMail: async (_cfg: unknown, msg: { to: string; subject: string; text: string }) => void correo.enviados.push(msg) };
});

import { buildApp } from '../src/app';
import { hashPassword } from '../src/util';
import { savePortalSettings } from '../src/brandmail';
import { setSmtpSettings } from '../src/company';
import { closeDb, createUser, createWorkspaceRow, initDb, insertPortalKey, negocioRun } from '../src/db';
import { generatePortalKey } from '../src/portalauth';
import { hashApiToken } from '../src/auth';
import { _resetRequestMailThrottle } from '../src/requests';

let app: FastifyInstance;
let clave = '';
let ws = '';
let duena = '';
const respira = () => new Promise((r) => setTimeout(r, 20));
const alTitular = () => correo.enviados.filter((c) => c.to === 'marta@cliente.test');

const enviar = (cuerpo: Record<string, unknown>) =>
  app.inject({
    method: 'POST',
    url: '/api/portal/requests',
    headers: { authorization: `Bearer ${clave}`, 'content-type': 'application/json' },
    payload: JSON.stringify({ name: 'Marta', email: 'marta@cliente.test', subject: 'Horario', message: 'TEXTO PRIVADO', ...cuerpo }),
  });
const desdeElArea = (cuerpo: Record<string, unknown>) => enviar({ workspaceId: ws, userId: duena, ...cuerpo });

beforeAll(async () => {
  initDb();
  setSmtpSettings({ host: 'smtp.test', port: 587, from: 'hola@nubimio.test' });
  savePortalSettings({ supportEmail: 'hola@nubimio.test', publicUrl: 'https://nubimio.test' });
  ws = createWorkspaceRow('Floristería Marta').id;
  duena = createUser('marta@cliente.test', hashPassword('secreto123'), 'owner', ws).id;
  clave = generatePortalKey();
  insertPortalKey({ name: 'Nubimio', key_hash: hashApiToken(clave), prefix: clave.slice(0, 12), created_by: null });
  app = buildApp();
  await app.ready();
});
beforeEach(() => {
  negocioRun('DELETE FROM requests');
  correo.enviados.length = 0;
});
afterAll(async () => {
  _resetRequestMailThrottle();
  await app.close();
  closeDb();
});

describe('acuse de una solicitud del Área', () => {
  it('un cambio se confirma al momento, una sola vez y sin repetir el mensaje', async () => {
    const r = await desdeElArea({ kind: 'change', externalId: 'area-cambio-0001' });
    expect(r.statusCode).toBeLessThan(300);
    await respira();
    await desdeElArea({ kind: 'change', externalId: 'area-cambio-0001' });
    await respira();
    expect(alTitular()).toHaveLength(1);
    expect(alTitular()[0].subject).toContain(r.json().numero);
    expect(alTitular()[0].text).toContain('responderá por correo');
    expect(alTitular()[0].text).toContain('https://nubimio.test/clientes/solicitudes');
    expect(alTitular()[0].text).not.toContain('TEXTO PRIVADO');
  });

  it('una baja dice que queda registrada y que los servicios siguen activos', async () => {
    const r = await desdeElArea({
      kind: 'support',
      externalId: `gestion-${'a'.repeat(64)}`,
      meta: { gestionPortal: 'finalizar', objetivoTipo: 'cuenta' },
    });
    expect(r.statusCode).toBeLessThan(300);
    await respira();
    expect(alTitular()).toHaveLength(1);
    expect(alTitular()[0].text).toContain('Finalizar contrato');
    expect(alTitular()[0].text).toContain('tus servicios siguen activos');
  });

  it('un presupuesto del Área y el formulario de la web no lo reciben', async () => {
    await desdeElArea({ kind: 'quote' });
    await enviar({ kind: 'change' });
    await respira();
    expect(alTitular()).toHaveLength(0);
  });
});
