import { useEffect, useState } from 'react';
import { api, ApiError } from '../api';
import { Button, Field } from './ui';

/** Adónde ha llegado el código que hay que escribir. */
export interface CodigoEnviado {
  canal: 'sms' | 'correo' | 'reserva';
  destino: string;
  caduca: number;
}

/** Lo que devuelve el acceso con contraseña cuando falta el código. */
export interface CodigoPendiente extends CodigoEnviado {
  solicitud: string;
}

/** Qué hace el paso del código. */
export interface PasoCodigo<T extends CodigoEnviado> {
  inicial: T;
  comprobar: (codigo: string, pendiente: T, recordar: boolean) => Promise<unknown>;
  /** Envía otro y devuelve adónde ha llegado. */
  reenviar: (pendiente: T) => Promise<T>;
  alEntrar: () => void;
  alVolver: (motivo?: string) => void;
}

/** El segundo paso del acceso con contraseña. */
export const pasoDeAcceso: Pick<PasoCodigo<CodigoPendiente>, 'comprobar' | 'reenviar'> = {
  comprobar: (codigo, { solicitud }, recordar) => api.post('/auth/login/codigo', { solicitud, codigo, recordar }),
  reenviar: async ({ solicitud }) => (await api.post<{ codigo: CodigoPendiente }>('/auth/login/reenviar', { solicitud })).codigo,
};

const SEGUNDOS_REENVIO = 60;

export function fraseDelCodigo({ canal, destino }: Pick<CodigoEnviado, 'canal' | 'destino'>): string {
  if (canal === 'sms') return `Hemos enviado un código por SMS al ${destino}.`;
  if (canal === 'reserva') return `No hemos podido enviarte el SMS. Hemos enviado el código a ${destino}.`;
  return `Hemos enviado un código a ${destino}.`;
}

/**
 * El paso del código, igual en las dos entradas (`Login` y `hosting/Entrar`) y al cambiar la contraseña.
 * No se envía solo con la sexta cifra: quien pega el código no llegaría a marcar que se recuerde el equipo.
 */
export function useCodigoAcceso<T extends CodigoEnviado>({ inicial, comprobar: enviar, reenviar: enviarOtro, alEntrar, alVolver }: PasoCodigo<T>) {
  const [pendiente, setPendiente] = useState(inicial);
  const [codigo, setCodigo] = useState('');
  const [recordar, setRecordar] = useState(false);
  const [error, setError] = useState('');
  const [ocupado, setOcupado] = useState<'comprobar' | 'reenviar' | null>(null);
  const [espera, setEspera] = useState(SEGUNDOS_REENVIO);

  useEffect(() => {
    if (espera <= 0) return;
    const t = setTimeout(() => setEspera((s) => s - 1), 1000);
    return () => clearTimeout(t);
  }, [espera]);

  const fallo = (err: unknown) => {
    // La contraseña o el enlace ya no valen: hay que empezar de nuevo.
    if (err instanceof ApiError && (err.code === 'acceso_caducado' || err.code === 'invalid_link')) return alVolver(err.message);
    setError(err instanceof ApiError ? err.message : 'No se ha podido comprobar el código. Vuelve a intentarlo.');
  };

  const comprobar = async (valor: string) => {
    if (ocupado) return;
    setError('');
    setOcupado('comprobar');
    try {
      await enviar(valor, pendiente, recordar);
      alEntrar();
    } catch (err) {
      setCodigo('');
      fallo(err);
    } finally {
      setOcupado(null);
    }
  };

  const escribir = (texto: string) => setCodigo(texto.replace(/\D/g, '').slice(0, 6));

  const reenviar = async () => {
    setError('');
    setOcupado('reenviar');
    try {
      setPendiente(await enviarOtro(pendiente));
      setCodigo('');
      setEspera(SEGUNDOS_REENVIO);
    } catch (err) {
      fallo(err);
    } finally {
      setOcupado(null);
    }
  };

  return { pendiente, codigo, escribir, recordar, setRecordar, error, ocupado, espera, comprobar, reenviar };
}

export const textoReenvio = (espera: number): string => (espera > 0 ? `Reenviar en ${espera} s` : 'Reenviar el código');

/** El paso del código con las piezas del panel principal. Sin `recordable`, no ofrece recordar el equipo. */
export function CodigoAcceso<T extends CodigoEnviado>({ boton, recordable, ...props }: PasoCodigo<T> & { boton: string; recordable?: boolean }) {
  const c = useCodigoAcceso(props);
  return (
    <form
      onSubmit={(e) => {
        e.preventDefault();
        void c.comprobar(c.codigo);
      }}
      className="flex flex-col gap-4"
    >
      <p className="text-center text-sm text-sub" role="status">
        {fraseDelCodigo(c.pendiente)}
      </p>
      <Field label="Código de 6 cifras">
        <input
          className="input tnum text-center text-lg tracking-[.3em]"
          inputMode="numeric"
          autoComplete="one-time-code"
          value={c.codigo}
          onChange={(e) => c.escribir(e.target.value)}
          required
          autoFocus
        />
      </Field>
      {recordable && (
        <label className="flex min-h-9 cursor-pointer items-center gap-2 text-sm text-sub">
          <input type="checkbox" checked={c.recordar} onChange={(e) => c.setRecordar(e.target.checked)} />
          No volver a solicitarlo en este equipo durante 30 días
        </label>
      )}
      {c.error && (
        <p role="alert" className="tab-in text-sm text-err">
          {c.error}
        </p>
      )}
      <Button type="submit" size="lg" loading={c.ocupado === 'comprobar'} disabled={c.codigo.length !== 6} className="w-full">
        {boton}
      </Button>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <Button type="button" variant="ghost" onClick={() => props.alVolver()}>
          Volver
        </Button>
        <Button type="button" variant="ghost" loading={c.ocupado === 'reenviar'} disabled={c.espera > 0} onClick={() => void c.reenviar()}>
          <span className="tnum">{textoReenvio(c.espera)}</span>
        </Button>
      </div>
      {c.pendiente.canal === 'sms' && <p className="text-center text-xs text-subtle">Si ya no tienes este móvil, utiliza una llave de acceso o un código de recuperación, o escríbenos.</p>}
    </form>
  );
}
