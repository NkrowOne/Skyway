/**
 * Avisos de impago al cliente. Cuando una cuenta entra en una etapa de impago
 * (factura vencida, servicio suspendido, cuenta cancelada), `billingauto.ts`
 * crea la alerta del panel; este módulo escribe además al cliente, si el
 * operador lo ha activado (`billing.emailOnOverdue`, apagado por defecto: es
 * un correo a un tercero y lo decide quien factura).
 *
 * El aviso es además la condición del corte: no se suspende ni se cancela una
 * cuenta sin haberle enviado antes el aviso de la etapa anterior, y nunca antes
 * de la fecha que ese aviso le da. Mientras no salga, se reintenta y se alerta a
 * la administración. Un aviso que vuelve sin entregar no ha avisado a nadie: el
 * corte espera a que salga a otra dirección de la cuenta o a que una persona
 * confirme que el cliente está avisado (Legal, 23-12-2026). Con la cuenta
 * suspendida, tampoco vale uno de sus buzones: están cerrados. Nunca lanza ni
 * detiene el ciclo.
 */
import { auditSystem } from './audit';
import { fireWorkspaceAlert } from './alerts';
import { brandName, fechaCorreo, portalPublicUrl, saludoCorreo, sendBrandMail, supportEmail } from './brandmail';
import { cobrosRetiradosDe } from './cobroretirado';
import { getBillingProfile, stripeDisponible } from './company';
import { mailReady, ultimoEnvio } from './correo';
import { getWorkspace, negocioGet, negocioRun, resolveAlertsByDedupe, transaction } from './db';
import { corteDeCuenta } from './cortado';
import { direccionDeAviso } from './direccionaviso';
import { InvoiceLine, InvoiceRow } from './types';
import { conceptoTransferencia, safeParse, titularCuenta } from './util';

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
  /** Fecha del paso siguiente (suspender o cancelar) que se comunica; null en la última etapa. */
  limiteMs: number | null;
  /** Distingue un reintento del envío original: Mailway no manda dos veces la misma clave. */
  intentoMs: number;
  /** Segundo aviso de la etapa 1: recuerda la fecha del primero, sin cambiarla. */
  recordatorio?: boolean;
}

/** Margen mínimo entre el aviso enviado y el corte, aunque el plazo ya hubiera pasado. */
export const MARGEN_AVISO_MS = 7 * DAY;
/** Lo mismo antes del fin del contrato, cuando el aviso anterior había vuelto (Legal). */
const MARGEN_FIN_TRAS_DEVOLUCION_MS = 30 * DAY;
/** El segundo aviso sale 7 días antes del corte, con 3 días de separación del primero y más de uno por delante. */
const RECORDATORIO_ANTES_MS = 7 * DAY;
const RECORDATORIO_SEPARACION_MS = 3 * DAY;
const RECORDATORIO_MINIMO_MS = DAY;
/** Plazo mínimo para pedir los datos desde el aviso de fin de contrato (`empresa/finanzas/regla-impago.md`). */
const PLAZO_DATOS_MS = 30 * DAY;
/** Tipo de estos correos en `mail_log`. */
const TIPO_CORREO = 'invoice_overdue';
/** Espera entre dos intentos de un aviso que no sale. */
const REINTENTO_MS = 6 * 3_600_000;

interface FilaAviso {
  intento_en: number;
  enviado_en: number | null;
  limite_en: number | null;
  /** Dirección que devolvió el aviso; null si no ha vuelto (`correosdevueltos.ts`). */
  devuelto_de: string | null;
  /** No se pudo enviar: la única dirección del cliente es un buzón de su cuenta, y está cerrado. */
  buzon_cerrado: number;
}

function filaAviso(workspaceId: string, etapa: EtapaImpago, invoiceId: string): FilaAviso | undefined {
  return negocioGet<FilaAviso>(
    `SELECT a.intento_en, a.enviado_en, a.limite_en, a.buzon_cerrado, m.to_addr AS devuelto_de
       FROM avisos_impago a LEFT JOIN mail_log m ON m.id = a.correo_id AND m.devuelto_at IS NOT NULL
      WHERE a.workspace_id = ? AND a.etapa = ? AND a.invoice_id = ?`,
    workspaceId,
    etapa,
    invoiceId,
  );
}

/**
 * En qué punto está el aviso que autoriza el paso siguiente. Va por factura: el
 * aviso de una factura ya pagada no vale para cortar por otra.
 */
export function estadoAviso(workspaceId: string, etapa: EtapaImpago, invoiceId: string, nowMs: number): 'sin_enviar' | 'buzon_cerrado' | 'devuelto' | 'en_plazo' | 'cumplido' {
  const f = filaAviso(workspaceId, etapa, invoiceId);
  if (f?.buzon_cerrado) return 'buzon_cerrado';
  if (!f?.enviado_en || f.limite_en === null) return 'sin_enviar';
  if (f.devuelto_de !== null) return 'devuelto';
  return nowMs >= f.limite_en ? 'cumplido' : 'en_plazo';
}

/** Por qué el cliente no tiene el aviso de la etapa en la que está su cuenta, si depende de una persona. */
export function avisoSinRecibir(workspaceId: string, etapa: number): 'devuelto' | 'buzon_cerrado' | null {
  const f = negocioGet<{ buzon_cerrado: number }>(
    `SELECT a.buzon_cerrado FROM avisos_impago a LEFT JOIN mail_log m ON m.id = a.correo_id
      WHERE a.workspace_id = ? AND a.etapa = ? AND (a.buzon_cerrado = 1 OR (a.etapa < 3 AND m.devuelto_at IS NOT NULL))
      ORDER BY a.buzon_cerrado DESC LIMIT 1`,
    workspaceId,
    etapa,
  );
  return f ? (f.buzon_cerrado ? 'buzon_cerrado' : 'devuelto') : null;
}

/**
 * Una persona confirma que el cliente está avisado por otra vía. El plazo del
 * paso siguiente cuenta desde ahora: 7 días para suspender y 30 para terminar el
 * contrato, como mínimo. Devuelve si había algo que confirmar.
 */
export function confirmarAvisado(workspaceId: string, nowMs: number): boolean {
  return transaction(() => {
    const sinBuzon = negocioRun(
      `UPDATE avisos_impago SET buzon_cerrado = 0, enviado_en = ?, limite_en = CASE etapa WHEN 2 THEN ? END WHERE workspace_id = ? AND buzon_cerrado = 1`,
      nowMs,
      nowMs + MARGEN_FIN_TRAS_DEVOLUCION_MS,
      workspaceId,
    );
    const confirmados = sinBuzon + negocioRun(
      `UPDATE avisos_impago SET correo_id = NULL, limite_en = MAX(limite_en, ? + CASE etapa WHEN 2 THEN ? ELSE ? END)
        WHERE workspace_id = ? AND limite_en IS NOT NULL AND correo_id IN (SELECT id FROM mail_log WHERE workspace_id = ? AND devuelto_at IS NOT NULL)`,
      nowMs,
      MARGEN_FIN_TRAS_DEVOLUCION_MS,
      MARGEN_AVISO_MS,
      workspaceId,
      workspaceId,
    );
    if (confirmados === 0) return false;
    // La fecha ha cambiado: el segundo aviso, si toca, sale con la nueva.
    negocioRun('DELETE FROM recordatorios_impago WHERE workspace_id = ?', workspaceId);
    resolveAlertsByDedupe(claveCorteRetenido(workspaceId));
    resolveAlertsByDedupe(`ws:${workspaceId}:overdue_notice_failed`);
    return true;
  });
}

export const claveCorteRetenido = (workspaceId: string): string => `ws:${workspaceId}:overdue_held`;

/** Olvida los avisos de una cuenta que se ha puesto al corriente: otro impago exige otro aviso. */
export function olvidarAvisos(workspaceId: string): void {
  negocioRun('DELETE FROM avisos_impago WHERE workspace_id = ?', workspaceId);
  negocioRun('DELETE FROM recordatorios_impago WHERE workspace_id = ?', workspaceId);
}

/**
 * El aviso de una factura vencida tras el fin del contrato no lleva fecha de
 * suspensión, porque ya no queda nada que suspender. Si el fin se deshace, tiene
 * que salir otra vez con ella: sin esa fecha el impago no avanza.
 */
export function repetirAvisoConFecha(workspaceId: string): void {
  negocioRun('DELETE FROM avisos_impago WHERE workspace_id = ? AND etapa = 1 AND enviado_en IS NOT NULL AND limite_en IS NULL', workspaceId);
}

/**
 * Al quitar la exención de una cuenta (su reclamación ya está contestada), el
 * corte queda como mínimo a 7 días (condición de Legal, 22-12-2026). Si eso
 * retrasa la fecha comunicada, se olvida el segundo aviso para que salga otro
 * con la fecha nueva.
 */
export function aplazarCorte(workspaceId: string, nowMs: number): void {
  const minimo = nowMs + MARGEN_AVISO_MS;
  const aplazados = negocioRun(
    'UPDATE avisos_impago SET limite_en = ? WHERE workspace_id = ? AND enviado_en IS NOT NULL AND limite_en IS NOT NULL AND limite_en < ?',
    minimo,
    workspaceId,
    minimo,
  );
  if (aplazados > 0) negocioRun('DELETE FROM recordatorios_impago WHERE workspace_id = ?', workspaceId);
}

/**
 * Segundo aviso: 7 días antes de la suspensión, una vez por factura y con la
 * fecha que ya dio el primero. No es condición del corte: si no sale, se
 * reintenta cada 6 horas mientras quede más de un día, y el corte sigue en su
 * fecha.
 */
export function pedirRecordatorio(a: Omit<AvisoImpago, 'etapa' | 'limiteMs' | 'intentoMs' | 'recordatorio'>, nowMs: number): void {
  const factura = a.vencidas[0]?.id;
  if (!factura) return;
  const primero = filaAviso(a.workspaceId, 1, factura);
  if (!primero?.enviado_en || primero.limite_en === null || primero.devuelto_de !== null) return;
  const falta = primero.limite_en - nowMs;
  if (falta > RECORDATORIO_ANTES_MS || falta <= RECORDATORIO_MINIMO_MS) return;
  if (nowMs - primero.enviado_en < RECORDATORIO_SEPARACION_MS) return;
  // Reservado antes de enviar, como el primero: un reinicio no lo repite.
  const reservado = negocioRun(
    `INSERT INTO recordatorios_impago (workspace_id, invoice_id, intento_en) VALUES (?, ?, ?)
     ON CONFLICT (workspace_id, invoice_id) DO UPDATE SET intento_en = excluded.intento_en
       WHERE enviado_en IS NULL AND intento_en <= ?`,
    a.workspaceId,
    factura,
    nowMs,
    nowMs - REINTENTO_MS,
  );
  if (reservado === 0) return;
  void enviarAvisoDeImpago({ ...a, etapa: 1, limiteMs: primero.limite_en, intentoMs: nowMs, recordatorio: true })
    .then((enviado) => {
      if (!enviado) return;
      negocioRun(
        'UPDATE recordatorios_impago SET enviado_en = ? WHERE workspace_id = ? AND invoice_id = ? AND intento_en = ?',
        nowMs,
        a.workspaceId,
        factura,
        nowMs,
      );
      resolveAlertsByDedupe(claveFalloRecordatorio(a.workspaceId));
    })
    .catch(() => undefined);
}

export const claveFalloRecordatorio = (workspaceId: string): string => `ws:${workspaceId}:overdue_reminder_failed`;

/**
 * Envía el aviso de la etapa si aún no ha salido para la factura más antigua, y
 * anota la fecha comunicada. El intento se guarda ANTES de enviar: un ciclo que
 * se solape o un reinicio no lo repiten hasta pasadas unas horas.
 */
export function pedirAviso(a: Omit<AvisoImpago, 'limiteMs' | 'intentoMs'>, pasoSiguienteMs: number | null, nowMs: number): void {
  const factura = a.vencidas[0]?.id;
  if (!factura) return;
  const f = filaAviso(a.workspaceId, a.etapa, factura);
  const devueltoDe = f?.devuelto_de ?? null;
  if (f && ((f.enviado_en && devueltoDe === null) || nowMs - f.intento_en < REINTENTO_MS)) return;
  // A la dirección que lo ha devuelto no se insiste: sale cuando la cuenta tenga otra.
  if (devueltoDe !== null && devueltoDe.toLowerCase() === (getWorkspace(a.workspaceId)?.billing_email ?? '').trim().toLowerCase()) return;
  negocioRun(
    `INSERT INTO avisos_impago (workspace_id, etapa, invoice_id, intento_en) VALUES (?, ?, ?, ?)
     ON CONFLICT (workspace_id, etapa, invoice_id) DO UPDATE SET intento_en = excluded.intento_en`,
    a.workspaceId,
    a.etapa,
    factura,
    nowMs,
  );
  const margenMs = (devueltoDe !== null || f?.buzon_cerrado) && a.etapa === 2 ? MARGEN_FIN_TRAS_DEVOLUCION_MS : MARGEN_AVISO_MS;
  const limiteMs = pasoSiguienteMs === null ? null : Math.max(pasoSiguienteMs, nowMs + margenMs);
  void enviarAvisoDeImpago({ ...a, limiteMs, intentoMs: nowMs })
    .then((enviado) => {
      if (!enviado) return;
      // Si entretanto ha pagado, la fila ya no está y no hay nada que anotar.
      transaction(() => {
        negocioRun(
          'UPDATE avisos_impago SET enviado_en = ?, limite_en = ?, correo_id = ?, buzon_cerrado = 0 WHERE workspace_id = ? AND etapa = ? AND invoice_id = ? AND intento_en = ?',
          nowMs,
          limiteMs,
          ultimoEnvio(a.workspaceId, TIPO_CORREO),
          a.workspaceId,
          a.etapa,
          factura,
          nowMs,
        );
        // El segundo aviso del envío que volvió llevaba otra fecha.
        if (devueltoDe !== null) negocioRun('DELETE FROM recordatorios_impago WHERE workspace_id = ? AND invoice_id = ?', a.workspaceId, factura);
      });
      resolveAlertsByDedupe(`ws:${a.workspaceId}:overdue_notice_failed`);
    })
    .catch(() => undefined);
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
 * Lo que se sigue debiendo al terminar el contrato: las cuotas mensuales y los
 * trabajos entregados. Una anualidad no se reclama, porque el cliente no ha
 * tenido ese año de servicio (`empresa/finanzas/regla-impago.md`). Los abonos se
 * descuentan enteros de aquí: ante la duda, se pide de menos.
 */
export function exigibleAlTerminar(vencidas: InvoiceRow[], saldoCents: number): number {
  let total = 0;
  let exigible = 0;
  for (const f of vencidas) {
    total += f.total_cents;
    const crudas = safeParse<InvoiceLine[]>(f.lines, []);
    const lineas = Array.isArray(crudas) ? crudas : [];
    // Las facturas anteriores a `annualFee` se reconocen por su línea, como en `cuotaanual.ts`.
    const esAnual = (l: InvoiceLine): boolean => !!l.annualFee || (l.kind === 'subscription' && / \(anual\)/.test(l.label));
    const cobros = lineas.filter((l) => l.kind !== 'discount');
    if (cobros.length > 0 && cobros.every(esAnual)) continue;
    const anual = lineas.filter(esAnual).reduce((suma, l) => {
      const iva = f.tax_cents === 0 ? 0 : (l.taxRate ?? f.tax_rate);
      return suma + l.amountCents * (1 + (iva - (l.irpfRate ?? f.irpf_rate ?? 0)) / 100);
    }, 0);
    exigible += Math.max(0, f.total_cents - Math.round(anual));
  }
  return Math.max(0, exigible - Math.max(0, total - saldoCents));
}

/**
 * Texto del aviso de cada etapa. Pura, para probarla sin correo. De tú y solo
 * con lo que de verdad ocurre: se paran la web y el acceso al correo (el correo
 * que llega se sigue recibiendo) y los demás servicios de la cuenta
 * (`billingauto.ts` y `corteimpago.ts`), y en la última etapa termina el
 * contrato. El texto de las etapas 2 y 3 es de Legal (22-12-2026): no se cambia
 * su sentido sin consultarlo. Los datos (facturas, vencimiento, importe) van en
 * el resumen, no en las frases. `pago`: si se dan los datos para pagar.
 */
export function textoAvisoImpago(
  a: AvisoImpago,
  marca: string,
): { subject: string; label: string; preheader: string; heading: string; paragraphs: string[]; details: { label: string; value: string }[]; footnote: string; pago: boolean } {
  const moneda = a.vencidas[0]?.currency ?? 'EUR';
  // Al terminar el contrato solo se pide lo que se sigue debiendo.
  const deudaCents = a.etapa === 3 ? exigibleAlTerminar(a.vencidas, a.saldoCents) : a.saldoCents;
  const numeros = a.vencidas.map((i) => i.number ?? '').filter(Boolean);
  const varias = numeros.length > 1;
  const details = [
    ...(numeros.length > 0
      ? [{ label: varias ? 'Facturas' : 'Factura', value: `${numeros.slice(0, 6).join(', ')}${numeros.length > 6 ? '…' : ''}` }]
      : []),
    { label: 'Vencimiento', value: fecha(a.vencioMs) },
    ...(deudaCents > 0 ? [{ label: 'Importe pendiente', value: importe(deudaCents, moneda) }] : []),
  ];
  const yaPagada = 'Si ya has realizado el pago, no necesitas hacer nada más: el sistema registrará el pago al recibirlo.';
  const pendiente = varias ? 'Las facturas indicadas en el resumen han vencido y siguen pendientes de pago.' : 'La factura indicada en el resumen ha vencido y sigue pendiente de pago.';
  if (a.etapa === 1 && a.recordatorio) {
    const soporte = supportEmail();
    return {
      subject: `Recordatorio: ${varias ? 'facturas pendientes' : 'factura pendiente'} de pago · ${marca}`,
      label: 'Pago',
      preheader: varias ? 'Tus facturas siguen pendientes de pago.' : 'Tu factura sigue pendiente de pago.',
      heading: varias ? 'Tus facturas siguen pendientes de pago' : 'Tu factura sigue pendiente de pago',
      paragraphs: [
        `${varias ? 'Las facturas indicadas en el resumen siguen pendientes' : 'La factura indicada en el resumen sigue pendiente'} de pago. Si no recibimos el pago antes del **${fecha(a.limiteMs ?? a.vencioMs)}**, suspenderemos la web, el acceso al correo y los demás servicios de la cuenta hasta recibirlo. Los buzones seguirán recibiendo correo.`,
        // Legal: la dirección va escrita, porque el correo puede no admitir respuestas.
        `Si no estás de acuerdo con ${varias ? 'alguna de las facturas' : 'la factura'}, ${soporte ? `escríbenos a ${soporte}` : 'escríbenos desde tu Área de clientes'} antes de esa fecha y la revisaremos.`,
      ],
      details: [...details, ...(a.limiteMs !== null ? [{ label: 'Suspensión prevista', value: fecha(a.limiteMs) }] : [])],
      footnote: yaPagada,
      pago: true,
    };
  }
  if (a.etapa === 1) {
    return {
      subject: `${varias ? 'Facturas pendientes' : 'Factura pendiente'} de pago · ${marca}`,
      label: 'Pago',
      preheader: varias ? 'Tienes facturas vencidas pendientes de pago.' : 'Tienes una factura vencida pendiente de pago.',
      heading: varias ? 'Tienes facturas pendientes de pago' : 'Tienes una factura pendiente de pago',
      paragraphs: [
        pendiente,
        ...(a.limiteMs !== null
          ? [
              `Si no recibimos el pago antes del **${fecha(a.limiteMs)}**, suspenderemos la web, el acceso al correo y los demás servicios de la cuenta hasta recibirlo. Los buzones seguirán recibiendo correo.`,
            ]
          : []),
      ],
      details: [...details, ...(a.limiteMs !== null ? [{ label: 'Suspensión prevista', value: fecha(a.limiteMs) }] : [])],
      footnote: yaPagada,
      pago: true,
    };
  }
  if (a.etapa === 2) {
    return {
      subject: `Servicio suspendido por falta de pago · ${marca}`,
      label: 'Pago',
      preheader: 'Se han suspendido los servicios de tu cuenta hasta recibir el pago.',
      heading: 'Servicio suspendido por falta de pago',
      paragraphs: [
        `${pendiente} Hemos suspendido la web, el acceso al correo y los demás servicios de la cuenta. Los buzones siguen recibiendo correo.`,
        'La reactivación es automática al recibir el pago.',
        ...(a.limiteMs !== null
          ? [
              `Si no recibimos el pago antes del **${fecha(a.limiteMs)}**, el contrato terminará. Después tendrás al menos 30 días para solicitar y descargar una copia de tu web, tus correos y tus datos, sin coste.`,
            ]
          : []),
      ],
      details: [...details, ...(a.limiteMs !== null ? [{ label: 'Fin del contrato previsto', value: fecha(a.limiteMs) }] : [])],
      footnote: yaPagada,
      pago: true,
    };
  }
  return {
    subject: `Contrato terminado por falta de pago · ${marca}`,
    label: 'Pago',
    preheader: 'Puedes solicitar una copia de tu web, tus correos y tus datos, sin coste.',
    heading: 'Contrato terminado por falta de pago',
    paragraphs: [
      `El contrato ha terminado porque ${varias ? 'las facturas indicadas siguen pendientes' : 'la factura indicada sigue pendiente'} de pago. La web y el acceso al correo continúan suspendidos.`,
      `Puedes solicitar y descargar una copia de tu web, tus correos y tus datos, sin coste, al menos hasta el **${fecha(a.intentoMs + PLAZO_DATOS_MS)}**, respondiendo a este correo. Después eliminaremos esos datos y te enviaremos un certificado.`,
      'Si quieres seguir con el servicio, responde antes de esa fecha.',
      ...(deudaCents > 0
        ? [`Las cuotas anteriores a la suspensión y los trabajos entregados siguen pendientes de pago: **${importe(deudaCents, moneda)}**.`]
        : []),
    ],
    details,
    // Sin deuda no se pide ningún pago, pero una transferencia puede haberse cruzado con el aviso (Legal).
    footnote: deudaCents > 0 ? yaPagada : 'Si pagaste la renovación antes de recibir este correo, responde a este mensaje y revisaremos tu caso.',
    pago: deudaCents > 0,
  };
}

/**
 * Escribe al cliente el aviso de la etapa. Devuelve si ha salido (si el servidor
 * de correo lo ha admitido; una devolución posterior la anota `correosdevueltos.ts`).
 */
export async function enviarAvisoDeImpago(a: AvisoImpago): Promise<boolean> {
  const ws = getWorkspace(a.workspaceId);
  if (!ws || a.vencidas.length === 0 || a.saldoCents <= 0) return false;
  let destino = ws.billing_email?.trim() ?? '';
  let buzonCerrado = false;
  const fallo = (detalle: string): false => {
    auditSystem('overdue_notice_failed', `${ws.name}: ${detalle.slice(0, 200)}`, { type: 'workspace', id: ws.id });
    fireWorkspaceAlert({
      severity: 'warning',
      workspaceId: ws.id,
      type: 'overdue_notice_failed',
      title: a.recordatorio ? `No se pudo enviar el segundo aviso de impago a ${ws.name}` : `No se pudo avisar del impago a ${ws.name}`,
      message: detalle.slice(0, 300),
      explanation: buzonCerrado
        ? 'Los buzones de la cuenta están cerrados. Indica otra dirección como correo de facturación y el aviso se enviará, o avisa al cliente por otra vía y confírmalo en la ficha de la cuenta.'
        : a.recordatorio
        ? 'El cliente ya tiene el primer aviso, así que la fecha de la suspensión no cambia. Se reintenta cada 6 horas: revisa el correo de facturación de la cuenta y el correo saliente.'
        : 'No se ha podido enviar el aviso al cliente. Mientras no se envíe, la cuenta no avanza a la etapa siguiente de impago. Se reintenta cada 6 horas: revisa el correo de facturación de la cuenta y el correo saliente.',
      dedupeKey: a.recordatorio ? claveFalloRecordatorio(ws.id) : `ws:${ws.id}:overdue_notice_failed`,
      quiet: true,
    });
    return false;
  };
  try {
    if (!mailReady()) return fallo('No hay correo saliente configurado.');
    // La forma de la dirección la valida `sendBrandMail`.
    if (!destino) return fallo('La cuenta no tiene correo de facturación.');
    if (a.etapa >= 2 || corteDeCuenta(ws.id) !== null) {
      const d = await direccionDeAviso(ws);
      if (d.correo === null) {
        buzonCerrado = true;
        negocioRun('UPDATE avisos_impago SET buzon_cerrado = 1 WHERE workspace_id = ? AND etapa = ? AND invoice_id = ? AND enviado_en IS NULL', ws.id, a.etapa, a.vencidas[0].id);
        return fallo('El correo del cliente es uno de los buzones de su cuenta y no podría leer el aviso.');
      }
      if (d.buzonPropio) destino = d.correo;
    }
    const profile = getBillingProfile();
    const marca = brandName();
    const texto = textoAvisoImpago(a, marca);
    const concepto = a.vencidas.map((i) => conceptoTransferencia(i.number ?? '')).filter(Boolean).slice(0, 3).join(' ');
    const iban = texto.pago ? profile.iban : '';
    const base = portalPublicUrl();
    // Un pago que el banco devolvió se pide solo por transferencia, como en su factura.
    const conTarjeta = texto.pago && !!base && stripeDisponible(ws.id) && !a.vencidas.some((i) => cobrosRetiradosDe(i.id).length > 0);
    const res = await sendBrandMail({
      to: destino,
      // `invoice_…`: el cliente lo ve en su actividad como un correo de facturación.
      kind: TIPO_CORREO,
      workspaceId: ws.id,
      replyTo: profile.email || undefined,
      subject: texto.subject,
      label: texto.label,
      preheader: texto.preheader,
      heading: texto.heading,
      paragraphs: [
        saludoCorreo(ws.contact_name || ws.name),
        ...texto.paragraphs,
        ...(iban
          ? [conTarjeta ? 'Puedes pagar con tarjeta desde tu Área de clientes o por transferencia bancaria con los datos del resumen.' : 'Puedes pagar por transferencia bancaria con los datos del resumen.']
          : conTarjeta ? ['Puedes pagar con tarjeta desde tu Área de clientes.'] : []),
      ],
      // Con el titular de la cuenta junto al IBAN: el banco del cliente lo comprueba
      // (decisión del presidente, 21-12-2026).
      details: [
        ...texto.details,
        ...(iban ? [{ label: 'IBAN', value: iban }] : []),
        ...(iban && titularCuenta(profile) ? [{ label: 'Titular de la cuenta', value: titularCuenta(profile) }] : []),
        ...(iban && profile.bic ? [{ label: 'BIC', value: profile.bic }] : []),
        ...(iban && concepto ? [{ label: 'Concepto', value: concepto }] : []),
      ],
      action: base ? { label: conTarjeta ? 'Pagar la factura' : 'Ver las facturas', url: `${base}/clientes/facturas` } : undefined,
      footnote: texto.footnote,
      idempotencyKey: `impago:${ws.id}:${a.recordatorio ? 'recordatorio' : a.etapa}:${a.vencidas[0].id}:${a.intentoMs}`,
    });
    if (!res.ok) return fallo(res.error);
    auditSystem('overdue_notice_sent', `${ws.name} (${a.recordatorio ? 'segundo aviso' : `etapa ${a.etapa}`}) → ${destino}`, { type: 'workspace', id: ws.id });
    return true;
  } catch (err) {
    return fallo(err instanceof Error ? err.message : 'error desconocido');
  }
}

/**
 * Los servicios suspendidos por impago han vuelto. Cierra los avisos anteriores,
 * así que sale con el mismo ajuste. No dice «hemos recibido el pago»: la deuda
 * también puede haberse saldado con una rectificativa. Devuelve si ha salido o
 * si no hay a quién escribir.
 */
export async function avisarReactivacion(workspaceId: string, { conCorreo, clave }: { conCorreo: boolean; clave: string }): Promise<boolean> {
  const ws = getWorkspace(workspaceId);
  const destino = ws?.billing_email?.trim();
  if (!ws || !destino) return true;
  const base = portalPublicUrl();
  const res = await sendBrandMail({
    to: destino,
    kind: 'services_active',
    workspaceId: ws.id,
    replyTo: getBillingProfile().email || undefined,
    subject: `Servicio reactivado · ${brandName()}`,
    label: 'Servicios',
    preheader: 'Los servicios de tu cuenta vuelven a estar activos.',
    heading: 'Servicio reactivado',
    paragraphs: [
      saludoCorreo(ws.contact_name || ws.name),
      `Hemos reactivado la web${conCorreo ? ', el acceso al correo' : ''} y los demás servicios de tu cuenta.`,
      ...(conCorreo ? ['Los mensajes recibidos durante la suspensión están en tus buzones. Si una aplicación de correo te solicita la contraseña, introduce la misma que utilizabas antes.'] : []),
    ],
    action: base ? { label: 'Acceder al Área de clientes', url: `${base}/clientes` } : undefined,
    idempotencyKey: clave,
  });
  if (res.ok) auditSystem('reactivated_notice_sent', `${ws.name} → ${destino}`, { type: 'workspace', id: ws.id });
  return res.ok;
}
