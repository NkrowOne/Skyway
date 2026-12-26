import { useEffect, useState } from 'react';
import { api, ApiError } from '../api';
import { Button, Field } from './ui';

/** Lo que devuelve el acceso con contraseña cuando falta el código. */
export interface CodigoPendiente {
  solicitud: string;
  canal: 'sms' | 'correo' | 'reserva';
  destino: string;
  caduca: number;
}

const SEGUNDOS_REENVIO = 60;

export function fraseDelCodigo({ canal, destino }: Pick<CodigoPendiente, 'canal' | 'destino'>): string {
  if (canal === 'sms') return `Hemos enviado un código por SMS al ${destino}.`;
  if (canal === 'reserva') return `No hemos podido enviarte el SMS. Hemos enviado el código a ${destino}.`;
  return `Hemos enviado un código a ${destino}.`;
}

/**
 * El segundo paso del acceso, igual en las dos entradas (`Login` y `hosting/Entrar`). Con la sexta
 * cifra se envía: quien copia el código de otra pantalla no busca además un botón.
 */
export function useCodigoAcceso({ inicial, alEntrar, alVolver }: { inicial: CodigoPendiente; alEntrar: () => void; alVolver: (motivo?: string) => void }) {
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
    if (err instanceof ApiError && err.code === 'acceso_caducado') return alVolver(err.message);
    setError(err instanceof ApiError ? err.message : 'No se ha podido comprobar el código. Vuelve a intentarlo.');
  };

  const comprobar = async (valor: string) => {
    if (ocupado) return;
    setError('');
    setOcupado('comprobar');
    try {
      await api.post('/auth/login/codigo', { solicitud: pendiente.solicitud, codigo: valor, recordar });
      alEntrar();
    } catch (err) {
      setCodigo('');
      fallo(err);
    } finally {
      setOcupado(null);
    }
  };

  const escribir = (texto: string) => {
    const cifras = texto.replace(/\D/g, '').slice(0, 6);
    setCodigo(cifras);
    if (cifras.length === 6 && cifras !== codigo) void comprobar(cifras);
  };

  const reenviar = async () => {
    setError('');
    setOcupado('reenviar');
    try {
      setPendiente((await api.post<{ codigo: CodigoPendiente }>('/auth/login/reenviar', { solicitud: pendiente.solicitud })).codigo);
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

/** El segundo paso en la entrada del panel principal. */
export function CodigoAcceso(props: Parameters<typeof useCodigoAcceso>[0]) {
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
      <label className="flex min-h-9 cursor-pointer items-center gap-2 text-sm text-sub">
        <input type="checkbox" checked={c.recordar} onChange={(e) => c.setRecordar(e.target.checked)} />
        No volver a solicitarlo en este equipo durante 30 días
      </label>
      {c.error && (
        <p role="alert" className="tab-in text-sm text-err">
          {c.error}
        </p>
      )}
      <Button type="submit" size="lg" loading={c.ocupado === 'comprobar'} disabled={c.codigo.length !== 6} className="w-full">
        Acceder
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
