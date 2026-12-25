/** Cobertura de copias: una copia diaria reciente no acredita los otros recorridos. */
export const RESTAURACION_ATRASADA_MS = 35 * 86_400_000;
const TOLERANCIA_RELOJ_MS = 5 * 60_000;

interface EstadoCobertura {
  configuradas?: boolean | null;
  programacion?: { activa?: boolean | null; horaria?: boolean | null } | null;
  sinCopias?: { desde?: string | null } | null;
  ultimaHorariaCorreo?: { id?: string | null; fin?: string | null } | null;
  ultimaPruebaRestauracion?: { fecha?: string | null; ejecucion?: string | null; resultado?: string | null } | null;
}

function fechaObservada(valor: string | null | undefined, ahora: number): { fin: number | null; invalida: boolean } {
  if (!valor) return { fin: null, invalida: false };
  const n = Date.parse(valor);
  return Number.isFinite(n) && n <= ahora + TOLERANCIA_RELOJ_MS
    ? { fin: n, invalida: false } : { fin: null, invalida: true };
}

/**
 * La evidencia previa del correo evita interpretar una marca desaparecida como
 * «no hay Mailway». Sin evidencia, no se presupone que todo servidor tenga correo.
 * Una fecha futura no renueva la evidencia ni convierte la cobertura en saludable.
 */
export function evaluarCoberturaCopias(estado: EstadoCobertura | null, previoCorreo: number | null, ahora: number) {
  const instalada = !!estado && estado.configuradas !== false;
  const pausa = fechaObservada(estado?.sinCopias?.desde, ahora);
  const pausada = pausa.fin !== null;
  const horaria = instalada && estado?.programacion?.horaria === true && !pausada;
  const diaria = instalada && estado?.programacion?.activa === true && !pausada;
  const actualCorreo = fechaObservada(estado?.ultimaHorariaCorreo?.fin, ahora);
  const prueba = fechaObservada(estado?.ultimaPruebaRestauracion?.fecha, ahora);
  const previoValido = previoCorreo !== null && Number.isFinite(previoCorreo) && previoCorreo > 0 && previoCorreo <= ahora + TOLERANCIA_RELOJ_MS;
  const correoObservado = actualCorreo.fin ?? (previoValido ? previoCorreo : null);
  const aplicaCorreo = horaria && (correoObservado !== null || !!estado?.ultimaHorariaCorreo?.id);
  return {
    correo: {
      programada: aplicaCorreo, fin: correoObservado,
      id: actualCorreo.fin !== null ? estado?.ultimaHorariaCorreo?.id ?? null : null,
    },
    restauracion: {
      programada: diaria, fin: prueba.fin, fechaInvalida: diaria && prueba.invalida,
      id: prueba.fin !== null ? estado?.ultimaPruebaRestauracion?.ejecucion ?? null : null,
      fallida: diaria && prueba.fin !== null && estado?.ultimaPruebaRestauracion?.resultado === 'fallida',
    },
    relojInvalido: (instalada && !!estado?.sinCopias && pausa.fin === null) || (horaria && (actualCorreo.invalida || (previoCorreo !== null && !previoValido && actualCorreo.fin === null))) || (diaria && prueba.invalida),
    // Se conserva para la próxima comprobación, no es una declaración de disponibilidad.
    observadoCorreo: correoObservado,
  };
}
