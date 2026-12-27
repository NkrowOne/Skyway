/**
 * El remitente que dice ser un banco u otra empresa conocida, escribe desde otro dominio y pide actuar
 * («confirme sus datos»). No es una solicitud sobre datos personales (Eduardo y Legal, 27-12-2026). Las
 * marcas y sus dominios son los de Mailway (`engine/antispam.ts`): se cambian a la vez. Hacen falta las
 * dos señales: en la duda, el correo entra.
 */
const MARCAS =
  /\b(caixa\s*bank|la\s*caixa|imagin\s*bank|bbva|bankinter|kutxa\s*bank|ibercaja|unicaja|abanca|openbank|cajamar|banco\s+(de\s+)?santander|banc(o)?\s+sabadell|ing\s+direct|bizum|pay\s*pal|netflix|amazon|agencia\s+tributaria|aeat|seguridad\s+social|dgt|correos\s+express|dhl)\b|^\W*(santander|sabadell|ing|correos|hacienda)(\W+(espa[ñn]a|online|express|seguridad|clientes|soporte|avisos|notificaciones))?\W*$/i;

const DOMINIOS =
  /(^|\.)(caixabank\.(com|es|net)|lacaixa\.(com|es)|imaginbank\.com|imagin\.com|bbva\.(com|es|net)|bankinter\.(com|es)|kutxabank\.(com|es)|ibercaja\.(com|es)|unicaja(banco)?\.(com|es)|abanca\.(com|es)|openbank\.(com|es)|(grupocooperativo)?cajamar\.(com|es)|(banco|grupo)?santander(consumer)?\.(com|es)|(banco|banc)?sabadell\.(com|es)|ing\.(com|es)|ingdirect\.es|bizum\.es|paypal\.(com|es)|netflix\.(com|es)|amazon\.(com|es|de|fr|it|co\.uk)|amazonaws\.com|primevideo\.com|agenciatributaria\.(gob\.)?es|aeat\.es|seg-social\.(gob\.)?es|dgt\.(gob\.)?es|correos\.(com|es)|correosexpress\.com|dhl\.(com|es|de))\.?$/i;

const GANCHOS =
  /\b(confirm(a|ar|e|en)|verifi(ca|car|que|quen)|actuali(za|zar|ce|cen)|valid(a|ar|e|en))\s+(sus|tus|mis|los|las|su|tu)\s+(datos|identidad|cuenta|credenciales|informaci[oó]n)\b|\b(su|tu)\s+(cuenta|tarjeta|acceso|banca\s+(online|digital|electr[oó]nica))\s+(ha\s+sido|ser[aá]|est[aá]|queda|quedar[aá])\s+(temporalmente\s+)?(bloquead|suspendid|limitad|desactivad|restringid|cancelad)|\bacceso\s+no\s+autorizado\b|\b(actividad|movimientos?|operaci[oó]n|inicio\s+de\s+sesi[oó]n)\s+(inusual|sospechos)|\b(desbloquear|reactivar|restablecer)\s+(su|tu)\s+(cuenta|tarjeta|acceso)\b/i;

export function suplantaMarca(c: { de: string; nombreDe: string; asunto: string; texto: string }): boolean {
  const dominio = c.de.slice(c.de.lastIndexOf('@') + 1);
  return MARCAS.test(c.nombreDe) && !DOMINIOS.test(dominio) && GANCHOS.test(`${c.asunto}\n${c.texto}`);
}
