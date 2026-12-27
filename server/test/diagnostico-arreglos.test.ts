/**
 * Diagnóstico de despliegues fallidos: el error real, los arreglos con botón y
 * la explicación con IA.
 *
 * El caso de partida es un repositorio de pgvector desplegado como servicio de
 * repositorio: la imagen se construía, PostgreSQL salía al arrancar pidiendo
 * POSTGRES_PASSWORD y el diagnóstico decía «suele deberse a una variable que
 * falta» con la variable exacta escrita tres líneas más arriba.
 */
import { FastifyInstance } from 'fastify';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { buildApp } from '../src/app';
import { closeDb, createDeployment, createProject, createService, getEnv, getService, initDb, setEnv, setSetting, updateDeployment } from '../src/db';
import { versionNodePedida } from '../src/deploy/arreglos';
import { colaDelContenedor, diagnose } from '../src/deploy/diagnose';
import { interpretarRespuesta, limpiarParaIA } from '../src/deploy/explicacionia';
import { detectRuntimeIssues } from '../src/help/runtime';
import { GitConfig } from '../src/types';
import { setGeminiApiKey } from '../src/aigateway';
import { CUENTA_USO_INTERNO } from '../src/aiusage';
import { aiUsageAggregate } from '../src/db';
import { TOPE_TOTAL_DEFECTO_CENTS, estadoTopeIa, guardarTopeTotal } from '../src/topeia';

const m = vi.hoisted(() => ({ despliegues: [] as string[] }));

vi.mock('../src/deploy/deployer', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/deploy/deployer')>()),
  // Sin Docker en las pruebas: basta con saber que se pidió el despliegue.
  triggerDeploy: vi.fn((serviceId: string) => {
    m.despliegues.push(serviceId);
    return { id: 'dep_nuevo', service_id: serviceId, status: 'queued' };
  }),
}));

const SAME_ORIGIN = { 'sec-fetch-site': 'same-origin' };
const ERROR_CONTENEDOR =
  'El contenedor terminó inesperadamente (el proceso terminó enseguida (estado restarting, código n/a)). Consulta el registro del servicio.';

/** Registro como lo escribe el despliegue: sello ISO y las líneas del contenedor sangradas dos espacios. */
function registro(lineas: string[]): string {
  return lineas.map((l, i) => `2026-12-01T23:46:${String(10 + i).padStart(2, '0')}.000Z ${l}`).join('\n') + '\n';
}

const LOG_PGVECTOR = registro([
  'Construyendo con Dockerfile (Dockerfile)...',
  '#4 [internal] load metadata for docker.io/library/postgres:19-trixie',
  'Imagen construida: skyway/ivy-calver-ia-pgvector:37d85485',
  '⚠ La imagen guarda datos en /var/lib/postgresql (VOLUME) y el servicio no tiene un volumen en esa ruta: su contenido se reinicia en cada despliegue.',
  'Sin healthcheck configurado: periodo de gracia de 5s...',
  '— Últimas 4 líneas del contenedor fallido —',
  '  Error: Database is uninitialized and superuser password is not specified.',
  '         You must specify POSTGRES_PASSWORD to a non-empty value for the',
  '         superuser. For example, "-e POSTGRES_PASSWORD=password" on "docker run".',
  '  See PostgreSQL documentation about "trust":',
  `✖ Error: ${ERROR_CONTENEDOR}`,
]);

describe('diagnose: el error real del contenedor', () => {
  it('un primer despliegue que se cierra al arrancar tiene su diagnóstico', () => {
    const id = (motivo: string) => diagnose(`La réplica 1/1 no se inició (${motivo}).`, '')!.id;
    expect(id('estado restarting, código 1')).toBe('container-died');
    expect(id('el proceso finalizó durante el arranque (código 1)')).toBe('container-died');
    expect(id('estado exited, código 0')).toBe('exited-clean');
    expect(id('no respondió 2xx en /health')).toBe('healthcheck-failed');
  });

  it('rescata solo las líneas copiadas del contenedor', () => {
    const cola = colaDelContenedor(LOG_PGVECTOR);
    expect(cola[0]).toBe('Error: Database is uninitialized and superuser password is not specified.');
    expect(cola).toHaveLength(4);
    expect(cola.some((l) => l.includes('✖ Error'))).toBe(false);
  });

  it('reconoce el PostgreSQL sin contraseña y enseña la línea', () => {
    const d = diagnose(ERROR_CONTENEDOR, LOG_PGVECTOR)!;
    expect(d.id).toBe('postgres-sin-password');
    expect(d.title).toContain('POSTGRES_PASSWORD');
    expect(d.evidence).toContain('superuser password is not specified');
  });

  it('reconoce MySQL y MariaDB sin contraseña de root', () => {
    const mysql = registro([
      '— Últimas 2 líneas del contenedor fallido —',
      '  2026-12-01 [ERROR] [Entrypoint]: Database is uninitialized and password option is not specified',
      '      You need to specify one of the following as an environment variable: MYSQL_ROOT_PASSWORD',
    ]);
    expect(diagnose(ERROR_CONTENEDOR, mysql)!.id).toBe('mysql-sin-password');
    const mariadb = registro([
      '— Últimas 1 líneas del contenedor fallido —',
      '  [ERROR] [Entrypoint]: Database is uninitialized and password option is not specified. You need to specify one of MARIADB_ROOT_PASSWORD, MARIADB_ALLOW_EMPTY_ROOT_PASSWORD',
    ]);
    expect(diagnose(ERROR_CONTENEDOR, mariadb)!.id).toBe('mariadb-sin-password');
  });

  it('usa las reglas de los logs de aplicación con la variable exacta', () => {
    const log = registro(['— Últimas 2 líneas del contenedor fallido —', '  Iniciando servidor', '  Error: DATABASE_URL is not set']);
    const d = diagnose(ERROR_CONTENEDOR, log)!;
    expect(d.id).toBe('app-env-missing');
    expect(d.title).toBe('Falta la variable de entorno DATABASE_URL');
    expect(d.evidence).toBe('Error: DATABASE_URL is not set');
  });

  it('sin regla conocida, conserva la causa general y enseña la línea del error', () => {
    const log = registro([
      '— Últimas 3 líneas del contenedor fallido —',
      '  arrancando',
      '  boom: la configuración es incorrecta (failed to load)',
      '  saliendo',
    ]);
    const d = diagnose(ERROR_CONTENEDOR, log)!;
    expect(d.id).toBe('container-died');
    expect(d.evidence).toBe('boom: la configuración es incorrecta (failed to load)');
  });

  it('no toca los fallos de compilación', () => {
    const log = registro(['npm ERR! code ERESOLVE']);
    const d = diagnose('docker terminó con código 1', log)!;
    expect(d.id).toBe('build-npm');
    expect(d.evidence).toBeUndefined();
  });

  it('si GitHub rechaza la cuenta del proyecto, envía a renovarla; también en los registros anteriores', () => {
    const rechazo = "fatal: Authentication failed for 'https://github.com/bar/web.git/'";
    for (const linea of ['el token de la cuenta de GitHub', 'el conector de GitHub']) {
      const d = diagnose('No se pudo clonar', registro([`Clonando con ${linea} «Repositorios» (@bar)`, rechazo]))!;
      expect(d.id).toBe('git-auth-rejected');
      expect(d.fix).toContain('en el proyecto → Cuentas de GitHub');
    }
    expect(diagnose('No se pudo clonar', registro([rechazo]))!.fix).toContain('Ajustes → Token global de GitHub');
  });

  it('el detector de logs entiende «You must specify X»', () => {
    const [f] = detectRuntimeIssues('You must specify REDIS_URL to start');
    expect(f.id).toBe('env-missing');
    expect(f.title).toBe('Falta la variable de entorno REDIS_URL');
  });
});

describe('versionNodePedida', () => {
  it('con «>=» sube a la LTS y con «^» respeta la mayor pedida', () => {
    expect(versionNodePedida(`npm WARN EBADENGINE   required: { node: '>=18' },`)).toBe(22);
    expect(versionNodePedida(`npm WARN EBADENGINE   required: { node: '>=24.1.0' },`)).toBe(24);
    expect(versionNodePedida(`npm WARN EBADENGINE   required: { node: '^20.19.0' },`)).toBe(20);
    expect(versionNodePedida('sin avisos')).toBe(22);
  });
});

describe('explicación con IA: lo que sale hacia Gemini', () => {
  it('tacha los valores de las variables y lo que parece un secreto', () => {
    const texto = limpiarParaIA('conectando a postgres://app:superclave@db/x con token ghp_abcdefghijklmnop y valor s3cr3t0', ['s3cr3t0', '1']);
    expect(texto).not.toContain('s3cr3t0');
    expect(texto).not.toContain('superclave');
    expect(texto).not.toContain('ghp_abcdefghijklmnop');
  });

  it('interpreta el JSON aunque venga dentro de un bloque de código', () => {
    const e = interpretarRespuesta('```json\n{"resumen":"R","causa":"C","pasos":["a","",3,"b"]}\n```', 'gemini-4-hydrogen');
    expect(e).toMatchObject({ resumen: 'R', causa: 'C', pasos: ['a', 'b'], modelo: 'gemini-4-hydrogen' });
    expect(() => interpretarRespuesta('no es json', 'x')).toThrow(/formato/);
  });
});

describe('rutas de diagnóstico, arreglos e IA', () => {
  let app: FastifyInstance;
  let cookie = '';
  let serviceId = '';
  let deploymentId = '';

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
    cookie = String(setup.headers['set-cookie']).split(';')[0];

    const p = createProject('Ivy Calver IA', 'ivy-calver-ia');
    const s = createService(p.id, 'pgvector', 'pgvector-2', 'git', {
      repoUrl: 'https://github.com/pgvector/pgvector',
      branch: 'master',
      port: 5432,
      domains: [],
      webhookSecret: 'x',
    } as any);
    serviceId = s.id;
    setEnv(s.id, { OTRA: 'valor-secreto-largo' });
    const d = createDeployment(s.id, 'initial');
    updateDeployment(d.id, { status: 'failed', error: ERROR_CONTENEDOR, logs: LOG_PGVECTOR, finished_at: Date.now() });
    deploymentId = d.id;
  });

  afterAll(async () => {
    await app.close();
    closeDb();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  const pedir = (method: 'GET' | 'POST', url: string, payload?: unknown) =>
    app.inject({ method, url, payload: payload as any, headers: { cookie, ...SAME_ORIGIN } });

  it('el diagnóstico en vivo ofrece la contraseña y el volumen', async () => {
    const res = await pedir('GET', `/api/deployments/${deploymentId}/diagnostico`);
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.diagnostico.id).toBe('postgres-sin-password');
    expect(body.diagnostico.arreglos.map((a: any) => a.id)).toEqual(['credenciales-postgres', 'volumen:/var/lib/postgresql']);
    // La vista previa no lleva la contraseña: se genera al aplicar.
    expect(JSON.stringify(body.diagnostico.arreglos)).not.toMatch(/postgresql:\/\/postgres:[^•]/);
    expect(body.ia).toEqual({ disponible: false, modelo: null, explicacion: null });
  });

  it('aplica los arreglos una sola vez y despliega', async () => {
    const res = await pedir('POST', `/api/deployments/${deploymentId}/arreglos`, {
      ids: ['credenciales-postgres', 'volumen:/var/lib/postgresql', 'inventado'],
      desplegar: true,
    });
    expect(res.statusCode).toBe(202);
    const body = res.json();
    expect(body.aplicados.map((a: any) => a.id)).toEqual(['credenciales-postgres', 'volumen:/var/lib/postgresql']);
    expect(body.noDisponibles).toEqual(['inventado']);
    expect(m.despliegues).toEqual([serviceId]);

    const env = getEnv(serviceId);
    expect(env.POSTGRES_PASSWORD).toMatch(/^[A-Za-z0-9]{12,}$/);
    expect(env.DATABASE_URL).toBe(`postgresql://postgres:${env.POSTGRES_PASSWORD}@pgvector-2:5432/postgres`);
    expect(env.OTRA).toBe('valor-secreto-largo');
    const cfg = getService(serviceId)!.config as GitConfig;
    expect(cfg.volumes).toEqual([{ name: 'skyway-ivy-calver-ia-pgvector-2-data', containerPath: '/var/lib/postgresql' }]);

    // Repetirlo no cambia nada: ya no hace falta.
    const otra = await pedir('POST', `/api/deployments/${deploymentId}/arreglos`, { ids: ['credenciales-postgres'], desplegar: false });
    expect(otra.statusCode).toBe(409);
    expect(otra.json().code).toBe('nothing_to_apply');
    expect(getEnv(serviceId).POSTGRES_PASSWORD).toBe(env.POSTGRES_PASSWORD);

    const vivo = await pedir('GET', `/api/deployments/${deploymentId}/diagnostico`);
    expect(vivo.json().diagnostico.arreglos).toEqual([]);
  });

  it('sin clave de Gemini, la IA no está disponible', async () => {
    const res = await pedir('POST', `/api/deployments/${deploymentId}/explicacion-ia`, {});
    expect(res.statusCode).toBe(409);
    expect(res.json().code).toBe('ai_unavailable');
  });

  it('con clave, explica con gemini-4-hydrogen sin enviar secretos y guarda la respuesta', async () => {
    setGeminiApiKey('clave-del-operador');
    const fetchFalso = vi.fn(async (_url: string, _init: RequestInit) =>
      new Response(
        JSON.stringify({
          responseId: 'explicacion-1',
          usageMetadata: { promptTokenCount: 1000, candidatesTokenCount: 100, thoughtsTokenCount: 100 },
          candidates: [
            {
              content: {
                parts: [
                  { text: 'pensando…', thought: true },
                  { text: '{"resumen":"Falta la contraseña.","causa":"«superuser password is not specified»","pasos":["Añade POSTGRES_PASSWORD"]}' },
                ],
              },
            },
          ],
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      ),
    );
    vi.stubGlobal('fetch', fetchFalso);

    const res = await pedir('POST', `/api/deployments/${deploymentId}/explicacion-ia`, {});
    expect(res.statusCode).toBe(200);
    expect(res.json().explicacion).toMatchObject({ resumen: 'Falta la contraseña.', pasos: ['Añade POSTGRES_PASSWORD'], modelo: 'gemini-4-hydrogen' });

    expect(fetchFalso).toHaveBeenCalledTimes(1);
    const [url, init] = fetchFalso.mock.calls[0];
    expect(url).toContain('/v1beta/models/gemini-4-hydrogen:generateContent');
    const enviado = String(init.body);
    // Ni los valores de las variables (ni la contraseña recién generada) ni la clave en el cuerpo.
    expect(enviado).not.toContain('valor-secreto-largo');
    expect(enviado).not.toContain(getEnv(serviceId).POSTGRES_PASSWORD);
    expect(enviado).not.toContain('clave-del-operador');
    expect(enviado).toContain('POSTGRES_PASSWORD');

    // El gasto queda apuntado como uso interno y cuenta en el tope total.
    expect(aiUsageAggregate(CUENTA_USO_INTERNO, 0, Number.MAX_SAFE_INTEGER)).toMatchObject([
      { provider: 'gemini', model: 'gemini-4-hydrogen', tokens_in: 1000, tokens_out: 200, sale_micros: 0 },
    ]);
    expect(estadoTopeIa().gastoCents).toBe(1);

    // La segunda vez sale de lo guardado, sin pagar otra llamada.
    const otra = await pedir('POST', `/api/deployments/${deploymentId}/explicacion-ia`, {});
    expect(otra.statusCode).toBe(200);
    expect(fetchFalso).toHaveBeenCalledTimes(1);
    const vivo = await pedir('GET', `/api/deployments/${deploymentId}/diagnostico`);
    expect(vivo.json().ia).toMatchObject({ disponible: true, modelo: 'gemini-4-hydrogen' });
    expect(vivo.json().ia.explicacion.resumen).toBe('Falta la contraseña.');
  });

  it('con el tope total alcanzado no se llama a Gemini', async () => {
    const fetchFalso = vi.fn();
    vi.stubGlobal('fetch', fetchFalso);
    guardarTopeTotal(0);
    const res = await pedir('POST', `/api/deployments/${deploymentId}/explicacion-ia`, { rehacer: true });
    guardarTopeTotal(TOPE_TOTAL_DEFECTO_CENTS);
    expect(res.statusCode).toBe(409);
    expect(res.json().error).toContain('tope total');
    expect(fetchFalso).not.toHaveBeenCalled();
  });

  it('traduce los errores de Gemini a un mensaje claro', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response('{"error":{}}', { status: 404 })));
    const res = await pedir('POST', `/api/deployments/${deploymentId}/explicacion-ia`, { rehacer: true });
    expect(res.statusCode).toBe(502);
    expect(res.json().error).toContain('gemini-4-hydrogen no existe');
  });

  it('solo los despliegues fallidos tienen diagnóstico', async () => {
    const d = createDeployment(serviceId, 'manual');
    updateDeployment(d.id, { status: 'success', logs: '', finished_at: Date.now() });
    const res = await pedir('GET', `/api/deployments/${d.id}/diagnostico`);
    expect(res.statusCode).toBe(400);
  });
});
