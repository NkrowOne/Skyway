/** SSH y puertos abiertos: el script del host (con dobles de sus órdenes) y lo que decide el panel. */
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createProject, createService, initDb, listAlerts, negocioRun, resolveAlert, setSetting } from '../src/db';
import { ACCESOS_ALERT_TYPE, guardarLectura, lecturaSchema, PUERTOS_ESPERADOS, situacionAccesos, vigilarAccesosTick } from '../src/vigiaaccesos';

const DIA = 86_400_000;
const SSH = { puertos: [22], contrasena: false, interactivo: false, root: 'without-password' };
const BUENA = { formato: 1, puertos: ['22/tcp', ...PUERTOS_ESPERADOS], ssh: SSH, fail2ban: true };
const abiertas = () => listAlerts({ openOnly: true }).filter((a) => a.type === ACCESOS_ALERT_TYPE);
const titulos = () => abiertas().map((a) => a.title).sort();
const leida = (cambios: object, ahora = Date.now()) => {
  guardarLectura({ ...BUENA, ...cambios }, ahora);
  vigilarAccesosTick();
};

beforeAll(() => initDb());
beforeEach(() => {
  setSetting('accesos.lectura', null);
  setSetting('accesos.desde', null);
  negocioRun('DELETE FROM alerts');
});

describe('lo que decide el panel', () => {
  it('sin lectura o con todo en orden no avisa', () => {
    vigilarAccesosTick();
    leida({});
    expect(abiertas()).toEqual([]);
    expect(situacionAccesos()).toMatchObject({ puertosInesperados: [], fail2ban: true });
  });

  it('el puerto de SFTP es de la plataforma, también si se cambia con SFTP_PORT', () => {
    leida({ puertos: [...BUENA.puertos, '2222/tcp'] });
    expect(abiertas()).toEqual([]);
    process.env.SFTP_PORT = '2022';
    try {
      leida({ puertos: [...BUENA.puertos, '2022/tcp', '2222/tcp'] });
      expect(titulos()).toEqual(['Puerto 2222/tcp abierto en el servidor']);
    } finally {
      delete process.env.SFTP_PORT;
    }
  });

  it('avisa si SSH admite contraseña, una vez, y se cierra al corregirlo', () => {
    leida({ ssh: { ...SSH, contrasena: true }, fail2ban: false });
    vigilarAccesosTick();
    expect(abiertas()).toMatchObject([{ severity: 'critical', message: expect.stringContaining('los intentos repetidos no se bloquean') }]);
    leida({});
    expect(abiertas()).toEqual([]);
    // Si vuelve, es un aviso nuevo.
    leida({ ssh: { ...SSH, interactivo: true } });
    expect(listAlerts().filter((a) => a.type === ACCESOS_ALERT_TYPE)).toHaveLength(2);
  });

  it('avisa de cada puerto que no es de la plataforma ni de un servicio', () => {
    const p = createProject('Puertos', 'puertos');
    createService(p.id, 'Juego', 'juego', 'image', { image: 'x', hostPort: 7777 } as never);
    leida({ puertos: [...BUENA.puertos, '7777/tcp', '3306/tcp', '9999/udp'] });
    expect(titulos()).toEqual(['Puerto 3306/tcp abierto en el servidor', 'Puerto 9999/udp abierto en el servidor']);
    leida({ puertos: [...BUENA.puertos, '9999/udp'] });
    expect(titulos()).toEqual(['Puerto 9999/udp abierto en el servidor']);
  });

  it('un puerto adicional de un servicio es el esperado, solo con su protocolo', () => {
    const p = createProject('Adicionales', 'adicionales');
    createService(p.id, 'Voz', 'voz', 'image', { image: 'x', domains: [], extraPorts: [{ protocol: 'udp', port: 24454, hostPort: 24454 }] });
    leida({ puertos: [...BUENA.puertos, '24454/udp', '24454/tcp'] });
    expect(titulos()).toEqual(['Puerto 24454/tcp abierto en el servidor']);
  });

  it('un SSH en otro puerto es el esperado, y el 22 deja de serlo', () => {
    leida({ ssh: { ...SSH, puertos: [2222] }, puertos: ['22/tcp', '2222/tcp'] });
    expect(titulos()).toEqual(['Puerto 22/tcp abierto en el servidor']);
  });

  it('cerrada a mano, no vuelve hasta pasados 30 días', () => {
    leida({ ssh: { ...SSH, contrasena: true } });
    resolveAlert(abiertas()[0].id);
    vigilarAccesosTick();
    expect(abiertas()).toEqual([]);
    negocioRun('UPDATE alerts SET dismissed_at = ?', Date.now() - 31 * DIA);
    vigilarAccesosTick();
    expect(abiertas()).toHaveLength(1);
  });

  it('avisa si la comprobación deja de llegar o no puede leer SSH', () => {
    leida({ ssh: null }, Date.now() - 4 * DIA);
    expect(titulos()).toEqual(['Comprobación de accesos detenida', 'No se ha podido comprobar SSH']);
  });

  it('avisa si a los tres días no ha llegado ninguna lectura, y se cierra con la primera', () => {
    vigilarAccesosTick(Date.now() - 4 * DIA);
    expect(abiertas()).toEqual([]);
    vigilarAccesosTick();
    expect(abiertas()).toMatchObject([{ title: 'Comprobación de accesos detenida', message: expect.stringContaining('ninguna') }]);
    leida({});
    expect(abiertas()).toEqual([]);
  });

  it('no guarda nada que no sea lo previsto', () => {
    for (const mala of [{ ...BUENA, usuarios: ['root'] }, { ...BUENA, puertos: ['10.0.0.1:22/tcp'] }, { ...BUENA, formato: 2 }, null]) {
      expect(() => guardarLectura(mala)).toThrow();
    }
    expect(situacionAccesos()).toBeNull();
  });
});

describe('scripts/accesos/accesos.sh', () => {
  const SCRIPT = path.resolve(__dirname, '../../scripts/accesos/accesos.sh');
  let raiz = '';
  const doble = (nombre: string, ...lineas: string[]) => fs.writeFileSync(path.join(raiz, 'bin', nombre), ['#!/usr/bin/env bash', ...lineas, ''].join('\n'), { mode: 0o755 });
  const accesos = (...args: string[]) => {
    const r = spawnSync('bash', [SCRIPT, ...args], {
      encoding: 'utf8',
      env: { ...process.env, PATH: `${path.join(raiz, 'bin')}:${process.env.PATH}`, DIR: raiz, ACCESOS_PAUSA: '0', ACCESOS_SYSTEMD_DIR: path.join(raiz, 'systemd') },
    });
    return { code: r.status, out: r.stdout, err: r.stderr };
  };
  const leer = () => lecturaSchema.parse(JSON.parse(accesos('leer').out));

  beforeAll(() => {
    raiz = fs.mkdtempSync(path.join(os.tmpdir(), 'skyway-accesos-'));
    fs.mkdirSync(path.join(raiz, 'bin'));
    doble('id', 'echo 0');
    doble('systemctl', 'echo "$*" >> "$DIR/llamadas"');
    doble('docker', 'echo "$*" >> "$DIR/llamadas"; cat > "$DIR/enviado"');
    // El 5555 solo sale en la primera lectura: un puerto de paso.
    doble(
      'ss',
      "printf '%s\\n' 'tcp LISTEN 0 128 0.0.0.0:22 0.0.0.0:*' 'tcp LISTEN 0 128 [::]:22 [::]:*' 'tcp LISTEN 0 4096 127.0.0.1:4000 0.0.0.0:*' \\",
      "  'udp UNCONN 0 0 127.0.0.53%lo:53 0.0.0.0:*' 'tcp LISTEN 0 1 [::1]:631 [::]:*' 'udp UNCONN 0 0 203.0.113.9%eth0:68 0.0.0.0:*' 'tcp LISTEN 0 4096 *:9100 *:*'",
      "printf '%s\\n' 'udp UNCONN 0 0 172.18.0.1:5335 0.0.0.0:*' 'tcp LISTEN 0 1 10.8.0.1:51 0.0.0.0:*' 'tcp LISTEN 0 1 172.40.0.1:8443 0.0.0.0:*'",
      'if [ ! -e "$DIR/segunda" ]; then echo "udp UNCONN 0 0 0.0.0.0:5555 0.0.0.0:*"; touch "$DIR/segunda"; fi',
    );
  });
  beforeEach(() => {
    for (const f of ['segunda', 'llamadas', 'enviado']) fs.rmSync(path.join(raiz, f), { force: true });
    doble('sshd', 'echo "$*" > "$DIR/sshd-args"', "printf '%s\\n' 'port 22' 'permitrootlogin yes' 'passwordauthentication yes' 'kbdinteractiveauthentication no' 'allowusers alguien'");
    doble('fail2ban-client', 'exit 0');
  });
  afterAll(() => fs.rmSync(raiz, { recursive: true, force: true }));

  it('lee solo lo previsto: ni usuarios, ni IP, ni lo que escucha en la propia máquina', () => {
    expect(leer()).toEqual({ formato: 1, puertos: ['22/tcp', '68/udp', '8443/tcp', '9100/tcp'], ssh: { puertos: [22], contrasena: true, interactivo: false, root: 'yes' }, fail2ban: true });
    // Lo que se aplica a quien llega de fuera, también con bloques «Match».
    expect(fs.readFileSync(path.join(raiz, 'sshd-args'), 'utf8').trim()).toBe('-T -C user=root,host=x,addr=203.0.113.1');
  });

  it('si no puede leer SSH lo dice, y sin fail2ban contesta que no', () => {
    doble('sshd', 'exit 255');
    doble('fail2ban-client', 'exit 255');
    expect(leer()).toMatchObject({ ssh: null, fail2ban: false });
  });

  it('si falla la lectura de los puertos no envía nada', () => {
    const ss = fs.readFileSync(path.join(raiz, 'bin/ss'));
    doble('ss', 'exit 1');
    const r = accesos();
    fs.writeFileSync(path.join(raiz, 'bin/ss'), ss, { mode: 0o755 });
    expect(r.code).not.toBe(0);
    expect(fs.existsSync(path.join(raiz, 'enviado'))).toBe(false);
  });

  it('envía la lectura al panel por la entrada estándar', () => {
    expect(accesos().code).toBe(0);
    expect(fs.readFileSync(path.join(raiz, 'llamadas'), 'utf8').trim()).toBe('exec -i skyway node server/dist/tools/accesos.js');
    expect(() => lecturaSchema.parse(JSON.parse(fs.readFileSync(path.join(raiz, 'enviado'), 'utf8')))).not.toThrow();
  });

  it('se instala para cada día y se lanza al momento', () => {
    expect(accesos('preparar').code).toBe(0);
    const unidad = (ext: string) => fs.readFileSync(path.join(raiz, `systemd/skyway-accesos.${ext}`), 'utf8');
    expect(unidad('service')).toContain(`ExecStart=/bin/bash "${SCRIPT}"\n`);
    expect(unidad('timer')).toContain('OnCalendar=*-*-* 08:10:00');
    expect(fs.readFileSync(path.join(raiz, 'llamadas'), 'utf8')).toBe('daemon-reload\nenable --now skyway-accesos.timer\nstart --no-block skyway-accesos.service\n');
  });
});
