/**
 * La prueba de que el cliente dio su conformidad con su web a medida (Legal,
 * 22-12-2026): es la prueba de la entrega y dura lo mismo que un contrato
 * firmado, 5 años desde su fin (art. 1964 CC).
 *
 * Es una fila más de `aceptaciones_legales`, así que hereda su conservación:
 * queda tras suprimir la cuenta y `plazos.ts` la borra al vencer. Lleva quién,
 * cuándo, la versión, el texto aceptado y el presupuesto tal como estaba
 * aceptado: la supresión vacía el de `quotes`, y sin él la conformidad no
 * probaría qué se entregó. No se edita.
 */
import { createHash } from 'node:crypto';
import { negocioRun } from './db';
import type { QuoteRow } from './quotes';
import { id as newId, safeParse } from './util';

export const DOCUMENTO_CONFORMIDAD = 'conformidad_web';

/**
 * Lo que lee el cliente junto al botón. La web lo enseña tal cual y devuelve su
 * huella: si se cambia aquí, quien tuviera la página abierta lo vuelve a leer.
 */
export const TEXTO_CONFORMIDAD =
  'He revisado mi web en la dirección de prueba y doy mi conformidad con esta versión, para que Nubimio la publique en mi dominio.';
export const HUELLA_CONFORMIDAD = createHash('sha256').update(TEXTO_CONFORMIDAD).digest('hex');

/** Lo mínimo del presupuesto para saber qué se contrató: sin dirección, contacto ni notas. */
function presupuestoAceptado(q: QuoteRow): string {
  return JSON.stringify({
    numero: q.number,
    cliente: q.customer_name,
    nif: q.tax_id,
    titulo: q.title,
    introduccion: q.intro,
    condiciones: q.terms,
    lineas: safeParse<unknown[]>(q.lines, []),
    descuentoPct: q.discount_pct,
    anticipoPct: q.deposit_pct,
    moneda: q.currency,
    aceptado: q.accepted_at,
    aceptacion: q.acceptance ? safeParse<unknown>(q.acceptance, null) : null,
  });
}

export interface DatosConformidad {
  workspaceId: string;
  presupuesto: QuoteRow;
  commit: string;
  urlPrueba: string;
  nombre: string;
  email: string;
  userId: string;
  at: number;
}

/** Va dentro de la transacción que anota la conformidad en el encargo: o quedan las dos o ninguna. */
export function guardarPruebaDeConformidad(c: DatosConformidad): void {
  // La huella hace de versión: un texto distinto es una fila nueva y el anterior no cambia.
  negocioRun(
    'INSERT INTO textos_legales (documento, version, huella, texto, url, at) VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT DO NOTHING',
    DOCUMENTO_CONFORMIDAD,
    HUELLA_CONFORMIDAD.slice(0, 12),
    HUELLA_CONFORMIDAD,
    TEXTO_CONFORMIDAD,
    '',
    c.at,
  );
  // Con el número delante, el mismo commit en dos presupuestos son dos pruebas.
  negocioRun(
    `INSERT INTO aceptaciones_legales (id, workspace_id, documento, version, url, at, via, nombre, user_id, quote_id, huella, presupuesto)
     VALUES (?, ?, ?, ?, ?, ?, 'client_portal', ?, ?, ?, ?, ?) ON CONFLICT (workspace_id, documento, version) DO NOTHING`,
    newId('acl'),
    c.workspaceId,
    DOCUMENTO_CONFORMIDAD,
    `${c.presupuesto.number} · ${c.commit}`,
    c.urlPrueba,
    c.at,
    `${c.nombre} <${c.email}>`,
    c.userId,
    c.presupuesto.id,
    HUELLA_CONFORMIDAD,
    presupuestoAceptado(c.presupuesto),
  );
}
