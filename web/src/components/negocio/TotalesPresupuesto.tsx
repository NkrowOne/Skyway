import { QuoteBucket, QuoteTotals, dinero, numero } from '../../negocio';
import { cx } from '../../utils';

/*
 * Totales de un presupuesto tal como los devuelve el servidor: un bloque por
 * periodo (pago único, al mes, al año) y lo que se cobra al aceptar. Aquí no se
 * suma nada: solo se pinta.
 */

function Fila({ label, value, strong, muted }: { label: React.ReactNode; value: string; strong?: boolean; muted?: boolean }) {
  return (
    <div className={cx('flex items-baseline justify-between gap-3', strong ? 'text-sm font-semibold text-txt' : 'text-xs', muted ? 'text-subtle' : !strong && 'text-sub')}>
      <span className="min-w-0">{label}</span>
      <span className="shrink-0 tnum">{value}</span>
    </div>
  );
}

function Bloque({ titulo, b, currency, sufijo }: { titulo: string; b: QuoteBucket; currency: string; sufijo: string }) {
  return (
    <div className="flex flex-col gap-1">
      <p className="eyebrow text-subtle">{titulo}</p>
      {b.discountCents > 0 && (
        <>
          <Fila label="Subtotal" value={dinero(b.subtotalCents, currency)} />
          <Fila label="Descuento" value={`−${dinero(b.discountCents, currency)}`} />
        </>
      )}
      <Fila label="Base imponible" value={dinero(b.baseCents, currency)} />
      {b.breakdown.length > 0 ? (
        b.breakdown.map((t) => <Fila key={t.rate} label={`IVA ${numero(t.rate)} %`} value={dinero(t.quotaCents, currency)} muted={t.quotaCents === 0} />)
      ) : (
        <Fila label="IVA" value={dinero(b.taxCents, currency)} />
      )}
      {(b.irpfCents ?? 0) > 0 && <Fila label="Retención de IRPF" value={`−${dinero(b.irpfCents ?? 0, currency)}`} />}
      <Fila label="Total" value={`${dinero(b.totalCents, currency)}${sufijo}`} strong />
    </div>
  );
}

const vacio = (b: QuoteBucket) => b.subtotalCents === 0 && b.totalCents === 0;

export function TotalesPresupuesto({ totals, currency, depositPct }: { totals: QuoteTotals; currency: string; depositPct: number }) {
  const hayUnico = !vacio(totals.once);
  const hayMes = !vacio(totals.monthly);
  const hayAno = !vacio(totals.yearly);
  const anualidad = totals.dueOnAccept.firstYearCents ?? 0;
  if (!hayUnico && !hayMes && !hayAno) {
    return <p className="text-xs text-subtle">Añade líneas con precio para ver los totales.</p>;
  }
  return (
    <div className="flex flex-col gap-4">
      {hayUnico && <Bloque titulo="Pago único" b={totals.once} currency={currency} sufijo="" />}
      {hayMes && totals.monthlyFirstYear && (
        vacio(totals.monthlyFirstYear)
          ? <p className="text-xs text-subtle">Sin cuota mensual durante el primer año.</p>
          : <Bloque titulo="Cada mes, primer año" b={totals.monthlyFirstYear} currency={currency} sufijo=" /mes" />
      )}
      {hayMes && <Bloque titulo={totals.monthlyFirstYear ? 'Cada mes, desde el segundo año' : 'Cada mes'} b={totals.monthly} currency={currency} sufijo=" /mes" />}
      {hayAno && <Bloque titulo={totals.yearlyFromSecondYear ? 'Cada año, desde el segundo año' : 'Cada año'} b={totals.yearly} currency={currency} sufijo=" /año" />}
      {(hayUnico || anualidad > 0) && (
        <div className="rounded-lg border border-acc/30 bg-acc/[.08] px-3 py-2.5">
          <Fila
            label={hayUnico && depositPct < 100 ? `Al aceptar (anticipo del ${numero(depositPct)} %)` : 'Al aceptar'}
            value={dinero(totals.dueOnAccept.totalCents, currency)}
            strong
          />
          {anualidad > 0 && <p className="mt-1 text-micro leading-4 text-subtle">Incluye la primera anualidad ({dinero(anualidad, currency)}).</p>}
          {hayUnico && depositPct < 100 && (
            <p className="mt-1 text-micro leading-4 text-subtle">
              El resto del pago único se factura después con «Crear factura del resto».
            </p>
          )}
        </div>
      )}
    </div>
  );
}
