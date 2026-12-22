/**
 * Confirmación al cliente de un presupuesto aceptado: UN solo correo.
 *
 * Antes salían hasta tres seguidos (acceso al Área de clientes, factura y
 * confirmación) con los mismos datos de pago repetidos. Ahora va todo junto: el
 * presupuesto aceptado en PDF, la versión de cada documento legal aceptado
 * (LSSI art. 28), cómo pagar, la factura si ya está emitida y toca enviarla, y
 * el acceso al Área de clientes si se acaba de crear.
 *
 * Lo que no pueda ir en ese correo sale por su camino de siempre, con sus avisos:
 * la factura, si la cuenta la recibe en otra dirección; y la factura y el acceso,
 * si el correo único no se ha podido enviar. Así nunca se pierde nada en
 * silencio.
 */
import { auditSystem } from './audit';
import { EMAIL_RE, brandName, canSendMail, fechaCorreo, portalPublicUrl, saludoCorreo, sendBrandMail } from './brandmail';
import { sendPortalWelcome } from './clientaccounts';
import { getInvoice, getUser, getWorkspace, markInvoiceEmailed } from './db';
import { versionesAceptadas } from './legal';
import {
  QuoteRow,
  acceptedContent,
  awaitsPayment,
  computeQuoteTotals,
  datosTransferencia,
  frasePago,
  paymentInstructions,
  quoteFilename,
  quotePdf,
  quotePublicUrl,
  totalsDetails,
} from './quotes';
import { invoiceFilename, invoicePdf, sendInvoiceEmail } from './routes/billing';
import { InvoiceRow } from './types';

type Detalle = { label: string; value: string };
type Adjunto = { filename: string; content: Buffer; contentType: string };

export interface OpcionesConfirmacion {
  /** Factura recién emitida que hay que enviar al cliente (`emailOnIssue`), o null. */
  facturaId: string | null;
  /** Propietario creado con esta aceptación: hay que contarle cómo acceder. */
  propietarioId: string | null;
}

const mismoCorreo = (a: string | null | undefined, b: string | null | undefined): boolean =>
  !!a && !!b && a.trim().toLowerCase() === b.trim().toLowerCase();

const pdfAdjunto = (filename: string, content: Buffer): Adjunto => ({ filename, content, contentType: 'application/pdf' });

/** La factura en PDF, o null si no se puede generar (saldrá en su propio correo, que avisa del fallo). */
async function adjuntoFactura(inv: InvoiceRow): Promise<Adjunto | null> {
  try {
    return pdfAdjunto(invoiceFilename(inv), await invoicePdf(inv));
  } catch {
    return null;
  }
}

/** Envía la confirmación. Nunca lanza por un fallo del correo: lo deja en el registro. */
export async function enviarConfirmacionAceptacion(q: QuoteRow, opts: OpcionesConfirmacion): Promise<void> {
  const c = acceptedContent(q);
  const factura = opts.facturaId ? getInvoice(opts.facturaId) : undefined;
  const propietario = opts.propietarioId ? getUser(opts.propietarioId) : undefined;
  const porSeparado = async (conFactura: boolean, conAcceso: boolean): Promise<void> => {
    if (conFactura && factura) await sendInvoiceEmail(factura);
    if (conAcceso && propietario) await sendPortalWelcome(propietario.id);
  };

  if (!canSendMail() || !EMAIL_RE.test(c.email)) {
    await porSeparado(true, true);
    return;
  }

  const t = computeQuoteTotals(c.lines, c.discountPct, c.depositPct, q.number);
  const detalles: Detalle[] = [{ label: 'Presupuesto', value: `${q.number} · ${c.title}` }, ...totalsDetails(t, c.currency, c.depositPct)];
  const parrafos = [saludoCorreo(c.contactName), 'Hemos registrado la aceptación de su presupuesto. Gracias por su confianza.'];
  const adjuntos: Adjunto[] = [];
  const url = quotePublicUrl(q);

  try {
    adjuntos.push(pdfAdjunto(quoteFilename(q), await quotePdf(q)));
  } catch {
    auditSystem('quote_email_failed', `${q.number} (aceptado): no se ha podido generar el PDF`, { type: 'quote', id: q.id });
  }
  const conPresupuesto = adjuntos.length > 0;
  // La factura solo va aquí si la cuenta la recibe en esta misma dirección.
  const destinoFactura = factura ? getWorkspace(factura.workspace_id)?.billing_email : null;
  const pdfFactura = factura && mismoCorreo(destinoFactura, c.email) ? await adjuntoFactura(factura) : null;
  if (factura && pdfFactura) {
    adjuntos.push(pdfFactura);
    detalles.push({ label: 'Factura nº', value: factura.number ?? factura.id });
    if (factura.due_at) detalles.push({ label: 'Vencimiento', value: fechaCorreo(factura.due_at) });
  }

  if (conPresupuesto && pdfFactura) {
    parrafos.push('Le adjuntamos en PDF el presupuesto aceptado y la factura. Le recomendamos conservarlos junto con este correo.');
  } else if (conPresupuesto) {
    parrafos.push('Le adjuntamos el presupuesto aceptado en PDF. Le recomendamos conservarlo junto con este correo.');
  } else {
    if (url) parrafos.push('Puede descargar el presupuesto aceptado en PDF desde el enlace de este correo.');
    if (pdfFactura) parrafos.push('Le adjuntamos la factura en PDF.');
  }

  const pago = paymentInstructions(q);
  const conPago = !!pago && pago.amountCents > 0;
  if (pago && conPago) {
    if (pago.iban) {
      parrafos.push(frasePago(pago.cardPayment));
      detalles.push(...datosTransferencia(pago));
    } else {
      parrafos.push('En breve le enviaremos los datos para realizar el pago.');
    }
    // «Al cobrar»: el cliente sabe qué falta para que empiece su servicio.
    if (awaitsPayment(q)) parrafos.push('Activaremos sus servicios en cuanto recibamos el pago.');
  }

  const versiones = q.workspace_id ? versionesAceptadas(q.workspace_id, q.id) : [];
  if (versiones.length) {
    parrafos.push('Con el presupuesto ha aceptado las versiones de los documentos que figuran a continuación.');
    for (const v of versiones) detalles.push({ label: v.titulo, value: `Versión ${v.version} · ${v.url}` });
  }

  const area = portalPublicUrl();
  const conAcceso = !!propietario && !!area && mismoCorreo(propietario.email, c.email);
  if (conAcceso) {
    parrafos.push(
      'Hemos creado su cuenta en el Área de clientes, donde puede consultar sus presupuestos, facturas y servicios. Para acceder, introduzca este mismo correo electrónico y recibirá un enlace de acceso: **no necesita contraseña**.',
    );
  }

  const res = await sendBrandMail({
    to: c.email,
    kind: 'quote_accepted',
    workspaceId: q.workspace_id,
    formal: true,
    label: 'Presupuesto',
    preheader: conPago ? 'Gracias por su confianza. Le indicamos cómo realizar el pago.' : 'Gracias por su confianza. Hemos registrado la aceptación.',
    subject: `Presupuesto ${q.number} aceptado · ${brandName()}`,
    heading: `Presupuesto ${q.number} aceptado`,
    paragraphs: parrafos,
    details: detalles,
    choices: conAcceso ? [{ label: 'Acceder al Área de clientes', url: `${area}/clientes/entrar` }] : undefined,
    action: url ? { label: 'Ver el presupuesto aceptado', url } : undefined,
    footnote: 'Si tiene cualquier duda, responda a este correo y le atenderemos personalmente.',
    attachments: adjuntos.length ? adjuntos : undefined,
  });

  if (!res.ok) {
    auditSystem('quote_email_failed', `${q.number} (aceptado): ${res.error}`, { type: 'quote', id: q.id });
    await porSeparado(true, true);
    return;
  }
  if (factura && pdfFactura) {
    markInvoiceEmailed(factura.id);
    auditSystem('invoice_emailed', `${factura.number ?? factura.id} → ${c.email} (con la confirmación de ${q.number})`);
  }
  if (conAcceso && propietario) {
    auditSystem('portal_welcome_sent', `${propietario.email} (con la confirmación de ${q.number})`, { type: 'user', id: propietario.id });
  }
  await porSeparado(!pdfFactura, !conAcceso);
}
