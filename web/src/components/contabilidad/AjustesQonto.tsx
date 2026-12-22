import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { api } from '../../api';
import { fmtDateTime, fmtMoney, Tone } from '../../utils';
import { Button, ConfirmModal, CopyButton, Field, useFlash, useToast } from '../ui';
import { Carga, Cuerpo, PieGuardar, Seccion } from './Seccion';
import { useBorrador } from './useBorrador';

/** Lo que devuelve `GET /api/billing/qonto`. Las claves nunca vuelven: solo si hay. */
export interface EstadoQonto {
  login: string;
  hasSecretKey: boolean;
  conectado: boolean;
  organizacion: string | null;
  iban: string | null;
  ibanDistinto: boolean;
  aviso: { activo: boolean; url: string | null };
  ultimaLectura: number | null;
  ultimoError: string | null;
  ingresos: {
    id: string;
    importeCents: number;
    moneda: string;
    referencia: string;
    ordenante: string;
    liquidadoEn: number | null;
    resultado: string;
    facturas: string | null;
    procesadoEn: number;
  }[];
}

const CLAVE = ['billing-qonto'] as const;

/** Cómo se lee cada resultado de la conciliación en la lista de ingresos. */
const RESULTADOS: Record<string, { label: string; tone: Tone }> = {
  cobrada: { label: 'Cobrada', tone: 'ok' },
  ya_cobrada: { label: 'Ya registrada', tone: 'neutral' },
  sin_referencia: { label: 'Sin factura', tone: 'neutral' },
  importe_distinto: { label: 'Importe distinto', tone: 'err' },
  duplicado: { label: 'Posible duplicado', tone: 'err' },
  anulada: { label: 'Factura anulada', tone: 'err' },
  otra_moneda: { label: 'Otra moneda', tone: 'err' },
};

const TONO_TEXTO: Record<Tone, string> = {
  ok: 'text-ok',
  warn: 'text-warn',
  err: 'text-err',
  info: 'text-sub',
  neutral: 'text-subtle',
};

/**
 * Transferencias con Qonto: la cuenta con IBAN español a la que paga el
 * cliente. Con Qonto conectado, Skyway lee los ingresos y marca como cobrada
 * la factura cuyo número viene en el concepto, si el importe cuadra.
 */
export function AjustesQonto() {
  const q = useQuery({ queryKey: CLAVE, queryFn: () => api.get<EstadoQonto>('/billing/qonto') });
  const s = q.data;
  const queryClient = useQueryClient();
  const toast = useToast();
  const { d, set, sucio, descartar } = useBorrador(s ? { login: s.login, secreta: '' } : undefined);
  const [guardado, destello] = useFlash();
  const [desconectando, setDesconectando] = useState(false);

  const alGuardar = (nuevo: EstadoQonto) => queryClient.setQueryData(CLAVE, nuevo);
  const conectar = useMutation({
    mutationFn: (cuerpo: { login: string; secretKey?: string }) => api.put<EstadoQonto>('/billing/qonto', cuerpo),
    onSuccess: (r) => {
      alGuardar(r);
      set({ secreta: '' });
      destello();
      toast(`Qonto conectado${r.organizacion ? `: ${r.organizacion}` : ''}`, 'ok');
    },
    onError: (err: Error) => toast(err.message, 'err'),
  });
  const aviso = useMutation({
    mutationFn: () => api.post<EstadoQonto>('/billing/qonto/aviso'),
    onSuccess: (r) => {
      alGuardar(r);
      toast('Aviso de movimientos activado en Qonto', 'ok');
    },
    onError: (err: Error) => toast(err.message, 'err'),
  });
  const leer = useMutation({
    mutationFn: () => api.post<EstadoQonto & { leidos: number; cobradas: number }>('/billing/qonto/leer'),
    onSuccess: (r) => {
      alGuardar(r);
      toast(r.cobradas ? `Se han registrado ${r.cobradas} cobros` : 'No hay transferencias nuevas que conciliar', 'ok');
    },
    onError: (err: Error) => toast(err.message, 'err'),
  });
  const quitar = useMutation({
    mutationFn: () => api.del<EstadoQonto>('/billing/qonto'),
    onSuccess: (r) => {
      alGuardar(r);
      setDesconectando(false);
      toast('Qonto desconectado', 'ok');
    },
    onError: (err: Error) => toast(err.message, 'err'),
  });

  const estado: { tone: Tone; label: string } | null = !s
    ? null
    : s.conectado
      ? s.ultimoError
        ? { tone: 'err', label: 'Error al leer' }
        : { tone: 'ok', label: 'Conectado' }
      : { tone: 'neutral', label: 'Sin conectar' };

  return (
    <Seccion
      id="qonto"
      titulo="Transferencias con Qonto"
      descripcion="Opcional. Con Qonto conectado, Skyway lee los ingresos de la cuenta y marca como cobrada la factura cuyo número aparece en el concepto, si el importe coincide. Los ingresos sin factura coincidente quedan en Avisos."
      estado={estado}
    >
      <Carga listo={!!d && !!s} consulta={q} alto="h-48">
        {d && s && (
          <>
            <Cuerpo>
              {s.conectado && (
                <div className="rounded-lg border border-line bg-surface2/50 px-3 py-2.5 text-xs leading-5 text-sub">
                  <p>
                    Cuenta: <span className="text-txt">{s.organizacion || 'Qonto'}</span>
                    {s.iban && <span className="font-mono text-txt"> · {s.iban}</span>}
                  </p>
                  <p>
                    {s.ultimaLectura ? `Última lectura: ${fmtDateTime(s.ultimaLectura)}.` : 'Todavía no se ha leído ningún ingreso.'} Se lee cada 10 minutos
                    {s.aviso.activo ? ' y al momento, con el aviso de Qonto.' : '.'}
                  </p>
                  {s.ultimoError && <p className="mt-1 text-err">{s.ultimoError}</p>}
                  {s.ibanDistinto && (
                    <p className="mt-1 text-warn">El IBAN de «Cobro por transferencia» no es el de esta cuenta: los clientes pagarán a otra cuenta y no se conciliará.</p>
                  )}
                </div>
              )}
              <div className="grid gap-3.5 sm:grid-cols-2">
                <Field label="Identificador" hint="En Qonto: Ajustes → Integraciones y asociaciones → Clave de API.">
                  <input className="input font-mono" value={d.login} onChange={(e) => set({ login: e.target.value })} autoComplete="off" spellCheck={false} />
                </Field>
                <Field label="Clave secreta" hint={s.hasSecretKey ? 'Ya configurada. Si se deja vacía, no cambia.' : 'Se guarda en el servidor y no se vuelve a mostrar.'}>
                  <input
                    className="input font-mono"
                    type="password"
                    autoComplete="off"
                    value={d.secreta}
                    onChange={(e) => set({ secreta: e.target.value })}
                    placeholder={s.hasSecretKey ? '•••••••• configurada' : ''}
                  />
                </Field>
              </div>
              {s.conectado && (
                <div className="rounded-lg border border-line px-3 py-2.5">
                  <p className="text-xs leading-5 text-sub">
                    {s.aviso.activo
                      ? 'El aviso de movimientos está activo: Qonto avisa a esta dirección y el cobro se registra al momento.'
                      : 'Opcional: con el aviso de movimientos, el cobro se registra al momento en vez de en la próxima lectura.'}
                  </p>
                  {s.aviso.url && (
                    <div className="mt-1.5 flex items-center gap-2">
                      <code className="min-w-0 flex-1 truncate font-mono text-xs text-txt">{s.aviso.url}</code>
                      <CopyButton value={s.aviso.url} title="Copiar la dirección del aviso" />
                    </div>
                  )}
                  <div className="mt-2 flex flex-wrap gap-2">
                    <Button size="sm" variant="secondary" loading={aviso.isPending} onClick={() => aviso.mutate()}>
                      {s.aviso.activo ? 'Renovar el aviso' : 'Activar el aviso'}
                    </Button>
                    <Button size="sm" variant="secondary" loading={leer.isPending} onClick={() => leer.mutate()}>
                      Leer ingresos ahora
                    </Button>
                    <Button size="sm" variant="ghost" onClick={() => setDesconectando(true)}>
                      Desconectar
                    </Button>
                  </div>
                </div>
              )}
              {s.ingresos.length > 0 && (
                <div>
                  <p className="mb-1.5 text-xs font-medium text-sub">Últimos ingresos</p>
                  <ul className="divide-y divide-line rounded-lg border border-line">
                    {s.ingresos.map((i) => {
                      const r = RESULTADOS[i.resultado] ?? { label: i.resultado, tone: 'neutral' as Tone };
                      return (
                        <li key={i.id} className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-0.5 px-3 py-2 text-xs">
                          <span className="min-w-0 flex-1 basis-48 truncate text-txt">
                            {i.ordenante || 'Sin ordenante'} · <span className="text-sub">{i.referencia || 'sin concepto'}</span>
                          </span>
                          <span className="tabular-nums text-txt">{fmtMoney(i.importeCents, i.moneda)}</span>
                          <span className={TONO_TEXTO[r.tone]}>
                            {r.label}
                            {i.facturas ? ` · ${i.facturas}` : ''}
                          </span>
                        </li>
                      );
                    })}
                  </ul>
                </div>
              )}
            </Cuerpo>
            <PieGuardar
              sucio={sucio}
              guardando={conectar.isPending}
              guardado={guardado}
              invalido={!d.login.trim() || (!s.hasSecretKey && !d.secreta.trim())}
              onGuardar={() => conectar.mutate({ login: d.login.trim(), ...(d.secreta.trim() ? { secretKey: d.secreta.trim() } : {}) })}
              onDescartar={descartar}
              nota="Al guardar se prueba la conexión. Skyway solo lee la cuenta: nunca mueve dinero."
            />
            <ConfirmModal
              open={desconectando}
              onClose={() => setDesconectando(false)}
              onConfirm={() => quitar.mutate()}
              title="Desconectar Qonto"
              message="Se eliminarán las claves y el aviso de movimientos. El registro automático de transferencias dejará de funcionar y será necesario marcarlas manualmente."
              confirmLabel="Desconectar"
              loading={quitar.isPending}
            />
          </>
        )}
      </Carga>
    </Seccion>
  );
}
