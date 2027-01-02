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
    const css = readFileSync(join(RAIZ, 'src/index.css'), 'utf8');
    // Un bloque por aspecto: el primero es el claro y el segundo, el oscuro.
    const aspectos = { claro: css.indexOf("[data-tema='claro'] {"), oscuro: css.indexOf('.bg-term {') };
    const color = (aspecto: keyof typeof aspectos, nombre: string) => {
      const bloque = css.slice(aspectos[aspecto], css.indexOf('\n}', aspectos[aspecto]));
      const v = bloque.match(new RegExp(`--c-${nombre}: (\\d+) (\\d+) (\\d+);`));
      expect(v, `falta el color «${nombre}» en el aspecto ${aspecto} de index.css`).not.toBeNull();
      return v!.slice(1).map(Number);
    };
    const luz = (rgb: number[]) => {
      const [r, g, b] = rgb.map((c) => c / 255).map((c) => (c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4));
      return 0.2126 * r + 0.7152 * g + 0.0722 * b;
    };
    for (const tono of TONOS) {
      expect(trazos, `falta el icono de «${tono}»`).toMatch(new RegExp(`\\b${tono}: 'M`));
      const linea = clases.match(new RegExp(`\\b${tono}: 'bg-([a-z-]+) text-([a-z-]+)'`));
      expect(linea, `falta el color de «${tono}»`).not.toBeNull();
      for (const aspecto of ['claro', 'oscuro'] as const) {
        const [fondo, texto] = [luz(color(aspecto, linea![1])), luz(color(aspecto, linea![2]))].sort((x, y) => y - x);
        expect((fondo + 0.05) / (texto + 0.05), `contraste insuficiente en «${tono}», aspecto ${aspecto}`).toBeGreaterThanOrEqual(4.5);
      }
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
