/**
 * El escudo de las webs (docs/ESCUDO.md): Traefik lo aplica a todo lo que entra
 * por HTTPS, así que un nombre o una ruta que no cuadre entre el compose y
 * `escudo/` deja sin servicio todas las webs. Aquí se comprueba que las piezas
 * encajan; que funcionan, con Docker, lo hace scripts/escudo/prueba-real.sh.
 */
import { execFileSync } from 'child_process';
import fs from 'fs';
import path from 'path';
import { describe, expect, it } from 'vitest';
import { CLOUDFLARE_IPV4, CLOUDFLARE_IPV6 } from '../src/domains';
import { FICHA_BLOQUEADA, paginaDeError } from '../src/paginaerror';

const RAIZ = path.resolve(__dirname, '../..');
const leer = (f: string) => fs.readFileSync(path.join(RAIZ, f), 'utf8');
const compose = leer('docker-compose.yml');
const escudo = leer('escudo/traefik/escudo.yml');

/** Los elementos de una lista YAML («- valor») que sigue a `clave:`. */
function lista(texto: string, clave: string): string[] {
  const lineas = texto.split('\n');
  const out: string[] = [];
  for (const l of lineas.slice(lineas.findIndex((x) => x.trim() === `${clave}:`) + 1)) {
    const m = /^\s+- (\S+)$/.exec(l);
    if (!m) break;
    out.push(m[1]);
  }
  return out;
}

describe('escudo de las webs', () => {
  it('la página de bloqueo es la de los demás errores', async () => {
    const pagina = paginaDeError(FICHA_BLOQUEADA);
    // El complemento la lee como plantilla de Go: unas llaves dobles serían una orden.
    expect(pagina).not.toContain('{{');
    await expect(pagina).toMatchFileSnapshot(path.join(RAIZ, 'escudo/bloqueado.html'));
  });

  it('el modo por defecto y los de emergencia existen', () => {
    const porDefecto = /entrypoints\.websecure\.http\.middlewares=\$\{SKYWAY_ESCUDO:-([\w-]+)\}@file/.exec(compose)?.[1];
    expect(porDefecto).toBe('escudo');
    for (const modo of ['escudo', 'escudo-tope', 'escudo-apagado']) expect(escudo).toMatch(new RegExp(`^    ${modo}:$`, 'm'));
  });

  it('el complemento de Traefik está en la ruta que monta el compose, en la versión que dice', () => {
    const modulo = /localPlugins\.crowdsec\.moduleName=(\S+)/.exec(compose)![1];
    const [, carpeta, version] = /- \.\/(escudo\/bouncer\/(v[\d.]+)):\/plugins-local\/src:ro/.exec(compose)!;
    expect(leer(`${carpeta}/${modulo}/.traefik.yml`)).toContain(`import: ${modulo}`);
    expect(leer(`${carpeta}/${modulo}/version.go`)).toContain(`"${version}"`);
  });

  it('la clave la genera el servidor: no hay ninguna en el repositorio', () => {
    const ruta = /crowdsecLapiKeyFile: (\S+)/.exec(escudo)![1];
    expect(escudo).not.toMatch(/crowdsec(Lapi|Appsec)Key:/);
    expect(compose).not.toContain('BOUNCER_KEY');
    expect(leer('escudo/arranque-traefik.sh')).toContain(`clave=${ruta}\n`);
    expect(leer('escudo/crowdsec/arranque.sh')).toContain(`BOUNCER_KEY_traefik="$(cat ${ruta})"`);
    expect(compose.match(/escudo-clave:\/escudo\/clave/g)).toHaveLength(2);
  });

  it('Traefik y CrowdSec usan el mismo nombre', () => {
    const nombre = /crowdsecLapiHost: ([\w-]+):8080/.exec(escudo)![1];
    expect(escudo).toContain(`crowdsecAppsecHost: ${nombre}:7422`);
    expect(compose).toContain(`container_name: ${nombre}\n`);
  });

  it('el complemento coincide con su lista de sumas, que Traefik comprueba al arrancar', () => {
    const carpeta = path.join(RAIZ, /- \.\/(escudo\/bouncer\/v[\d.]+):/.exec(compose)![1]);
    const sumas = execFileSync('sh', ['-c', 'find . -type f ! -name SHA256SUMS | LC_ALL=C sort | xargs sha256sum'], { cwd: carpeta, encoding: 'utf8' });
    expect(sumas).toBe(fs.readFileSync(path.join(carpeta, 'SHA256SUMS'), 'utf8'));
    expect(compose).toContain('entrypoint: ["/bin/sh", "/escudo/arranque-traefik.sh"]');
  });

  it('falla abierto: sin CrowdSec, las webs siguen', () => {
    for (const ajuste of ['updateMaxFailure: -1', 'streamStartupBlock: false', 'crowdsecAppsecFailureBlock: false', 'crowdsecAppsecUnreachableBlock: false']) {
      expect(escudo).toContain(ajuste);
    }
  });

  it('con el proxy de Cloudflare se mira la IP del visitante: los rangos son los del compose', () => {
    expect(lista(escudo, 'forwardedHeadersTrustedIps')).toEqual([...CLOUDFLARE_IPV4, ...CLOUDFLARE_IPV6]);
  });

  it('CrowdSec no envía las IP de los visitantes a su servicio central', () => {
    expect(compose).toContain('DISABLE_ONLINE_API: "true"');
  });
});
