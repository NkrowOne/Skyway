/**
 * El código con el que un cliente se lleva su dominio a otro proveedor. Es suyo:
 * no se retiene por una deuda, por el fin del contrato ni por nada (Legal,
 * `docs/legal/salida.md` de Nubimio). Va siempre por correo a su titular y nunca
 * en una respuesta de la API: quien robe una sesión no se lleva el dominio.
 */
import { BrandMail, canSendMail, notifyAdmin, saludoCorreo, sendBrandMail } from './brandmail';
import { direccionDeAviso, direccionesDelCliente } from './direccionaviso';
import { negocioGet } from './db';
import { dominioDeCuenta, prepararSalidaDnssec } from './dnssec';
import { RegistradorError, obtenerCodigoTraslado, panelRegistradorUrl } from './registrador';
import type { WorkspaceRow } from './types';

/** El correo al titular. También lo envía el alta de la web (`altaweb.ts`). */
export function correoCodigoTraslado(i: { to: string; saludo: string; dominio: string; codigo: string; conDnssec: boolean; kind: string; workspaceId: string }): BrandMail {
  return {
    to: i.to,
    subject: `Código de traslado de ${i.dominio}`,
    label: 'Dominio',
    preheader: 'El código para trasladar tu dominio a otro proveedor.',
    heading: 'Código de traslado de tu dominio',
    paragraphs: [
      i.saludo,
      'Este es el código para trasladar tu dominio a otro proveedor. Introdúcelo en el proveedor nuevo cuando te lo solicite.',
      '**No lo compartas con nadie más**: permite trasladar el dominio.',
      ...(i.conDnssec ? ['Hemos desactivado DNSSEC, una protección del dominio que es necesario retirar para cambiar de proveedor. Puedes solicitar el traslado cuando quieras. Para que la web y el correo sigan funcionando, espera 48 horas antes de cambiar los servidores DNS. Si los cambia tu proveedor nuevo, pídele que lo haga pasado ese tiempo.'] : []),
      ...(i.dominio.endsWith('.es')
        ? ['El código caduca a los 10 días. Cuando solicites el traslado, recibirás un correo de Dominios.es para confirmarlo. Acéptalo antes de 10 días: si no, se cancela.']
        : []),
    ],
    details: [
      { label: 'Dominio', value: i.dominio },
      { label: 'Código', value: i.codigo },
    ],
    kind: i.kind,
    workspaceId: i.workspaceId,
  };
}

/** «ana@tienda.es» → «a••@tienda.es»: quien lo pide sabe a dónde ha ido sin que la pantalla enseñe la dirección. */
export function correoTapado(correo: string): string {
  const arroba = correo.lastIndexOf('@');
  return arroba < 1 ? '' : `${correo[0]}••${correo.slice(arroba)}`;
}

export type PeticionTraslado = { estado: 'enviado'; correo: string } | { estado: 'en_preparacion' };

/**
 * El cliente pide su código. Si el registrador lo da, sale en el momento; si no
 * (los .com de Cloudflare se obtienen a mano), queda avisada la administración y
 * el cliente sabe que está en preparación. null = el dominio no es de la cuenta.
 */
export async function pedirCodigoTraslado(ws: WorkspaceRow, dominioId: string): Promise<PeticionTraslado | null> {
  const d = dominioDeCuenta(ws.id, dominioId);
  if (!d) return null;
  const titular = negocioGet<{ titular_correo: string | null; titular_nombre: string | null }>('SELECT titular_correo, titular_nombre FROM registros_dominio WHERE id = ?', d.id);
  const to = titular?.titular_correo || (await direccionDeAviso(ws)).correo || direccionesDelCliente(ws)[0] || null;

  let codigo: string | null = null;
  let motivo = 'El registrador no da el código automáticamente: hay que obtenerlo en su panel.';
  try {
    codigo = (await obtenerCodigoTraslado(d.dominio)).codigo;
  } catch (err) {
    if (!(err instanceof RegistradorError)) throw err;
    motivo = `El registrador no ha dado el código: ${err.message}`;
  }
  // Con DNSSEC puesto, el dominio dejaría de funcionar en el proveedor nuevo.
  const conDnssec = await prepararSalidaDnssec(d.dominio);
  if (codigo && to && canSendMail()) {
    const saludo = saludoCorreo(titular?.titular_nombre?.trim() || ws.contact_name?.trim() || ws.name);
    const r = await sendBrandMail(correoCodigoTraslado({ to, saludo, dominio: d.dominio, codigo, conDnssec, kind: 'access_traslado', workspaceId: ws.id }));
    if (r.ok) return { estado: 'enviado', correo: correoTapado(to) };
  }
  if (codigo) motivo = to ? 'El correo con el código no se ha podido enviar.' : 'La cuenta no tiene ninguna dirección a la que enviar el código.';
  const panel = panelRegistradorUrl(d.dominio);
  const avisada = await notifyAdmin({
    subject: `Código de traslado pendiente: ${d.dominio}`,
    label: 'Dominio',
    heading: 'Un cliente quiere llevarse su dominio',
    paragraphs: [
      'Ha pedido el código de traslado en su Área de clientes y no ha salido automáticamente. Obtenlo y envíalo solo a la dirección del titular.',
      motivo,
      ...(conDnssec ? ['DNSSEC se está retirando: recuérdale que espere 48 horas antes de cambiar los servidores DNS.'] : []),
    ],
    details: [
      { label: 'Cuenta', value: ws.name },
      { label: 'Dominio', value: d.dominio },
      { label: 'Titular', value: to ?? 'Sin dirección' },
    ],
    action: panel ? { label: 'Abrir el panel del registrador', url: panel } : undefined,
    workspaceId: ws.id,
    dedupeKey: `traslado:${d.dominio}`,
  });
  // Decir «en preparación» sin que nadie lo sepa dejaría al cliente esperando.
  if (!avisada) throw new Error('No se ha podido avisar a la administración del código de traslado pedido.');
  return { estado: 'en_preparacion' };
}
