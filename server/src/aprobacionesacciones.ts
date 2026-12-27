/**
 * Lista cerrada de lo que se puede preparar para «Por aprobar» (`aprobaciones.ts`).
 *
 * Cada acción valida sus datos, comprueba que se puede hacer, escribe con lo
 * guardado lo que leerá la persona y dice qué petición se ejecuta. La petición va
 * a la misma ruta que usa el panel, con la sesión de quien aprueba: conserva sus
 * comprobaciones y su registro en la actividad. Añadir una acción pasa por
 * Ciberseguridad.
 */
import { z } from 'zod';
import type { FichaAprobacion, Preparada } from './aprobaciones';
import { AprobacionError } from './aprobaciones';
import { PRECIO_ADICIONAL_CENTS, vistaDeProyecto } from './asistente';
import { avisaAlResolver } from './cierresolicitud';
import { CON_COBRO, cambiosDeSolicitud, tieneCobro } from './gestiontienda';
import { nombreFactura } from './avisoprecios';
import { avisoSinRecibir } from './avisosimpago';
import { fechaCorreo } from './brandmail';
import { MOTIVOS_RETIRADA, cobroVigente } from './cobroretirado';
import { verCorreoPreparado } from './correospreparados';
import { buzonActual, vistaCorreoCuenta } from './cuentacorreo';
import { getDomainMigration, getInvoice, getProduct, getProject, getProjectAiKey, getService, getWorkspace, listProjects, listServices, listWorkspaceUsers, negocioGet, workspaceHasInvoices } from './db';
import { listBackups } from './backups';
import { perdidaDe } from './borradosintoken';
import { fichaEncargo, getEncargo } from './encargosweb';
import { DocumentoLegalId, ID_DOCUMENTOS, cuentasConAceptacion, documentoLegal, urlDocumentoValida } from './legal';
import { findOrphanBackups, findOrphanVolumes } from './purge';
import { fmtEur } from './quotes';
import { ownedSummary, requireLink } from './mailconnect';
import type { MailwayMailbox } from './mailway';
import { ajustesRecomendaciones } from './recomendaciones';
import { getRequest } from './requests';
import { DIAS_REGISTROS, recorteActivo } from './registroscontenedores';
import { topeDominioCents } from './registrador';
import { DIAS_PREAVISO, correoDeCuenta } from './routes/legal';
import { ajustesSchema as recomendacionesSchema } from './routes/recomendaciones';
import { ORPHAN_CONFIRM_WORD } from './routes/system';
import { ErrorSitio, listarSitio, normalizarRuta } from './sitios';
import { listSystemBackups } from './sysbackup';
import type { ProjectRow, ServiceRow, WorkspaceRow } from './types';
import { esWebSubida } from './webestatica';

interface Accion {
  /** Cómo se llama en el aviso: sin nombres de clientes ni direcciones. */
  nombre: string;
  esquema: z.ZodTypeAny;
  preparar: (datos: never) => Preparada | Promise<Preparada>;
}

const accion = <T extends z.ZodTypeAny>(nombre: string, esquema: T, preparar: (datos: z.output<T>) => Preparada | Promise<Preparada>): Accion => ({
  nombre,
  esquema,
  preparar,
});

const no = (status: number, code: string, mensaje: string): AprobacionError => new AprobacionError(status, code, mensaje);
const id = z.string().trim().regex(/^[A-Za-z0-9_-]{1,80}$/, 'El identificador no es válido.');
const eur = (cents: number): string => fmtEur(cents, 'EUR');
const seg = encodeURIComponent;
const fila = (etiqueta: string, valor: string, enlace?: string): FichaAprobacion['datos'][number] => ({ etiqueta, valor, ...(enlace ? { enlace } : {}) });

function cuentaDe(workspaceId: string): WorkspaceRow {
  const ws = getWorkspace(workspaceId);
  if (!ws) throw no(404, 'not_found', 'La cuenta no existe.');
  return ws;
}

/** El proyecto y la cuenta que lo paga. */
function proyectoDe(projectId: string): { project: ProjectRow; ws: WorkspaceRow } {
  const project = getProject(projectId);
  if (!project) throw no(404, 'not_found', 'El proyecto no existe.');
  if (!project.workspace_id) throw no(409, 'no_workspace', 'El proyecto no pertenece a ninguna cuenta.');
  return { project, ws: cuentaDe(project.workspace_id) };
}

function servicioDe(serviceId: string): ServiceRow {
  const s = getService(serviceId);
  if (!s) throw no(404, 'not_found', 'El servicio no existe.');
  return s;
}

/**
 * Un nombre lo cambia o lo repite un token. La ficha lleva también lo que no se puede
 * imitar: el identificador, la fecha de alta y el correo del propietario.
 */
const conSenas = (nombre: string, f: { id: string; created_at: number }, ...mas: string[]): string => [nombre, ...mas, `creado el ${fechaCorreo(f.created_at)}`, f.id].join(' · ');
function senasDeCuenta(ws: WorkspaceRow): string {
  const duenos = listWorkspaceUsers(ws.id).filter((u) => u.role === 'owner').map((u) => u.email);
  return conSenas(ws.name, ws, duenos.length ? `propietario: ${duenos.join(', ')}` : 'sin propietario');
}
const filasDeProyecto = (p: ProjectRow) => [fila('Proyecto', conSenas(p.name, p)), fila('Cuenta', p.workspace_id ? senasDeCuenta(cuentaDe(p.workspace_id)) : 'Ninguna: es de la empresa')];
const filasDeServicio = (s: ServiceRow) => [fila('Servicio', conSenas(s.name, s)), ...filasDeProyecto(getProject(s.project_id)!)];
const cuantos = (sql: string, workspaceId: string): string => String(negocioGet<{ n: number }>(`SELECT COUNT(*) AS n FROM ${sql}`, workspaceId)?.n ?? 0);

const TIPO_SERVICIO: Record<ServiceRow['type'], string> = { git: 'Web o aplicación', image: 'Web o aplicación', database: 'Base de datos' };
const dominios = (s: ServiceRow): string => ((s.config as { domains?: string[] }).domains ?? []).join(', ');
const deQuienEs = (p: ProjectRow): string => (p.workspace_id ? `«${cuentaDe(p.workspace_id).name}» y quien use sus servicios.` : 'La empresa: el proyecto no es de ningún cliente.');

const diaValido = (v: string): boolean => {
  const d = new Date(`${v}T12:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().startsWith(v);
};
const dia = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'La fecha debe tener el formato AAAA-MM-DD.').refine(diaValido, 'La fecha no existe.');
const fechaDe = (d: string): string => fechaCorreo(`${d}T12:00:00Z`);

const MOTIVO_RETIRADA: Record<(typeof MOTIVOS_RETIRADA)[number], string> = {
  reclamacion: 'El cliente ha reclamado el pago a su banco',
  transferencia_devuelta: 'El banco ha devuelto la transferencia',
};

export const ACCIONES: Readonly<Record<string, Accion>> = {
  enviar_correo: accion('enviar un correo', z.object({ id }).strict(), async (d) => {
    const c = await verCorreoPreparado(d.id);
    if (c.estado !== 'borrador') throw no(409, 'already_used', 'Ese correo ya se ha enviado, ha fallado o se ha descartado.');
    return {
      ficha: {
        titulo: `Enviar un correo a ${c.para}`,
        efecto: 'Se envía este correo, tal como se ve debajo.',
        afecta: `Lo recibe ${c.para}.`,
        coste: 'Sin coste.',
        deshacer: 'No. Un correo enviado no se puede recuperar.',
        datos: [
          fila('De', c.de),
          fila('Para', c.para),
          fila('Asunto', c.asunto),
          ...(c.adjunto ? [fila('Adjunto', c.adjunto.nombre, `/api/mail/preparados/${seg(d.id)}/pdf`)] : []),
        ],
        previa: c.html,
      },
      peticion: { method: 'POST', url: `/api/mail/preparados/${seg(d.id)}/enviar`, body: { huella: c.huella } },
      fallo: (r) => {
        const { estado, error } = r as { estado?: string; error?: string | null };
        return estado === 'enviado' ? null : `El correo no se ha enviado${error ? `: ${error}` : '.'}`;
      },
    };
  }),

  publicar_web: accion('publicar una web a medida', z.object({ id }).strict(), (d) => {
    const e = getEncargo(d.id);
    const f = fichaEncargo(e, true);
    if ((e.etapa !== 'cliente' && e.etapa !== 'publicacion') || !e.commit_sha) throw no(409, 'paso_no_valido', 'La web todavía no está lista para publicarse.');
    if (e.bloqueo) throw no(409, 'bloqueado', 'El encargo está bloqueado. Resuélvelo antes de pedir su publicación.');
    if (f.aprobacion) throw no(409, 'ya_aprobada', 'Esta versión ya está aprobada.');
    const cliente = f.presupuesto?.cliente ?? 'el cliente';
    return {
      ficha: {
        titulo: `Publicar la web «${e.titulo}»`,
        efecto: f.conformidad
          ? 'El equipo podrá publicar esta versión de la web en la dirección del cliente.'
          : 'El equipo podrá publicar esta versión cuando el cliente dé también su conformidad.',
        afecta: `${cliente[0].toUpperCase()}${cliente.slice(1)} y quien visite su web.`,
        coste: 'Sin coste para la empresa. Al entregarla se prepara la factura del resto y empiezan las cuotas del cliente.',
        deshacer: 'Sí. Se puede volver a la versión anterior. La factura se anula aparte.',
        datos: [
          fila('Cliente', cliente),
          ...(e.url_prueba ? [fila('Web de prueba', e.url_prueba, e.url_prueba)] : []),
          fila('Conformidad del cliente', f.conformidad && e.conformidad_at ? `Sí, el ${fechaCorreo(e.conformidad_at)}` : 'Todavía no la ha dado'),
          fila('Revisiones pendientes', f.controlesPendientes.length ? f.controlesPendientes.join(', ') : 'Ninguna'),
          fila('Versión', e.commit_sha.slice(0, 7)),
        ],
      },
      peticion: { method: 'POST', url: `/api/encargos-web/${seg(d.id)}/aprobacion`, body: { commit: e.commit_sha } },
    };
  }),

  documento_legal: accion(
    'cambiar un documento legal',
    z
      .object({
        documento: z.enum(ID_DOCUMENTOS),
        version: z.string().trim().regex(/^[A-Za-z0-9][A-Za-z0-9.-]{0,39}$/, 'La versión solo admite letras, números, puntos y guiones (hasta 40).'),
        url: z.string().trim().max(500).refine(urlDocumentoValida, 'La dirección del documento debe empezar por https://.'),
      })
      .strict(),
    (d) => {
      const antes = documentoLegal(d.documento as DocumentoLegalId);
      if (antes.version === d.version && antes.url === d.url) throw no(409, 'no_changes', 'El documento ya tiene esa versión y esa dirección.');
      return {
        ficha: {
          titulo: `Cambiar la versión de «${antes.titulo}»`,
          efecto: 'Desde ese momento, los clientes aceptan esta versión al contratar.',
          afecta: 'Los clientes que contraten a partir de ahora. A los actuales no se les avisa con este cambio.',
          coste: 'Sin coste.',
          deshacer: 'Sí. Se puede volver a poner la versión anterior, pero quienes ya la hayan aceptado conservan la nueva.',
          datos: [
            fila('Versión actual', antes.version || 'Ninguna', antes.url || undefined),
            fila('Versión nueva', d.version, d.url),
            fila('Dirección nueva', d.url),
          ],
        },
        peticion: { method: 'PUT', url: `/api/legal/documentos/${d.documento}`, body: { version: d.version, url: d.url } },
      };
    },
  ),

  avisar_cambio_legal: accion(
    'avisar a los clientes de un cambio legal',
    z.object({ documento: z.enum(ID_DOCUMENTOS), cambios: z.string().trim().min(10, 'Describe el cambio en al menos 10 caracteres.').max(2000), desde: dia }).strict(),
    (d) => {
      const doc = documentoLegal(d.documento as DocumentoLegalId);
      if (!doc.version || !doc.url) throw no(409, 'legal_not_configured', 'Guarda antes la versión y la dirección del documento.');
      if (doc.avisada?.version === doc.version) throw no(409, 'already_notified', `Ya se avisó de la versión ${doc.version}.`);
      const cuentas = cuentasConAceptacion(doc.id).map((ws) => ({ nombre: getWorkspace(ws)?.name ?? ws, correo: correoDeCuenta(ws) }));
      const destinos = cuentas.filter((c) => c.correo);
      const sinCorreo = cuentas.filter((c) => !c.correo);
      if (destinos.length === 0) throw no(409, 'no_recipients', 'No hay ningún cliente al que avisar.');
      return {
        ficha: {
          titulo: `Avisar por correo del cambio en «${doc.titulo}»`,
          efecto: `Se envía un correo a cada cliente que aceptó una versión de este documento. Son ${destinos.length}.`,
          afecta: 'Los clientes de la lista.',
          coste: 'Sin coste.',
          deshacer: 'No. Un correo enviado no se puede recuperar, y de cada versión se avisa una sola vez.',
          datos: [
            fila('Documento', `${doc.titulo}, versión ${doc.version}`, doc.url),
            fila('Cambios', d.cambios),
            fila('Se aplica desde', `${fechaDe(d.desde)} (como mínimo, ${DIAS_PREAVISO} días después del aviso)`),
            fila('Destinatarios', destinos.map((c) => `${c.nombre} (${c.correo})`).join('; ')),
            ...(sinCorreo.length ? [fila('Sin dirección de correo', sinCorreo.map((c) => c.nombre).join('; '))] : []),
          ],
        },
        peticion: { method: 'POST', url: `/api/legal/documentos/${d.documento}/avisar`, body: { cambios: d.cambios, desde: d.desde } },
        fallo: (r) => {
          const { fallidos = [] } = r as { fallidos?: { nombre: string }[] };
          return fallidos.length ? `No lo han recibido: ${fallidos.map((c) => c.nombre).join(', ')}. A los demás se les ha enviado.` : null;
        },
      };
    },
  ),

  ia_proyecto: accion(
    'activar o cambiar la IA de un proyecto',
    z.object({ projectId: id, presupuestoCents: z.number().int().min(100, 'El presupuesto mínimo es 1 €.').max(100_000), incluida: z.boolean() }).strict(),
    (d) => {
      const { project, ws } = proyectoDe(d.projectId);
      const clave = getProjectAiKey(project.id);
      const tope = eur(d.presupuestoCents);
      return {
        ficha: {
          titulo: `${clave ? 'Cambiar' : 'Activar'} la IA de «${project.name}»`,
          efecto: clave ? 'Cambia quién paga la IA de este proyecto y su máximo al mes.' : 'Los servicios de este proyecto podrán usar IA desde el siguiente despliegue.',
          afecta: `La cuenta «${ws.name}».`,
          coste: d.incluida ? `Lo paga la empresa: hasta ${tope} al mes.` : `Lo paga el cliente según su uso: hasta ${tope} al mes.`,
          deshacer: 'Sí. Se puede desactivar, pero lo ya consumido se paga.',
          datos: [
            ...filasDeProyecto(project),
            fila('Pago a cargo de', d.incluida ? 'La empresa: va incluida en su servicio' : 'El cliente, en su factura'),
            fila('Máximo al mes', tope),
            ...(clave
              ? [fila('Situación actual', `${clave.incluida ? 'Lo paga la empresa' : 'Lo paga el cliente'}, ${clave.budget_cents_month === null ? 'sin máximo' : `hasta ${eur(clave.budget_cents_month)} al mes`}`)]
              : []),
          ],
        },
        peticion: {
          method: clave ? 'PATCH' : 'POST',
          url: `/api/projects/${seg(project.id)}/ai`,
          body: { budgetCentsMonth: d.presupuestoCents, included: d.incluida },
        },
      };
    },
  ),

  asistente_activar: accion('activar el asistente con IA de una web', z.object({ projectId: id }).strict(), (d) => {
    const { project, ws } = proyectoDe(d.projectId);
    if (vistaDeProyecto(project)?.activo) throw no(409, 'no_changes', 'El asistente ya está activo.');
    if (!getProjectAiKey(project.id)?.incluida) throw no(409, 'ai_not_included', 'Activa antes la IA del proyecto, incluida en el servicio.');
    return {
      ficha: {
        titulo: `Activar el asistente con IA de «${project.name}»`,
        efecto: 'El asistente de esta web comienza a responder y a contabilizar las conversaciones.',
        afecta: `La cuenta «${ws.name}» y quien visite su web.`,
        coste: `Las conversaciones que pasen de las incluidas se cobran al cliente a ${eur(PRECIO_ADICIONAL_CENTS)} cada una, hasta el máximo que tenga elegido.`,
        deshacer: 'Sí. Se puede desactivar, pero las conversaciones ya contadas se cobran.',
        datos: filasDeProyecto(project),
      },
      peticion: { method: 'POST', url: `/api/projects/${seg(project.id)}/asistente`, body: {} },
    };
  }),

  asistente_tope: accion(
    'cambiar el máximo de conversaciones de un asistente',
    z.object({ projectId: id, conversaciones: z.number().int().positive().max(1_000_000) }).strict(),
    (d) => {
      const { project, ws } = proyectoDe(d.projectId);
      const a = vistaDeProyecto(project);
      if (!a?.activo) throw no(409, 'assistant_not_found', 'El asistente no está activo.');
      const tope = a.topes.find((t) => t.conversaciones === d.conversaciones);
      if (!tope) throw no(400, 'invalid_limit', `Elige uno de los máximos disponibles: ${a.topes.map((t) => t.conversaciones).join(', ')}.`);
      if (a.tope === d.conversaciones) throw no(409, 'no_changes', 'El asistente ya tiene ese máximo.');
      return {
        ficha: {
          titulo: `Cambiar el máximo de conversaciones de «${project.name}»`,
          efecto: `El asistente podrá tener ${d.conversaciones} conversaciones al mes. Ahora son ${a.tope}.`,
          afecta: `La cuenta «${ws.name}».`,
          coste: tope.maxCents ? `El cliente puede pagar hasta ${eur(tope.maxCents)} más al mes, sin IVA.` : 'Sin coste: están incluidas en su servicio.',
          deshacer: 'Sí. Se puede volver al máximo anterior.',
          datos: [...filasDeProyecto(project), fila('Máximo actual', String(a.tope)), fila('Máximo nuevo', String(d.conversaciones))],
        },
        peticion: { method: 'PUT', url: `/api/projects/${seg(project.id)}/asistente/tope`, body: { conversaciones: d.conversaciones } },
      };
    },
  ),

  tope_dominios: accion('subir el máximo por dominio', z.object({ topeCents: z.number().int().min(100, 'El tope mínimo es 1 €.').max(5_000, 'El tope máximo es 50 €.') }).strict(), (d) => {
    const antes = topeDominioCents();
    if (antes === d.topeCents) throw no(409, 'no_changes', 'El máximo por dominio ya es ese.');
    return {
      ficha: {
        titulo: `Fijar en ${eur(d.topeCents)} el máximo que se paga por un dominio`,
        efecto: 'Skyway podrá comprar y renovar automáticamente los dominios que no pasen de ese precio.',
        afecta: 'Las compras de dominios de los clientes.',
        coste: `Hasta ${eur(d.topeCents)} por dominio, que paga la empresa al registrador.`,
        deshacer: 'Sí, pero un dominio ya comprado no se devuelve.',
        datos: [fila('Máximo actual', eur(antes)), fila('Máximo nuevo', eur(d.topeCents))],
      },
      peticion: { method: 'PUT', url: '/api/registrador/limites', body: { topeCents: d.topeCents } },
    };
  }),

  cliente_avisado: accion('confirmar que un cliente está avisado de un impago', z.object({ workspaceId: id }).strict(), (d) => {
    const ws = cuentaDe(d.workspaceId);
    const motivo = [1, 2, 3].map((etapa) => avisoSinRecibir(ws.id, etapa)).find(Boolean);
    if (!motivo) throw no(409, 'nothing_to_confirm', 'No hay ningún aviso de impago pendiente de confirmar.');
    return {
      ficha: {
        titulo: `Confirmar que «${ws.name}» sabe que tiene un impago`,
        efecto: 'Desde hoy cuenta el plazo para suspender su servicio: 7 días como mínimo.',
        afecta: `«${ws.name}». Si no paga, su web y su correo se suspenderán.`,
        coste: 'Sin coste.',
        deshacer: 'No. Si paga, el servicio sigue o se recupera.',
        datos: [
          fila('Motivo', motivo === 'devuelto' ? 'El correo con el aviso ha vuelto sin entregarse' : 'Su buzón está cerrado y no puede recibir el aviso'),
          fila('Antes de aprobar', 'Comprueba que se le ha avisado de otra forma'),
        ],
      },
      peticion: { method: 'POST', url: `/api/workspaces/${seg(ws.id)}/overdue-notice/confirm`, body: {} },
    };
  }),

  cobro_devuelto: accion(
    'anotar un cobro devuelto por el banco',
    z.object({ invoiceId: id, motivo: z.enum(MOTIVOS_RETIRADA), dia }).strict(),
    (d) => {
      const inv = getInvoice(d.invoiceId);
      if (!inv) throw no(404, 'not_found', 'La factura no existe.');
      const cents = cobroVigente(inv);
      if (cents <= 0) throw no(409, 'invoice_not_paid', 'La factura no está cobrada: no hay ningún cobro que retirar.');
      const importe = fmtEur(cents, inv.currency);
      const cliente = getWorkspace(inv.workspace_id)?.name ?? 'el cliente';
      return {
        ficha: {
          titulo: `Anotar que el banco ha devuelto el cobro de ${nombreFactura(inv)}`,
          efecto: 'La factura vuelve a estar pendiente de pago, con un plazo de 7 días.',
          afecta: `«${cliente}», que vuelve a tener pendiente ese importe.`,
          coste: `La empresa deja de percibir ${importe}.`,
          deshacer: 'No directamente. Si el cliente vuelve a pagar, se registra un cobro nuevo.',
          datos: [fila('Factura', nombreFactura(inv)), fila('Cliente', cliente), fila('Importe', importe), fila('Motivo', MOTIVO_RETIRADA[d.motivo]), fila('Fecha', fechaDe(d.dia))],
        },
        peticion: { method: 'POST', url: `/api/invoices/${seg(inv.id)}/withdrawn-payment`, body: { reason: d.motivo, amountCents: cents, withdrawnOn: d.dia } },
      };
    },
  ),

  recomendaciones: accion('cambiar el programa de recomendaciones', recomendacionesSchema, (d) => {
    const antes = ajustesRecomendaciones();
    const ahora = { ...antes, ...d };
    const nombres = (ids: string[]): string => ids.map((p) => getProduct(p)?.name ?? p).join(', ') || 'Ninguno';
    const importesPorProducto = (a: typeof antes): string =>
      a.productosWeb.map((p) => `${getProduct(p)?.name ?? p}: ${eur(a.premios[p] ?? a.descuentoCents)}`).join('; ') || 'Nada';
    const lista = (a: typeof antes): [string, string][] => [
      ['Programa', a.activo ? 'Activo' : 'Desactivado'],
      ['Gana quien invita', importesPorProducto(a)],
      ['Descuento del invitado', a.invitadoCents > 0 ? `${eur(a.invitadoCents)}, sin IVA` : 'Ninguno'],
      ['Productos que cuentan', nombres(a.productosWeb)],
      ['Versión de las condiciones', a.condiciones || 'Ninguna'],
    ];
    const previos = lista(antes);
    const cambios = lista(ahora).flatMap(([etiqueta, valor], i) => (valor === previos[i][1] ? [] : [fila(etiqueta, `${previos[i][1]} → ${valor}`)]));
    if (!cambios.length) throw no(409, 'no_changes', 'El programa ya está así.');
    return {
      ficha: {
        titulo: 'Cambiar el programa de invitaciones',
        efecto: ahora.activo ? 'Quien invite tendrá saldo de descuento, y el negocio invitado, uno en su primer pago.' : 'El programa queda desactivado y no admite códigos nuevos.',
        afecta: 'Los clientes actuales y los negocios que inviten.',
        coste: ahora.activo ? `Hasta ${eur(Math.max(ahora.descuentoCents, ...Object.values(ahora.premios)) + ahora.invitadoCents)} menos de ingreso, sin IVA, por cada invitación que contrate.` : 'Sin coste.',
        deshacer: 'Sí, pero lo ya ganado se respeta.',
        datos: cambios,
      },
      peticion: { method: 'PUT', url: '/api/recomendaciones/ajustes', body: d },
    };
  }),

  recortar_registros: accion('activar el recorte de registros antiguos', z.object({}).strict(), () => {
    if (recorteActivo()) throw no(409, 'no_changes', 'El recorte ya está activo.');
    return {
      ficha: {
        titulo: `Eliminar los registros de más de ${DIAS_REGISTROS} días`,
        efecto: `Cada día se eliminan las líneas de registro de los servicios con más de ${DIAS_REGISTROS} días.`,
        afecta: 'Los registros técnicos de todos los servicios. Las webs y el correo siguen igual.',
        coste: 'Sin coste.',
        deshacer: 'Se puede desactivar, pero lo eliminado no se recupera.',
        datos: [fila('Se conservan', `Los últimos ${DIAS_REGISTROS} días`)],
      },
      peticion: { method: 'PUT', url: '/api/system/registros', body: { activo: true } },
    };
  }),

  contrasena_buzon: accion('cambiar la contraseña de un buzón', z.object({ workspaceId: id, mailboxId: id }).strict(), async (d) => {
    const ws = cuentaDe(d.workspaceId);
    const correo = await vistaCorreoCuenta(ws.id, { canManage: true });
    const buzon = correo.enabled ? correo.mailboxes.find((m) => m.id === d.mailboxId) : undefined;
    if (!buzon) throw no(404, 'not_found', 'El buzón no existe en esa cuenta.');
    return {
      ficha: {
        titulo: `Cambiar la contraseña de ${buzon.email}`,
        efecto: 'La contraseña actual deja de funcionar. La nueva se muestra aquí una sola vez.',
        afecta: `Quien usa ${buzon.email}: deberá configurar la nueva en sus dispositivos.`,
        coste: 'Sin coste.',
        deshacer: 'No. La contraseña anterior no se puede recuperar.',
        datos: [fila('Buzón', buzon.email), fila('Cuenta', senasDeCuenta(ws))],
      },
      peticion: { method: 'POST', url: `/api/workspaces/${seg(ws.id)}/mail/mailboxes/${seg(buzon.id)}/password`, body: {} },
      mostrar: (r) => {
        const valor = (r as { password?: unknown } | null)?.password;
        return typeof valor === 'string' ? { etiqueta: `Contraseña nueva de ${buzon.email}`, valor } : null;
      },
    };
  }),

  borrar_restos: accion(
    'eliminar datos de proyectos eliminados',
    z.object({ volumenes: z.array(z.string().trim().min(1).max(255)).max(100).default([]), copias: z.array(id).max(100).default([]) }).strict(),
    async (d) => {
      if (!d.volumenes.length && !d.copias.length) throw no(400, 'validation', 'Indica qué volúmenes o copias hay que eliminar.');
      const volumenes = d.volumenes.length ? new Set((await findOrphanVolumes()).map((v) => v.name)) : new Set<string>();
      const copias = new Map(d.copias.length ? findOrphanBackups().map((b) => [b.serviceId, b]) : []);
      const ajeno = d.volumenes.find((v) => !volumenes.has(v)) ?? d.copias.find((c) => !copias.has(c));
      if (ajeno) throw no(409, 'not_orphan', `«${ajeno}» no existe o pertenece a un proyecto en uso.`);
      return {
        ficha: {
          titulo: 'Eliminar datos de proyectos que ya no existen',
          efecto: 'Se eliminan del servidor los datos y las copias de la lista.',
          afecta: 'Ningún proyecto en uso: Skyway lo comprueba otra vez antes de eliminar.',
          coste: 'Sin coste.',
          deshacer: 'No. Lo eliminado no se puede recuperar desde aquí.',
          datos: [
            ...d.volumenes.map((v) => fila('Datos', v)),
            ...d.copias.map((c) => fila('Copias', `${copias.get(c)!.latestFile ?? c} (${copias.get(c)!.files} ficheros)`)),
          ],
        },
        peticion: { method: 'POST', url: '/api/system/orphans/purge', body: { confirm: ORPHAN_CONFIRM_WORD, volumes: d.volumenes, backups: d.copias } },
      };
    },
  ),

  borrar_servicio: accion('eliminar un servicio', z.object({ serviceId: id }).strict(), (d) => {
    const s = servicioDe(d.serviceId);
    const project = getProject(s.project_id)!;
    return {
      ficha: {
        titulo: `Eliminar el servicio «${s.name}» del proyecto «${project.name}»`,
        efecto: 'Deja de funcionar y se eliminan sus datos y sus copias de seguridad en el servidor.',
        afecta: deQuienEs(project),
        coste: 'Sin coste.',
        deshacer: 'No desde aquí. Lo eliminado no se puede recuperar.',
        datos: [...filasDeServicio(s), fila('Tipo', TIPO_SERVICIO[s.type]), fila('Direcciones', dominios(s) || 'Ninguna'), fila('Copias que se eliminan', String(listBackups(s.id).length))],
      },
      peticion: { method: 'DELETE', url: `/api/services/${seg(s.id)}?confirm=${seg(s.name)}`, body: {} },
    };
  }),

  borrar_proyecto: accion('eliminar un proyecto', z.object({ projectId: id }).strict(), (d) => {
    const project = getProject(d.projectId);
    if (!project) throw no(404, 'not_found', 'El proyecto no existe.');
    const servicios = listServices(project.id);
    return {
      ficha: {
        titulo: `Eliminar el proyecto «${project.name}» entero`,
        efecto: 'Dejan de funcionar todos sus servicios y se eliminan sus datos y sus copias de seguridad en el servidor.',
        afecta: deQuienEs(project),
        coste: 'Sin coste.',
        deshacer: 'No desde aquí. Lo eliminado no se puede recuperar.',
        datos: [
          ...filasDeProyecto(project),
          ...(servicios.length
            ? servicios.map((s) => fila(TIPO_SERVICIO[s.type], [s.name, dominios(s)].filter(Boolean).join(' · ')))
            : [fila('Servicios', 'Ninguno')]),
        ],
      },
      peticion: { method: 'DELETE', url: `/api/projects/${seg(project.id)}?confirm=${seg(project.name)}`, body: {} },
    };
  }),

  borrar_copia: accion('eliminar una copia de seguridad', z.object({ serviceId: id, fichero: z.string().min(1).max(255) }).strict(), (d) => {
    const s = servicioDe(d.serviceId);
    const copias = listBackups(s.id);
    const copia = copias.find((c) => c.file === d.fichero);
    if (!copia) throw no(404, 'not_found', 'La copia no existe.');
    const project = getProject(s.project_id)!;
    return {
      ficha: {
        titulo: `Eliminar una copia de «${s.name}», del ${fechaCorreo(copia.createdAt)}`,
        efecto: 'Se elimina esa copia de seguridad del servidor. Los datos actuales no cambian.',
        afecta: deQuienEs(project),
        coste: 'Sin coste.',
        deshacer: 'No. La copia eliminada no se puede recuperar.',
        datos: [...filasDeServicio(s), fila('Copia', copia.file), fila('Copias que quedan', String(copias.length - 1))],
      },
      peticion: { method: 'DELETE', url: `/api/services/${seg(s.id)}/backups/${seg(copia.file)}`, body: {} },
    };
  }),

  restaurar_copia: accion('restaurar una copia de seguridad', z.object({ serviceId: id, fichero: z.string().min(1).max(255) }).strict(), (d) => {
    const s = servicioDe(d.serviceId);
    const copia = s.type === 'database' ? listBackups(s.id).find((c) => c.file === d.fichero) : undefined;
    if (!copia) throw no(404, 'not_found', 'La copia no existe.');
    const project = getProject(s.project_id)!;
    return {
      ficha: {
        titulo: `Restaurar en «${s.name}» los datos del ${fechaCorreo(copia.createdAt)}`,
        efecto: 'Los datos de la copia sustituyen a los actuales. Lo guardado después de esa fecha se puede perder.',
        afecta: deQuienEs(project),
        coste: 'Sin coste.',
        deshacer: 'Solo si hay otra copia más reciente que restaurar.',
        datos: [...filasDeServicio(s), fila('Copia', copia.file), fila('Copia más reciente', fechaCorreo(listBackups(s.id)[0].createdAt))],
      },
      peticion: { method: 'POST', url: `/api/services/${seg(s.id)}/backups/${seg(copia.file)}/restore`, body: { confirm: true } },
    };
  }),

  borrar_cuenta: accion('eliminar la cuenta de un cliente', z.object({ workspaceId: id }).strict(), (d) => {
    const ws = cuentaDe(d.workspaceId);
    if (workspaceHasInvoices(ws.id, true)) throw no(409, 'has_invoices', 'La cuenta tiene facturas emitidas y no puede eliminarse. Hay que suspenderla.');
    const usuarios = listWorkspaceUsers(ws.id);
    const proyectos = listProjects().filter((p) => p.workspace_id === ws.id);
    return {
      ficha: {
        titulo: `Eliminar la cuenta «${ws.name}»`,
        efecto: 'Se eliminan la cuenta, sus usuarios, sus cuotas, sus cobros pendientes y sus claves de IA. Sus proyectos siguen funcionando, sin cuenta y sin IA.',
        afecta: `«${ws.name}»: sus usuarios ya no podrán acceder.`,
        coste: 'Lo pendiente de cobrar a este cliente deja de cobrarse.',
        deshacer: 'No. Hay que crear la cuenta de nuevo.',
        datos: [
          fila('Cuenta', senasDeCuenta(ws)),
          fila('Cuotas en vigor que se eliminan', cuantos("workspace_subscriptions WHERE status <> 'cancelled' AND workspace_id = ?", ws.id)),
          fila('Cobros pendientes que se eliminan', cuantos("pending_charges WHERE status = 'pending' AND workspace_id = ?", ws.id)),
          fila('Claves de IA que se eliminan', cuantos("workspace_api_keys WHERE status <> 'revoked' AND workspace_id = ?", ws.id)),
          fila('Usuarios', usuarios.map((u) => u.email).join('\n') || 'Ninguno'),
          fila('Proyectos', proyectos.map((p) => p.name).join('\n') || 'Ninguno'),
        ],
      },
      peticion: { method: 'DELETE', url: `/api/workspaces/${seg(ws.id)}`, body: {} },
    };
  }),

  cuenta_de_proyecto: accion('cambiar un proyecto de cuenta', z.object({ projectId: id, workspaceId: id.nullable() }).strict(), (d) => {
    const project = getProject(d.projectId);
    if (!project) throw no(404, 'not_found', 'El proyecto no existe.');
    if (d.workspaceId === project.workspace_id) throw no(409, 'no_changes', 'El proyecto ya está en esa cuenta.');
    const antes = project.workspace_id ? cuentaDe(project.workspace_id).name : 'Sin cuenta';
    const ahora = d.workspaceId ? cuentaDe(d.workspaceId).name : 'Sin cuenta';
    return {
      ficha: {
        titulo: `Trasladar el proyecto «${project.name}» a otra cuenta`,
        efecto:
          'La cuenta nueva pasa a verlo y a gestionarlo, y la anterior deja de tener acceso. Se desactiva la IA del proyecto y se quitan sus conexiones privadas con otros proyectos. Si la cuenta nueva tiene un tope de recursos, sus servicios reciben un límite de procesador y de memoria.',
        afecta: `Quien use la cuenta «${antes}» y la cuenta «${ahora}». Su web sigue funcionando.`,
        coste: 'Sin coste. El consumo del proyecto pasa a contar en la cuenta nueva.',
        deshacer: 'Sí, pero hay que volver a dar los accesos, activar la IA, conectar los proyectos y revisar los límites.',
        datos: [
          fila('Proyecto', conSenas(project.name, project)),
          fila('Cuenta actual', project.workspace_id ? senasDeCuenta(cuentaDe(project.workspace_id)) : 'Sin cuenta'),
          fila('Cuenta nueva', d.workspaceId ? senasDeCuenta(cuentaDe(d.workspaceId)) : 'Sin cuenta'),
        ],
      },
      peticion: { method: 'PATCH', url: `/api/projects/${seg(project.id)}`, body: { workspaceId: d.workspaceId } },
    };
  }),

  borrar_buzon: accion(
    'eliminar un buzón de correo',
    z.union([z.object({ workspaceId: id, mailboxId: id }).strict(), z.object({ projectId: id, mailboxId: id }).strict()]),
    async (d) => {
      let buzon: MailwayMailbox | undefined;
      let deQuien: FichaAprobacion['datos'];
      let peticion: Preparada['peticion'];
      if ('workspaceId' in d) {
        const ws = cuentaDe(d.workspaceId);
        buzon = await buzonActual(ws.id, d.mailboxId);
        deQuien = [fila('Cuenta', senasDeCuenta(ws))];
        peticion = { method: 'DELETE', url: `/api/workspaces/${seg(ws.id)}/mail/mailboxes/${seg(buzon.id)}`, body: { confirm: buzon.email } };
      } else {
        const project = getProject(d.projectId);
        if (!project) throw no(404, 'not_found', 'El proyecto no existe.');
        const link = requireLink(project);
        const resumen = await ownedSummary(project, link).catch((err: Error) => {
          throw no(502, 'mail_unavailable', `No se ha podido leer el correo del proyecto: ${err.message}`);
        });
        buzon = resumen.mailboxes.find((m) => m.id === d.mailboxId);
        if (!buzon) throw no(404, 'not_found', 'El buzón no existe en ese proyecto.');
        deQuien = filasDeProyecto(project);
        peticion = { method: 'DELETE', url: `/api/projects/${seg(project.id)}/mail/mailboxes/${seg(buzon.id)}`, body: {} };
      }
      return {
        ficha: {
          titulo: `Eliminar el buzón ${buzon.email} con todo su correo`,
          efecto: 'Se eliminan el buzón y todos sus mensajes. El correo enviado a esa dirección deja de llegar.',
          afecta: `Quien usa ${buzon.email}.`,
          coste: 'Sin coste.',
          deshacer: 'No. El correo eliminado no se puede recuperar desde aquí.',
          datos: [fila('Buzón', [buzon.email, ...(buzon.createdAt ? [`creado el ${fechaCorreo(buzon.createdAt)}`] : []), buzon.id].join(' · ')), ...deQuien],
        },
        peticion,
      };
    },
  ),

  quitar_de_servicio: accion(
    'quitar direcciones, datos o copias de un servicio',
    z
      .object({ serviceId: id, dominios: z.array(z.string().trim().min(1).max(255)).max(100).default([]), carpetas: z.array(z.string().trim().min(1).max(500)).max(50).default([]), copias: z.number().int().min(1).max(60).optional() })
      .strict(),
    (d) => {
      const s = servicioDe(d.serviceId);
      const cfg = s.config as { domains?: string[]; volumes?: { containerPath: string }[] };
      const config = {
        ...(d.dominios.length ? { domains: (cfg.domains ?? []).filter((x) => !d.dominios.includes(x)) } : {}),
        ...(d.carpetas.length ? { volumes: (cfg.volumes ?? []).filter((v) => !d.carpetas.includes(v.containerPath)).map((v) => ({ containerPath: v.containerPath })) } : {}),
        ...(d.copias ? { backupRetention: d.copias } : {}),
      };
      const p = perdidaDe(s, config);
      if (p.dominios.length !== new Set(d.dominios).size || p.volumenes.length !== new Set(d.carpetas).size || (d.copias && !p.copias)) {
        throw no(409, 'no_changes', 'El servicio no tiene alguna de esas direcciones o carpetas, o ya guarda ese número de copias o menos.');
      }
      if (!p.dominios.length && !p.volumenes.length && !p.copias) throw no(400, 'validation', 'Indica qué hay que quitar.');
      const sobran = p.copias ? Math.max(0, listBackups(s.id).length - p.copias.ahora) : 0;
      return {
        ficha: {
          titulo: `Quitar elementos del servicio «${s.name}»`,
          efecto: [
            p.dominios.length ? 'El servicio deja de responder en las direcciones de la lista.' : '',
            p.volumenes.length ? 'Deja de guardar y de ver los datos de las carpetas de la lista desde el siguiente despliegue.' : '',
            p.copias ? 'Las copias de seguridad más antiguas que sobren se eliminan con la siguiente copia.' : '',
          ].filter(Boolean).join(' '),
          afecta: deQuienEs(getProject(s.project_id)!),
          coste: 'Sin coste.',
          deshacer: p.volumenes.length || p.copias ? 'No del todo. Las copias eliminadas no se recuperan y los datos de una carpeta pueden no volver al añadirla.' : 'Sí. Se pueden volver a añadir.',
          datos: [
            ...filasDeServicio(s),
            ...p.dominios.map((x) => fila('Dirección que se quita', x)),
            ...p.volumenes.map((x) => fila('Carpeta de datos que se quita', x)),
            ...(p.copias ? [fila('Copias que se guardan', `Ahora ${p.copias.antes}, después ${p.copias.ahora}`), fila('Copias que sobran hoy', String(sobran))] : []),
          ],
        },
        peticion: { method: 'PATCH', url: `/api/services/${seg(s.id)}`, body: { config } },
      };
    },
  ),

  borrar_archivos: accion('eliminar archivos de una web', z.object({ serviceId: id, rutas: z.array(z.string().min(1).max(2000)).min(1).max(100) }).strict(), async (d) => {
    const s = servicioDe(d.serviceId);
    if (!esWebSubida(s)) throw no(409, 'not_a_site', 'Ese servicio no es una web subida a Skyway.');
    const sitio = await listarSitio(s.id);
    let rutas: string[];
    try {
      rutas = [...new Set(d.rutas.map(normalizarRuta))];
    } catch (err) {
      if (err instanceof ErrorSitio) throw no(400, 'validation', err.message);
      throw err;
    }
    const dentro = (r: string) => sitio.files.filter((f) => f.path === r || f.path.startsWith(`${r}/`)).length;
    const falta = rutas.find((r) => !dentro(r) && !sitio.dirs.includes(r));
    if (falta !== undefined) throw no(404, 'not_found', `«${falta}» no existe en esa web.`);
    return {
      ficha: {
        titulo: `Eliminar archivos de la web «${s.name}»`,
        efecto: 'Se eliminan los archivos y las carpetas de la lista. La web los pierde cuando se publique.',
        afecta: deQuienEs(getProject(s.project_id)!),
        coste: 'Sin coste.',
        deshacer: 'No desde aquí. Hay que volver a subirlos.',
        datos: [...filasDeServicio(s), fila('Direcciones', dominios(s) || 'Ninguna'), ...rutas.map((r) => fila('Se elimina', `${r} (${dentro(r)} archivos)`))],
      },
      peticion: { method: 'POST', url: `/api/services/${seg(s.id)}/site/delete`, body: { paths: rutas } },
    };
  }),

  baja_dominio: accion('dar de baja el dominio anterior de un cambio de dominio', z.object({ projectId: id, cambioId: id }).strict(), (d) => {
    const project = getProject(d.projectId);
    const cambio = project ? getDomainMigration(d.cambioId) : undefined;
    if (!project || !cambio || cambio.project_id !== project.id) throw no(404, 'not_found', 'El cambio de dominio no existe.');
    return {
      ficha: {
        titulo: `Dar de baja ${cambio.from_domain}`,
        efecto: `El correo que se envíe a las direcciones de ${cambio.from_domain} deja de llegar. Todo queda en ${cambio.to_domain}.`,
        afecta: deQuienEs(project),
        coste: 'Sin coste.',
        deshacer: 'No. Después ya no se puede volver al dominio anterior.',
        datos: [fila('Dominio que se da de baja', cambio.from_domain), fila('Dominio nuevo', cambio.to_domain), fila('Cambio', cambio.id), ...filasDeProyecto(project)],
      },
      peticion: { method: 'POST', url: `/api/projects/${seg(project.id)}/domain-migrations/${seg(cambio.id)}/retire`, body: { confirm: cambio.from_domain } },
    };
  }),

  resolver_solicitud: accion('marcar una solicitud como resuelta', z.object({ requestId: id }).strict(), (d) => {
    const r = getRequest(d.requestId);
    if (!r) throw no(404, 'not_found', 'La solicitud no existe.');
    if (r.status === 'done') throw no(409, 'no_changes', 'La solicitud ya está resuelta.');
    if (!avisaAlResolver(r.id)) throw no(409, 'approval_not_needed', 'Esta solicitud no envía ningún aviso al resolverla: no necesita aprobación.');
    const t = cambiosDeSolicitud(r.id);
    const cobro = t && !t.cargo && t.cobro > 0 ? `${t.cobro} ${t.cobro === 1 ? 'cambio adicional' : 'cambios adicionales'} de su tienda, ${eur(t.cobro * t.extraCents)} sin IVA` : '';
    return {
      ficha: {
        titulo: `Marcar como resuelta la solicitud de ${r.name || r.company || r.email}`,
        efecto: `La solicitud pasa a «Resuelta» y el cliente recibe un correo que lo dice.${cobro ? ' Los cambios adicionales pasan a su próxima factura.' : ''}`,
        afecta: `Lo recibe ${r.email}.`,
        coste: cobro ? `Para el cliente: ${cobro}, que aceptó al enviarla.` : 'Sin coste.',
        deshacer: 'Durante 10 minutos: si la solicitud vuelve a «En curso», el correo no se envía. Después, no.',
        datos: [
          fila('Solicitud', [r.numero ?? r.id, `recibida el ${fechaCorreo(r.createdAt)}`].join(' · ')),
          fila('Cuenta', r.workspaceId ? senasDeCuenta(cuentaDe(r.workspaceId)) : 'Ninguna'),
          fila('Asunto', r.subject || 'Sin asunto'),
          fila('Mensaje', r.message.slice(0, 500) || 'Sin mensaje'),
          ...(cobro ? [fila('Se cobra', cobro)] : []),
        ],
      },
      peticion: { method: 'PATCH', url: `/api/requests/${seg(r.id)}`, body: { status: 'done' } },
    };
  }),

  borrar_solicitud: accion('eliminar una solicitud', z.object({ requestId: id }).strict(), (d) => {
    const r = getRequest(d.requestId);
    if (!r) throw no(404, 'not_found', 'La solicitud no existe.');
    if (tieneCobro(r.id)) throw no(409, 'request_charged', CON_COBRO);
    return {
      ficha: {
        titulo: `Eliminar la solicitud de ${r.name || r.company || r.email}`,
        efecto: 'Se eliminan la solicitud, sus notas y sus imágenes. Un presupuesto ya hecho se conserva.',
        afecta: 'Nadie más: la persona no recibe ningún aviso.',
        coste: 'Sin coste.',
        deshacer: 'No. La solicitud eliminada no se puede recuperar.',
        datos: [
          fila('Solicitud', [`recibida el ${fechaCorreo(r.createdAt)}`, r.id].join(' · ')),
          fila('Correo', r.email || 'Sin correo'),
          fila('Asunto', r.subject || 'Sin asunto'),
          fila('Mensaje', r.message.slice(0, 500) || 'Sin mensaje'),
        ],
      },
      peticion: { method: 'DELETE', url: `/api/requests/${seg(r.id)}`, body: {} },
    };
  }),

  borrar_copia_panel: accion('eliminar una copia de Skyway', z.object({ fichero: z.string().min(1).max(255) }).strict(), (d) => {
    const copias = listSystemBackups();
    const copia = copias.find((c) => c.file === d.fichero);
    if (!copia) throw no(404, 'not_found', 'La copia no existe.');
    return {
      ficha: {
        titulo: `Eliminar la copia de Skyway del ${fechaCorreo(copia.createdAt)}`,
        efecto: 'Se elimina esa copia de los datos de Skyway: clientes, facturas y ajustes. Los datos actuales no cambian.',
        afecta: 'La empresa: queda una copia menos para recuperar Skyway.',
        coste: 'Sin coste.',
        deshacer: 'No. La copia eliminada no se puede recuperar.',
        datos: [fila('Copia', copia.file), fila('Copias que quedan', String(copias.length - 1))],
      },
      peticion: { method: 'DELETE', url: `/api/system/backups/${seg(copia.file)}`, body: {} },
    };
  }),
};

/**
 * Los caracteres que no se ven (o que cambian el sentido de la lectura) permiten que
 * dos nombres distintos parezcan el mismo.
 */
const visible = (v: string): string => v.normalize('NFC').replace(/[\u034f\u115f\u1160\u2028\u2029\u2800\u3164\uffa0\ufe00-\ufe0f]|[^\P{C}\n]/gu, '').replace(/[^\S\n]+/g, ' ');
const fichaVisible = (f: FichaAprobacion): FichaAprobacion => ({
  ...f,
  titulo: visible(f.titulo),
  efecto: visible(f.efecto),
  afecta: visible(f.afecta),
  coste: visible(f.coste),
  deshacer: visible(f.deshacer),
  datos: f.datos.map((x) => ({ ...x, etiqueta: visible(x.etiqueta), valor: visible(x.valor) })),
});

/** Valida los datos y calcula lo que se va a leer y a ejecutar. Lanza si no se puede hacer. */
export async function prepararAccion(nombre: string, datos: unknown): Promise<{ nombre: string; datos: unknown; preparada: Preparada }> {
  const a = Object.hasOwn(ACCIONES, nombre) ? ACCIONES[nombre] : undefined;
  if (!a) throw no(400, 'unknown_action', `Esa acción no se puede preparar. Las admitidas son: ${Object.keys(ACCIONES).join(', ')}.`);
  const r = a.esquema.safeParse(datos ?? {});
  if (!r.success) {
    const { path, message } = r.error.issues[0];
    throw no(400, 'validation', path.length ? `${path.join('.')}: ${message}` : message);
  }
  try {
    const preparada = await a.preparar(r.data as never);
    return { nombre: a.nombre, datos: r.data, preparada: { ...preparada, ficha: fichaVisible(preparada.ficha) } };
  } catch (err) {
    // Cada módulo tiene su error, todos con el mismo estado y el mismo código.
    const e = err as { status?: unknown; code?: unknown; message?: string };
    if (typeof e?.status === 'number' && e.status >= 400 && typeof e.code === 'string') throw no(e.status, e.code, e.message ?? 'No se ha podido preparar.');
    throw err;
  }
}
