/**
 * Aislamiento de red entre proyectos (docs/AUDITORIA.md §1, 27).
 *
 * Todos los servicios con dominio compartían la red `skyway-edge` con el
 * panel, Traefik y Mailway: el contenedor de un cliente abría los puertos de
 * los de otro sin pasar por Traefik. Ahora cada proyecto tiene su red de borde.
 *
 * Aquí se prueba lo que no necesita Docker: nombres, subredes, etiquetas, qué
 * proyectos se quedan en la red de plataforma, cuándo una copia está pendiente
 * de cambiar de red y los permisos de las rutas. El comportamiento con Docker
 * y Traefik reales está en `scripts/prueba-real-redes.mjs`.
 */
import type { FastifyInstance } from 'fastify';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { copiaPendiente, proyectosDePlataforma } from '../src/aislamientored';
import { buildApp } from '../src/app';
import { API_TOKEN_PREFIX, hashApiToken, signToken } from '../src/auth';
import {
  closeDb,
  createProject,
  createService,
  createUser,
  createWorkspaceRow,
  getSetting,
  initDb,
  insertApiToken,
  listAudit,
  projectSlugExists,
  setEnv,
  setSetting,
} from '../src/db';
import { traefikLabels } from '../src/docker/containers';
import { docker, dockerQuery } from '../src/docker/client';
import { ensureNetwork, EDGE_NETWORK, esRedDeBordeDeProyecto, esRedPrivadaDeProyecto, projectEdgeNetworkName, projectNetworkName } from '../src/docker/networks';
import { bitsDeSubredPrivada } from '../src/docker/subredes';
import { MAILWAY_SETTING } from '../src/mailway';
import {
  aislamientoActivo,
  asegurarRedDeBorde,
  bitsDeSubred,
  cidrTexto,
  fijarAislamiento,
  fijarProyectosElegidos,
  motivoDePlataforma,
  parseCidr,
  primerBloqueLibre,
  proyectosElegidos,
  quedaSitio,
  redDeAmpliacion,
  redDeBordeDeseada,
  retirarRedDeBorde,
  seSolapan,
} from '../src/redesborde';
import type { ProjectRow, ServiceRow, UserRow } from '../src/types';
import { hashPassword, randomToken, slugify } from '../src/util';

// El cuerpo de una respuesta HTTP es frontera: se inspecciona sin tipar.
type Json = any;

const SAME_ORIGIN = { 'sec-fetch-site': 'same-origin' };

let app: FastifyInstance;
let adminCookie = '';
let adminApi: Record<string, string>;
let admin: UserRow;
let owner: UserRow;
let tienda: ProjectRow;
let otra: ProjectRow;
let correo: ProjectRow;
let panelCorreo: ServiceRow;
let webTienda: ServiceRow;

const sesion = () => ({ cookie: adminCookie, ...SAME_ORIGIN });
const cookieDe = (u: UserRow) => ({ cookie: `skyway_token=${signToken(u.id)}`, ...SAME_ORIGIN });

function tokenPara(user: UserRow): Record<string, string> {
  const secret = `${API_TOKEN_PREFIX}${randomToken(24)}`;
  insertApiToken({ user_id: user.id, name: 'pruebas', token_hash: hashApiToken(secret), prefix: secret.slice(0, 12), expires_at: null });
  return { authorization: `Bearer ${secret}` };
}

async function call(method: 'GET' | 'POST' | 'PUT', url: string, headers: Record<string, string>, body?: unknown) {
  const r = await app.inject({
    method,
    url,
    headers: body === undefined ? headers : { ...headers, 'content-type': 'application/json' },
    payload: body === undefined ? undefined : JSON.stringify(body),
  });
  let parsed: Json = null;
  try {
    parsed = r.json();
  } catch {
    /* sin JSON */
  }
  return { status: r.statusCode, body: parsed };
}

beforeAll(async () => {
  initDb();
  app = buildApp();
  await app.ready();
  const setup = await app.inject({
    method: 'POST',
    url: '/api/auth/setup',
    payload: { email: 'admin@example.com', password: 'contraseña1' },
    headers: SAME_ORIGIN,
  });
  expect(setup.statusCode, setup.body).toBe(200);
  adminCookie = String(setup.headers['set-cookie']).split(';')[0];
  admin = setup.json().user as UserRow;
  adminApi = tokenPara(admin);

  const ws = createWorkspaceRow('Cliente', { max_services: 100, max_projects: 10 });
  tienda = createProject('Tienda', 'tienda', null, ws.id);
  otra = createProject('Otra', 'otra', null, ws.id);
  correo = createProject('Correo', 'correo');
  owner = createUser('owner@example.com', hashPassword('contraseña1'), 'owner', ws.id);
  webTienda = createService(tienda.id, 'web', 'web', 'image', { image: 'nginx', port: 80, domains: ['tienda.example.com'] });
  panelCorreo = createService(correo.id, 'panel', 'panel', 'image', { image: 'mailway', port: 4100, domains: ['correo.example.com'] });
});

afterAll(async () => {
  await app.close();
  closeDb();
});

beforeEach(() => {
  fijarAislamiento(true);
  fijarProyectosElegidos([]);
  setSetting(MAILWAY_SETTING.serviceId, null);
  setSetting(MAILWAY_SETTING.baseUrl, null);
  setEnv(panelCorreo.id, {});
  setEnv(webTienda.id, {});
});

describe('nombres de las redes', () => {
  it('la red de borde de un proyecto es skyway_edge_<slug>', () => {
    expect(projectEdgeNetworkName({ slug: 'tienda' })).toBe('skyway_edge_tienda');
    expect(esRedDeBordeDeProyecto('skyway_edge_tienda')).toBe(true);
    expect(esRedDeBordeDeProyecto(EDGE_NETWORK)).toBe(false);
    expect(esRedDeBordeDeProyecto('skyway-tienda')).toBe(false);
  });

  it('ningún nombre de proyecto da una red privada que coincida con la de borde de otro ni con la de plataforma', () => {
    // Un slug no lleva guion bajo: «skyway-<slug>» nunca empieza por «skyway_edge_».
    for (const nombre of ['edge', 'Edge', 'edge_tienda', '_edge', 'edge tienda', 'EDGE-', 'édge']) {
      const slug = slugify(nombre);
      expect(slug).not.toContain('_');
      expect(esRedDeBordeDeProyecto(projectNetworkName({ slug } as ProjectRow))).toBe(false);
    }
  });

  it('el identificador «edge» está reservado: su red privada sería skyway-edge, la de plataforma', async () => {
    expect(projectNetworkName({ slug: 'edge' } as ProjectRow)).toBe(EDGE_NETWORK);
    expect(projectSlugExists('edge')).toBe(true);
    const r = await call('POST', '/api/projects', sesion(), { name: 'Edge' });
    expect(r.status).toBe(201);
    expect(r.body.project.slug).toBe('edge-2');
    expect(projectNetworkName(r.body.project)).not.toBe(EDGE_NETWORK);
  });
});

describe('subredes', () => {
  it('lee y escribe un CIDR, normalizado a su dirección de red', () => {
    expect(cidrTexto(parseCidr('172.18.0.0/16')!)).toBe('172.18.0.0/16');
    expect(cidrTexto(parseCidr('172.18.5.77/25')!)).toBe('172.18.5.0/25');
    expect(cidrTexto(parseCidr('255.255.255.255/32')!)).toBe('255.255.255.255/32');
    expect(cidrTexto(parseCidr('10.1.2.3/0')!)).toBe('0.0.0.0/0');
    for (const malo of ['', '172.18.0.0', '172.18.0.0/33', '300.1.1.1/24', 'fd00::/64', null, 7]) expect(parseCidr(malo)).toBeNull();
  });

  it('sabe si dos bloques se solapan', () => {
    const c = (t: string) => parseCidr(t)!;
    expect(seSolapan(c('172.18.0.0/16'), c('172.18.4.0/25'))).toBe(true);
    expect(seSolapan(c('172.18.0.0/25'), c('172.18.0.128/25'))).toBe(false);
    expect(seSolapan(c('172.18.0.0/25'), c('172.18.0.64/26'))).toBe(true);
    expect(seSolapan(c('10.0.0.0/8'), c('192.168.0.0/16'))).toBe(false);
    // Por encima de 127.x los enteros son «negativos» en JavaScript: se comparan sin signo.
    expect(seSolapan(c('192.168.0.0/24'), c('192.168.0.128/25'))).toBe(true);
    expect(seSolapan(c('192.168.0.0/24'), c('10.0.0.0/8'))).toBe(false);
  });

  it('elige el primer bloque libre del trozo y avisa cuando no queda ninguno', () => {
    const c = (t: string) => parseCidr(t)!;
    const trozo = c('172.18.0.0/16');
    expect(cidrTexto(primerBloqueLibre(trozo, 25, [])!)).toBe('172.18.0.0/25');
    expect(cidrTexto(primerBloqueLibre(trozo, 25, [c('172.18.0.0/25')])!)).toBe('172.18.0.128/25');
    expect(cidrTexto(primerBloqueLibre(trozo, 25, [c('172.18.0.0/25'), c('172.18.0.128/25')])!)).toBe('172.18.1.0/25');
    // Una red de otro tamaño dentro del trozo también cuenta como ocupada.
    expect(cidrTexto(primerBloqueLibre(trozo, 25, [c('172.18.0.0/24')])!)).toBe('172.18.1.0/25');
    expect(primerBloqueLibre(c('172.18.0.0/24'), 25, [c('172.18.0.0/25'), c('172.18.0.128/25')])).toBeNull();
    expect(primerBloqueLibre(trozo, 25, [trozo])).toBeNull();
    // Un trozo más pequeño que la subred pedida no sirve.
    expect(primerBloqueLibre(c('172.18.0.0/26'), 25, [])).toBeNull();
  });

  it('el tamaño de la subred es /25 salvo que SKYWAY_EDGE_SUBNET_BITS diga otro válido', () => {
    expect(bitsDeSubred(undefined)).toBe(25);
    expect(bitsDeSubred('24')).toBe(24);
    expect(bitsDeSubred('28')).toBe(28);
    for (const malo of ['', '16', '30', 'abc', '24.5']) expect(bitsDeSubred(malo)).toBe(25);
  });
});

/** Docker de mentira: lo justo para ver qué redes se crean, se eligen y se retiran. */
function dockerFalso(redes: Record<string, { subred: string; ocupadas: number; labels?: Record<string, string> }>) {
  const noExiste = Object.assign(new Error('no such network'), { statusCode: 404 });
  const creadas: Json[] = [];
  const retiradas: string[] = [];
  const red = (n: string) => ({
    inspect: async () => {
      if (!redes[n]) throw noExiste;
      return { IPAM: { Config: [{ Subnet: redes[n].subred }] }, Containers: {} };
    },
    remove: async () => {
      retiradas.push(n);
      delete redes[n];
    },
  });
  vi.spyOn(dockerQuery, 'getNetwork').mockImplementation(red as never);
  vi.spyOn(docker, 'getNetwork').mockImplementation(red as never);
  vi.spyOn(dockerQuery, 'listContainers').mockImplementation((async (o: Json) =>
    Array.from({ length: redes[o.filters.network[0]]?.ocupadas ?? 0 }, () => ({}))) as never);
  vi.spyOn(dockerQuery, 'listNetworks').mockImplementation((async () =>
    Object.entries(redes).map(([Name, r]) => ({ Name, Labels: r.labels ?? {}, IPAM: { Config: [{ Subnet: r.subred }] } }))) as never);
  vi.spyOn(docker, 'createNetwork').mockImplementation((async (o: Json) => {
    creadas.push(o);
    redes[o.Name] = { subred: o.IPAM?.Config?.[0]?.Subnet ?? '172.30.0.0/16', ocupadas: 0, labels: o.Labels };
    return red(o.Name);
  }) as never);
  return { creadas, retiradas };
}

describe('redes que se llenan y redes que se acaban', () => {
  afterEach(() => void vi.restoreAllMocks());
  const trozo = { 'skyway.edge.pool': '172.20.0.0/16' };

  it('una red /25 admite hasta dejar cuatro direcciones libres', () => {
    expect(quedaSitio('172.20.0.0/25', 121)).toBe(true);
    expect(quedaSitio('172.20.0.0/25', 122)).toBe(false);
    expect(quedaSitio(undefined, 500)).toBe(true);
  });

  it('con sitio usa la red de siempre; llena, crea la de ampliación y después la reutiliza', async () => {
    const redes: Parameters<typeof dockerFalso>[0] = { skyway_edge_tienda: { subred: '172.20.0.0/25', ocupadas: 10, labels: trozo } };
    const { creadas } = dockerFalso(redes);
    expect(await asegurarRedDeBorde(tienda)).toBe('skyway_edge_tienda');
    redes.skyway_edge_tienda.ocupadas = 124;
    expect(await asegurarRedDeBorde(tienda)).toBe('skyway_edge_tienda__2');
    expect(creadas).toHaveLength(1);
    expect(creadas[0].Labels).toMatchObject({ 'skyway.edge': 'true', 'skyway.project': tienda.id });
    expect(creadas[0].IPAM.Config[0].Subnet).toBe('172.20.0.128/25');
    expect(await asegurarRedDeBorde(tienda)).toBe('skyway_edge_tienda__2');
    expect(creadas).toHaveLength(1);
    expect(redDeAmpliacion(tienda, 1)).toBe('skyway_edge_tienda');
    expect(esRedDeBordeDeProyecto('skyway_edge_tienda__2')).toBe(true);
  });

  it('la red privada de un proyecto sale de un trozo, no se lleva un bloque entero', async () => {
    const { creadas } = dockerFalso({ skyway_edge_otra: { subred: '172.20.0.0/25', ocupadas: 1, labels: trozo } });
    await ensureNetwork(projectNetworkName(tienda));
    expect(creadas).toHaveLength(1);
    expect(creadas[0].IPAM.Config[0].Subnet).toBe('172.20.2.0/23');
    expect(esRedPrivadaDeProyecto(EDGE_NETWORK)).toBe(false);
    expect(esRedPrivadaDeProyecto('skyway-tienda')).toBe(true);
    expect(bitsDeSubredPrivada('')).toBe(23);
    expect(bitsDeSubredPrivada('24')).toBe(24);
  });

  it('al borrar un proyecto se retiran también sus redes de ampliación, y solo las suyas', async () => {
    const red = { subred: '172.20.0.0/25', ocupadas: 0 };
    const { retiradas } = dockerFalso({ skyway_edge_tienda: red, skyway_edge_tienda__2: red, 'skyway_edge_tienda-b': red, skyway_edge_otra: red });
    await retirarRedDeBorde(tienda);
    expect(retiradas.sort()).toEqual(['skyway_edge_tienda', 'skyway_edge_tienda__2']);
  });
});

describe('etiquetas de Traefik', () => {
  it('cada contenedor lleva en traefik.docker.network la red por la que se le alcanza', () => {
    const propia = traefikLabels(tienda, webTienda, ['tienda.example.com'], 80, projectEdgeNetworkName(tienda));
    expect(propia['traefik.docker.network']).toBe('skyway_edge_tienda');
    // Sin indicarla, la de siempre: lo desplegado antes del aislamiento no cambia.
    expect(traefikLabels(tienda, webTienda, ['tienda.example.com'], 80)['traefik.docker.network']).toBe(EDGE_NETWORK);
  });

  it('la red no cambia el router ni el servicio: la copia anterior y la nueva se suman al mismo balanceo', () => {
    const { ['traefik.docker.network']: _a, ...compartida } = traefikLabels(tienda, webTienda, ['tienda.example.com'], 80);
    const { ['traefik.docker.network']: _b, ...propia } = traefikLabels(tienda, webTienda, ['tienda.example.com'], 80, 'skyway_edge_tienda');
    expect(propia).toEqual(compartida);
  });
});

describe('qué red le toca a cada proyecto', () => {
  it('con el aislamiento activo, la de borde del proyecto; desactivado, la compartida', () => {
    expect(aislamientoActivo()).toBe(true);
    expect(redDeBordeDeseada(tienda)).toBe('skyway_edge_tienda');
    fijarAislamiento(false);
    expect(aislamientoActivo()).toBe(false);
    expect(redDeBordeDeseada(tienda)).toBe(EDGE_NETWORK);
    fijarAislamiento(true);
    // Activo es el valor por defecto: no deja nada guardado.
    expect(getSetting('red.aislamiento')).toBeNull();
  });

  it('el proyecto del panel de Mailway se queda en la red de plataforma', () => {
    expect(motivoDePlataforma(correo)).toBeNull();
    expect(redDeBordeDeseada(correo)).toBe('skyway_edge_correo');
    setSetting(MAILWAY_SETTING.serviceId, panelCorreo.id);
    expect(motivoDePlataforma(correo)).toBe('mailway');
    expect(redDeBordeDeseada(correo)).toBe(EDGE_NETWORK);
    expect(redDeBordeDeseada(tienda)).toBe('skyway_edge_tienda');
  });

  it('un proyecto sin cliente que habla con un contenedor de Mailway también, aunque Mailway no esté conectado', () => {
    setEnv(panelCorreo.id, { STALWART_URL: 'http://mailway-mail:8080', OTRA: 'valor' });
    expect(motivoDePlataforma(correo)).toBe('usa_mailway');
    expect(redDeBordeDeseada(correo)).toBe(EDGE_NETWORK);
    for (const valor of ['smtp://usuario:clave@mailway-mail:587', 'http://mailway-webmail', 'HTTP://MAILWAY-MAIL:8080/api']) {
      setEnv(panelCorreo.id, { X: valor });
      expect(motivoDePlataforma(correo), valor).toBe('usa_mailway');
    }
    // Un texto que solo menciona el nombre, u otro host que empieza igual, no cuenta.
    for (const valor of ['mailway-mail', 'http://mailway.example.com', 'http://no-mailway-mail:8080', 'https://example.com/mailway-mail']) {
      setEnv(panelCorreo.id, { X: valor });
      expect(motivoDePlataforma(correo), valor).toBeNull();
    }
  });

  it('un cliente no saca su proyecto del aislamiento escribiendo esa dirección en una variable', () => {
    setEnv(webTienda.id, { STALWART_URL: 'http://mailway-mail:8080' });
    expect(motivoDePlataforma(tienda)).toBeNull();
    expect(redDeBordeDeseada(tienda)).toBe('skyway_edge_tienda');
  });

  it('un administrador puede mantener un proyecto en la red de plataforma', () => {
    fijarProyectosElegidos([otra.id, otra.id, 'prj_que_no_existe']);
    expect(proyectosElegidos()).toEqual([otra.id]);
    expect(motivoDePlataforma(otra)).toBe('elegido');
    expect(redDeBordeDeseada(otra)).toBe(EDGE_NETWORK);
    expect(proyectosDePlataforma()).toEqual([{ projectId: otra.id, project: 'Otra', motivo: 'elegido' }]);
    fijarProyectosElegidos([]);
    expect(getSetting('red.plataforma')).toBeNull();
    expect(redDeBordeDeseada(otra)).toBe('skyway_edge_otra');
  });
});

describe('qué copias están pendientes de cambiar de red', () => {
  const borde = 'skyway_edge_tienda';
  it('aislado: sobra cualquier copia que siga en la red compartida', () => {
    // Desplegada antes del aislamiento.
    expect(copiaPendiente({ publicada: true, etiqueta: EDGE_NETWORK, enCompartida: true }, borde, false)).toBe(true);
    // Ya en la red de su proyecto.
    expect(copiaPendiente({ publicada: true, etiqueta: borde, enCompartida: false }, borde, false)).toBe(false);
    // Se le quitó el dominio pero su contenedor sigue conectado a la compartida.
    expect(copiaPendiente({ publicada: false, etiqueta: null, enCompartida: true }, borde, false)).toBe(true);
    // Estuvo marcado como de plataforma y se conectó en caliente: al desmarcarlo vuelve a sobrar.
    expect(copiaPendiente({ publicada: true, etiqueta: borde, enCompartida: true }, borde, false)).toBe(true);
  });

  it('plataforma: basta con estar en la red compartida, lleve la etiqueta que lleve', () => {
    expect(copiaPendiente({ publicada: true, etiqueta: EDGE_NETWORK, enCompartida: true }, EDGE_NETWORK, true)).toBe(false);
    expect(copiaPendiente({ publicada: true, etiqueta: 'skyway_edge_correo', enCompartida: true }, EDGE_NETWORK, true)).toBe(false);
    expect(copiaPendiente({ publicada: true, etiqueta: 'skyway_edge_correo', enCompartida: false }, EDGE_NETWORK, true)).toBe(true);
  });

  it('aislamiento desactivado: vuelve la copia que Traefik alcanza por la red del proyecto', () => {
    expect(copiaPendiente({ publicada: true, etiqueta: borde, enCompartida: false }, EDGE_NETWORK, false)).toBe(true);
    expect(copiaPendiente({ publicada: true, etiqueta: EDGE_NETWORK, enCompartida: true }, EDGE_NETWORK, false)).toBe(false);
    expect(copiaPendiente({ publicada: false, etiqueta: null, enCompartida: true }, EDGE_NETWORK, false)).toBe(false);
  });
});

describe('rutas de administración', () => {
  it('el estado lo ve un administrador, también con un token; un propietario de workspace no', async () => {
    const r = await call('GET', '/api/system/red', sesion());
    expect(r.status).toBe(200);
    // Sin Docker (como en las pruebas) dice lo que se sabe sin él.
    expect(r.body).toMatchObject({ docker: false, activo: true, servicios: [], pendientes: 0, detenidos: 0, plataforma: [] });
    expect(r.body.migracion).toMatchObject({ enCurso: false, total: 0 });
    expect((await call('GET', '/api/system/red', adminApi)).status).toBe(200);
    expect((await call('GET', '/api/system/red', cookieDe(owner))).status).toBe(403);
    expect((await call('GET', '/api/system/red', {})).status).toBe(401);
  });

  it('desactivar el aislamiento exige sesión de navegador: un token de administrador no basta', async () => {
    const conToken = await call('PUT', '/api/system/red', adminApi, { aislamiento: false });
    expect(conToken.status).toBe(403);
    expect(aislamientoActivo()).toBe(true);
    expect((await call('PUT', '/api/system/red', cookieDe(owner), { aislamiento: false })).status).toBe(403);
    expect(aislamientoActivo()).toBe(true);

    const r = await call('PUT', '/api/system/red', sesion(), { aislamiento: false });
    expect(r.status).toBe(200);
    expect(r.body.activo).toBe(false);
    expect(aislamientoActivo()).toBe(false);
    expect(listAudit({ action: 'network_isolation_changed', limit: 1 })[0]?.detail).toBe('desactivado');

    const vuelta = await call('PUT', '/api/system/red', sesion(), { aislamiento: true });
    expect(vuelta.body.activo).toBe(true);
    expect(listAudit({ action: 'network_isolation_changed', limit: 1 })[0]?.detail).toBe('activado');
    // Repetir el mismo valor no cambia nada ni deja otra entrada.
    const antes = listAudit({ action: 'network_isolation_changed' }).length;
    await call('PUT', '/api/system/red', sesion(), { aislamiento: true });
    expect(listAudit({ action: 'network_isolation_changed' }).length).toBe(antes);
  });

  it('marcar un proyecto como de plataforma: solo con sesión, solo proyectos que existen y con rastro', async () => {
    expect((await call('PUT', '/api/system/red', adminApi, { plataforma: [otra.id] })).status).toBe(403);
    expect(proyectosElegidos()).toEqual([]);
    const desconocido = await call('PUT', '/api/system/red', sesion(), { plataforma: ['prj_que_no_existe'] });
    expect(desconocido.status).toBe(400);
    expect(desconocido.body.code).toBe('invalid_project');
    expect((await call('PUT', '/api/system/red', sesion(), {})).status).toBe(400);

    const r = await call('PUT', '/api/system/red', sesion(), { plataforma: [otra.id] });
    expect(r.status).toBe(200);
    expect(r.body.plataforma).toEqual([{ projectId: otra.id, project: 'Otra', motivo: 'elegido' }]);
    expect(listAudit({ action: 'network_platform_projects_changed', limit: 1 })[0]?.detail).toBe('añadidos: Otra');
    const quitar = await call('PUT', '/api/system/red', sesion(), { plataforma: [] });
    expect(quitar.body.plataforma).toEqual([]);
    expect(listAudit({ action: 'network_platform_projects_changed', limit: 1 })[0]?.detail).toBe('quitados: Otra');
  });

  it('sin Docker, «aplicar» y «conciliar» responden 503 sin cambiar nada', async () => {
    const aplicar = await call('POST', '/api/system/red/aplicar', sesion(), {});
    expect(aplicar.status).toBe(503);
    expect((await call('POST', '/api/system/red/conciliar', sesion(), {})).status).toBe(503);
    expect((await call('POST', '/api/system/red/aplicar', cookieDe(owner), {})).status).toBe(403);
    expect((await call('POST', '/api/system/red/conciliar', cookieDe(owner), {})).status).toBe(403);
  });
});
