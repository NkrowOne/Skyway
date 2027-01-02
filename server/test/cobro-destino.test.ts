/**
 * A dónde va el dinero: el IBAN, Stripe y el correo saliente solo se cambian con
 * la sesión del navegador, y cada cambio queda anotado y avisa.
 */
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp } from '../src/app';
import { API_TOKEN_PREFIX, hashApiToken, signToken } from '../src/auth';
import { getBillingProfile } from '../src/company';
import { closeDb, createUser, initDb, insertApiToken, negocioAll } from '../src/db';
import { hashPassword, randomToken } from '../src/util';

const IBAN = 'ES9121000418450200051332';
const AJENO = 'ES7620770024003102575766';

let app: FastifyInstance;
let conToken: Record<string, string>;
let conSesion: Record<string, string>;

const guardar = (headers: Record<string, string>, payload: object) => app.inject({ method: 'PUT', url: '/api/billing/profile', headers, payload });
const avisos = () => negocioAll<{ message: string }>("SELECT message FROM alerts WHERE type = 'cobro_destino' ORDER BY ts, rowid");

beforeAll(async () => {
  initDb();
  const admin = createUser('admin@test.local', hashPassword('secreto123'), 'admin');
  const secret = `${API_TOKEN_PREFIX}${randomToken(24)}`;
  insertApiToken({ user_id: admin.id, name: 'agente', token_hash: hashApiToken(secret), prefix: secret.slice(0, 12), expires_at: null });
  conToken = { authorization: `Bearer ${secret}` };
  conSesion = { cookie: `skyway_token=${signToken(admin.id)}`, 'sec-fetch-site': 'same-origin' };
  app = buildApp();
  await app.ready();
});

afterAll(async () => {
  await app.close();
  closeDb();
});

describe('datos de cobro', () => {
  it('la sesión guarda el IBAN, lo anota y avisa con los cuatro últimos dígitos', async () => {
    expect((await guardar(conSesion, { iban: IBAN })).statusCode).toBe(200);
    expect(avisos()).toHaveLength(1);
    expect(avisos()[0].message).toContain('IBAN');
    expect(avisos()[0].message).toContain('1332');
    expect(avisos()[0].message).not.toContain(IBAN);
    const [apunte] = negocioAll<{ detail: string }>("SELECT detail FROM audit_log WHERE action = 'billing_profile_updated'");
    expect(apunte.detail).toBe('cambia: IBAN');
  });

  it('un token de administrador no cambia el IBAN, Stripe ni el correo saliente', async () => {
    for (const body of [
      { iban: AJENO },
      { iban: '' },
      { accountHolder: 'Otra persona' },
      { stripeSecretKey: 'sk_test_ajena' },
      { stripePublishableKey: 'pk_live_ajena' },
      { stripeTestAccounts: ['wsp_ajena'] },
      { smtpHost: 'smtp.ajeno.test' },
      { companyName: 'Nombre nuevo', iban: AJENO },
    ]) {
      const r = await guardar(conToken, body);
      expect(r.statusCode, JSON.stringify(body)).toBe(403);
      expect(r.json().code).toBe('session_required');
    }
    expect(getBillingProfile().iban).toBe(IBAN);
    expect(getBillingProfile().companyName).not.toBe('Nombre nuevo');
    expect(avisos()).toHaveLength(1);
  });

  it('un token sigue guardando los datos fiscales y reenviando la misma cuenta, sin aviso', async () => {
    expect((await guardar(conToken, { companyName: 'Emisor SL', iban: IBAN })).statusCode).toBe(200);
    expect(getBillingProfile().companyName).toBe('Emisor SL');
    expect(avisos()).toHaveLength(1);
  });

  it('cada cambio avisa, aunque el anterior siga abierto', async () => {
    expect((await guardar(conSesion, { iban: AJENO })).statusCode).toBe(200);
    expect(avisos()).toHaveLength(2);
  });
});
