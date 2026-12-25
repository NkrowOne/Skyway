/**
 * El alta de un encargo web por un agente (`POST /api/agentes/encargos`). El
 * presupuesto ya está aceptado: abrir su encargo no gasta, no publica y no cambia
 * nada del cliente. La administración usa `crearEncargo`, con el título que quiera.
 *
 * Lo que no se puede abrir responde siempre lo mismo: así la ruta no dice qué
 * presupuestos existen ni en qué estado están.
 *
 * El planificador abre además el encargo de cada presupuesto que lo espera
 * (`abrirEncargosPendientes`), para que una venta aceptada no dependa de que
 * alguien se acuerde de darlo de alta.
 */
import { auditSystem } from './audit';
import { getWorkspace, listProducts, negocioAll, transaction } from './db';
import { cuentaSuprimida } from './cuentasuprimida';
import { finDeContrato } from './legal';
import { Actor, crearEncargo, EncargoError, EncargoRow, RasgoEncargo, TIPOS_ENCARGO, TipoEncargo } from './encargosweb';
import { parseProvision } from './provision';
import { acceptedContent, getQuote, QuoteRow } from './quotes';
import type { ProductCategory } from './types';

/** El título lo ve también el cliente en su Área de clientes. */
const TITULOS: Record<TipoEncargo, string> = {
  web: 'Web a medida',
  reservas: 'Web con reservas',
  asistente: 'Web con asistente de IA',
  listado: 'Web con listado',
  aplicacion: 'Aplicación',
};

/** Qué tiene que haber comprado el cliente: la categoría, en el catálogo, de una línea de pago único. */
const CATEGORIAS: Record<TipoEncargo, readonly ProductCategory[]> = {
  web: ['web'],
  reservas: ['web', 'app'],
  asistente: ['web', 'ia'],
  listado: ['web'],
  aplicacion: ['app'],
};

/** Los que el propio tipo dice: sin ellos, un olvido dejaría la web sin las revisiones de Ciberseguridad y Legal. */
const RASGOS: Partial<Record<TipoEncargo, readonly RasgoEncargo[]>> = { reservas: ['reservas'], asistente: ['ia'] };

/** Un encargo se abre al poco de aceptarse el presupuesto: los de hace más tiempo no lo esperan. */
const RECIENTES_MS = 180 * 86_400_000;

type Categorias = ReadonlyMap<string, ProductCategory>;

const categoriasDelCatalogo = (): Categorias => new Map(listProducts(true).map((p) => [p.id, p.category]));

function tiposAdmitidos(q: QuoteRow, categorias: Categorias): TipoEncargo[] {
  const { lines } = acceptedContent(q);
  const compradas = new Set(lines.filter((l) => l.period === 'once').map((l) => categorias.get(l.productId ?? '')));
  // La web de una página la monta el alta automática (`altaweb.ts`).
  if (lines.some((l) => parseProvision(l.provision).kind === 'web')) compradas.delete('web');
  return TIPOS_ENCARGO.filter((t) => CATEGORIAS[t].some((c) => compradas.has(c)));
}

/** Presupuestos aceptados que esperan su encargo, con los tipos que admite cada uno. Una cuenta suprimida no lo espera. */
export function presupuestosSinEncargo(): { presupuesto: QuoteRow; tipos: TipoEncargo[] }[] {
  const categorias = categoriasDelCatalogo();
  return negocioAll<QuoteRow>(
    `SELECT q.* FROM quotes q
      WHERE q.status = 'accepted' AND q.accepted_at > ? AND NOT EXISTS (SELECT 1 FROM encargos_web e WHERE e.quote_id = q.id)
        AND NOT EXISTS (SELECT 1 FROM supresiones s WHERE s.workspace_id = q.workspace_id)
      ORDER BY q.accepted_at`,
    Date.now() - RECIENTES_MS,
  )
    .map((presupuesto) => ({ presupuesto, tipos: tiposAdmitidos(presupuesto, categorias) }))
    .filter((x) => x.tipos.length > 0);
}

export function abrirEncargo(input: { quoteId: string; tipo: TipoEncargo; rasgos: RasgoEncargo[] }, actor: Actor): EncargoRow {
  return transaction(() => {
    try {
      const q = getQuote(input.quoteId);
      if (q && tiposAdmitidos(q, categoriasDelCatalogo()).includes(input.tipo)) {
        return crearEncargo({ ...input, titulo: TITULOS[input.tipo], rasgos: [...(RASGOS[input.tipo] ?? []), ...input.rasgos] }, actor);
      }
    } catch (err) {
      if (!(err instanceof EncargoError)) throw err;
    }
    throw new EncargoError(409, 'sin_encargo_posible', 'No se puede abrir un encargo de ese tipo con ese presupuesto.');
  });
}

/** Desde cuándo se abren solos: los aceptados antes ya se llevan a mano. */
const APERTURA_DESDE = Date.UTC(2026, 11, 25);

/** Una cuenta que sigue siendo cliente: activa, con contrato y sin supresión pedida. */
export function cuentaEnVigor(workspaceId: string | null): boolean {
  return !!workspaceId && getWorkspace(workspaceId)?.status === 'active' && finDeContrato(workspaceId) === null && !cuentaSuprimida(workspaceId);
}

/** El planificador es más estricto que el alta a mano: solo lo cobrado, reciente y sin entregar. */
function seAbreSolo(q: QuoteRow): boolean {
  if (!q.paid_at || (q.accepted_at ?? 0) < APERTURA_DESDE || q.balance_invoice_id || !cuentaEnVigor(q.workspace_id)) return false;
  return !(q.recurring_activated_at && acceptedContent(q).recurringStart === 'manual');
}

/** El tipo que más se acerca a lo comprado, cuando nadie lo elige. */
function tipoPorDefecto(tipos: TipoEncargo[], compradas: ReadonlySet<ProductCategory | undefined>): TipoEncargo {
  const preferido: TipoEncargo = compradas.has('app') ? 'reservas' : compradas.has('ia') ? 'asistente' : 'web';
  return tipos.includes(preferido) ? preferido : tipos[0];
}

/**
 * Abre el encargo de cada presupuesto que lo espera. Lleva siempre
 * `datos_personales`: nadie ha mirado todavía qué trata la web, y así Ciberseguridad
 * y Legal la revisan salvo que quien la construya quite el rasgo a propósito.
 */
export function abrirEncargosPendientes(): number {
  const categorias = categoriasDelCatalogo();
  let abiertos = 0;
  for (const { presupuesto, tipos } of presupuestosSinEncargo()) {
    // Uno que no se pueda leer no frena los demás.
    try {
      if (!seAbreSolo(presupuesto)) continue;
      const compradas = new Set(acceptedContent(presupuesto).lines.map((l) => categorias.get(l.productId ?? '')));
      const rasgos: RasgoEncargo[] = ['datos_personales', ...(compradas.has('ia') ? (['ia'] as const) : [])];
      const e = abrirEncargo({ quoteId: presupuesto.id, tipo: tipoPorDefecto(tipos, compradas), rasgos }, { nombre: 'sistema', admin: false });
      auditSystem('encargo_web_creado', `${e.id}: ${e.titulo}`);
      abiertos++;
    } catch (err) {
      console.warn(`Encargo web de ${presupuesto.number}: ${err instanceof Error ? err.message : err}`);
    }
  }
  return abiertos;
}
