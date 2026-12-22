import { UseQueryResult } from '@tanstack/react-query';
import { BillingProfile, BillingProfileResponse } from '../../types';
import { Field, NumberInput, useFlash } from '../ui';
import { CLAVES, useGuardarPerfil } from './datos';
import { Carga, Cuerpo, PieGuardar, Seccion } from './Seccion';
import { useBorrador } from './useBorrador';

type Consulta = UseQueryResult<BillingProfileResponse>;

const esCorreo = (v: string) => !v.trim() || /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(v.trim());

/** Quién emite las facturas: lo que sale en la cabecera de cada una. */
export function AjustesEmpresa({ q }: { q: Consulta }) {
  const p = q.data?.profile;
  const { d, set, sucio, descartar } = useBorrador(
    p ? { tradeName: p.tradeName ?? '', companyName: p.companyName, taxId: p.taxId, email: p.email, phone: p.phone, address: p.address } : undefined,
  );
  const guardar = useGuardarPerfil('Datos de la empresa guardados');
  const [guardado, destello] = useFlash();
  const correoValido = esCorreo(d?.email ?? '');
  const completo = !!p && !!p.companyName.trim() && !!p.taxId.trim();

  return (
    <Seccion
      id="empresa"
      titulo="Datos de la empresa"
      descripcion="Aparecen en la cabecera de cada factura y de cada presupuesto."
      estado={p ? (completo ? { tone: 'ok', label: 'Completo' } : { tone: 'warn', label: 'Faltan datos' }) : null}
    >
      <Carga listo={!!d} consulta={q} alto="h-56">
        {d && (
          <>
            <Cuerpo>
              <Field
                label="Nombre comercial"
                hint="Opcional. Encabeza facturas y presupuestos; debajo, en pequeño, figuran el titular, el NIF y la dirección. Si se deja vacío, los encabeza el nombre o razón social."
              >
                <input className="input sm:max-w-sm" maxLength={120} value={d.tradeName} onChange={(e) => set({ tradeName: e.target.value })} placeholder="Marca Ejemplo" autoComplete="off" />
              </Field>
              <div className="grid gap-3.5 sm:grid-cols-2">
                <Field label="Nombre o razón social" hint={d.companyName.trim() ? undefined : 'Obligatorio para emitir facturas.'}>
                  <input className="input" value={d.companyName} onChange={(e) => set({ companyName: e.target.value })} placeholder="Empresa Ejemplo, S. L." autoComplete="organization" />
                </Field>
                <Field label="NIF" hint={d.taxId.trim() ? undefined : 'Obligatorio para emitir facturas.'}>
                  <input className="input" value={d.taxId} onChange={(e) => set({ taxId: e.target.value })} placeholder="B12345678" autoCapitalize="characters" spellCheck={false} />
                </Field>
                <Field label="Correo electrónico" error={correoValido ? null : 'Indica una dirección de correo completa.'}>
                  <input
                    className="input"
                    type="email"
                    autoComplete="email"
                    autoCapitalize="none"
                    value={d.email}
                    onChange={(e) => set({ email: e.target.value })}
                    aria-invalid={!correoValido}
                  />
                </Field>
                <Field label="Teléfono">
                  <input className="input" type="tel" autoComplete="tel" value={d.phone} onChange={(e) => set({ phone: e.target.value })} />
                </Field>
              </div>
              <Field label="Dirección">
                <textarea className="input min-h-16" value={d.address} onChange={(e) => set({ address: e.target.value })} autoComplete="street-address" />
              </Field>
            </Cuerpo>
            <PieGuardar
              sucio={sucio}
              guardando={guardar.isPending}
              guardado={guardado}
              invalido={!correoValido}
              onGuardar={() => guardar.mutate({ ...d, tradeName: d.tradeName.trim(), email: d.email.trim() }, { onSuccess: destello })}
              onDescartar={descartar}
              nota="Las facturas ya emitidas conservan los datos con los que se emitieron."
            />
          </>
        )}
      </Carga>
    </Seccion>
  );
}

/** Cómo se numeran las facturas y qué impuestos llevan por defecto. */
export function AjustesImpuestos({ q }: { q: Consulta }) {
  const p = q.data?.profile;
  const { d, set, sucio, descartar } = useBorrador(
    p
      ? { currency: p.currency, invoicePrefix: p.invoicePrefix, vatRate: p.vatRate, defaultIrpfRate: p.defaultIrpfRate, sifMode: p.sifMode, footer: p.footer }
      : undefined,
  );
  // La moneda de la empresa es la de las cifras del resumen: se recargan con ella.
  const guardar = useGuardarPerfil('Numeración e impuestos guardados', [CLAVES.resumen]);
  const [guardado, destello] = useFlash();
  const monedaValida = /^[A-Za-z]{3}$/.test((d?.currency ?? '').trim());
  // «REC» es la serie de las rectificativas: usarla aquí mezclaría las dos numeraciones.
  const prefijoReservado = (d?.invoicePrefix ?? '').trim().toUpperCase() === 'REC';

  return (
    <Seccion id="impuestos" titulo="Numeración e impuestos" descripcion="Serie de las facturas y valores que se proponen al crear cada una. Se pueden cambiar factura a factura.">
      <Carga listo={!!d} consulta={q} alto="h-56">
        {d && (
          <>
            <Cuerpo>
              <div className="grid gap-3.5 sm:grid-cols-2">
                <Field
                  label="Prefijo de serie"
                  hint="Por ejemplo, FRA. La numeración es correlativa por serie y ejercicio."
                  error={prefijoReservado ? 'El prefijo «REC» está reservado para las facturas rectificativas.' : null}
                >
                  <input
                    className="input font-mono"
                    maxLength={12}
                    value={d.invoicePrefix}
                    onChange={(e) => set({ invoicePrefix: e.target.value })}
                    aria-invalid={prefijoReservado}
                    spellCheck={false}
                  />
                </Field>
                <Field label="Moneda" hint="Código de tres letras: EUR, USD…" error={monedaValida ? null : 'Indica un código de tres letras.'}>
                  <input
                    className="input font-mono uppercase"
                    maxLength={3}
                    value={d.currency}
                    onChange={(e) => set({ currency: e.target.value.toUpperCase() })}
                    aria-invalid={!monedaValida}
                    spellCheck={false}
                  />
                </Field>
                <Field label="IVA por defecto (%)">
                  <NumberInput className="input tnum" inputMode="decimal" min={0} max={100} value={d.vatRate} onChange={(v) => set({ vatRate: v })} />
                </Field>
                <Field label="IRPF por defecto (%)" hint="0 en el caso de sociedades.">
                  <NumberInput className="input tnum" inputMode="decimal" min={0} max={100} value={d.defaultIrpfRate} onChange={(v) => set({ defaultIrpfRate: v })} />
                </Field>
              </div>
              {/* El registro encadenado está creado como reserva, pero la huella, el
                  QR y la remisión a la AEAT aún no se implementan: el selector solo
                  deja constancia de la intención, no activa nada. */}
              <Field label="Modo Verifactu" hint="Preparado, todavía no operativo.">
                <select className="input sm:max-w-sm" value={d.sifMode} onChange={(e) => set({ sifMode: e.target.value as BillingProfile['sifMode'] })}>
                  <option value="no_verifactu">No Verifactu (local)</option>
                  <option value="verifactu">Verifactu (AEAT), pendiente de activar</option>
                </select>
              </Field>
              <Field label="Pie de factura" hint="Condiciones o texto legal que se imprime al final de cada factura.">
                <textarea className="input min-h-14" value={d.footer} onChange={(e) => set({ footer: e.target.value })} />
              </Field>
            </Cuerpo>
            <PieGuardar
              sucio={sucio}
              guardando={guardar.isPending}
              guardado={guardado}
              invalido={!monedaValida || prefijoReservado}
              onGuardar={() => guardar.mutate({ ...d, currency: d.currency.trim().toUpperCase() }, { onSuccess: destello })}
              onDescartar={descartar}
              nota="Los cambios se aplican a las facturas nuevas; las emitidas no se modifican."
            />
          </>
        )}
      </Carga>
    </Seccion>
  );
}
