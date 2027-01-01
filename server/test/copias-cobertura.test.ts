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
import Database from 'better-sqlite3';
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


describe('restauración de prueba: la cabecera SQLite no acredita integridad', () => {
  const funcion = fs.readFileSync(COPIAS, 'utf8').match(/^prueba_restauracion\(\) \{\n[\s\S]*?^\}$/m)![0];

  /** Ejecuta la misma función del host, con Restic, contenedor, manifiesto y
   * notificación sustituidos. El caso sano abre una base SQLite real de prueba. */
  function probar(modo: 'correcta' | 'sin-imagen' | 'sin-motor' | 'corrupta') {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'copias-prueba-restauracion-'));
    try {
      const fichero = path.join(dir, 'ficticia.db');
      if (modo === 'corrupta') {
        // La cabecera pasa la primera comprobación, pero SQLite no puede abrirla.
        fs.writeFileSync(fichero, Buffer.concat([Buffer.from('SQLite format 3\0'), Buffer.alloc(512, 0x78)]));
      } else {
        const db = new Database(fichero);
        db.exec("CREATE TABLE ejemplo (valor TEXT); INSERT INTO ejemplo VALUES ('prueba')");
        db.close();
      }
      fs.writeFileSync(path.join(dir, 'manifiesto.json'), JSON.stringify({ skyway: { volumenes: { datos: 'datos-prueba' } } }));
      fs.writeFileSync(path.join(dir, 'prueba-volcados.sh'), 'comprobar_volcados_copia() { echo " Volcados comprobados."; }\n');
      const guion = `set -euo pipefail
TRABAJO="$1"; ESTADO_DIR="$1"; DIR_COPIAS="$1"; MANIFIESTO="$1/manifiesto.json"
INSTANTANEAS='[{"id":"20261228-010000","alcance":"todo","resultado":"correcta"}]'
JQ_EJECUCIONES='.'
IMAGEN_SKYWAY='imagen-prueba'
[[ "$MODO" != sin-imagen ]] || IMAGEN_SKYWAY=''
cargar_manifiesto() { :; }
instantanea_de() { echo copia-prueba; }
restic_() { cp "$TRABAJO/ficticia.db" "$TRABAJO/prueba/skyway.db"; }
docker() {
  printf 'llamado\n' > "$TRABAJO/docker"
  [[ "$MODO" != sin-motor ]] || return 125
  "$NODE_TEST" -e 'const D=require("better-sqlite3");const db=new D(process.argv[1],{readonly:true});console.log(db.pragma("integrity_check",{simple:true}));db.close()' "$TRABAJO/prueba/skyway.db"
}
comprobar_claves_copia() { :; }
info() { :; }; ok() { :; }; fallo() { :; }
notificar() { printf '%s\n' "$1" > "$TRABAJO/notificado"; }
ahora_iso() { echo "2026-12-28T01:00:00Z"; }
estado_set() { local filtro="$1"; shift; jq -n "$@" "$filtro" > "$ESTADO_DIR/estado.json"; }
${funcion}
prueba_restauracion`;
      const r = spawnSync('bash', ['-c', guion, 'bash', dir], {
        encoding: 'utf8',
        cwd: path.resolve(__dirname, '..'),
        env: { PATH: process.env.PATH, NODE_TEST: process.execPath, MODO: modo },
      });
      const estado = JSON.parse(fs.readFileSync(path.join(dir, 'estado.json'), 'utf8')).ultimaPruebaRestauracion;
      expect(fs.existsSync(path.join(dir, 'prueba'))).toBe(false);
      expect(fs.existsSync(path.join(dir, 'ultima-prueba-restauracion'))).toBe(true);
      expect(fs.existsSync(path.join(dir, 'docker'))).toBe(modo !== 'sin-imagen');
      return { codigo: r.status, resultado: estado.resultado, detalle: estado.detalle, notificado: fs.existsSync(path.join(dir, 'notificado')) };
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }

  it('solo una comprobación de integridad positiva registra una prueba correcta', () => {
    const r = probar('correcta');
    expect(r).toMatchObject({ codigo: 0, resultado: 'correcta', notificado: false });
    expect(r.detalle).toContain('integridad: ok');
    expect(r.detalle).toContain('Volcados comprobados.');
  });

  it.each(['sin-imagen', 'sin-motor', 'corrupta'] as const)('sin integridad verificada (%s) conserva el fallo y avisa', (modo) => {
    const r = probar(modo);
    expect(r).toMatchObject({ codigo: 1, resultado: 'fallida', notificado: true });
    expect(r.detalle).toContain('integridad');
    expect(r.detalle).not.toContain('se abre bien');
  });
});
