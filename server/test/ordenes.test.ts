/**
 * Órdenes del servidor: actualizar y reiniciar Skyway y Mailway.
 *
 * - La API (`/api/system/ordenes`): quién puede, qué se admite, una a la vez,
 *   tope por hora y lo que queda en el fichero para el host y en la auditoría.
 * - El host (`scripts/ordenes/ordenes.sh`), el script real con dobles de
 *   docker, systemctl, skyway y mailway: su propia lista cerrada, caducidad,
 *   tope, cruces con copias y tareas programadas, enlaces simbólicos,
 *   resultado tras reiniciarse el propio panel e interruptor.
 * - Las dos listas coinciden.
 */
import { spawn, spawnSync } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import type { FastifyInstance } from 'fastify';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { buildApp } from '../src/app';
import { API_TOKEN_PREFIX, hashApiToken } from '../src/auth';
import { config } from '../src/config';
import { closeDb, createUser, initDb, insertApiToken, listAudit } from '../src/db';
import { RUTAS_CAPTACION } from '../src/captacionauth';
import { RUTAS_GESTION } from '../src/gestionauth';
import { MAX_ORDENES_HORA, ORDENES, PAUSA_ORDENES_S } from '../src/ordenes';
import { RUTAS_WHATSAPP } from '../src/whatsappauth';
import { hashPassword, randomToken } from '../src/util';

const SCRIPT = path.resolve(__dirname, '../../scripts/ordenes/ordenes.sh');
const RUTA = '/api/system/ordenes';
const MOTIVO = 'Aplicar el arreglo de los avisos';
const PARES = Object.entries(ORDENES).flatMap(([a, ps]) => ps.map((p) => `${a}:${p}`));
const iso = (ms: number) => new Date(ms).toISOString().replace(/\.\d{3}Z$/, 'Z');

describe('API de las órdenes', () => {
  let app: FastifyInstance;
  let admin: Record<string, string>;
  let cliente: Record<string, string>;
  const carpeta = (...p: string[]) => path.join(config.dataDir, 'ordenes', ...p);
  const pendientes = () => (fs.existsSync(carpeta('peticiones')) ? fs.readdirSync(carpeta('peticiones')) : []);
  const estado = (cambios: Record<string, unknown> = {}) => {
    fs.mkdirSync(carpeta(), { recursive: true });
    fs.writeFileSync(carpeta('estado.json'), JSON.stringify({ formato: 1, activas: true, enCurso: null, historial: [], ...cambios }));
  };
  const pedir = (body: unknown, headers = admin) =>
    app.inject({ method: 'POST', url: RUTA, headers: { ...headers, 'content-type': 'application/json' }, payload: JSON.stringify(body) });

  function token(email: string, role: 'admin' | 'member'): Record<string, string> {
    const user = createUser(email, hashPassword('contraseña-de-prueba-1'), role);
    const secreto = `${API_TOKEN_PREFIX}${randomToken(24)}`;
    insertApiToken({ user_id: user.id, name: 'pruebas', token_hash: hashApiToken(secreto), prefix: secreto.slice(0, 12), expires_at: null });
    return { authorization: `Bearer ${secreto}` };
  }

  beforeAll(async () => {
    initDb();
    app = await buildApp();
    admin = token('operacion@example.com', 'admin');
    cliente = token('cliente@example.com', 'member');
  });
  afterAll(async () => {
    await app.close();
    closeDb();
  });
  beforeEach(() => fs.rmSync(carpeta(), { recursive: true, force: true }));

  it('un token de administrador deja la orden para el host y queda auditada con su motivo', async () => {
    estado();
    const r = await pedir({ accion: 'reiniciar', pieza: 'mailway', motivo: `  ${MOTIVO}\n` });
    expect(r.statusCode, r.body).toBe(202);
    const [fichero] = pendientes();
    expect(fichero).toMatch(/^\d{13}-[0-9a-f]{4}\.json$/);
    const dejada = JSON.parse(fs.readFileSync(carpeta('peticiones', fichero), 'utf8'));
    expect(dejada).toEqual({
      formato: 1,
      accion: 'reiniciar',
      pieza: 'mailway',
      motivo: MOTIVO,
      solicitadoPor: expect.stringMatching(/^usr_/),
      fecha: expect.any(String),
    });
    // El correo solo consta en la auditoría.
    expect(JSON.stringify(dejada)).not.toContain('@');
    expect(JSON.stringify(listAudit({ limit: 5 }))).toContain(`reiniciar mailway · ${MOTIVO}`);
    const g = (await app.inject({ method: 'GET', url: RUTA, headers: admin })).json();
    expect(g).toMatchObject({ activas: true, instaladas: true, enCurso: null, pendientes: [r.json().orden.id] });
  });

  it('solo un administrador: ni sin sesión, ni un cliente, ni las claves de otras herramientas', async () => {
    estado();
    const orden = { accion: 'reiniciar', pieza: 'skyway', motivo: MOTIVO };
    expect((await pedir(orden, {})).statusCode).toBe(401);
    expect((await pedir(orden, cliente)).statusCode).toBe(403);
    for (const prefijo of ['skp_', 'skg_', 'skc_', 'skw_']) {
      const r = await pedir(orden, { authorization: `Bearer ${prefijo}${'a'.repeat(48)}` });
      expect([401, 403], prefijo).toContain(r.statusCode);
    }
    expect((await app.inject({ method: 'GET', url: RUTA, headers: cliente })).statusCode).toBe(403);
    for (const lista of [RUTAS_GESTION, RUTAS_CAPTACION, RUTAS_WHATSAPP]) {
      expect([...lista].filter((x) => x.includes('/system/ordenes'))).toEqual([]);
    }
    expect(pendientes()).toEqual([]);
  });

  it('rechaza lo que no está en la lista, los parámetros de más y un motivo vacío', async () => {
    estado();
    for (const mala of [
      { accion: 'actualizar', pieza: 'traefik', motivo: MOTIVO },
      { accion: 'parar', pieza: 'skyway', motivo: MOTIVO },
      { accion: 'desactivar', pieza: 'parches', motivo: MOTIVO },
      { accion: 'activar', pieza: 'mailway', motivo: MOTIVO },
      { accion: 'reiniciar', pieza: 'traslado', motivo: MOTIVO },
      { accion: 'reiniciar', pieza: 'servidor', motivo: MOTIVO },
      { accion: 'activar', pieza: 'traslado', motivo: MOTIVO, buzon: 'info@example.com' },
      { accion: 'reiniciar', pieza: 'parches', motivo: MOTIVO },
      { accion: 'activar', pieza: 'parches', motivo: MOTIVO, hora: '03:30' },
      { accion: 'actualizar', pieza: 'skyway; reboot', motivo: MOTIVO },
      { accion: 'actualizar', pieza: 'skyway', motivo: MOTIVO, rama: 'otra' },
      { accion: 'actualizar', pieza: 'skyway', motivo: '   corto   ' },
      { accion: 'actualizar', pieza: 'skyway' },
    ]) {
      const r = await pedir(mala);
      expect(r.statusCode, JSON.stringify(mala)).toBe(400);
      expect(r.json().code).toBe('orden_no_valida');
    }
    expect(pendientes()).toEqual([]);
  });

  it('no deja nada si el host no atiende, si está ocupado o si se pasa del tope', async () => {
    const orden = { accion: 'actualizar', pieza: 'skyway', motivo: MOTIVO };
    const codigo = async () => (await pedir(orden)).json().code;
    expect(await codigo()).toBe('ordenes_no_instaladas');
    estado({ activas: false });
    expect(await codigo()).toBe('ordenes_desactivadas');
    estado({ enCurso: { id: 'x', inicio: iso(Date.now() - 60_000) } });
    expect(await codigo()).toBe('ordenes_ocupadas');
    const hechas = (resultado: string) =>
      Array.from({ length: MAX_ORDENES_HORA }, (_, i) => ({ id: `x${i}`, inicio: iso(Date.now() - 60_000), resultado }));
    estado({ historial: hechas('correcta') });
    const r = await pedir(orden);
    expect([r.statusCode, r.json().code]).toEqual([429, 'ordenes_demasiadas']);
    estado({ historial: [{ id: 'x', inicio: iso(Date.now() - 300_000), fin: iso(Date.now() - 60_000), resultado: 'fallida' }] });
    const p = await pedir(orden);
    expect([p.statusCode, p.json().code]).toEqual([429, 'ordenes_en_pausa']);
    expect(Number(p.headers['retry-after'])).toBeGreaterThan(50);
    expect(pendientes()).toEqual([]);

    // Las rechazadas no gastan tope y una «en curso» de hace horas no bloquea.
    estado({ historial: hechas('rechazada'), enCurso: { id: 'x', inicio: iso(Date.now() - 4 * 3600_000) } });
    expect((await pedir(orden)).statusCode).toBe(202);
    expect(await codigo()).toBe('ordenes_ocupadas');
    expect(pendientes()).toHaveLength(1);
  });

  it('un estado roto no rompe la lectura', async () => {
    fs.mkdirSync(carpeta(), { recursive: true });
    fs.writeFileSync(carpeta('estado.json'), '{"formato":');
    const r = await app.inject({ method: 'GET', url: RUTA, headers: admin });
    expect(r.statusCode).toBe(200);
    expect(r.json()).toMatchObject({ activas: false, instaladas: false, historial: [] });
  });
});

describe('ordenes.sh en el host', () => {
  let raiz: string;
  const en = (...p: string[]) => path.join(raiz, ...p);
  const leer = (f: string) => (fs.existsSync(f) ? fs.readFileSync(f, 'utf8') : '');
  const llamadas = () => leer(en('llamadas')).split('\n').filter(Boolean);
  const estadoPanel = () => JSON.parse(leer(en('volumen/ordenes/estado.json')));
  let serie = 0;

  const entorno = (extra: Record<string, string> = {}) => ({
    PATH: `${en('bin')}:${process.env.PATH}`,
    HOME: raiz,
    FALSO_DIR: raiz,
    ORDENES_ESTADO_DIR: en('var'),
    ORDENES_SYSTEMD_DIR: en('systemd'),
    ORDENES_CERROJO_COPIAS: en('cerrojo-copias'),
    ORDENES_SKYWAY: en('skyway'),
    ORDENES_MAILWAY: en('mailway/deploy/mailway.sh'),
    ...extra,
  });
  function ordenes(orden: string, extra: Record<string, string> = {}) {
    const r = spawnSync('bash', [SCRIPT, orden], { env: entorno(extra), encoding: 'utf8', timeout: 30_000 });
    return { code: r.status, salida: `${r.stdout}${r.stderr}` };
  }
  function dejar(orden: Record<string, unknown>, nombre?: string): string {
    const id = `${1797895955000 + serie++}-abcd`;
    fs.writeFileSync(
      en('volumen/ordenes/peticiones', nombre ?? `${id}.json`),
      JSON.stringify({ formato: 1, motivo: MOTIVO, solicitadoPor: 'usr_operacion', fecha: iso(Date.now()), ...orden }),
    );
    return id;
  }
  /** Como si las órdenes anteriores hubieran terminado hace 10 minutos (o empezado hace `inicioMs`). */
  function pasaElTiempo(inicioMs?: number) {
    const f = en('var/estado.json');
    const e = JSON.parse(leer(f));
    for (const o of e.historial ?? []) {
      o.fin = iso(Date.now() - 600_000);
      if (inicioMs) o.inicio = iso(Date.now() - inicioMs);
    }
    fs.writeFileSync(f, JSON.stringify(e));
  }
  const MAIN = 'a'.repeat(40);
  const ci = (...runs: [string, string | null][]) =>
    fs.writeFileSync(en('ci.json'), JSON.stringify({ total_count: runs.length, check_runs: runs.map(([status, conclusion]) => ({ status, conclusion })) }));
  const quedan = () => fs.readdirSync(en('volumen/ordenes/peticiones'));

  beforeEach(() => {
    raiz = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'skyway-ordenes-')));
    for (const d of ['bin', 'volumen', 'mailway/deploy']) fs.mkdirSync(en(d), { recursive: true });
    fs.writeFileSync(en('mailway/package.json'), '{"version":"1.14.0"}');
    const doble = (f: string, lineas: string[]) => fs.writeFileSync(en(f), ['#!/usr/bin/env bash', ...lineas, ''].join('\n'), { mode: 0o755 });
    doble('bin/id', ['echo "${FALSO_UID:-0}"']);
    doble('bin/docker', ['case "$1" in inspect) echo datos;; volume) echo "$FALSO_DIR/volumen";; exec) echo "aviso $*" >> "$FALSO_DIR/avisos";; esac']);
    // Solo lo que mira GitHub es simulado; el commit de cada copia lo da el git real.
    doble('bin/git', [
      'case "$*" in',
      '  *"/mailway remote get-url"*) echo "${FALSO_ORIGEN:-git@github.com:NkrowOne/Mailway.git}";;',
      '  *"remote get-url"*) echo "${FALSO_ORIGEN:-https://github.com/NkrowOne/Skyway.git}";;',
      '  *"--abbrev-ref"*) echo "${FALSO_RAMA:-origin/main}";;',
      `  *ls-remote*) printf '${MAIN}\\trefs/heads/main\\n';;`,
      `  *) PATH="\${PATH#*:}" exec git "$@";;`,
      'esac',
    ]);
    doble('bin/curl', ['echo "$*" >> "$FALSO_DIR/github"', 'cat "$FALSO_DIR/ci.json"']);
    ci(['completed', 'success'], ['completed', 'skipped']);
    doble('bin/systemctl', [
      'echo "systemctl $*" >> "$FALSO_DIR/llamadas"',
      'if [ "$1" = is-active ]; then if [ "$2" = "${FALSO_ACTIVA:-}" ]; then echo activating; else echo inactive; fi; fi',
    ]);
    const pieza = (nombre: string) => [
      `echo "${nombre} $*" >> "$FALSO_DIR/llamadas"`,
      'echo "$ACTUALIZAR_SOLO" > "$FALSO_DIR/solo"',
      // Lo que ve el panel mientras la orden corre.
      'cp "$FALSO_DIR/volumen/ordenes/estado.json" "$FALSO_DIR/durante.json"',
      'if [ -n "${FALSO_ESPERA:-}" ]; then sleep "$FALSO_ESPERA"; fi',
      'printf "\\033[32m✓ Terminado: todo responde.\\033[0m\\n"',
      'exit "${FALSO_CODIGO:-0}"',
    ];
    doble('skyway', pieza('skyway'));
    doble('mailway/deploy/mailway.sh', pieza('mailway'));
    const r = ordenes('on');
    expect(r.code, r.salida).toBe(0);
    fs.rmSync(en('llamadas'), { force: true });
  });
  afterEach(() => fs.rmSync(raiz, { recursive: true, force: true }));
  const piezas = () => llamadas().filter((l) => !l.startsWith('systemctl'));

  it('ejecuta exactamente la lista del panel, cada una con su línea fija', () => {
    const esperadas: Record<string, string | string[]> = {
      'actualizar:skyway': 'skyway update --auto',
      'actualizar:mailway': 'mailway update --auto',
      'reiniciar:skyway': 'skyway reiniciar panel --auto',
      'reiniciar:traefik': 'skyway reiniciar traefik --auto',
      'reiniciar:mailway': 'mailway reiniciar --auto',
      'activar:parches': 'skyway parches on',
      'activar:traslado': ['mailway traslado on', 'mailway traslado status'],
      'desactivar:traslado': ['mailway traslado off', 'mailway traslado status'],
    };
    expect(Object.keys(esperadas).sort()).toEqual([...PARES].sort());
    // La lista del script, leída de su «case»: una de más allí también falla.
    const enScript = [...fs.readFileSync(SCRIPT, 'utf8').matchAll(/^ {4}([a-z]+:[a-z]+)\) ORDEN=/gm)].map((m) => m[1]);
    expect(enScript.sort()).toEqual([...PARES].sort());
    expect(fs.readFileSync(SCRIPT, 'utf8')).toContain(`MAX_POR_HORA=${MAX_ORDENES_HORA}\n`);
    expect(fs.readFileSync(SCRIPT, 'utf8')).toContain(`PAUSA_S=${PAUSA_ORDENES_S}\n`);
    for (const par of PARES) {
      const [accion, pieza] = par.split(':');
      dejar({ accion, pieza });
      const r = ordenes('atender');
      expect(r.code, r.salida).toBe(0);
      // La lista ya tiene más pares que el tope por hora: que no cuenten.
      pasaElTiempo(2 * 3600_000);
    }
    expect(piezas()).toEqual(PARES.flatMap((p) => esperadas[p]));
    expect(quedan()).toEqual([]);
  });

  it('el resultado sobrevive al reinicio del propio panel y dice la verdad', () => {
    const id = dejar({ accion: 'reiniciar', pieza: 'skyway' });
    expect(ordenes('atender').code).toBe(0);
    expect(JSON.parse(leer(en('durante.json'))).enCurso).toMatchObject({ id, accion: 'reiniciar', pieza: 'skyway', motivo: MOTIVO });
    const e = estadoPanel();
    expect(e.enCurso).toBeNull();
    expect(e.historial[0]).toMatchObject({ id, resultado: 'correcta', codigo: 0, detalle: expect.stringContaining('✓ Terminado: todo responde.') });
    expect(e.historial[0].detalle).not.toContain('\u001b');
    expect(e.versiones.mailway.version).toBe('1.14.0');
    expect(e.versiones.skyway.commit).toMatch(/^[0-9a-f]{40}$/);

    pasaElTiempo();
    dejar({ accion: 'actualizar', pieza: 'skyway' });
    ordenes('atender', { FALSO_CODIGO: '2' });
    expect(estadoPanel().historial[0]).toMatchObject({ accion: 'actualizar', resultado: 'fallida', codigo: 2 });
  });

  it('una orden cortada queda como interrumpida y no se repite', () => {
    const f = en('var/estado.json');
    const e = JSON.parse(leer(f));
    fs.writeFileSync(f, JSON.stringify({ ...e, enCurso: { id: 'cortada', accion: 'actualizar', pieza: 'skyway', inicio: iso(Date.now()) } }));
    expect(ordenes('atender').code).toBe(0);
    expect(estadoPanel()).toMatchObject({ enCurso: null, historial: [{ id: 'cortada', resultado: 'interrumpida' }] });
    expect(piezas()).toEqual([]);
  });

  it('descarta lo que no es una orden de la lista, aunque el panel lo haya dejado pasar', () => {
    dejar({ accion: 'actualizar', pieza: 'traefik' });
    dejar({ accion: 'desactivar', pieza: 'parches' });
    dejar({ accion: 'reiniciar', pieza: 'skyway --forzar' });
    dejar({ accion: 'reiniciar', pieza: '$(touch /tmp/no)' });
    dejar({ accion: 'reiniciar', pieza: 'skyway', formato: 2 });
    dejar({ accion: 'actualizar', pieza: 'skyway', rama: 'otra' });
    dejar({ accion: 'reiniciar', pieza: 'skyway', motivo: 'x'.repeat(5000) });
    dejar({ accion: 'reiniciar', pieza: 'skyway' }, 'otro nombre.json');
    fs.writeFileSync(en('fuera.json'), JSON.stringify({ formato: 1, accion: 'reiniciar', pieza: 'skyway', motivo: MOTIVO, solicitadoPor: 'x', fecha: iso(Date.now()) }));
    fs.symlinkSync(en('fuera.json'), en('volumen/ordenes/peticiones', '1797895959999-abcd.json'));
    const r = ordenes('atender');
    expect(r.code, r.salida).toBe(0);
    expect(piezas()).toEqual([]);
    // La carpeta queda vacía: si no, systemd relanzaría la unidad sin parar.
    expect(quedan()).toEqual([]);
    expect(fs.existsSync(en('fuera.json'))).toBe(true);
    // Un solo aviso con el total, no uno por fichero.
    expect(leer(en('avisos')).trim().split('\n')).toEqual([expect.stringMatching(/--nivel error .*ha descartado 9 peticiones/)]);
  });

  it('rechaza una orden caducada, la que pasa del tope y la que se cruza con una copia o una tarea programada', async () => {
    const ultimo = () => estadoPanel().historial[0];
    dejar({ accion: 'reiniciar', pieza: 'skyway', fecha: iso(Date.now() - 16 * 60_000) });
    ordenes('atender');
    expect(ultimo()).toMatchObject({ resultado: 'rechazada', codigo: null, detalle: expect.stringContaining('caducado') });

    for (const u of ['skyway-auto-update.service', 'mailway-auto-update.service', 'skyway-copias.service']) {
      dejar({ accion: 'actualizar', pieza: 'mailway' });
      ordenes('atender', { FALSO_ACTIVA: u });
      expect(ultimo()).toMatchObject({ resultado: 'rechazada', detalle: expect.stringContaining('tarea programada') });
    }

    fs.writeFileSync(en('cerrojo-copias'), '');
    const copia = spawn('flock', [en('cerrojo-copias'), 'bash', '-c', 'echo lista; read -r _'], { stdio: ['pipe', 'pipe', 'ignore'] });
    await new Promise((ok) => copia.stdout.once('data', ok));
    dejar({ accion: 'reiniciar', pieza: 'mailway' });
    ordenes('atender');
    expect(ultimo()).toMatchObject({ resultado: 'rechazada', detalle: expect.stringContaining('copia') });
    const fin = new Promise((ok) => copia.once('exit', ok));
    copia.stdin.end('\n');
    await fin;
    expect(piezas()).toEqual([]);

    dejar({ accion: 'reiniciar', pieza: 'traefik' });
    dejar({ accion: 'reiniciar', pieza: 'traefik' });
    ordenes('atender');
    expect(piezas()).toHaveLength(1);
    expect(ultimo()).toMatchObject({ resultado: 'rechazada', detalle: expect.stringContaining('2 minutos') });
    for (let i = 0; i < MAX_ORDENES_HORA; i++) {
      pasaElTiempo();
      dejar({ accion: 'reiniciar', pieza: 'traefik' });
      ordenes('atender');
    }
    expect(piezas()).toHaveLength(MAX_ORDENES_HORA);
    expect(ultimo()).toMatchObject({ resultado: 'rechazada', detalle: expect.stringContaining('máximo') });
  });

  it('con el correo en otro servidor, no lo arranca aquí', () => {
    fs.writeFileSync(en('mudanza-correo.json'), '{"ip":"192.0.2.7","terminado":"2026-12-23T03:00:00Z"}');
    for (const orden of [{ accion: 'reiniciar', pieza: 'mailway' }, { accion: 'actualizar', pieza: 'mailway' }, { accion: 'activar', pieza: 'traslado' }]) {
      dejar(orden);
      ordenes('atender');
      expect(estadoPanel().historial[0]).toMatchObject({ resultado: 'rechazada', detalle: expect.stringContaining('192.0.2.7') });
    }
    expect(piezas()).toEqual([]);
    dejar({ accion: 'reiniciar', pieza: 'traefik' });
    ordenes('atender');
    expect(piezas()).toHaveLength(1);
  });

  it('el traslado solo consta como correcto si su comprobación también lo es', () => {
    const conFallo = (orden: string) =>
      fs.writeFileSync(
        en('mailway/deploy/mailway.sh'),
        `#!/usr/bin/env bash\necho "mailway $*" >> "$FALSO_DIR/llamadas"\necho "! Resultado de $2."\n[ "$2" != ${orden} ]\n`,
      );
    // Los contenedores no quedan sanos: «traslado on» termina bien y lo dice «status».
    conFallo('status');
    dejar({ accion: 'activar', pieza: 'traslado' });
    ordenes('atender');
    expect(estadoPanel().historial[0]).toMatchObject({ resultado: 'fallida', codigo: 1, detalle: expect.stringContaining('Resultado de status') });
    // Si falla el propio cambio, no se comprueba nada más.
    pasaElTiempo();
    conFallo('off');
    dejar({ accion: 'desactivar', pieza: 'traslado' });
    ordenes('atender');
    expect(estadoPanel().historial[0]).toMatchObject({ accion: 'desactivar', pieza: 'traslado', resultado: 'fallida', codigo: 1 });
    expect(piezas()).toEqual(['mailway traslado on', 'mailway traslado status', 'mailway traslado off']);
  });

  it('un reinicio y el traslado conservan el cerrojo de las copias; una actualización lo suelta para su copia previa', () => {
    fs.writeFileSync(en('cerrojo-copias'), '');
    fs.writeFileSync(
      en('mailway/deploy/mailway.sh'),
      '#!/usr/bin/env bash\nif flock -n "$FALSO_DIR/cerrojo-copias" true; then echo "$1 libre"; else echo "$1 tomado"; fi >> "$FALSO_DIR/llamadas"\n',
    );
    dejar({ accion: 'reiniciar', pieza: 'mailway' });
    ordenes('atender');
    pasaElTiempo();
    dejar({ accion: 'actualizar', pieza: 'mailway' });
    ordenes('atender');
    pasaElTiempo();
    dejar({ accion: 'desactivar', pieza: 'traslado' });
    ordenes('atender');
    expect(piezas()).toEqual(['reiniciar tomado', 'update libre', 'traslado tomado', 'traslado tomado']);
  });

  it('solo actualiza la punta de «main» de la casa con la CI en verde, y fija ese commit', () => {
    const ultimo = () => estadoPanel().historial[0];
    const no = (texto: string, extra: Record<string, string> = {}, pieza = 'skyway') => {
      dejar({ accion: 'actualizar', pieza });
      ordenes('atender', extra);
      expect(ultimo()).toMatchObject({ resultado: 'rechazada', detalle: expect.stringContaining(texto) });
    };
    no('no sigue la rama', { FALSO_RAMA: 'origin/pruebas' });
    no('no sigue la rama', { FALSO_ORIGEN: 'https://github.com/otra/Skyway' });
    no('no sigue la rama', { FALSO_ORIGEN: 'https://usuario:clave@example.com/github.com/NkrowOne/Mailway' }, 'mailway');
    expect(leer(en('var/estado.json'))).not.toContain('clave');
    ci(['completed', 'success'], ['in_progress', null]);
    no('no ha terminado');
    ci(['completed', 'success'], ['completed', 'failure']);
    no('tiene fallos');
    ci();
    no('No se ha podido comprobar la CI');
    ci(['completed', 'skipped']);
    no('No se ha podido comprobar la CI');
    fs.writeFileSync(en('ci.json'), 'no es json');
    no('No se ha podido comprobar la CI', {}, 'mailway');
    expect(piezas()).toEqual([]);

    // Un escaneo de seguridad programado que falla o sigue en marcha no bloquea la actualización.
    fs.writeFileSync(en('ci.json'), JSON.stringify({ total_count: 4, check_runs: [
      { name: 'Pruebas', status: 'completed', conclusion: 'success' },
      { name: 'Dependencias npm', status: 'completed', conclusion: 'failure' },
      { name: 'Imágenes de la plataforma', status: 'in_progress', conclusion: null },
      { name: 'CodeQL', app: { slug: 'github-advanced-security' }, status: 'completed', conclusion: 'failure' },
    ] }));
    dejar({ accion: 'actualizar', pieza: 'mailway' });
    ordenes('atender');
    expect(ultimo()).toMatchObject({ resultado: 'correcta' });
    expect(leer(en('github'))).toContain(`/repos/NkrowOne/Mailway/commits/${MAIN}/check-runs`);
    expect(leer(en('solo')).trim()).toBe(MAIN);

    // Un reinicio no depende de GitHub: es lo que se intenta cuando algo falla.
    ci(['completed', 'failure']);
    pasaElTiempo();
    dejar({ accion: 'reiniciar', pieza: 'mailway' });
    ordenes('atender');
    expect(ultimo()).toMatchObject({ accion: 'reiniciar', resultado: 'correcta' });
  });

  it('no usa la carpeta del panel si es un enlace', () => {
    fs.renameSync(en('volumen/ordenes'), en('ajena'));
    fs.symlinkSync(en('ajena'), en('volumen/ordenes'));
    fs.writeFileSync(en('ajena/peticiones/1797895959999-abcd.json'), '{}');
    expect(ordenes('atender').code).toBe(1);
    expect(fs.existsSync(en('ajena/peticiones/1797895959999-abcd.json'))).toBe(true);
  });

  it('se instala desactivada: solo la activa «on», y una actualización respeta lo elegido', () => {
    expect(leer(en('systemd/skyway-ordenes.service'))).toMatch(/^Before=skyway-auto-update\.service mailway-auto-update\.service /m);
    expect(leer(en('systemd/skyway-ordenes.path'))).toContain(`DirectoryNotEmpty=${en('volumen/ordenes/peticiones')}\n`);
    expect(fs.statSync(en('volumen/ordenes/peticiones')).mode & 0o777).toBe(0o700);
    expect(ordenes('preparar').code).toBe(0);
    expect(estadoPanel().activas).toBe(true);

    expect(ordenes('off').code).toBe(0);
    expect(estadoPanel().activas).toBe(false);
    expect(fs.readdirSync(en('systemd'))).toEqual([]);
    dejar({ accion: 'reiniciar', pieza: 'skyway' });
    expect(ordenes('atender').code).toBe(1);
    expect(piezas()).toEqual([]);

    // Servidor nuevo, sin rastro en el host o restaurado de una copia que las tenía activas.
    fs.rmSync(en('var'), { recursive: true });
    fs.writeFileSync(en('volumen/ordenes/estado.json'), JSON.stringify({ formato: 1, activas: true }));
    expect(ordenes('preparar').code).toBe(0);
    expect(estadoPanel().activas).toBe(false);
    expect(fs.readdirSync(en('systemd'))).toEqual([]);

    expect(ordenes('on').code).toBe(0);
    expect(estadoPanel().activas).toBe(true);
    expect(fs.readdirSync(en('systemd')).sort()).toEqual(['skyway-ordenes.path', 'skyway-ordenes.service']);
  });

  it('exige root', () => {
    expect(ordenes('atender', { FALSO_UID: '1000' }).code).toBe(1);
  });
});
