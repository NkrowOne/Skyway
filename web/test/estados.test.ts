/**
 * La escala única de estados (Diseño, 25-12): todo estado lleva color, icono y palabra, y el
 * gris queda para lo inactivo, anulado o sin empezar. Un estado nuevo sin tono hace fallar esta
 * prueba.
 */
import { readdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { ESTADO_CAMBIO_LABEL, ESTADO_CAMBIO_TONE } from '../src/cambioDominio';
import { ESTADO_LABEL, ESTADO_TONE } from '../src/components/contabilidad/contabilidad';
import { JOB_ESTADO_LABEL, JOB_ESTADO_TONE } from '../src/lanzamiento';
import { estadoPresupuesto, QUOTE_STATUS_LABEL, QUOTE_STATUS_TONE, REQUEST_STATUS_LABEL, REQUEST_STATUS_TONE } from '../src/negocio';
import { DEPLOY_STATUS_LABEL, DEPLOY_STATUS_TONE, serviceStatus, SEVERITY_LABEL, SEVERITY_TONE, type Tone } from '../src/utils';

const RAIZ = resolve(__dirname, '..');
const TONOS: Tone[] = ['ok', 'warn', 'err', 'info', 'neutral'];

const MAPAS: [string, Record<string, string>, Record<string, Tone>][] = [
  ['despliegue', DEPLOY_STATUS_LABEL, DEPLOY_STATUS_TONE],
  ['aviso', SEVERITY_LABEL, SEVERITY_TONE],
  ['presupuesto', QUOTE_STATUS_LABEL, QUOTE_STATUS_TONE],
  ['solicitud', REQUEST_STATUS_LABEL, REQUEST_STATUS_TONE],
  ['trabajo', JOB_ESTADO_LABEL, JOB_ESTADO_TONE],
  ['factura', ESTADO_LABEL, ESTADO_TONE],
  ['cambio de dominio', ESTADO_CAMBIO_LABEL, ESTADO_CAMBIO_TONE],
];

describe('escala única de estados', () => {
  it('cada estado con nombre tiene un tono de la escala', () => {
    for (const [familia, nombres, tonos] of MAPAS)
      for (const clave of Object.keys(nombres)) expect(TONOS, `Falta el tono de «${clave}» (${familia})`).toContain(tonos[clave]);
  });

  it('los colores dicen lo que la tabla', () => {
    expect(estadoPresupuesto('accepted', false).tone).toBe('ok');
    expect(estadoPresupuesto('rejected', true).tone).toBe('err');
    expect(estadoPresupuesto('sent', true).tone).toBe('info');
    expect(estadoPresupuesto('sent', false)).toEqual({ label: 'Por aprobar', tone: 'warn' });
    expect(ESTADO_TONE.paid).toBe('ok');
    expect(ESTADO_TONE.overdue).toBe('err');
    expect(ESTADO_TONE.void).toBe('neutral');
    expect(REQUEST_STATUS_TONE.new).toBe('warn');
    expect(serviceStatus('running').tone).toBe('ok');
    expect(serviceStatus('restarting').tone).toBe('info');
    expect(serviceStatus('exited', { exitCode: 1 }).tone).toBe('err');
    expect(serviceStatus('exited', { exitCode: 137, stoppedAt: 1 }).tone).toBe('neutral');
  });

  it('cada tono tiene su icono, su color y su fondo, con un contraste de 4,5:1 o más', () => {
    const ui = readFileSync(join(RAIZ, 'src/components/ui.tsx'), 'utf8');
    const trazos = ui.slice(ui.indexOf('const ESTADO_TRAZO'), ui.indexOf('export function IconoEstado'));
    const clases = ui.slice(ui.indexOf('const ESTADO_TINTE'), ui.indexOf('const ESTADO_TRAZO'));
    const tailwind = readFileSync(join(RAIZ, 'tailwind.config.js'), 'utf8');
    const color = (nombre: string) => {
      const clave = nombre.includes('-') ? `'${nombre}'` : nombre;
      const v = tailwind.match(new RegExp(`(?:^|[\\s{,])${clave}: '(#[0-9a-fA-F]{6})'`, 'm'))?.[1];
      expect(v, `falta el color «${nombre}» en tailwind.config.js`).toBeDefined();
      return v as string;
    };
    const luz = (hex: string) => {
      const [r, g, b] = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255).map((c) => (c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4));
      return 0.2126 * r + 0.7152 * g + 0.0722 * b;
    };
    for (const tono of TONOS) {
      expect(trazos, `falta el icono de «${tono}»`).toMatch(new RegExp(`\\b${tono}: 'M`));
      const linea = clases.match(new RegExp(`\\b${tono}: 'bg-([a-z-]+) text-([a-z-]+)'`));
      expect(linea, `falta el color de «${tono}»`).not.toBeNull();
      const [fondo, texto] = [luz(color(linea![1])), luz(color(linea![2]))].sort((x, y) => y - x);
      expect((fondo + 0.05) / (texto + 0.05), `contraste insuficiente en «${tono}»`).toBeGreaterThanOrEqual(4.5);
    }
  });

  it('ningún estado se pinta como una etiqueta de dato', () => {
    const palabras =
      'Activo|Activa|Activado|Activada|Desactivado|Desactivada|Pendiente|Aceptado|Rechazado|Vencida|Vencido|Enviado|Suspendido|Suspendida|Caducado|Caducada|Revocada|Revocado|Detenido|Borrador|Anulada|Cobrada|Pagada|Conectado|Sin configurar|En curso|Resuelta|Nueva';
    const chipDeEstado = new RegExp(`<Chip\\b[^>]*>\\s*(?:${palabras})\\s*</Chip>`);
    const ficheros = readdirSync(join(RAIZ, 'src'), { recursive: true, encoding: 'utf8' }).filter((f) => f.endsWith('.tsx'));
    for (const f of ficheros) expect(readFileSync(join(RAIZ, 'src', f), 'utf8'), `${f}: un estado va con <StatusBadge>`).not.toMatch(chipDeEstado);
  });
});
