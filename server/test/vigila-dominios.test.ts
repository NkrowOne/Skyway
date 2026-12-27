/**
 * Vigilancia de dominios (`vigiladominios.ts`) y cómo llega a «Pendiente»: qué
 * dominios se miran, que un fallo suelto no avisa, que «no se ha podido saber»
 * no cuenta, que un dominio que nunca funcionó no molesta y uno que deja de
 * funcionar sí, el certificado que no se renueva, los lotes y las alertas que
 * se abren y se cierran solas.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  closeDb,
  createDeployment,
  createProject,
  createService,
  createWorkspaceRow,
  getService,
  initDb,
  negocioAll,
  negocioRun,
  setServiceStopped,
  updateDeployment,
  updateService,
  updateWorkspace,
} from '../src/db';
import type { DomainCheck } from '../src/domains';
import { fijarLectorDiscoParaPruebas, listarPendientes, Pendiente } from '../src/pendientes';
import type { SondeoTls } from '../src/redirecciones';
import { sincronizarAlertas } from '../src/resumendiario';
import type { ProjectRow, ServiceRow, WorkspaceRow } from '../src/types';
import { FilaDominioVigilado, fijarSondasDominioParaPruebas, leerCertificado, leerDns, vigilarDominiosTick, volverAMirarDominio } from '../src/vigiladominios';

const MIN = 60_000;
const HORA = 60 * MIN;
const DIA = 24 * HORA;
const WEB = 'www.panaderia.test';

let ws: WorkspaceRow;
let proyecto: ProjectRow;
let servicio: ServiceRow;
/** Reloj de las pruebas: cada pasada lo adelanta lo que necesite. */
let ahora = Date.UTC(2026, 11, 1, 9, 0, 0);

/** Lo que responden las sondas, por dominio. Sin entrada, todo va bien. */
const dns = new Map<string, DomainCheck['status'] | 'lanza'>();
const tls = new Map<string, SondeoTls | 'lanza'>();
const preguntados: string[] = [];

const check = (domain: string, status: DomainCheck['status'], extra: Partial<DomainCheck> = {}): DomainCheck => ({
  domain,
  status,
  resolvedIps: [],
  expectedIp: '203.0.113.10',
  message: status === 'ok' ? `${domain} apunta a este servidor.` : `${domain} apunta a 198.51.100.7, no a este servidor.`,
  ...extra,
});
const certOk = (caduca: number | null = null): SondeoTls => ({ estado: 'ok', detalle: 'Certificado válido.', motivo: null, caduca });
const certMal = (motivo: SondeoTls['motivo'] = 'sin_certificado'): SondeoTls => ({
  estado: 'invalido',
  detalle: 'Traefik todavía no tiene el certificado: sirve el suyo por defecto.',
  motivo,
  caduca: null,
});

function enMarcha(nombre: string, dominios: string[], proyectoId = proyecto.id): ServiceRow {
  const s = createService(proyectoId, nombre, nombre.toLowerCase(), 'image', { image: 'nginx:1.27.0', port: 80, domains: dominios });
  updateDeployment(createDeployment(s.id, 'manual').id, { status: 'success', finished_at: Date.now() });
  return s;
}

const filas = (): FilaDominioVigilado[] => negocioAll<FilaDominioVigilado>('SELECT * FROM domain_watch ORDER BY host');
const fila = (host: string): FilaDominioVigilado | undefined => filas().find((f) => f.host === host);

/** Una pasada con el reloj adelantado `ms` (media hora larga: lo que tarda en confirmarse un fallo). */
async function pasada(ms = 31 * MIN): Promise<number> {
  ahora += ms;
  return vigilarDominiosTick(ahora);
}

async function deDominios(): Promise<Pendiente[]> {
  const r = await listarPendientes({ ahora });
  return r.pendientes.filter((p) => p.tipo.startsWith('dominio_'));
}

beforeAll(() => {
  initDb();
  fijarLectorDiscoParaPruebas(async () => ({ total: 100, free: 90 }));
  fijarSondasDominioParaPruebas({
    dns: async (host) => {
      preguntados.push(host);
      const r = dns.get(host) ?? 'ok';
      if (r === 'lanza') throw new Error('sin red');
      return check(host, r, r === 'cloudflare_proxy' ? { message: `${host} pasa por el proxy de Cloudflare.` } : {});
    },
    tls: async (host) => {
      const r = tls.get(host) ?? certOk(ahora + 60 * DIA);
      if (r === 'lanza') throw new Error('sin Traefik');
      return r;
    },
    tlsActivo: () => true,
  });
  ws = createWorkspaceRow('Panadería Sol', { billing_email: 'hola@panaderia.test' });
  proyecto = createProject('Web de la panadería', 'web-panaderia', null, ws.id);
  servicio = enMarcha('Web', [WEB]);
});

afterAll(() => {
  fijarSondasDominioParaPruebas(null);
  fijarLectorDiscoParaPruebas(null);
  closeDb();
});

beforeEach(() => {
  dns.clear();
  tls.clear();
  preguntados.length = 0;
  // Cada prueba parte de un historial limpio, un día después.
  negocioRun('DELETE FROM domain_watch');
  negocioRun("DELETE FROM alerts WHERE dedupe_key LIKE 'pendiente:dominio:%'");
  ahora += DIA;
  vi.restoreAllMocks();
});

describe('qué dominios se vigilan', () => {
  it('solo los de servicios en marcha de cuentas activas, y deja de mirar los que se quitan', async () => {
    const sinDesplegar = createService(proyecto.id, 'Nuevo', 'nuevo', 'image', { image: 'nginx:1.27.0', port: 80, domains: ['nuevo.panaderia.test'] });
    const detenido = enMarcha('Detenido', ['parado.panaderia.test']);
    setServiceStopped(detenido.id, true);
    const otraCuenta = createWorkspaceRow('Cuenta suspendida');
    const otroProyecto = createProject('Otra web', 'otra-web', null, otraCuenta.id);
    enMarcha('Suspendida', ['web.suspendida.test', '*.suspendida.test'], otroProyecto.id);
    updateWorkspace(otraCuenta.id, { status: 'suspended' });

    expect(await pasada()).toBe(1);
    expect(filas().map((f) => f.host)).toEqual([WEB]);
    expect(preguntados).toEqual([WEB]);

    // La cuenta vuelve a estar activa: su dominio entra (el comodín, nunca).
    updateWorkspace(otraCuenta.id, { status: 'active' });
    await pasada();
    expect(filas().map((f) => f.host)).toEqual(['web.suspendida.test', WEB].sort());

    // Se quita el dominio del servicio: su fila desaparece.
    const s = getService(servicio.id)!;
    updateService(s.id, s.name, { ...s.config, domains: [] });
    await pasada();
    expect(fila(WEB)).toBeUndefined();
    updateService(s.id, s.name, { ...s.config, domains: [WEB] });
    updateWorkspace(otraCuenta.id, { status: 'suspended' });
    expect(sinDesplegar.id).toBeTruthy();
  });

  it('con todo bien guarda cuándo funcionó y no deja nada pendiente; no vuelve a preguntar hasta que toca', async () => {
    expect(await pasada()).toBe(1);
    expect(fila(WEB)).toMatchObject({ dns: 'ok', dns_fails: 0, cert: 'ok', cert_fails: 0, dns_ok_at: ahora, cert_ok_at: ahora, cert_expires_at: ahora + 60 * DIA });
    expect(await deDominios()).toEqual([]);
    // Media hora después no toca (está bien): se mira cada seis horas.
    expect(await pasada()).toBe(0);
    expect(await pasada(6 * HORA)).toBe(1);
  });

  it('trabaja por lotes y empieza por los que nunca se han mirado', async () => {
    const muchos = Array.from({ length: 30 }, (_, i) => `d${String(i).padStart(2, '0')}.lotes.test`);
    const s = enMarcha('Lotes', muchos);
    expect(await pasada()).toBe(12);
    expect(await pasada(MIN)).toBe(12);
    expect(await pasada(MIN)).toBe(7); // 31 en total con el de siempre
    expect(await pasada(MIN)).toBe(0);
    expect(new Set(preguntados).size).toBe(31);
    setServiceStopped(s.id, true);
  });
});

describe('el dominio deja de apuntar aquí', () => {
  it('un fallo suelto no avisa; dos seguidos, sí, y al arreglarse desaparece', async () => {
    await pasada();
    dns.set(WEB, 'wrong_ip');
    await pasada(6 * HORA);
    expect(fila(WEB)).toMatchObject({ dns: 'mal', dns_fails: 1 });
    expect(await deDominios()).toEqual([]);

    // Con un fallo se vuelve a mirar a la media hora, no a las seis horas.
    expect(await pasada()).toBe(1);
    const [p] = await deDominios();
    expect(p).toMatchObject({
      id: `dominio:${WEB}:dns`,
      tipo: 'dominio_dns',
      grupo: 'plataforma',
      gravedad: 'urgente',
      titulo: `El dominio ${WEB} ya no apunta a este servidor`,
      cuenta: { id: ws.id, nombre: 'Panadería Sol' },
      enlace: `/projects/${proyecto.id}?s=${servicio.id}&tab=settings`,
      accion: 'Abrir el servicio',
    });
    expect(p.detalle).toContain('198.51.100.7');
    expect(p.detalle).toContain('Servicio «Web» de Web de la panadería.');
    // Sin DNS no se pregunta por el certificado ni se avisa de él.
    expect(await deDominios()).toHaveLength(1);

    dns.delete(WEB);
    await pasada();
    expect(fila(WEB)).toMatchObject({ dns: 'ok', dns_fails: 0 });
    expect(await deDominios()).toEqual([]);
  });

  it('un dominio que nunca ha apuntado aquí no entra: es un alta a medias', async () => {
    dns.set(WEB, 'no_record');
    await pasada();
    await pasada();
    await pasada();
    expect(fila(WEB)).toMatchObject({ dns: 'mal', dns_fails: 3, dns_ok_at: null });
    expect(await deDominios()).toEqual([]);
  });

  it('«no se ha podido saber» no cuenta como fallo ni como arreglo, y una sonda que falla no tumba la pasada', async () => {
    await pasada();
    dns.set(WEB, 'wrong_ip');
    await pasada(6 * HORA);
    for (const sinRespuesta of ['unknown', 'lanza', 'cloudflare_proxy'] as const) {
      dns.set(WEB, sinRespuesta);
      expect(await pasada()).toBe(1);
      expect(fila(WEB)).toMatchObject({ dns: 'mal', dns_fails: 1, checked_at: ahora });
    }
    expect(await deDominios()).toEqual([]);
    dns.set(WEB, 'wrong_ip');
    await pasada();
    expect(await deDominios()).toHaveLength(1);
  });

  it('abre una alerta por los canales y la cierra sola al arreglarse', async () => {
    await pasada();
    dns.set(WEB, 'wrong_ip');
    await pasada(6 * HORA);
    await pasada();
    expect(await sincronizarAlertas(await listarPendientes({ ahora }))).toMatchObject({ abiertas: 1 });
    const abiertas = () => negocioAll<{ type: string; severity: string; title: string }>("SELECT type, severity, title FROM alerts WHERE resolved_at IS NULL AND dedupe_key LIKE 'pendiente:dominio:%'");
    expect(abiertas()).toEqual([{ type: 'pendiente_dominio_dns', severity: 'critical', title: `El dominio ${WEB} ya no apunta a este servidor` }]);
    // La alerta abierta no se cuenta otra vez como «alerta abierta» en la bandeja.
    expect((await listarPendientes({ ahora })).pendientes.filter((p) => p.tipo === 'alertas_abiertas')).toEqual([]);

    dns.delete(WEB);
    await pasada();
    expect(await sincronizarAlertas(await listarPendientes({ ahora }))).toMatchObject({ abiertas: 0, cerradas: 1 });
    expect(abiertas()).toEqual([]);
  });
});

describe('el certificado', () => {
  it('avisa cuando no se renueva: atención a menos de 14 días, urgente a 3, y se calla al renovarse', async () => {
    tls.set(WEB, certOk(ahora + 31 * MIN + 10 * DIA + HORA));
    await pasada();
    expect(fila(WEB)).toMatchObject({ cert: 'por_caducar', cert_fails: 0 });
    const [p] = await deDominios();
    expect(p).toMatchObject({ id: `dominio:${WEB}:certificado`, tipo: 'dominio_certificado', gravedad: 'atencion', titulo: `El certificado de ${WEB} caduca en 10 días` });
    expect(p.detalle).toContain('No se ha renovado automáticamente');

    tls.set(WEB, certOk(ahora + 6 * HORA + 2 * DIA + HORA));
    await pasada(6 * HORA);
    expect(await deDominios()).toMatchObject([{ gravedad: 'urgente', titulo: `El certificado de ${WEB} caduca en 2 días` }]);

    // Sin volver a preguntar, pasan los días: la bandeja cuenta con la fecha guardada.
    ahora += 2 * DIA + 2 * HORA;
    expect(await deDominios()).toMatchObject([{ gravedad: 'urgente', titulo: `El certificado de ${WEB} ha caducado` }]);

    tls.set(WEB, certOk(ahora + 90 * DIA));
    await pasada();
    expect(fila(WEB)).toMatchObject({ cert: 'ok' });
    expect(await deDominios()).toEqual([]);
  });

  it('uno que era válido y deja de serlo es urgente, tras dos comprobaciones', async () => {
    await pasada();
    tls.set(WEB, certMal('caducado'));
    await pasada(6 * HORA);
    expect(await deDominios()).toEqual([]);
    await pasada();
    const [p] = await deDominios();
    expect(p).toMatchObject({ tipo: 'dominio_certificado', gravedad: 'urgente', titulo: `${WEB} no tiene un certificado válido` });
    expect(p.detalle).toContain('Era válido hoy.');
  });

  it('uno que nunca llegó a emitirse, con el DNS bien, pide atención', async () => {
    tls.set(WEB, certMal());
    await pasada();
    await pasada();
    const [p] = await deDominios();
    expect(p).toMatchObject({ tipo: 'dominio_certificado', gravedad: 'atencion' });
    expect(p.detalle).toContain('Los visitantes ven un aviso de seguridad del navegador.');
  });

  it('tras el proxy de Cloudflare, que Traefik sirva el suyo por defecto no es una avería; sin poder preguntar a Traefik, tampoco', async () => {
    dns.set(WEB, 'cloudflare_proxy');
    tls.set(WEB, certMal());
    await pasada();
    await pasada();
    expect(fila(WEB)).toMatchObject({ cert: 'desconocido', cert_fails: 0 });
    dns.delete(WEB);
    tls.set(WEB, 'lanza');
    await pasada();
    tls.set(WEB, { estado: 'desconocido', detalle: 'No se ha podido conectar con Traefik.', motivo: 'sin_conexion', caduca: null });
    await pasada(6 * HORA);
    expect(fila(WEB)).toMatchObject({ dns: 'ok', cert: 'desconocido', cert_fails: 0 });
    expect(await deDominios()).toEqual([]);
  });
});

describe('lectura de las sondas', () => {
  it('el DNS', () => {
    expect(leerDns(null)).toMatchObject({ estado: 'desconocido', proxy: false });
    expect(leerDns(check('a.test', 'ok'))).toMatchObject({ estado: 'ok', proxy: false });
    expect(leerDns(check('a.test', 'ok', { viaCloudflare: true }))).toMatchObject({ estado: 'ok', proxy: true });
    // Con CAA el DNS apunta aquí: lo que falla es el certificado.
    expect(leerDns(check('a.test', 'caa'))).toMatchObject({ estado: 'ok' });
    expect(leerDns(check('a.test', 'wrong_ip'))).toMatchObject({ estado: 'mal' });
    expect(leerDns(check('a.test', 'no_record'))).toMatchObject({ estado: 'mal' });
    expect(leerDns(check('a.test', 'cloudflare_flexible'))).toMatchObject({ estado: 'mal', proxy: true });
    expect(leerDns(check('a.test', 'cloudflare_proxy'))).toMatchObject({ estado: 'desconocido', proxy: true });
    expect(leerDns(check('a.test', 'unknown'))).toMatchObject({ estado: 'desconocido', proxy: false });
  });

  it('el certificado', () => {
    const directo = leerDns(check('a.test', 'ok'));
    const conProxy = leerDns(check('a.test', 'ok', { viaCloudflare: true }));
    const t = 1_000_000_000_000;
    expect(leerCertificado(null, directo, t).estado).toBe('desconocido');
    expect(leerCertificado(certOk(null), directo, t).estado).toBe('ok');
    expect(leerCertificado(certOk(t + 15 * DIA), directo, t).estado).toBe('ok');
    expect(leerCertificado(certOk(t + 14 * DIA), directo, t)).toMatchObject({ estado: 'por_caducar', caduca: t + 14 * DIA });
    expect(leerCertificado(certMal(), directo, t).estado).toBe('mal');
    expect(leerCertificado(certMal(), conProxy, t).estado).toBe('desconocido');
    // Caducado es caducado también detrás del proxy.
    expect(leerCertificado(certMal('caducado'), conProxy, t).estado).toBe('mal');
  });
});

it('al terminar el traslado de un dominio se miran sus nombres en la pasada siguiente, y ninguno más', async () => {
  const s = enMarcha('Trasladada', ['trasladado.test', 'www.trasladado.test', 'otrotrasladado.test']);
  await pasada();
  expect(await pasada(MIN)).toBe(0);
  preguntados.length = 0;
  volverAMirarDominio('trasladado.test');
  expect(await pasada(MIN)).toBe(2);
  expect(preguntados.sort()).toEqual(['trasladado.test', 'www.trasladado.test']);
  setServiceStopped(s.id, true);
});
