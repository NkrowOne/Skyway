/**
 * Lo que no puede salir hacia Meta ni hacia la IA desde el WhatsApp (Legal,
 * 23-12-2026): los números de documentos, tarjetas y cuentas se retiran antes
 * de guardarlos, y lo reservado (salud, despachos, reclamaciones, derechos sobre
 * los datos, menores o quien no quiere una IA) lo contesta una persona, con el
 * mismo filtro que el correo (`motivoAMano`).
 */
import { finDeContrato, contratoDesde } from './legal';
import { MotivoAMano, motivoAMano } from './respuestasia';
import { HAY_SECRETO, taparAccesos, taparClaves } from './textocorreo';
import { WorkspaceRow } from './types';

export const DATO_RETIRADO = '[dato retirado]';

/** Longitud del IBAN de los países más habituales, además de España. */
const LARGO_IBAN: Record<string, number> = { AD: 24, AT: 20, BE: 16, CH: 21, DE: 22, FR: 27, GB: 22, IE: 22, IT: 27, LT: 20, LU: 20, NL: 18, PL: 28, PT: 25, RO: 24 };

/** Módulo 97 de un IBAN sin separadores. */
function ibanValido(iban: string): boolean {
  let resto = 0;
  for (const c of iban.slice(4) + iban.slice(0, 4)) resto = Number(`${resto}${parseInt(c, 36)}`) % 97;
  return resto === 1;
}

function luhn(cifras: string): boolean {
  let suma = 0;
  for (let i = 0; i < cifras.length; i++) {
    const n = Number(cifras[cifras.length - 1 - i]) * (i % 2 ? 2 : 1);
    suma += n > 9 ? n - 9 : n;
  }
  return suma % 10 === 0;
}

const LETRAS_DNI = 'TRWAGMYFPDXBNJZSQVHLCKE';

/** Sustituye los números de cuenta, de tarjeta, DNI y NIE de un texto. */
export function retirarDatos(texto: string): string {
  return (
    texto
      // IBAN español, aunque tenga una cifra mal escrita.
      .replace(/\bES[\s.-]?\d{2}(?:[\s.-]?\d){20}(?!\d)/gi, DATO_RETIRADO)
      .replace(/\b([A-Z]{2})\d{2}(?:[ .-]?[A-Z0-9]){11,30}/gi, (todo, pais: string) => {
        const largo = LARGO_IBAN[pais.toUpperCase()];
        if (!largo) return todo;
        let n = 0;
        let fin = 0;
        while (fin < todo.length && n < largo) if (/[A-Z0-9]/i.test(todo[fin++])) n++;
        const iban = todo.slice(0, fin).replace(/[ .-]/g, '').toUpperCase();
        return n === largo && ibanValido(iban) ? DATO_RETIRADO + todo.slice(fin) : todo;
      })
      // Tarjetas (13 a 19 cifras) y cuentas de 20 sin «ES». Dos teléfonos seguidos no lo son.
      .replace(/(?<![\d+])\d(?:[ .-]?\d){12,19}(?!\d)/g, (todo) => {
        const cifras = todo.replace(/\D/g, '');
        const seguidas = cifras.length >= 15 && cifras === todo;
        const deCuatro = /^\d{4}([ .-])\d{4}\1\d{4}\1\d{4}/.test(todo);
        return cifras.length === 20 || seguidas || deCuatro || luhn(cifras) ? DATO_RETIRADO : todo;
      })
      .replace(/\b[XYZ][\s-]?\d{7}[\s-]?[A-Z]\b/gi, DATO_RETIRADO)
      .replace(/(?<!\d)(\d{8}|\d{1,2}[.\s]\d{3}[.\s]\d{3})([\s-]?)([A-Z])(?![\p{L}\d])/giu, (todo, numero: string, separador: string, letra: string) => {
        // Con un espacio puede ser una palabra («12345678 a las 9»): solo si la letra corresponde.
        const suya = LETRAS_DNI[Number(numero.replace(/\D/g, '')) % 23] === letra.toUpperCase();
        return suya || !/\s/.test(separador) ? DATO_RETIRADO : todo;
      })
      .replace(/\b((?:dni|nif|nie)\b[^\d\n]{0,15})\d{1,2}[.\s]?\d{3}[.\s]?\d{3}(?!\d)/gi, `$1${DATO_RETIRADO}`)
  );
}

const CLAVE = /(?<![\p{L}\d])(?:contrase[ñn]as?|contrasenyas?|contrasinal|(?<!palabras? )claves?|passwords?|passwd|pass|pwd|psw|pw|passcode|pin)(?![\p{L}\d])/iu;

/**
 * ¿Nombra una contraseña? «girasol» puede serlo y no hay forma de reconocerla: esa
 * conversación ni se resume ni se cita en un aviso (Ciberseguridad, 27-12-2026).
 */
export const nombraClave = (textos: string[]): boolean => textos.some((t) => CLAVE.test(t));

/** Una conversación sin códigos ni claves, para resumirla o citarla. Si algún mensaje habla de uno, se oculta en todos lo que lo parezca. */
export const sinAccesos = (textos: string[]): string[] => textos.map(textos.some((t) => HAY_SECRETO.test(t)) ? taparAccesos : taparClaves);

/**
 * En el chat, «quiero hablar con una persona» solicita una, y la tiene; no es un
 * rechazo de la IA. Si lo fuera, quien vuelve al asistente no tendría respuesta en
 * un día. «No quiero hablar con un bot» sigue siendo un rechazo.
 */
const SOLICITA_PERSONA = /\b(?:que (?:lo|me|nos) (?:lea|atienda|conteste)|hablar con|prefiero|quiero) (?:una persona|un humano)\b/gi;

/** Por qué ese mensaje no puede ir a la IA; null si puede. El nombre de la cuenta ayuda a reconocer un despacho. */
export function motivoReservado(texto: string, ws: WorkspaceRow | undefined): MotivoAMano | null {
  const motivo = (t: string) => motivoAMano({ asunto: '', texto: t, de: ws?.billing_email ?? '', para: [] }, ws ? [ws.name] : []);
  const m = motivo(texto);
  return m === 'ia' ? motivo(texto.replace(SOLICITA_PERSONA, ' ')) : m;
}

/** El contrato que autoriza a Meta y a Anthropic a tratar las direcciones de los buzones de un cliente. */
const CONTRATO_BUZONES = '1.3';

/** Si los buzones y alias de la cuenta se pueden consultar y cambiar por WhatsApp. */
export function admiteBuzones(workspaceId: string): boolean {
  return finDeContrato(workspaceId) === null && contratoDesde(workspaceId, CONTRATO_BUZONES);
}
