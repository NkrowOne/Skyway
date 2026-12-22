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
import { DOCUMENTO_CONFORMIDAD } from './legal';
import { QuoteRow, acceptedContent, segundoPagoPendiente } from './quotes';
import { id as newId, safeParse } from './util';

// Textos de Legal (22-12-2026): no se cambian sin su visto bueno.
const CASILLA =
  'He revisado mi web en la dirección de prueba y doy mi conformidad con esta versión, para que Nubimio la publique en mi dominio.';
const NOTA =
  'Antes de publicarla haremos una última comprobación. Si después quieres otros cambios, te diremos el precio antes de empezar. Los fallos de funcionamiento se corrigen sin coste mientras tengas el servicio contratado.';
const NOTA_SEGUNDO_PAGO = 'Al publicar la web se emitirá la factura del segundo pago, según tu presupuesto.';

export interface TextoConformidad {
  /** La casilla que marca. */
  contenido: string;
  /** Lo que lee debajo; un párrafo por línea. */
  nota: string;
  /** SHA-256 de las dos. */
  huella: string;
}

const completo = (t: Pick<TextoConformidad, 'contenido' | 'nota'>): string => `${t.contenido}\n${t.nota}`;

/**
 * Lo que lee el cliente antes de dar su conformidad. La web lo enseña tal cual y
 * devuelve la huella: si entretanto cambia, tiene que volver a leerlo.
 */
export function textoConformidad(q: QuoteRow): TextoConformidad {
  const t = { contenido: CASILLA, nota: segundoPagoPendiente(q) ? `${NOTA}\n${NOTA_SEGUNDO_PAGO}` : NOTA };
  return { ...t, huella: createHash('sha256').update(completo(t)).digest('hex') };
}

/**
 * Lo mínimo para saber qué se contrató: la versión que aceptó el cliente, sin
 * dirección, contacto ni notas.
 */
function presupuestoAceptado(q: QuoteRow): string {
  const c = acceptedContent(q);
  return JSON.stringify({
    numero: q.number,
    cliente: c.customerName,
    nif: c.taxId,
    titulo: c.title,
    introduccion: c.intro,
    condiciones: c.terms,
    lineas: c.lines,
    descuentoPct: c.discountPct,
    anticipoPct: c.depositPct,
    moneda: c.currency,
    aceptado: q.accepted_at,
    aceptacion: q.acceptance ? safeParse<unknown>(q.acceptance, null) : null,
  });
}

export interface DatosConformidad {
  workspaceId: string;
  presupuesto: QuoteRow;
  /** El que ha leído el cliente. */
  texto: TextoConformidad;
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
    c.texto.huella.slice(0, 12),
    c.texto.huella,
    completo(c.texto),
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
    c.texto.huella,
    presupuestoAceptado(c.presupuesto),
  );
}
