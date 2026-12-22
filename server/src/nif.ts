/**
 * Comprobación del NIF español (DNI, NIE y CIF) por su formato y su carácter de
 * control. Una factura completa exige el NIF del destinatario: uno mal escrito
 * deja una factura que no vale para deducir y obliga a rectificarla, así que se
 * comprueba antes de aceptar y de cobrar. Los de fuera de España no se comprueban
 * (cada país tiene el suyo): basta con que no estén vacíos.
 */

const LETRAS_DNI = 'TRWAGMYFPDXBNJZSQVHLCKE';

/** El NIF sin espacios, puntos ni guiones, en mayúsculas (y sin el prefijo «ES» del NIF-IVA). */
export function normalizarNif(nif: string): string {
  const limpio = nif.replace(/[\s.\-/]/g, '').toUpperCase();
  return /^ES[0-9A-Z]\d{7}[0-9A-Z]$/.test(limpio) ? limpio.slice(2) : limpio;
}

function dniValido(n: string): boolean {
  const m = /^(\d{8})([A-Z])$/.exec(n);
  return !!m && LETRAS_DNI[Number(m[1]) % 23] === m[2];
}

function nieValido(n: string): boolean {
  const m = /^([XYZ])(\d{7})([A-Z])$/.exec(n);
  if (!m) return false;
  return dniValido(`${'XYZ'.indexOf(m[1])}${m[2]}${m[3]}`);
}

function cifValido(n: string): boolean {
  const m = /^([ABCDEFGHJNPQRSUVW])(\d{7})([0-9A-J])$/.exec(n);
  if (!m) return false;
  const [, letra, digitos, control] = m;
  let pares = 0;
  let impares = 0;
  for (let i = 0; i < 7; i++) {
    const d = Number(digitos[i]);
    if (i % 2 === 0) {
      const x = d * 2;
      impares += Math.floor(x / 10) + (x % 10);
    } else pares += d;
  }
  const digito = (10 - ((pares + impares) % 10)) % 10;
  const letraControl = 'JABCDEFGHI'[digito];
  // Unas formas jurídicas llevan letra de control; otras, número; el resto admite los dos.
  if ('PQRSNW'.includes(letra)) return control === letraControl;
  if ('ABEH'.includes(letra)) return control === String(digito);
  return control === String(digito) || control === letraControl;
}

/** ¿Es un NIF español válido (DNI, NIE o CIF, con su control)? */
export function nifEspanolValido(nif: string): boolean {
  const n = normalizarNif(nif);
  return dniValido(n) || nieValido(n) || cifValido(n);
}

/**
 * Error de la identificación fiscal de un cliente según su país (sin país,
 * España), o null si vale. Vacía vale: no todos los clientes la tienen al
 * darse de alta; la factura completa la exige al emitirse (`fiscalBlocker`).
 */
export function errorNifCliente(taxId: string | null | undefined, country: string | null | undefined): string | null {
  const nif = (taxId ?? '').trim();
  if (!nif) return null;
  const pais = (country ?? '').trim().toUpperCase();
  if ((pais === '' || pais === 'ES') && !nifEspanolValido(nif)) return 'El NIF o CIF no es válido. Revisa los números y la letra.';
  return null;
}
