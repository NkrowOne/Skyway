/**
 * El código con el que un cliente se lleva su dominio a otro proveedor. Es suyo:
 * no se retiene por una deuda, por el fin del contrato ni por nada (Legal,
 * `docs/legal/salida.md` de Nubimio). Va siempre por correo a su titular y nunca
 * en una respuesta de la API: quien robe una sesión no se lleva el dominio.
 */
import { BrandMail, canSendMail, notifyAdmin, saludoCorreo, sendBrandMail } from './brandmail';
import { dominiosConDns } from './altaservidores';
import { seguiraAbierta } from './direccionaviso';
import { listWorkspaceUsers, negocioAll, negocioGet } from './db';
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
      ...(i.conDnssec ? ['Hemos desactivado DNSSEC, una protección del dominio que es necesario retirar para cambiar de proveedor. Puedes solicitar el traslado cuando quieras. Para que la web y el correo sigan funcionando, espera 48 horas antes de cambiar los servidores DNS. Si los cambia tu proveedor nuevo, solicítale que lo haga pasado ese tiempo.'] : []),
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
 * A quién se envía: al titular guardado o al acceso del propietario más antiguo. Nunca al correo de
 * facturación, que se cambia desde la propia sesión, ni a un buzón de la cuenta, cuya contraseña también se
 * cambia ahí: con una sesión robada se llevarían el dominio (Ciberseguridad, 25-12-2026). Sin ninguna
 * dirección que valga, null: lo envía una persona tras comprobar quién lo pide.
 */
async function destinoDelCodigo(ws: WorkspaceRow, titular: string | null | undefined): Promise<string | null> {
  const to = titular || listWorkspaceUsers(ws.id).find((u) => u.role === 'owner')?.email;
  if (!to) return null;
  // También las de un dominio suyo con el correo en otro sitio: su DNS se cambia desde la misma sesión.
  const host = to.slice(to.lastIndexOf('@') + 1).toLowerCase();
  const suyos = [...negocioAll<{ dominio: string }>('SELECT dominio FROM registros_dominio WHERE workspace_id = ?', ws.id), ...dominiosConDns(ws.id)];
  if (suyos.some(({ dominio }) => host === dominio || host.endsWith(`.${dominio}`))) return null;
  return (await seguiraAbierta(ws.id, to)) ? to : null;
}

/** Todos los propietarios saben que se ha pedido, aunque el código vaya a otra dirección. Sin el código. */
async function avisarPropietarios(ws: WorkspaceRow, dominio: string, menos: string | null): Promise<void> {
  const correos = listWorkspaceUsers(ws.id).filter((u) => u.role === 'owner' && u.email !== menos).map((u) => u.email);
  await Promise.all(
    correos.map((to) =>
      sendBrandMail({
        to,
        subject: `Se ha solicitado el código de traslado de ${dominio}`,
        label: 'Dominio',
        preheader: 'Con él se puede trasladar el dominio a otro proveedor.',
        heading: 'Se ha solicitado el código de traslado de tu dominio',
        paragraphs: ['Se ha solicitado desde el Área de clientes. Con ese código se puede trasladar el dominio a otro proveedor.', '**Si no has sido tú ni nadie de tu equipo, cambia tu contraseña y responde a este correo.**'],
        details: [{ label: 'Dominio', value: dominio }],
        kind: 'domain_transfer_code_notice',
        workspaceId: ws.id,
      }),
    ),
  );
}

/**
 * El cliente pide su código. Si el registrador lo da, sale en el momento; si no
 * (los .com de Cloudflare se obtienen a mano), queda avisada la administración y
 * el cliente sabe que está en preparación. null = el dominio no es de la cuenta.
 */
export async function pedirCodigoTraslado(ws: WorkspaceRow, dominioId: string): Promise<PeticionTraslado | null> {
  const d = dominioDeCuenta(ws.id, dominioId);
  if (!d) return null;
  const titular = negocioGet<{ titular_correo: string | null; titular_nombre: string | null }>('SELECT titular_correo, titular_nombre FROM registros_dominio WHERE id = ?', d.id);
  const to = await destinoDelCodigo(ws, titular?.titular_correo);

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
    if (r.ok) {
      await avisarPropietarios(ws, d.dominio, to);
      return { estado: 'enviado', correo: correoTapado(to) };
    }
  }
  await avisarPropietarios(ws, d.dominio, null);
  if (codigo) motivo = to ? 'El correo con el código no se ha podido enviar.' : 'El titular solo tiene como dirección un buzón de su propia cuenta, o ninguna: comprueba quién lo pide por otra vía antes de enviarlo.';
  const panel = panelRegistradorUrl(d.dominio);
  const avisada = await notifyAdmin({
    subject: `Código de traslado pendiente: ${d.dominio}`,
    label: 'Dominio',
    heading: 'Un cliente solicita trasladar su dominio',
    paragraphs: [
      'Ha solicitado el código de traslado en su Área de clientes y no se ha enviado automáticamente. Obtenlo y envíalo solo a la dirección del titular.',
      motivo,
      ...(conDnssec ? ['DNSSEC se está retirando: recuérdale que espere 48 horas antes de cambiar los servidores DNS.'] : []),
    ],
    details: [
      { label: 'Cuenta', value: ws.name },
      { label: 'Dominio', value: d.dominio },
      { label: 'Titular', value: to ?? 'Sin una dirección segura' },
    ],
    action: panel ? { label: 'Abrir el panel del registrador', url: panel } : undefined,
    workspaceId: ws.id,
    dedupeKey: `traslado:${d.dominio}`,
  });
  // Decir «en preparación» sin que nadie lo sepa dejaría al cliente esperando.
  if (!avisada) throw new Error('No se ha podido avisar a la administración del código de traslado solicitado.');
  return { estado: 'en_preparacion' };
}
