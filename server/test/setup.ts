/**
 * Preparación común de cada fichero de pruebas (ver `setupFiles` en
 * vitest.config.ts): una carpeta de datos temporal propia, sin logs y con un
 * secreto de sesión fijo. Va ANTES de importar nada de `src`: `config.ts` lee
 * las variables de entorno en el momento de importarse.
 */
import fs from 'fs';
import os from 'os';
import path from 'path';
import { afterAll, vi } from 'vitest';
// Ninguna prueba consulta el DNS real (ver `dnsfake.ts`).
import './dnsfake';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'skyway-test-'));
process.env.DATA_DIR = dir;
process.env.LOG_LEVEL = 'silent';
process.env.JWT_SECRET = 'secreto-de-pruebas-0123456789abcdef';
// Las pruebas no tienen Docker: que nadie espere a un socket que no existe.
process.env.DOCKER_SOCK = path.join(dir, 'docker.sock');
// Sin Traefik de verdad no hay nada que esperar en el relevo de una copia por
// otra (`RELEVO_TRAEFIK_MS` en el deployer): las pruebas no pagan esos 4,5 s.
process.env.SKYWAY_RELEVO_TRAEFIK_MS = '0';
// Los refrescos de tarifas de IA que nadie pide (tic diario, emisión de claves)
// salen a internet: aquí quedan apagados. La prueba que los ejercita los
// enciende ella misma, con `fetch` sustituido.
process.env.SKYWAY_AI_PRICES_SYNC = 'off';

// `vi.waitFor` se rinde al segundo si no se le dice otra cosa, y en una máquina
// cargada un PDF y su correo tardan más: la CI fallaba sin que nada estuviera
// mal. Diez segundos por defecto; quien necesite otro límite lo pasa él.
const esperar = vi.waitFor;
vi.waitFor = ((hecho, opciones) => esperar(hecho, typeof opciones === 'number' ? opciones : { timeout: 10_000, ...opciones })) as typeof vi.waitFor;

afterAll(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});
