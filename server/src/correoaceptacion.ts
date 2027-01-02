/**
 * Confirmación al cliente de un presupuesto aceptado: UN solo correo.
 *
 * Antes salían hasta cuatro seguidos (acceso al Área de clientes, factura,
 * contrato y confirmación) con los mismos datos de pago repetidos. Ahora va todo junto: el
 * presupuesto aceptado en PDF, la versión de cada documento legal aceptado
 * (LSSI art. 28), cómo pagar, la factura si ya está emitida y toca enviarla, y
 * el acceso al Área de clientes si se acaba de crear, y el contrato firmado
 * si se ha podido generar.
 *
 * Lo que no pueda ir en ese correo sale por su camino de siempre, con sus avisos:
 * la factura, si la cuenta la recibe en otra dirección; y la factura y el acceso,
 * si el correo único no se ha podido enviar. Así nunca se pierde nada en
 * silencio.
 */
import { auditSystem } from './audit';
import { type BrandMail, EMAIL_RE, brandName, canSendMail, fechaCorreo, portalPublicUrl, saludoCorreo, sendBrandMail } from './brandmail';
import { sendPortalWelcome } from './clientaccounts';
import { getInvoice, getUser, getWorkspace, markInvoiceEmailed } from './db';
import { renderDocumentoPdf } from './contratopdf';
import { versionesAceptadas } from './legal';
import { copiaLegal } from './legalweb';
import {
  QuoteRow,
  acceptedContent,
  awaitsPayment,
  computeQuoteTotals,
  datosTransferencia,
  fmtEur,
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

/**
 * La copia de las condiciones aceptadas, para que el cliente las conserve (LSSI
 * art. 27.4): un PDF con el texto de cada documento. Sin texto guardado (una web
 * anterior o una versión puesta a mano) quedan la versión y la dirección.
 */
async function adjuntoCondiciones(q: QuoteRow, versiones: ReturnType<typeof versionesAceptadas>): Promise<Adjunto | null> {
  const textos = versiones.flatMap((v) => {
    const cuerpo = copiaLegal(v.huella);
    return cuerpo ? [`# ${v.titulo} · versión ${v.version}\n\n${cuerpo}`] : [];
  });
  if (!textos.length) return null;
  try {
    const creado = q.accepted_at ?? Date.now();
    const pdf = await renderDocumentoPdf({
      referencia: q.number,
      titulo: 'Condiciones aceptadas',
      datos: [`Presupuesto ${q.number}`, `Aceptado el ${fechaCorreo(creado)}`],
      cuerpo: textos.join('\n\n'),
      pie: `${brandName()} · Condiciones aceptadas`,
      autor: brandName(),
      creado,
    });
    return pdfAdjunto(`condiciones-aceptadas-${q.number}.pdf`, pdf);
  } catch {
    auditSystem('quote_email_failed', `${q.number} (aceptado): no se ha podido generar la copia de las condiciones`, { type: 'quote', id: q.id });
    return null;
  }
}

/** La factura en PDF, o null si no se puede generar (saldrá en su propio correo, que avisa del fallo). */
async function adjuntoFactura(inv: InvoiceRow): Promise<Adjunto | null> {
  try {
    return pdfAdjunto(invoiceFilename(inv), await invoicePdf(inv));
  } catch {
    return null;
  }
}

/** Cuánto se espera al contrato antes de escribir sin él (la web de Legal puede tardar). */
const ESPERA_CONTRATO_MS = 20_000;

/** Cómo ha ido. Sin enviar, `opciones` es lo que sigue faltando para el intento siguiente. */
export type ResultadoConfirmacion = { enviada: true } | { enviada: false; error: string; opciones: OpcionesConfirmacion };

/**
 * Envía la confirmación. Un fallo del correo no lanza: queda en el registro y lo
 * dice el resultado. Con `repetido`, la factura y el acceso ya se intentaron por
 * separado la primera vez y esperan a este correo.
 */
export async function enviarConfirmacionAceptacion(q: QuoteRow, opts: OpcionesConfirmacion, repetido = false): Promise<ResultadoConfirmacion> {
  const c = acceptedContent(q);
  const factura = opts.facturaId ? getInvoice(opts.facturaId) : undefined;
  const propietario = opts.propietarioId ? getUser(opts.propietarioId) : undefined;
  /** Devuelve lo que no ha salido. */
  const porSeparado = async (conFactura: boolean, conAcceso: boolean): Promise<OpcionesConfirmacion> => {
    const conLaFactura = !!(conFactura && factura) && (await sendInvoiceEmail(factura)).ok;
    const conElAcceso = !!(conAcceso && propietario) && (await sendPortalWelcome(propietario.id));
    return { facturaId: conLaFactura ? null : opts.facturaId, propietarioId: conElAcceso ? null : opts.propietarioId };
  };

  if (!canSendMail() || !EMAIL_RE.test(c.email)) {
    // Sin correo configurado o sin dirección, repetirlo no lo arregla.
    await porSeparado(true, true);
    return { enviada: true };
  }

  const t = computeQuoteTotals(c.lines, c.discountPct, c.depositPct, q.number);
  const detalles: Detalle[] = [{ label: 'Presupuesto', value: `${q.number} · ${c.title}` }, ...totalsDetails(t, c.currency, c.depositPct)];
  const parrafos = [saludoCorreo(c.contactName), 'Hemos registrado la aceptación de tu presupuesto. Gracias por tu confianza.'];
  // Con anticipo, cuánto falta y cuándo se paga: el mismo importe que enseña el Área de clientes.
  const resto = c.depositPct < 100 ? t.once.totalCents - (t.dueOnAccept.totalCents - t.dueOnAccept.firstYearCents) : 0;
  if (resto > 0) {
    // «manual» es la web que se paga en dos mitades (condiciones del presupuesto); el resto, al terminar, como en su PDF.
    const alPublicar = c.recurringStart === 'manual';
    detalles.push({ label: alPublicar ? 'Al publicar' : 'Al terminar', value: `${fmtEur(resto, c.currency)} (resto del pago único)` });
    if (alPublicar && (t.monthly.subtotalCents || t.yearly.subtotalCents)) parrafos.push('Las cuotas empiezan el día de la publicación.');
  }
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
    parrafos.push('Te adjuntamos en PDF el presupuesto aceptado y la factura. Te recomendamos conservarlos junto con este correo.');
  } else if (conPresupuesto) {
    parrafos.push('Te adjuntamos el presupuesto aceptado en PDF. Te recomendamos conservarlo junto con este correo.');
  } else {
    if (url) parrafos.push('Puedes descargar el presupuesto aceptado en PDF desde el enlace de este correo.');
    if (pdfFactura) parrafos.push('Te adjuntamos la factura en PDF.');
  }

  const pago = paymentInstructions(q);
  const conPago = !!pago && pago.amountCents > 0;
  if (pago && conPago) {
    if (pago.iban) {
      parrafos.push(frasePago(pago.cardPayment));
      detalles.push(...datosTransferencia(pago));
    } else {
      parrafos.push('En breve te enviaremos los datos para realizar el pago.');
    }
    // «Al cobrar»: el cliente sabe qué falta para que empiece su servicio.
    if (awaitsPayment(q)) parrafos.push('Los servicios comienzan al recibir el pago inicial.');
  }

  const versiones = q.workspace_id ? versionesAceptadas(q.workspace_id, q.id) : [];
  if (versiones.length) {
    const copia = await adjuntoCondiciones(q, versiones);
    if (copia) adjuntos.push(copia);
    parrafos.push(`Con el presupuesto has aceptado las versiones de los documentos que figuran a continuación.${copia ? ' Te adjuntamos una copia en PDF.' : ''}`);
    for (const v of versiones) detalles.push({ label: v.titulo, value: `Versión ${v.version} · ${v.url}` });
  }

  const area = portalPublicUrl();
  const conAcceso = !!propietario && !!area && mismoCorreo(propietario.email, c.email);
  if (conAcceso) {
    parrafos.push(
      'Hemos creado tu cuenta en el Área de clientes, donde puedes consultar tus presupuestos, facturas y servicios. Para acceder, introduce este mismo correo electrónico y recibirás un enlace de acceso: **no necesitas contraseña**.',
    );
  }

  const acceso = conAcceso ? { label: 'Acceder al Área de clientes', url: `${area}/clientes/entrar` } : undefined;
  // El contrato, en este mismo correo: se genera antes de escribirlo, sin hacer esperar más de lo razonable.
  // Al vuelo: con un `import` arriba, el ciclo con las rutas de documentos impide arrancar.
  const { copiaDeContratoPendiente, copiaEnviada } = await import('./documentos');
  const { contratosAutomaticosTick } = await import('./firmaautomatica');
  await Promise.race([contratosAutomaticosTick(), new Promise<void>((seguir) => setTimeout(seguir, ESPERA_CONTRATO_MS).unref())]);
  const contrato = await copiaDeContratoPendiente(q.id);
  const conContrato = 'También te adjuntamos una copia del contrato aceptado con este presupuesto y el justificante de la aceptación. No es necesaria ninguna otra firma.';

  const correo: BrandMail = {
    to: c.email,
    kind: 'quote_accepted',
    workspaceId: q.workspace_id,
    label: 'Presupuesto',
    preheader: conPago ? 'Gracias por tu confianza. Te indicamos cómo realizar el pago.' : 'Gracias por tu confianza. Hemos registrado la aceptación.',
    subject: `Presupuesto ${q.number} aceptado · ${brandName()}`,
    heading: `Presupuesto ${q.number} aceptado`,
    paragraphs: parrafos,
    details: detalles,
    // Un solo botón. Con un pago pendiente lleva a pagar, que no necesita iniciar sesión; el acceso queda debajo.
    enlace: acceso,
    action: url ? (conPago ? { label: 'Realizar el pago', url: `${url}#pago` } : { label: 'Ver el presupuesto aceptado', url }) : undefined,
    footnote: 'Si tienes cualquier duda, responde a este correo y te atenderemos personalmente.',
    attachments: adjuntos.length ? adjuntos : undefined,
    // Con esto, una respuesta perdida por SMTP se da por incierta y no se envía otra copia a continuación.
    antesDeEnviar: () => undefined,
  };
  let res = contrato
    ? await sendBrandMail({ ...correo, paragraphs: [...parrafos, conContrato], attachments: [...adjuntos, ...contrato.adjuntos] })
    : await sendBrandMail(correo);
  if (contrato) {
    if (res.ok) copiaEnviada(contrato.docId, c.email);
    // Un Mailway anterior admite menos adjuntos: la confirmación sale sin el contrato, que va aparte.
    else if (!res.incierto) res = await sendBrandMail(correo);
  }

  if (!res.ok) {
    auditSystem('quote_email_failed', `${q.number} (aceptado): ${res.error}`, { type: 'quote', id: q.id });
    return { enviada: false, error: res.error, opciones: repetido ? opts : await porSeparado(true, true) };
  }
  if (factura && pdfFactura) {
    markInvoiceEmailed(factura.id);
    auditSystem('invoice_emailed', `${factura.number ?? factura.id} → ${c.email} (con la confirmación de ${q.number})`);
  }
  if (conAcceso && propietario) {
    auditSystem('portal_welcome_sent', `${propietario.email} (con la confirmación de ${q.number})`, { type: 'user', id: propietario.id });
  }
  await porSeparado(!pdfFactura, !conAcceso);
  return { enviada: true };
}
