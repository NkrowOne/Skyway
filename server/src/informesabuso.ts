/**
 * Informes de abuso (ARF, RFC 5965): los envía un proveedor cuando alguien marca un correo como no
 * deseado. Microsoft (JMRP) ya no dice quién ha sido, pero conserva las cabeceras «X-» del original:
 * el servidor de envío pone `X-Envio-Ref` con la clave de idempotencia, «propuesta-<negocio>.<firma>».
 * Aquí solo se lee; la parada y la baja las hace quien lee el buzón.
 */

export interface ParteInforme {
  blobId: string;
  tipo: string;
}

/** Lo que hay que leer de un informe para saber de quién habla. */
const PARTES = /^(message\/(feedback-report|rfc822)|text\/rfc822-headers)$/i;

/** Un informe de verdad lleva dos: así un correo con miles no se descarga entero. */
const MAX_PARTES = 3;

/**
 * Los únicos remitentes cuyo informe da de baja sin una persona. La dirección entera: en hotmail.com
 * cualquiera puede abrir una cuenta, y DMARC la daría por buena.
 */
const PROVEEDORES_DE_INFORMES: ReadonlySet<string> = new Set(['staff@hotmail.com', 'feedback@arf.mail.yahoo.com']);
export const deProveedorDeInformes = (de: string): boolean => PROVEEDORES_DE_INFORMES.has(de);

/** Las partes de un informe de abuso, o null si el mensaje no lo es. */
export function partesDelInforme(e: any): ParteInforme[] | null {
  const partes: any[] = Array.isArray(e.attachments) ? e.attachments : [];
  const esInforme =
    /report-type\s*=\s*"?feedback-report\b/i.test(String(e['header:Content-Type:asText'] ?? '')) ||
    partes.some((p) => String(p?.type).toLowerCase() === 'message/feedback-report');
  if (!esInforme) return null;
  return partes
    .filter((p) => typeof p?.blobId === 'string' && PARTES.test(p?.type ?? ''))
    .slice(0, MAX_PARTES)
    .map((p) => ({ blobId: p.blobId as string, tipo: String(p.type).toLowerCase() }));
}

/** Las cabeceras de un mensaje: hasta la primera línea vacía, con las líneas partidas ya unidas. */
function cabeceras(texto: string): [string, string][] {
  const bloque = texto.replace(/\r\n/g, '\n').replace(/^\n+/, '').split('\n\n', 1)[0] ?? '';
  return bloque
    .replace(/\n[ \t]+/g, ' ')
    .split('\n')
    .flatMap((l): [string, string][] => {
      const i = l.indexOf(':');
      return i > 0 ? [[l.slice(0, i).trim().toLowerCase(), l.slice(i + 1).trim()]] : [];
    });
}

/** La referencia del envío, su firma y las direcciones que nombre el informe: cada proveedor pone unas u otras. */
export function datosDelInforme(textos: readonly string[]): { referencia: string | null; firma: string | null; correos: string[] } {
  let referencia: string | null = null;
  let firma: string | null = null;
  const correos = new Set<string>();
  for (const [nombre, valor] of textos.flatMap(cabeceras)) {
    if (nombre === 'x-envio-ref') {
      const m = /^propuesta-([a-z0-9][a-z0-9-]{0,190})(?:\.([0-9a-f]{16}))?$/.exec(valor);
      if (m && referencia === null) [referencia, firma] = [m[1], m[2] ?? null];
    } else if (['original-rcpt-to', 'x-hmxmroriginalrecipient', 'to'].includes(nombre)) {
      for (const d of valor.match(/[^\s<>(),;:"']{1,64}@[a-z0-9.-]{1,190}\.[a-z]{2,}/gi) ?? []) correos.add(d.toLowerCase());
    }
  }
  return { referencia, firma, correos: [...correos].slice(0, 10) };
}
