/**
 * La ruta temporal del relevo sin corte (`relevotraefik.ts`): qué se publica en
 * Traefik para un servicio (`planDeRelevo`), la cuenta de lo que Traefik ha
 * leído y cómo convive en `GET /api/traefik/mailway` con lo demás que Skyway
 * publica por ahí (redirecciones, prepublicación, rutas de Mailway y dominios
 * del panel).
 *
 * Las etiquetas salen de `traefikLabels`, las que lleva un contenedor de
 * verdad: si un día cambian y la ruta temporal ya no sabe copiarlas, falla
 * aquí. La secuencia dentro de un despliegue, en `relevo-traefik.test.ts`.
 */
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { buildApp } from '../src/app';
import { closeDb, createProject, createService, initDb, setSetting } from '../src/db';
import { dockerQuery } from '../src/docker/client';
import { traefikLabels, traefikRouter, traefikServiceName } from '../src/docker/containers';
import { EDGE_NETWORK } from '../src/docker/networks';
import type { TraefikDynamicConfig } from '../src/mailwaytraefik';
import { establecerIpsTraefik } from '../src/proxyconfianza';
import { ConfigSkyway, mezclarConfiguracion } from '../src/redirecciones';
import {
  anotarLecturaDeTraefik,
  configuracionDeRelevos,
  copiasDelServicio,
  CopiaDeServicio,
  generacionLeidaPorTraefik,
  planDeRelevo,
  PlanRelevo,
  PRIORIDAD_RELEVO,
  publicarRelevo,
  reiniciarRelevosParaPruebas,
  RelevoDeServicio,
  retirarRelevo,
  TIEMPOS_RELEVO,
  traefikLeeElProveedor,
} from '../src/relevotraefik';
import { setTraefikAcmeStateForTests } from '../src/tls';
import type { ProjectRow, ServiceRow } from '../src/types';

type Json = Record<string, any>;

let app: FastifyInstance;
let proyecto: ProjectRow;
let servicio: ServiceRow;
let base: string;

const NUEVO = 'dep-nuevo';
const ANTERIOR = 'dep-anterior';
const RED_PROYECTO = 'skyway_edge_tienda';

const conTls = () => {
  setSetting('letsencryptEmail', 'ops@acme.es');
  setTraefikAcmeStateForTests({ status: 'ok', email: 'ops@acme.es', checkedAt: Date.now() });
};
const sinTls = () => setSetting('letsencryptEmail', null);

/** Una copia en marcha con las etiquetas que le pone Skyway. */
function copia(nombre: string, ip: string, dominios: string[], opts: { despliegue?: string; red?: string; puerto?: number } = {}): CopiaDeServicio {
  const red = opts.red ?? EDGE_NETWORK;
  return {
    nombre,
    etiquetas: {
      'skyway.managed': 'true',
      'skyway.service': servicio.id,
      'skyway.deployment': opts.despliegue ?? ANTERIOR,
      ...traefikLabels(proyecto, servicio, dominios, opts.puerto ?? 3000, red),
    },
    // Además de la de borde, la red privada de su proyecto: por esa no llega Traefik.
    ips: { [red]: ip, 'skyway-tienda': ip.replace(/^\d+\.\d+/, '10.9') },
  };
}

const plan = (copias: CopiaDeServicio[], apartadas: string[], hosts?: string[]) =>
  planDeRelevo({ base, copias, apartadas: new Set(apartadas), despliegue: NUEVO, ...(hosts ? { hosts: new Set(hosts) } : {}) });

const gemelo = (dominios: string[], sufijo = '') => `skyway-relevo-${traefikRouter(proyecto, servicio, dominios).router}${sufijo}`;

/** Hosts de las reglas por punto de entrada: Traefik no debe tener que elegir entre dos gemelos. */
function hostsPorEntrada(p: PlanRelevo): Record<string, string[]> {
  const out: Record<string, string[]> = {};
  for (const r of Object.values(p.routers)) {
    const hosts = [...r.rule.matchAll(/Host\(`([^`]+)`\)/g)].map((x) => x[1]);
    for (const e of r.entryPoints) (out[e] ??= []).push(...hosts);
  }
  for (const e of Object.keys(out)) out[e].sort();
  return out;
}

beforeAll(async () => {
  initDb();
  proyecto = createProject('Tienda', 'tienda');
  servicio = createService(proyecto.id, 'web', 'web', 'image', { image: 'nginx:alpine', port: 3000 } as any);
  base = traefikServiceName(proyecto, servicio);
  app = buildApp();
  await app.ready();
});

afterAll(async () => {
  await app.close();
  closeDb();
});

beforeEach(() => {
  sinTls();
  reiniciarRelevosParaPruebas();
  establecerIpsTraefik([]);
});

describe('planDeRelevo: qué se publica', () => {
  it('sin TLS: un gemelo del router de las etiquetas, con más prioridad y solo hacia la copia nueva', () => {
    const p = plan(
      [copia('web', '172.18.0.5', ['app.acme.es'], { despliegue: NUEVO }), copia('web--prev', '172.18.0.4', ['app.acme.es'])],
      ['web--prev'],
    );
    expect(p).toEqual({
      servicio: `skyway-relevo-${base}`,
      servidores: ['http://172.18.0.5:3000'],
      routers: {
        [gemelo(['app.acme.es'])]: {
          rule: 'Host(`app.acme.es`)',
          entryPoints: ['web'],
          service: `skyway-relevo-${base}`,
          priority: PRIORIDAD_RELEVO,
          // Los middlewares son los de las etiquetas: los define el contenedor que se queda.
          middlewares: [`${base}-retry@docker`],
        },
      },
    });
    // Por encima de la prioridad por defecto de las etiquetas (la longitud de la regla).
    expect(PRIORIDAD_RELEVO).toBeGreaterThan(20_000);
  });

  it('con TLS: el HTTP sigue redirigiendo a HTTPS y el HTTPS lleva el mismo certificado y reintento', () => {
    conTls();
    const p = plan(
      [copia('web', '172.18.0.5', ['app.acme.es'], { despliegue: NUEVO }), copia('web--prev', '172.18.0.4', ['app.acme.es'])],
      ['web--prev'],
    )!;
    expect(p.routers).toEqual({
      [gemelo(['app.acme.es'])]: {
        rule: 'Host(`app.acme.es`)',
        entryPoints: ['web'],
        service: `skyway-relevo-${base}`,
        priority: PRIORIDAD_RELEVO,
        middlewares: [`${base}-https@docker`],
      },
      [gemelo(['app.acme.es'], '-secure')]: {
        rule: 'Host(`app.acme.es`)',
        entryPoints: ['websecure'],
        service: `skyway-relevo-${base}`,
        priority: PRIORIDAD_RELEVO,
        middlewares: [`${base}-retry@docker`],
        tls: { certResolver: 'le' },
      },
    });
    expect(p.servidores).toEqual(['http://172.18.0.5:3000']);
  });

  it('varios dominios: todos en la misma regla, como en las etiquetas', () => {
    const dominios = ['www.acme.es', 'acme.es', 'tienda.acme.es'];
    const p = plan([copia('web', '172.18.0.5', dominios, { despliegue: NUEVO }), copia('web--prev', '172.18.0.4', dominios)], ['web--prev'])!;
    expect(Object.values(p.routers).map((r) => r.rule)).toEqual(['Host(`acme.es`) || Host(`tienda.acme.es`) || Host(`www.acme.es`)']);
  });

  it('réplicas: reparte entre las que se quedan, también las que aún no se han relevado', () => {
    const d = ['app.acme.es'];
    // Primer paso de la actualización rodante: la réplica 2 sigue con la versión anterior.
    const uno = plan(
      [copia('web', '172.18.0.5', d, { despliegue: NUEVO }), copia('web--prev', '172.18.0.4', d), copia('web-r2', '172.18.0.6', d)],
      ['web--prev'],
    )!;
    expect(uno.servidores).toEqual(['http://172.18.0.5:3000', 'http://172.18.0.6:3000']);
    // Segundo paso: la primera anterior ya no existe y se va la segunda.
    const dos = plan(
      [copia('web', '172.18.0.5', d, { despliegue: NUEVO }), copia('web-r2', '172.18.0.7', d, { despliegue: NUEVO }), copia('web-r2--prev', '172.18.0.6', d)],
      ['web--prev', 'web-r2--prev'],
    )!;
    expect(dos.servidores).toEqual(['http://172.18.0.5:3000', 'http://172.18.0.7:3000']);
    expect(Object.keys(dos.routers)).toEqual([gemelo(d)]);
  });

  it('réplica sobrante: se aparta la que sobra y quedan las demás', () => {
    const d = ['app.acme.es'];
    const p = plan(
      [copia('web', '172.18.0.5', d, { despliegue: NUEVO }), copia('web-r2', '172.18.0.7', d, { despliegue: NUEVO }), copia('web-r3', '172.18.0.8', d)],
      ['web--prev', 'web-r2--prev', 'web-r3'],
    )!;
    expect(p.servidores).toEqual(['http://172.18.0.5:3000', 'http://172.18.0.7:3000']);
  });

  it('cada copia, por su dirección en SU red de borde: la anterior en la compartida y la nueva en la de su proyecto', () => {
    const d = ['app.acme.es'];
    const p = plan(
      [
        copia('web', '172.30.0.3', d, { despliegue: NUEVO, red: RED_PROYECTO }),
        copia('web--prev', '172.18.0.4', d),
        copia('web-r2', '172.18.0.6', d),
      ],
      ['web--prev'],
    )!;
    // Nunca la de la red privada del proyecto (10.9.x.x): Traefik no está en ella.
    expect(p.servidores).toEqual(['http://172.18.0.6:3000', 'http://172.30.0.3:3000']);
  });

  it('el puerto es el de las etiquetas de cada copia', () => {
    const d = ['app.acme.es'];
    const p = plan(
      [copia('web', '172.18.0.5', d, { despliegue: NUEVO, puerto: 8080 }), copia('web-r2', '172.18.0.6', d, { puerto: 3000 }), copia('web--prev', '172.18.0.4', d)],
      ['web--prev'],
    )!;
    expect(p.servidores).toEqual(['http://172.18.0.5:8080', 'http://172.18.0.6:3000']);
  });

  it('una copia sin etiquetas de Traefik (la de validación) ni cuenta ni estorba', () => {
    const d = ['app.acme.es'];
    const validacion: CopiaDeServicio = { nombre: 'web--next', etiquetas: { 'skyway.service': servicio.id }, ips: { 'skyway-tienda': '10.9.0.9' } };
    const p = plan([copia('web', '172.18.0.5', d, { despliegue: NUEVO }), copia('web--prev', '172.18.0.4', d), validacion], ['web--prev'])!;
    expect(p.servidores).toEqual(['http://172.18.0.5:3000']);
  });

  it('una réplica que Docker no da por sana (HEALTHCHECK) no recibe peticiones, como en Traefik', () => {
    const d = ['app.acme.es'];
    const enferma = { ...copia('web-r2', '172.18.0.6', d), sana: false };
    const p = plan([copia('web', '172.18.0.5', d, { despliegue: NUEVO }), copia('web--prev', '172.18.0.4', d), enferma], ['web--prev'])!;
    expect(p.servidores).toEqual(['http://172.18.0.5:3000']);
    // Si la única que queda no atiende, no hay ruta: mandaría el dominio a nadie.
    expect(plan([{ ...copia('web', '172.18.0.5', d, { despliegue: NUEVO }), sana: false }, copia('web--prev', '172.18.0.4', d)], ['web--prev'])).toBeNull();
  });

  it('la copia nueva que falla se aparta y la ruta vuelve a la anterior', () => {
    const d = ['app.acme.es'];
    const p = plan([copia('web', '172.18.0.5', d, { despliegue: NUEVO }), copia('web--prev', '172.18.0.4', d)], ['web'])!;
    expect(p.servidores).toEqual(['http://172.18.0.4:3000']);
    expect(Object.keys(p.routers)).toEqual([gemelo(d)]);
  });
});

describe('copiasDelServicio: lo que se pregunta a Docker', () => {
  it('las copias en marcha del servicio, con su dirección en cada red y si Docker las da por sanas', async () => {
    const lista = vi.spyOn(dockerQuery, 'listContainers').mockResolvedValue([
      { Id: 'a', Names: ['/web'], Labels: { 'traefik.enable': 'true' }, Status: 'Up 2 minutes (healthy)', NetworkSettings: { Networks: { 'skyway-edge': { IPAddress: '172.18.0.5' }, 'skyway-tienda': { IPAddress: '10.9.0.5' } } } },
      { Id: 'b', Names: ['/web-r2'], Labels: {}, Status: 'Up 3 seconds (health: starting)', NetworkSettings: { Networks: { 'skyway-edge': { IPAddress: '172.18.0.6' } } } },
      { Id: 'c', Names: ['/web-r3'], Labels: {}, Status: 'Up 2 hours (unhealthy)', NetworkSettings: { Networks: {} } },
      { Id: 'd', Names: ['/web-r4'], Labels: {}, Status: 'Up 2 hours', NetworkSettings: { Networks: {} } },
    ] as never);
    try {
      expect(await copiasDelServicio('srv_1')).toEqual([
        { nombre: 'web', etiquetas: { 'traefik.enable': 'true' }, ips: { 'skyway-edge': '172.18.0.5', 'skyway-tienda': '10.9.0.5' }, sana: true },
        { nombre: 'web-r2', etiquetas: {}, ips: { 'skyway-edge': '172.18.0.6' }, sana: false },
        { nombre: 'web-r3', etiquetas: {}, ips: {}, sana: false },
        { nombre: 'web-r4', etiquetas: {}, ips: {}, sana: true },
      ]);
      expect(lista).toHaveBeenCalledWith({ filters: { label: ['skyway.service=srv_1'], status: ['running'] } });
    } finally {
      lista.mockRestore();
    }
  });
});

describe('planDeRelevo: dos versiones que no publican lo mismo', () => {
  it('cambian los dominios: se copian los de ahora; el que el servicio ha dejado, no (puede ser ya de otro)', () => {
    const antes = ['app.acme.es', 'viejo.acme.es'];
    const ahora = ['app.acme.es', 'nuevo.acme.es'];
    const copias = [copia('web', '172.18.0.5', ahora, { despliegue: NUEVO }), copia('web--prev', '172.18.0.4', antes), copia('web-r2', '172.18.0.6', antes)];
    const p = plan(copias, ['web--prev'], ahora)!;
    expect(Object.keys(p.routers)).toEqual([gemelo(ahora)]);
    expect(hostsPorEntrada(p)).toEqual({ web: ['app.acme.es', 'nuevo.acme.es'] });
    // La réplica que aún lleva la versión anterior sigue en el reparto.
    expect(p.servidores).toEqual(['http://172.18.0.5:3000', 'http://172.18.0.6:3000']);
  });

  it('un nombre nunca tiene dos gemelos en el mismo punto de entrada, aunque dos versiones lo publiquen', () => {
    const antes = ['app.acme.es', 'viejo.acme.es'];
    const ahora = ['app.acme.es', 'nuevo.acme.es'];
    // Sin lista de nombres vigentes: el que solo lleva la réplica anterior se copia, pero una vez cada uno.
    const p = plan([copia('web', '172.18.0.5', ahora, { despliegue: NUEVO }), copia('web--prev', '172.18.0.4', antes), copia('web-r2', '172.18.0.6', antes)], ['web--prev'])!;
    expect(hostsPorEntrada(p)).toEqual({ web: ['app.acme.es', 'nuevo.acme.es', 'viejo.acme.es'] });
    expect(p.routers[gemelo(antes)].rule).toBe('Host(`viejo.acme.es`)');
  });

  it('se activa TLS entre una versión y otra: manda la que se despliega', () => {
    const d = ['app.acme.es'];
    const anterior = copia('web-r2', '172.18.0.6', d);
    const apartada = copia('web--prev', '172.18.0.4', d);
    conTls();
    const nueva = copia('web', '172.18.0.5', d, { despliegue: NUEVO });
    const p = plan([anterior, apartada, nueva], ['web--prev'], d)!;
    // El HTTP redirige (versión nueva), no sirve en claro (versión anterior).
    expect(p.routers[gemelo(d)].middlewares).toEqual([`${base}-https@docker`]);
    expect(hostsPorEntrada(p)).toEqual({ web: ['app.acme.es'], websecure: ['app.acme.es'] });
  });

  it('se desactiva TLS: el HTTPS de la réplica anterior se conserva mientras ella siga', () => {
    const d = ['app.acme.es'];
    conTls();
    const anterior = copia('web-r2', '172.18.0.6', d);
    const apartada = copia('web--prev', '172.18.0.4', d);
    sinTls();
    const nueva = copia('web', '172.18.0.5', d, { despliegue: NUEVO });
    const p = plan([anterior, apartada, nueva], ['web--prev'], d)!;
    expect(p.routers[gemelo(d)].middlewares).toEqual([`${base}-retry@docker`]);
    expect(p.routers[gemelo(d, '-secure')].tls).toEqual({ certResolver: 'le' });
    expect(hostsPorEntrada(p)).toEqual({ web: ['app.acme.es'], websecure: ['app.acme.es'] });
  });
});

describe('planDeRelevo: todo o nada', () => {
  const d = ['app.acme.es'];
  const nueva = () => copia('web', '172.18.0.5', d, { despliegue: NUEVO });
  const anterior = () => copia('web--prev', '172.18.0.4', d);

  it('sin ninguna copia que se quede no hay ruta', () => {
    expect(plan([nueva(), anterior()], ['web', 'web--prev'])).toBeNull();
    expect(plan([], [])).toBeNull();
  });

  it('sin dirección en su red de borde no hay ruta: no se adivina otra', () => {
    const sinRed = nueva();
    sinRed.ips = { 'skyway-tienda': '10.9.0.5' };
    expect(plan([sinRed, anterior()], ['web--prev'])).toBeNull();
    const rara = nueva();
    rara.ips[EDGE_NETWORK] = 'fe80::1';
    expect(plan([rara, anterior()], ['web--prev'])).toBeNull();
  });

  it('un router que no es como los que escribe Skyway no se copia a medias', () => {
    const router = traefikRouter(proyecto, servicio, d).router;
    const conPrioridad = nueva();
    conPrioridad.etiquetas[`traefik.http.routers.${router}.priority`] = '5';
    expect(plan([conPrioridad, anterior()], ['web--prev'])).toBeNull();

    const conRuta = nueva();
    conRuta.etiquetas[`traefik.http.routers.${router}.rule`] = 'Host(`app.acme.es`) && PathPrefix(`/api`)';
    expect(plan([conRuta, anterior()], ['web--prev'])).toBeNull();

    const otraEntrada = nueva();
    otraEntrada.etiquetas[`traefik.http.routers.${router}.entrypoints`] = 'traefik';
    expect(plan([otraEntrada, anterior()], ['web--prev'])).toBeNull();

    // También si lo raro lo lleva la copia que se va: lo suyo se quedaría sin cubrir.
    const viejaRara = anterior();
    viejaRara.etiquetas['traefik.http.routers.extra.rule'] = 'PathPrefix(`/`)';
    expect(plan([nueva(), viejaRara], ['web--prev'])).toBeNull();
  });

  it('una regla con algo que no sea un nombre de host válido no llega a Traefik', () => {
    const router = traefikRouter(proyecto, servicio, d).router;
    for (const regla of ['Host(`*`)', 'Host(`app.acme.es`) || HostRegexp(`.+`)', 'Host(`a b.es`)', '']) {
      const c = nueva();
      c.etiquetas[`traefik.http.routers.${router}.rule`] = regla;
      expect(plan([c, anterior()], ['web--prev']), regla).toBeNull();
    }
  });

  it('sin puerto válido no hay ruta', () => {
    const c = nueva();
    c.etiquetas[`traefik.http.services.${base}.loadbalancer.server.port`] = '0';
    expect(plan([c, anterior()], ['web--prev'])).toBeNull();
  });

  it('si ninguno de sus nombres sigue siendo del servicio no hay nada que publicar', () => {
    expect(plan([nueva(), anterior()], ['web--prev'], ['otro.acme.es'])).toBeNull();
  });
});

describe('lo publicado y lo que Traefik ha leído', () => {
  const unPlan = (ip: string): PlanRelevo =>
    plan([copia('web', ip, ['app.acme.es'], { despliegue: NUEVO }), copia('web--prev', '172.18.0.4', ['app.acme.es'])], ['web--prev'])!;

  it('cada cambio sube la generación; publicar lo mismo, no', () => {
    const llave = Symbol('a');
    expect(configuracionDeRelevos()).toEqual({ config: { http: { routers: {}, services: {} } }, generacion: 0 });
    expect(publicarRelevo('s1', unPlan('172.18.0.5'), llave)).toBe(1);
    expect(publicarRelevo('s1', unPlan('172.18.0.5'), llave)).toBe(1);
    expect(publicarRelevo('s1', unPlan('172.18.0.9'), llave)).toBe(2);
    const { config, generacion } = configuracionDeRelevos();
    expect(generacion).toBe(2);
    expect(Object.keys(config.http.routers)).toEqual([gemelo(['app.acme.es'])]);
    expect(config.http.services).toEqual({ [`skyway-relevo-${base}`]: { loadBalancer: { servers: [{ url: 'http://172.18.0.9:3000' }] } } });
  });

  it('solo la retira quien la publicó', () => {
    const llave = Symbol('a');
    publicarRelevo('s1', unPlan('172.18.0.5'), llave);
    retirarRelevo('s1', Symbol('otro'));
    expect(Object.keys(configuracionDeRelevos().config.http.routers)).toHaveLength(1);
    retirarRelevo('s1', llave);
    expect(configuracionDeRelevos()).toEqual({ config: { http: { routers: {}, services: {} } }, generacion: 2 });
  });

  it('la de un despliegue que ya no está en marcha deja de servirse, aunque nadie la retire', () => {
    let enMarcha = true;
    publicarRelevo('s1', unPlan('172.18.0.5'), Symbol('a'), () => enMarcha);
    expect(Object.keys(configuracionDeRelevos().config.http.routers)).toHaveLength(1);
    enMarcha = false;
    const despues = configuracionDeRelevos();
    expect(despues.config).toEqual({ http: { routers: {}, services: {} } });
    expect(despues.generacion).toBe(2);
    // Y no vuelve aunque el despliegue «reviva».
    enMarcha = true;
    expect(configuracionDeRelevos().config.http.routers).toEqual({});
  });

  it('Traefik lee el proveedor si lo ha hecho hace poco', () => {
    const t0 = 1_000_000;
    expect(traefikLeeElProveedor(t0)).toBe(false);
    anotarLecturaDeTraefik(0, t0);
    expect(traefikLeeElProveedor(t0 + 1000)).toBe(true);
    expect(traefikLeeElProveedor(t0 + TIEMPOS_RELEVO.recienteMs + 1)).toBe(false);
  });

  it('mientras Traefik lee desde su dirección, la lectura de cualquier otro no cuenta', () => {
    const t0 = 1_000_000;
    // Nadie reconocido todavía: cuenta la de cualquiera (no saber quién es Traefik no puede dejar los relevos sin ruta).
    anotarLecturaDeTraefik(0, t0);
    expect(traefikLeeElProveedor(t0)).toBe(true);
    // Traefik, reconocido, y después otro contenedor que pide la ruta sin parar.
    anotarLecturaDeTraefik(0, t0 + 2000, true);
    for (let t = t0 + 2100; t < t0 + 2000 + TIEMPOS_RELEVO.recienteMs; t += 100) anotarLecturaDeTraefik(0, t);
    // Si las del otro contaran, Traefik seguiría «leyendo»; solo cuenta la suya, y ya queda lejos.
    expect(traefikLeeElProveedor(t0 + 2000 + TIEMPOS_RELEVO.recienteMs)).toBe(false);
    // Traefik deja de reconocerse (recreado con otra dirección): vuelven a contar todas.
    anotarLecturaDeTraefik(0, t0 + 2000 + TIEMPOS_RELEVO.recienteMs + 1);
    expect(traefikLeeElProveedor(t0 + 2000 + TIEMPOS_RELEVO.recienteMs + 2)).toBe(true);
  });

  it('con SKYWAY_RELEVO_TRAEFIK_MS=0 (estas pruebas) no hay ni pausa ni ruta temporal', async () => {
    anotarLecturaDeTraefik(0);
    const relevo = new RelevoDeServicio({
      serviceId: 's1',
      base,
      despliegue: NUEVO,
      log: () => undefined,
      copias: async () => [copia('web', '172.18.0.5', ['app.acme.es'], { despliegue: NUEVO }), copia('web--prev', '172.18.0.4', ['app.acme.es'])],
    });
    const t = Date.now();
    expect(await relevo.apartar('web--prev')).toBe(false);
    relevo.anotarBaja();
    await relevo.cerrar();
    expect(Date.now() - t).toBeLessThan(200);
    expect(configuracionDeRelevos().generacion).toBe(0);
  });
});

describe('convive con lo demás que Skyway publica en el proveedor HTTP', () => {
  const relevos = () => {
    publicarRelevo(
      's1',
      plan([copia('web', '172.18.0.5', ['app.acme.es'], { despliegue: NUEVO }), copia('web--prev', '172.18.0.4', ['app.acme.es'])], ['web--prev'])!,
      Symbol('a'),
    );
    return configuracionDeRelevos().config;
  };

  const propia: ConfigSkyway = {
    http: {
      routers: {
        'skyway-redir-11111111': { rule: 'Host(`www.viejo.es`)', entryPoints: ['web'], service: 'noop@internal', priority: 1, middlewares: ['skyway-redir-11111111'] },
        'skyway-pre-22222222': { rule: 'Host(`www.nuevo.es`)', entryPoints: ['web'], service: 'skyway-otro-web@docker', priority: 1 },
      },
      middlewares: { 'skyway-redir-11111111': { redirectRegex: { regex: '^https?://[^/]+(.*)', replacement: 'https://www.nuevo.es${1}', permanent: false } } },
    },
  };
  const panel: TraefikDynamicConfig = {
    http: {
      routers: { 'skyway-panel-extra-x': { rule: 'Host(`panel2.acme.es`)', entryPoints: ['web'], service: 'skyway-panel-extra' } },
      services: { 'skyway-panel-extra': { loadBalancer: { servers: [{ url: 'http://skyway:4000' }] } } },
    },
  };
  const mailway = (): TraefikDynamicConfig => ({
    http: {
      routers: {
        'mailway-webmail-1': { rule: 'Host(`webmail.cliente.com`)', entryPoints: ['websecure'], service: 'mailway-webmail', tls: { certResolver: 'le' } },
        // Se hace pasar por una ruta temporal de Skyway.
        'skyway-relevo-falso': { rule: 'Host(`app.acme.es`)', entryPoints: ['web'], service: 'mailway-webmail' },
      },
      services: {
        'mailway-webmail': { loadBalancer: { servers: [{ url: 'http://mailway-webmail:80' }] } },
        // Y trae un servicio con el nombre del temporal.
        [`skyway-relevo-${base}`]: { loadBalancer: { servers: [{ url: 'http://mailway-webmail:80' }] } },
      },
    },
  });

  it('se suman redirecciones, prepublicación, Mailway, panel y relevos, cada uno con lo suyo', () => {
    const out = mezclarConfiguracion(mailway(), propia, panel, relevos()) as Json;
    expect(Object.keys(out.http.routers).sort()).toEqual(
      ['mailway-webmail-1', 'skyway-panel-extra-x', 'skyway-pre-22222222', 'skyway-redir-11111111', gemelo(['app.acme.es'])].sort(),
    );
    expect(Object.keys(out.http.services).sort()).toEqual(['mailway-webmail', 'skyway-panel-extra', `skyway-relevo-${base}`].sort());
    // El servicio temporal es el de Skyway, no el que traía Mailway con su nombre.
    expect(out.http.services[`skyway-relevo-${base}`].loadBalancer.servers).toEqual([{ url: 'http://172.18.0.5:3000' }]);
    expect(Object.keys(out.http.middlewares)).toEqual(['skyway-redir-11111111']);
    // Las redirecciones y la prepublicación siguen por debajo; la ruta temporal, por encima de las etiquetas.
    expect(out.http.routers['skyway-redir-11111111'].priority).toBe(1);
    expect(out.http.routers[gemelo(['app.acme.es'])].priority).toBe(PRIORIDAD_RELEVO);
  });

  it('sin relevos en curso, lo publicado no cambia', () => {
    const vacio = configuracionDeRelevos().config;
    expect(mezclarConfiguracion(mailway(), propia, panel, vacio)).toEqual(mezclarConfiguracion(mailway(), propia, panel));
    expect(mezclarConfiguracion({}, { http: { routers: {}, middlewares: {} } }, {}, vacio)).toEqual({});
  });

  it('solo con un relevo en curso se publica solo el relevo', () => {
    const out = mezclarConfiguracion({}, { http: { routers: {}, middlewares: {} } }, {}, relevos()) as Json;
    expect(Object.keys(out.http.routers)).toEqual([gemelo(['app.acme.es'])]);
    expect(Object.keys(out.http.services)).toEqual([`skyway-relevo-${base}`]);
    expect(out.http.middlewares).toBeUndefined();
  });
});

describe('GET /api/traefik/mailway', () => {
  const sondeo = (headers: Record<string, string> = {}) => app.inject({ method: 'GET', url: '/api/traefik/mailway', headers });

  it('sirve la ruta temporal y anota que Traefik se la ha llevado', async () => {
    const llave = Symbol('a');
    publicarRelevo(
      's1',
      plan([copia('web', '172.18.0.5', ['app.acme.es'], { despliegue: NUEVO }), copia('web--prev', '172.18.0.4', ['app.acme.es'])], ['web--prev'])!,
      llave,
    );
    expect(traefikLeeElProveedor()).toBe(false);
    let r = await sondeo();
    expect(r.statusCode).toBe(200);
    expect(r.json().http.routers[gemelo(['app.acme.es'])]).toMatchObject({ rule: 'Host(`app.acme.es`)', service: `skyway-relevo-${base}` });
    expect(r.json().http.services[`skyway-relevo-${base}`].loadBalancer.servers).toEqual([{ url: 'http://172.18.0.5:3000' }]);
    expect(traefikLeeElProveedor()).toBe(true);

    // Retirada: la lectura siguiente ya no la trae.
    retirarRelevo('s1', llave);
    r = await sondeo();
    expect(r.json()).toEqual({});
  });

  it('una petición que llega de internet a través de Traefik ni recibe nada ni cuenta como lectura', async () => {
    const r = await sondeo({ 'x-forwarded-for': '203.0.113.7' });
    expect(r.statusCode).toBe(404);
    expect(traefikLeeElProveedor()).toBe(false);
  });

  it('con Traefik leyendo desde su dirección, la de otro contenedor recibe la ruta pero no cuenta como lectura', async () => {
    establecerIpsTraefik(['172.18.0.3']);
    const desde = (remoteAddress: string) => app.inject({ method: 'GET', url: '/api/traefik/mailway', remoteAddress });
    expect((await desde('172.18.0.3')).statusCode).toBe(200);
    expect(traefikLeeElProveedor()).toBe(true);

    // Un relevo publica; quien lee es otro contenedor de la red: no vale como «Traefik lo ha leído».
    reiniciarRelevosParaPruebas();
    expect((await desde('::ffff:172.18.0.3')).statusCode).toBe(200);
    const gen = publicarRelevo(
      's1',
      plan([copia('web', '172.18.0.5', ['app.acme.es'], { despliegue: NUEVO }), copia('web--prev', '172.18.0.4', ['app.acme.es'])], ['web--prev'])!,
      Symbol('a'),
    );
    const otro = await desde('172.18.0.99');
    expect(otro.statusCode).toBe(200);
    expect(Object.keys(otro.json().http.routers)).toHaveLength(1);
    expect(generacionLeidaPorTraefik()).toBeLessThan(gen);
    expect((await desde('172.18.0.3')).statusCode).toBe(200);
    expect(generacionLeidaPorTraefik()).toBe(gen);
  });
});
