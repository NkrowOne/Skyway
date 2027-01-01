/**
 * Copias externas (`scripts/copias/copias.sh`): que nada nuevo con estado se
 * quede fuera sin que nadie se entere.
 *
 * Los volúmenes de los servicios los da el inventario (`serviceVolumeNames`,
 * probado en copias-herramienta.test.ts). Los del propio `docker-compose.yml`
 * de Skyway (los datos del panel y los certificados de Traefik) los localiza
 * copias.sh por el contenedor que los monta: si alguien añade un volumen al
 * compose, esta prueba falla hasta que copias.sh sepa copiarlo. Además, las
 * órdenes que no necesitan Docker funcionan sin él y los scripts tienen la
 * sintaxis correcta (la prueba completa, con Docker, es scripts/copias/prueba-real.sh).
 */
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

const RAIZ = path.resolve(__dirname, '../..');
const COPIAS = path.join(RAIZ, 'scripts/copias/copias.sh');
const RESTAURAR = path.join(RAIZ, 'scripts/copias/restaurar.sh');

/**
 * Cómo copia copias.sh cada volumen del compose: el texto que debe aparecer en
 * el script (el contenedor y la ruta por los que lo localiza, y el nombre que
 * le da Compose si el contenedor no existe).
 */
const CUBIERTOS: Record<string, string[]> = {
  'skyway-data': ['montaje_de skyway /data', '_skyway-data'],
  // Permisos y totales, sí; los recorridos, nunca (restaurarlos devolvería los retirados).
  medicion: ['montaje_de skyway /medicion', '_medicion', 'excluir: ["recorridos.db*"'],
  'traefik-letsencrypt': ['montaje_de skyway-traefik /letsencrypt', '_traefik-letsencrypt'],
};

/**
 * Volúmenes que no se copian, con su motivo. copias.sh también tiene que
 * conocerlos: si no, los copia como «sin regla» y avisa en cada copia.
 */
const NO_SE_COPIAN: Record<string, string> = {
  'registro-visitas': 'el registro de accesos de las webs: en memoria y borrado cada minuto',
  'escudo-clave': 'la clave entre Traefik y CrowdSec: si falta, escudo/arranque-traefik.sh genera otra',
  'sftp-claves': 'la identidad del servidor SFTP: si falta, sftp.ts genera otra',
};

/** Claves de primer nivel de «volumes:» en el compose (sin dependencias de YAML). */
function volumenesDelCompose(texto: string): string[] {
  const lineas = texto.split('\n');
  const inicio = lineas.findIndex((l) => /^volumes:\s*$/.test(l));
  if (inicio < 0) return [];
  const claves: string[] = [];
  for (const linea of lineas.slice(inicio + 1)) {
    if (/^\S/.test(linea)) break; // otra clave de primer nivel
    const m = /^ {2}([A-Za-z0-9_.-]+):/.exec(linea);
    if (m) claves.push(m[1]);
  }
  return claves;
}

describe('copias externas: cobertura del docker-compose.yml', () => {
  it('cada volumen del compose tiene su regla en copias.sh', () => {
    const compose = fs.readFileSync(path.join(RAIZ, 'docker-compose.yml'), 'utf8');
    const script = fs.readFileSync(COPIAS, 'utf8');
    const volumenes = volumenesDelCompose(compose);
    expect(volumenes.length).toBeGreaterThan(0);
    const sinCopiar = /^VOLUMENES_SIN_COPIAR='([^']*)'$/m.exec(script)?.[1].split(' ') ?? [];
    for (const v of volumenes) {
      if (NO_SE_COPIAN[v]) {
        expect(sinCopiar, `copias.sh debe llevar «${v}» en VOLUMENES_SIN_COPIAR`).toContain(v);
        continue;
      }
      const reglas = CUBIERTOS[v];
      expect(
        reglas,
        `El volumen «${v}» del docker-compose.yml no tiene regla en las copias externas. Declara en scripts/copias/copias.sh ` +
          '(localizar_skyway y plan_copia) cómo se localiza y con qué consistencia se copia, y añádelo a CUBIERTOS en esta prueba.',
      ).toBeDefined();
      for (const texto of reglas ?? []) expect(script, `copias.sh debe localizar «${v}» con «${texto}»`).toContain(texto);
    }
  });

  it('los scripts de las copias tienen la sintaxis correcta', () => {
    for (const f of [COPIAS, RESTAURAR, path.join(RAIZ, 'scripts/copias/kit/descodificar.sh'), path.join(RAIZ, 'scripts/copias/prueba-real.sh')]) {
      const r = spawnSync('bash', ['-n', f], { encoding: 'utf8' });
      expect(r.status, `${path.basename(f)}: ${r.stderr}`).toBe(0);
    }
  });

  it('sin configurar, «configuradas» sale con 1 y la ayuda funciona sin Docker', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'copias-cobertura-'));
    try {
      const env = { ...process.env, COPIAS_CONFIG_DIR: dir, COPIAS_ESTADO_DIR: dir, NO_COLOR: '1' };
      expect(spawnSync('bash', [COPIAS, 'configuradas'], { env }).status).toBe(1);
      const ayuda = spawnSync('bash', [COPIAS, 'ayuda'], { env, encoding: 'utf8' });
      expect(ayuda.status).toBe(0);
      expect(ayuda.stderr).toContain('restaurar');
      const mal = spawnSync('bash', [COPIAS, 'borrarlo-todo'], { env, encoding: 'utf8' });
      expect(mal.status).toBe(1);
      expect(mal.stderr).toContain('Orden desconocida');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('el kit lleva las plantillas que copia «kit»', () => {
    for (const f of ['LEEME.txt', 'descodificar.sh', 'descodificar.ps1', 'descodificar.bat']) {
      expect(fs.existsSync(path.join(RAIZ, 'scripts/copias/kit', f)), f).toBe(true);
    }
    const leeme = fs.readFileSync(path.join(RAIZ, 'scripts/copias/kit/LEEME.txt'), 'utf8');
    for (const marcador of ['{{FECHA}}', '{{EJECUCION}}', '{{CONTENIDO}}']) expect(leeme).toContain(marcador);
  });
});

describe('ajustes locales de Compose al restaurar', () => {
  const texto = fs.readFileSync(COPIAS, 'utf8');
  const funcion = (nombre: string) => texto.match(new RegExp(`^${nombre}\\(\\) \\{\\n[\\s\\S]*?^\\}$`, 'm'))![0];

  /** Repone un fichero de la copia en un servidor vacío y devuelve lo que queda en él. */
  function reponer(contenido: string): { ficheros: string[]; salida: string } {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'skyway-ajustes-'));
    try {
      const servidor = path.join(dir, 'servidor');
      fs.mkdirSync(servidor);
      fs.writeFileSync(path.join(dir, 'copia.yml'), contenido);
      const guion = `set -euo pipefail; info() { echo "$1"; }; warn() { echo "$1"; }; C_DIM=''; C_RESET=''
${funcion('reponer_fichero')}
${funcion('reponer_ajustes_compose')}
reponer_ajustes_compose "$1" "$2"`;
      const r = spawnSync('bash', ['-c', guion, 'bash', path.join(dir, 'copia.yml'), path.join(servidor, 'docker-compose.override.yml')], { encoding: 'utf8' });
      expect(r.status, r.stderr).toBe(0);
      return { ficheros: fs.readdirSync(servidor), salida: r.stdout };
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }

  it('vuelven a su sitio', () => {
    expect(reponer('services: {}\n').ficheros).toEqual(['docker-compose.override.yml']);
  });

  it('la entrada por IPv6 queda aparte: sin IPv6 en el servidor nuevo, Traefik no arrancaría', () => {
    const r = reponer(fs.readFileSync(path.join(RAIZ, 'docker-compose.ipv6.yml'), 'utf8'));
    expect(r.ficheros).toEqual(['docker-compose.override.yml.de-la-copia']);
    expect(r.salida).toContain('sudo skyway ipv6 on');
  });
});
