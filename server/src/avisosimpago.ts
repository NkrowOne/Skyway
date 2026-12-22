/**
 * Avisos de impago al cliente. Cuando una cuenta entra en una etapa de impago
 * (factura vencida, servicio suspendido, cuenta cancelada), `billingauto.ts`
 * crea la alerta del panel; este módulo escribe además al cliente, si el
 * operador lo ha activado (`billing.emailOnOverdue`, apagado por defecto: es
 * un correo a un tercero y lo decide quien factura).
 *
 * Nunca lanza ni detiene el ciclo: un correo que no sale se audita y deja una
 * alerta en la cuenta, igual que el envío de una factura.
 */
import { auditSystem } from './audit';
import { fireWorkspaceAlert } from './alerts';
import { brandName, fechaCorreo, portalPublicUrl, saludoCorreo, sendBrandMail } from './brandmail';
import { getBillingProfile } from './company';
import { mailReady } from './correo';
import { getWorkspace } from './db';
import { InvoiceRow } from './types';
import { conceptoTransferencia, titularCuenta } from './util';

const DAY = 86_400_000;

/** Etapas de impago, con los mismos números que `workspaces.dunning_stage`. */
export type EtapaImpago = 1 | 2 | 3;

export interface AvisoImpago {
  workspaceId: string;
  etapa: EtapaImpago;
  /** Facturas vencidas de la cuenta (cargos sin cobrar con el plazo cumplido). */
  vencidas: InvoiceRow[];
  /** Saldo vencido, ya descontados los abonos pendientes. */
  saldoCents: number;
  /** Vencimiento de la factura más antigua. */
  vencioMs: number;
  /** Días de impago, desde el vencimiento, a los que se suspende y se cancela. */
  graceDays: number;
  cancelDays: number;
}

function importe(cents: number, currency: string): string {
  const abs = Math.abs(cents);
  const entero = String(Math.floor(abs / 100)).replace(/\B(?=(\d{3})+(?!\d))/g, '.');
  return `${cents < 0 ? '-' : ''}${entero},${String(abs % 100).padStart(2, '0')} ${currency === 'EUR' ? '€' : currency}`;
}

function fecha(ms: number): string {
  return fechaCorreo(ms);
}

/**
 * Texto del aviso de cada etapa. Pura, para probarla sin correo. De usted
 * (decisión del 21-12-2026: con los clientes, trato formal en los correos) y
 * solo con lo que de verdad ocurre: se paran la web y el acceso al correo (el
 * correo que llega se sigue recibiendo) y se suspenden las claves de IA y las
 * suscripciones (`billingauto.ts` y `corteimpago.ts`). Los datos (facturas,
 * vencimiento, importe) van en el resumen, no en las frases.
 */
export function textoAvisoImpago(
  a: AvisoImpago,
  marca: string,
): { subject: string; label: string; preheader: string; heading: string; paragraphs: string[]; details: { label: string; value: string }[]; footnote: string } {
  const moneda = a.vencidas[0]?.currency ?? 'EUR';
  const total = importe(a.saldoCents, moneda);
  const numeros = a.vencidas.map((i) => i.number ?? '').filter(Boolean);
  const varias = numeros.length > 1;
  const details = [
    ...(numeros.length > 0
      ? [{ label: varias ? 'Facturas' : 'Factura', value: `${numeros.slice(0, 6).join(', ')}${numeros.length > 6 ? '…' : ''}` }]
      : []),
    { label: 'Vencimiento', value: fecha(a.vencioMs) },
    { label: 'Importe pendiente', value: total },
  ];
  const yaPagada = 'Si ya ha realizado el pago, no es necesaria ninguna gestión: lo registraremos en cuanto lo recibamos.';
  const pendiente = varias ? 'Las facturas indicadas en el resumen han vencido y siguen pendientes de pago.' : 'La factura indicada en el resumen ha vencido y sigue pendiente de pago.';
  if (a.etapa === 1) {
    const corte = a.vencioMs + a.graceDays * DAY;
    return {
      subject: `${varias ? 'Facturas pendientes' : 'Factura pendiente'} de pago · ${marca}`,
      label: 'Pago',
      preheader: varias ? 'Tiene facturas vencidas pendientes de pago.' : 'Tiene una factura vencida pendiente de pago.',
      heading: varias ? 'Tiene facturas pendientes de pago' : 'Tiene una factura pendiente de pago',
      paragraphs: [
        pendiente,
        ...(a.graceDays > 0
          ? [
              `Si no se recibe el pago antes del **${fecha(corte)}**, se suspenderán la web, el acceso al correo, las claves de IA y las suscripciones de la cuenta hasta regularizarlo. El correo que llegue a los buzones se seguirá recibiendo.`,
            ]
          : []),
      ],
      details: [...details, ...(a.graceDays > 0 ? [{ label: 'Suspensión prevista', value: fecha(corte) }] : [])],
      footnote: yaPagada,
    };
  }
  if (a.etapa === 2) {
    const corte = a.vencioMs + a.cancelDays * DAY;
    return {
      subject: `Servicio suspendido por falta de pago · ${marca}`,
      label: 'Pago',
      preheader: 'Se han suspendido los servicios de su cuenta hasta recibir el pago.',
      heading: 'Servicio suspendido por falta de pago',
      paragraphs: [
        `${pendiente} Se han suspendido la web, el acceso al correo, las claves de IA y las suscripciones de la cuenta. El correo que llegue a los buzones se sigue recibiendo.`,
        'Todo se reactiva automáticamente en cuanto se reciba el pago.',
        ...(a.cancelDays > a.graceDays ? [`Si no se recibe el pago antes del **${fecha(corte)}**, se cancelarán las claves de IA y las suscripciones.`] : []),
      ],
      details: [...details, ...(a.cancelDays > a.graceDays ? [{ label: 'Cancelación prevista', value: fecha(corte) }] : [])],
      footnote: yaPagada,
    };
  }
  return {
    subject: `Servicios cancelados por falta de pago · ${marca}`,
    label: 'Pago',
    preheader: 'Se han cancelado las suscripciones y las claves de IA de su cuenta.',
    heading: 'Servicios cancelados por falta de pago',
    paragraphs: [
      `${pendiente} Se han cancelado las suscripciones y las claves de IA de la cuenta, y la web y el acceso al correo siguen suspendidos.`,
      'Las facturas emitidas siguen pendientes. Al recibir el pago se reactivan la web y el correo; para recuperar el resto del servicio, responda a este correo.',
    ],
    details,
    footnote: yaPagada,
  };
}

/**
 * Escribe al cliente el aviso de la etapa. Devuelve si ha salido. La clave de
 * idempotencia lleva la cuenta, la etapa y la factura más antigua: un reinicio
 * a mitad del ciclo no manda dos veces el mismo aviso por Mailway.
 */
export async function enviarAvisoDeImpago(a: AvisoImpago): Promise<boolean> {
  const ws = getWorkspace(a.workspaceId);
  if (!ws || a.vencidas.length === 0 || a.saldoCents <= 0) return false;
  const destino = ws.billing_email?.trim() ?? '';
  const fallo = (detalle: string): false => {
    auditSystem('overdue_notice_failed', `${ws.name}: ${detalle.slice(0, 200)}`, { type: 'workspace', id: ws.id });
    fireWorkspaceAlert({
      severity: 'warning',
      workspaceId: ws.id,
      type: 'overdue_notice_failed',
      title: `No se pudo avisar del impago a ${ws.name}`,
      message: detalle.slice(0, 300),
      explanation: 'No se ha podido enviar el aviso al cliente. Las etapas de impago siguen su curso: ponte en contacto con él o revisa el correo saliente.',
      dedupeKey: `ws:${ws.id}:overdue_notice_failed`,
      quiet: true,
    });
    return false;
  };
  try {
    if (!mailReady()) return fallo('No hay correo saliente configurado.');
    // La forma de la dirección la valida `sendBrandMail`.
    if (!destino) return fallo('La cuenta no tiene correo de facturación.');
    const profile = getBillingProfile();
    const marca = brandName();
    const texto = textoAvisoImpago(a, marca);
    const concepto = a.vencidas.map((i) => conceptoTransferencia(i.number ?? '')).filter(Boolean).slice(0, 3).join(' ');
    const base = portalPublicUrl();
    const res = await sendBrandMail({
      to: destino,
      // `invoice_…`: el cliente lo ve en su actividad como un correo de facturación.
      kind: 'invoice_overdue',
      workspaceId: ws.id,
      replyTo: profile.email || undefined,
      formal: true,
      subject: texto.subject,
      label: texto.label,
      preheader: texto.preheader,
      heading: texto.heading,
      paragraphs: [
        saludoCorreo(ws.contact_name || ws.name),
        ...texto.paragraphs,
        ...(profile.iban ? ['Puede pagar por transferencia bancaria con los datos del resumen.'] : []),
      ],
      // Con el titular de la cuenta junto al IBAN: el banco del cliente lo comprueba
      // (decisión del presidente, 21-12-2026).
      details: [
        ...texto.details,
        ...(profile.iban ? [{ label: 'IBAN', value: profile.iban }] : []),
        ...(profile.iban && titularCuenta(profile) ? [{ label: 'Titular de la cuenta', value: titularCuenta(profile) }] : []),
        ...(profile.iban && profile.bic ? [{ label: 'BIC', value: profile.bic }] : []),
        ...(profile.iban && concepto ? [{ label: 'Concepto', value: concepto }] : []),
      ],
      action: base ? { label: 'Ver las facturas', url: `${base}/clientes/facturas` } : undefined,
      footnote: texto.footnote,
      idempotencyKey: `impago:${ws.id}:${a.etapa}:${a.vencidas[0].id}`,
    });
    if (!res.ok) return fallo(res.error);
    auditSystem('overdue_notice_sent', `${ws.name} (etapa ${a.etapa}) → ${destino}`, { type: 'workspace', id: ws.id });
    return true;
  } catch (err) {
    return fallo(err instanceof Error ? err.message : 'error desconocido');
  }
}
