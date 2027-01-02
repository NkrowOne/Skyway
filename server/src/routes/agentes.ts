import os from 'os';
import { Readable } from 'stream';
import { FastifyError, FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import {
  AGENTES_DIAS,
  AgentesKeyRow,
  claveAgentes,
  crearClaveAgentes,
  getClaveAgentes,
  listarClavesAgentes,
  ordenDeAgentes,
  PERFILES_AGENTES,
  rutasDeAgente,
  revocarClaveAgentes,
  TODAS_LAS_RUTAS,
} from '../agentesauth';
import { ajustesParaAgentes, planesDeCorreo } from '../agentesajustes';
import { actividad, estadoDeConexiones, resultadosCaptacion, visitasPropias } from '../agentesempresa';
import { ensayoPropio, enviosParaAgentes, erroresDeServicio, exigirSinBaja, minutosParaAgentes, pendientesParaAgentes, vistaCorreoPreparado } from '../agentesoperacion';
import { ARCHIVO_REDES, dejarEnLote, LOTE_REDES, RedesError, resultadoDeLote, webDeNubimio } from '../agentesredes';
import { CONVIVENCIA_DIAS, caducarTokenAnterior, tokensVigentes, usoDeTokensAdministrador } from '../agentesrelevo';
import {
  vistaAlerta,
  vistaAlta,
  vistaCuenta,
  vistaDespliegue,
  vistaFactura,
  vistaPresupuesto,
  vistaPresupuestoSinEncargo,
  vistaServicio,
  vistaSolicitud,
  vistaTrabajo,
} from '../agentesvistas';
import { listAltas } from '../altaweb';
import { audit } from '../audit';
import { currentUser, requireAdmin, requireSession } from '../auth';
import { estadoClave } from '../clavecerrada';
import { getBillingProfile } from '../company';
import { config } from '../config';
import { situacionCopias } from '../copiasexternas';
import { CorreoPreparadoError, estadoCorreoPreparado } from '../correospreparados';
import { corteDeCuenta } from '../cortado';
import { esProyectoPropio } from '../cuentapropia';
import {
  createService,
  deploymentSummary,
  getDeployment,
  getProject,
  getService,
  getWorkspace,
  hostMetricsRange,
  lastSuccessfulBuildKey,
  latestDeployment,
  latestDeploymentsByService,
  listAlerts,
  listAllInvoices,
  listDeployments,
  listPlans,
  listProducts,
  listProjects,
  listServices,
  listServicesForProjects,
  listTiers,
  listWorkspaces,
  servicesWithPendingChanges,
  uniqueServiceSlug,
} from '../db';
import { claveWebSubida, triggerDeploy } from '../deploy/deployer';
import { limpiarParaIA, secretosDelServicio } from '../deploy/explicacionia';
import { hostDisk } from '../disk';
import { abrirEncargo, presupuestosSinEncargo } from '../encargosagentes';
import { EncargoError, fichaEncargo, RASGOS_ENCARGO, TIPOS_ENCARGO } from '../encargosweb';
import { MAX_UPLOAD_BYTES } from '../files';
import { dockerAvailable } from '../docker/client';
import { dockerSnapshot, runtimeIn } from '../docker/sampler';
import { markManualAction } from '../monitor';
import { domainClaimError, dominiosConPareja } from '../domainguard';
import { parseGithubSlug } from '../github/client';
import { estadoLegalWeb } from '../legalweb';
import { bucketHostMetrics } from '../metrics';
import { situacionOrdenes } from '../ordenes';
import { listProvisionJobs } from '../provision';
import { confirmsDeletion } from '../purge';
import { isWorkspaceActive } from '../quota';
import { listQuotes, quoteSummary } from '../quotes';
import { dentroDelLimite, rateLimit } from '../ratelimit';
import { correosPorSolicitud, listRequests } from '../requests';
import { saldosDeFacturas } from '../saldofacturas';
import { bytesSitio, publicarWeb } from '../sitioacceso';
import { borrarRuta, esBasura, escribirArchivo, listarSitio, normalizarRuta } from '../sitios';
import { copiaAntesDeCambiar } from '../archivosweb';
import { GitConfig, ImageConfig, ProjectRow, ServiceRow } from '../types';
import { fmtBytesEs } from '../util';
import { MAX_DIAS_CONSULTA } from '../visitas';
import { configDeWebSubida, esWebSubida } from '../webestatica';
import { effectiveDueAt, isOverdue } from './accounting';
import { pedirCopias } from './copias';
import { MAX_CUERPO_CORREO, prepararDesde } from './correospreparados';
import { volverAVersion } from './deployments';
import { anotarMinutos, apunteSchema } from './minutos';
import { pedirOrden } from './ordenes';
import { publicPlan } from './plans';
import { cambiarProducto, crearProducto, publicProduct } from './products';
import { accionManual, eliminarServicio } from './services';
import { enviarErrorSitio } from './sitios';

/**
 * Todo lo que abre la clave de los agentes (`agentesauth.ts`), en un solo
 * fichero: para saber qué puede leer o cambiar un agente se lee este y
 * `agentesvistas.ts`. Guía y reparto: docs/AGENTES.md.
 *
 * Ninguna respuesta que hable de un cliente devuelve una fila, el nombre de un
 * servicio o de un proyecto, ni el texto de un error ajeno: solo las vistas y
 * los mensajes escritos aquí. En un proyecto de un cliente, la clave despliega
 * lo ya fusionado, vuelve atrás y reinicia; no hay ruta que cambie un servicio.
 */

/** Antigüedad tolerada de la foto de Docker. */
const FOTO_MS = 15_000;
const MAX_CLAVES_VIVAS = 3;
const DIA_MS = 86_400_000;

const NOMBRE_WEB = /^[a-z0-9](?:[a-z0-9-]{0,58}[a-z0-9])?$/;
const DOMINIO_BASE = /^(?=.{4,190}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,24}$/;

const idDe = (req: FastifyRequest) => (req.params as { id: string }).id;

/** Un administrador con su sesión usa el panel: estas rutas son solo de la clave. */
async function soloAgente(req: FastifyRequest, reply: FastifyReply): Promise<FastifyReply | void> {
  if (!req.agente) return reply.code(401).send({ error: 'Esta ruta solo admite la clave de los agentes.', code: 'agentes_key_required' });
}

// ---------- webs propias ----------

/**
 * El proyecto cuyas webs publica la clave, comprobado en cada petición: sin
 * cuenta de cliente y con solo webs subidas dentro. Así no sirve para llegar a
 * Skyway, a Mailway ni a la base de nubimio.com aunque alguien mueva un
 * servicio de sitio después de crear la clave.
 */
function proyectoDeWebs(projectId: string | null): ProjectRow | null {
  const project = projectId ? getProject(projectId) : undefined;
  if (!project || project.workspace_id) return null;
  return listServices(project.id).every(esWebSubida) ? project : null;
}

function webPropia(req: FastifyRequest, reply: FastifyReply): { project: ProjectRow; service: ServiceRow } | null {
  const project = proyectoDeWebs(req.agente!.project_id);
  const service = project ? getService(idDe(req)) : undefined;
  if (project && service?.project_id === project.id) return { project, service };
  // El mismo mensaje exista o no: no se confirma el servicio de otro proyecto.
  reply.code(404).send({ error: 'La web no existe en el proyecto de esta clave.', code: 'web_no_encontrada' });
  return null;
}

const dominiosDe = (s: ServiceRow) => (s.config as ImageConfig).domains ?? [];

// ---------- servicios de cualquier proyecto ----------

function servicioDe(req: FastifyRequest, reply: FastifyReply): { project: ProjectRow; service: ServiceRow } | null {
  const service = getService(idDe(req));
  const project = service ? getProject(service.project_id) : undefined;
  if (service && project) return { project, service };
  reply.code(404).send({ error: 'Servicio no encontrado', code: 'servicio_no_encontrado' });
  return null;
}

/** El repositorio del que se despliega, para buscar un servicio sin leer su configuración. */
function esDelRepo(s: ServiceRow, repo: string): boolean {
  if (s.type !== 'git') return false;
  const slug = parseGithubSlug((s.config as GitConfig).repoUrl ?? '');
  return !!slug && `${slug.owner}/${slug.repo}`.toLowerCase() === repo;
}

/**
 * El impago o el fin del contrato paran la web de un cliente y reiniciarla,
 * desplegarla o volver atrás la pondría otra vez en marcha: eso lo hace el pago,
 * o una persona en el panel.
 */
function cuentaParada(project: ProjectRow, reply: FastifyReply): boolean {
  const cuenta = project.workspace_id ? getWorkspace(project.workspace_id) : undefined;
  if (!cuenta || (isWorkspaceActive(cuenta) && !corteDeCuenta(cuenta.id))) return false;
  reply.code(409).send({ error: 'La cuenta está suspendida: sus servicios no se pueden poner en marcha con esta clave.', code: 'cuenta_suspendida' });
  return true;
}

/** Cuenta de cada proyecto, para ponerle el código a un servicio o a una alerta. */
const cuentasPorProyecto = () => new Map(listProjects().map((p) => [p.id, p.workspace_id]));

export async function agentesRoutes(app: FastifyInstance): Promise<void> {
  app.register(async (scope) => {
    scope.addHook('preHandler', soloAgente);
    // Un cuerpo que no valida lo explica zod; de cualquier otro fallo, ni una
    // palabra del original: puede llevar un dominio, una ruta o un nombre.
    scope.setErrorHandler((err: FastifyError, req, reply) => {
      if (err instanceof z.ZodError) return reply.code(400).send({ error: err.issues.map((i) => i.message).join('; '), code: 'validation' });
      if (err instanceof EncargoError || err instanceof RedesError || err instanceof CorreoPreparadoError) return reply.code(err.status).send({ error: err.message, code: err.code });
      const status = err.statusCode && err.statusCode >= 400 && err.statusCode < 500 ? err.statusCode : 500;
      req.log[status === 500 ? 'error' : 'warn']({ err }, 'Fallo en una petición de los agentes');
      return reply.code(status).send({ error: 'No se ha podido completar la operación.', code: 'agentes_error' });
    });

    // ===== Sin datos de nadie =====

    /** Qué puede hacer esta clave: lo primero que pide una herramienta. */
    scope.get('/api/agentes', async (req) => ({
      clave: { nombre: req.agente!.name, caduca: req.agente!.expires_at, perfil: req.agente!.perfil },
      webs: { proyecto: proyectoDeWebs(req.agente!.project_id)?.id ?? null, dominio: req.agente!.dominio },
      rutas: rutasDeAgente(req.agente!.perfil),
    }));

    scope.get('/api/agentes/estado', async () => {
      const [snap, disco] = await Promise.all([dockerSnapshot(FOTO_MS), hostDisk()]);
      const servicios = [...listServicesForProjects(listProjects().map((p) => p.id)).values()].flat();
      const porEstado: Record<string, number> = {};
      for (const s of servicios) {
        const estado = runtimeIn(snap, s.id).state;
        porEstado[estado] = (porEstado[estado] ?? 0) + 1;
      }
      const alertas: Record<string, number> = { critical: 0, warning: 0, info: 0 };
      for (const a of listAlerts({ openOnly: true, limit: 200 })) if (a.severity in alertas) alertas[a.severity] += 1;
      const legal = estadoLegalWeb();
      return {
        version: config.version,
        docker: snap.docker,
        servidor: { nucleos: os.cpus().length, carga: os.loadavg(), memoria: { total: os.totalmem(), libre: os.freemem() }, disco: disco && { total: disco.total, libre: disco.free } },
        servicios: { total: servicios.length, porEstado },
        alertasAbiertas: alertas,
        // Con error nadie puede aceptar un presupuesto (`legalweb.ts`).
        textosLegales: { activo: legal.activo, leidaAt: legal.leidaAt, conError: legal.error !== null },
        versiones: situacionOrdenes().versiones,
      };
    });

    scope.get('/api/agentes/metricas', async (req) => {
      const { horas } = z.object({ horas: z.coerce.number().int().min(1).max(24 * 90).default(24) }).parse(req.query);
      return { horas, puntos: bucketHostMetrics(hostMetricsRange(horas), horas) };
    });

    /** Si las copias van bien y cuándo. Sin destino ni detalles: nombran proyectos y buzones. */
    scope.get('/api/agentes/copias', async () => {
      const s = situacionCopias();
      const e = s.estado;
      const hecho = (x: { resultado?: string | null; fin?: string | null; fecha?: string | null } | null | undefined) =>
        x ? { fecha: x.fin ?? x.fecha ?? null, correcta: x.resultado === 'correcta' } : null;
      return {
        instalada: s.instalada,
        ocupada: s.ocupada,
        enCurso: s.enCurso,
        programacion: e?.programacion
          ? { activa: e.programacion.activa, horaria: e.programacion.horaria, hora: e.programacion.hora, proxima: e.programacion.proxima }
          : null,
        ultima: hecho(e?.ultima),
        ultimaCorrecta: e?.ultimaCorrecta?.fin ?? null,
        ultimaHoraria: hecho(e?.ultimaHoraria),
        ultimaHorariaCorreo: hecho(e?.ultimaHorariaCorreo),
        sinCopiasDesde: e?.sinCopias?.desde ?? null,
        ultimaComprobacion: hecho(e?.ultimaComprobacion),
        ultimaPruebaRestauracion: hecho(e?.ultimaPruebaRestauracion),
        ultimoEnsayo: hecho(e?.ultimoEnsayo),
      };
    });

    /**
     * Una copia, una comprobación o un ensayo, por ejemplo tras publicar. El ensayo es
     * siempre el de la web de Nubimio y su base: los de un cliente los pide una persona.
     */
    const limiteCopias = rateLimit({ max: 12, windowMs: DIA_MS, key: () => 'agentes', code: 'rate_limited', message: 'Los agentes ya han pedido hoy las copias que se admiten.' });
    scope.post('/api/agentes/copias', async (req, reply) => {
      const { accion } = z.object({ accion: z.enum(['copia', 'comprobar', 'ensayo']) }).strict('La petición solo admite «accion».').parse(req.body ?? {});
      const peticion = accion === 'ensayo' ? ensayoPropio() : { accion };
      if (!(await dentroDelLimite(req, reply, limiteCopias))) return reply;
      return pedirCopias(req, reply, peticion, claveAgentes.actor(req.agente!));
    });

    // Un correo suelto desde el buzón de la empresa: aquí se prepara y se ve cómo va. Lo envía una persona, con su sesión.
    const limiteCorreos = rateLimit({ max: 30, windowMs: DIA_MS, key: () => 'agentes', code: 'rate_limited', message: 'Los agentes ya han preparado hoy los correos que se admiten.' });
    scope.post('/api/agentes/correos', { bodyLimit: MAX_CUERPO_CORREO, preHandler: limiteCorreos }, async (req, reply) => {
      const c = await prepararDesde(req, claveAgentes.actor(req.agente!), exigirSinBaja);
      return reply.code(201).send({ correo: vistaCorreoPreparado(c) });
    });
    scope.get('/api/agentes/correos/:id', async (req) => ({ correo: vistaCorreoPreparado(estadoCorreoPreparado(idDe(req))) }));

    /** Los ajustes del negocio que comparan las herramientas. Sin claves, destinos del dinero ni datos del titular. */
    scope.get('/api/agentes/configuracion', async (req) => {
      const a = ajustesParaAgentes();
      if (req.agente!.perfil !== 'consulta') return a;
      // Una integración de consulta solo necesita comprobar la configuración,
      // no leer los contactos, destinos, condiciones en texto ni URLs.
      return {
        titular: a.titular,
        facturacion: a.facturacion,
        plazoDePagoDias: a.plazoDePagoDias,
        topeDeDominioCents: a.topeDeDominioCents,
        presupuestos: {
          diasDeValidez: a.presupuestos.diasDeValidez,
          alAceptar: a.presupuestos.alAceptar,
          recordatorioDias: a.presupuestos.recordatorioDias,
          inicioDeCuotas: a.presupuestos.inicioDeCuotas,
          recordatorioDePagoDias: a.presupuestos.recordatorioDePagoDias,
          cancelarSinPagoDias: a.presupuestos.cancelarSinPagoDias,
          presupuestoDeAmpliacion: a.presupuestos.presupuestoDeAmpliacion,
        },
        textosLegales: a.textosLegales.map(({ id, version }) => ({ id, version })),
        plantillas: a.plantillas.map(({ tipo, version, alDia }) => ({ tipo, version, alDia })),
        conexiones: {
          correo: { lista: a.conexiones.correo.lista, via: a.conexiones.correo.via },
          respuestas: a.conexiones.respuestas,
          cloudflare: a.conexiones.cloudflare,
          dondominio: a.conexiones.dondominio,
          stripe: a.conexiones.stripe,
        },
      };
    });

    // Los resultados de la empresa (`agentesempresa.ts`): sus webs y su captación, solo en cifras.
    scope.get('/api/agentes/visitas', async (req) => {
      const { dias } = z.object({ dias: z.coerce.number().int().min(1).max(MAX_DIAS_CONSULTA).default(30) }).parse(req.query);
      return visitasPropias(dias);
    });
    scope.get('/api/agentes/captacion', async (req) => {
      const r = resultadosCaptacion();
      if (req.agente!.perfil !== 'consulta') return r;
      const { total, semana, ampliaciones } = r.solicitudes;
      return { pasos: r.pasos, estados: r.estados, bajas: r.bajas, solicitudes: { total, semana, ampliaciones } };
    });
    scope.get('/api/agentes/conexiones', async () => ({ conexiones: estadoDeConexiones() }));

    scope.get('/api/agentes/planes', async (req) => {
      if (req.agente!.perfil !== 'consulta') return { planes: listPlans().map(publicPlan), planesDeCorreo: await planesDeCorreo() };
      return {
        planes: listPlans(false).map((p) => ({
          id: p.id, price_cents: p.price_cents, currency: p.currency, interval: p.interval,
          cpu_cores: p.cpu_cores, memory_mb: p.memory_mb, disk_mb: p.disk_mb,
          max_projects: p.max_projects, max_services: p.max_services, max_members: p.max_members,
          consumption_mode: p.consumption_mode, discount_pct: p.discount_pct,
        })),
        planesDeCorreo: (await planesDeCorreo())?.map(({ id, dominios, buzones, mbPorBuzon }) => ({ id, dominios, buzones, mbPorBuzon })) ?? null,
      };
    });

    // El catálogo es de Nubimio y público en su mayor parte: mismas funciones que el panel.
    scope.get('/api/agentes/catalogo', async (req) => {
      if (req.agente!.perfil !== 'consulta') return { productos: listProducts(true).map((p) => publicProduct(p, listTiers(p.id))) };
      return {
        productos: listProducts(false).filter((p) => p.active).map((p) => {
          const v = publicProduct(p, listTiers(p.id));
          return {
            id: v.id, category: v.category, billing_model: v.billing_model,
            price_cents: v.price_cents, currency: v.currency, interval: v.interval, unit_size: v.unit_size,
            meter: v.meter, tier_mode: v.tier_mode, tax_rate: v.tax_rate, irpf_rate: v.irpf_rate,
            tax_exempt: v.tax_exempt, portal_offer: v.portal_offer, first_charge_months: v.first_charge_months,
            mailboxes: v.mailboxes, change_minutes: v.change_minutes, tiers: v.tiers,
          };
        }),
      };
    });
    scope.post('/api/agentes/catalogo', crearProducto);
    scope.patch('/api/agentes/catalogo/:id', cambiarProducto);

    scope.get('/api/agentes/ordenes', async () => {
      const s = situacionOrdenes();
      // Sin quién ni el motivo, que escribe una persona. El detalle son las últimas
      // líneas de `skyway` o `mailway` en el host: hace falta para saber por qué
      // falló una actualización y no nombra a ningún cliente.
      const una = (o: NonNullable<typeof s.enCurso>) => ({ id: o.id, accion: o.accion, pieza: o.pieza, inicio: o.inicio });
      return {
        activas: s.activas,
        enCurso: s.enCurso ? una(s.enCurso) : null,
        pendientes: s.pendientes,
        historial: s.historial?.map((o) => ({ ...una(o), fin: o.fin, resultado: o.resultado, codigo: o.codigo, detalle: o.detalle && limpiarParaIA(o.detalle, []) })) ?? [],
        versiones: s.versiones,
      };
    });
    scope.post('/api/agentes/ordenes', async (req, reply) => {
      if (!ordenDeAgentes(req.body)) return reply.code(403).send({ error: 'Esta clave no puede pedir esa orden.', code: 'orden_no_permitida' });
      return pedirOrden(req, reply, claveAgentes.actor(req.agente!));
    });

    // Los vídeos del panel de Nubimio: el servicio y la carpeta los pone Skyway (`agentesredes.ts`).
    const LOTE = z.object({ lote: z.string().regex(LOTE_REDES, 'El lote no es válido.') });
    const errorDeRedes = (req: FastifyRequest, reply: FastifyReply, err: unknown) => {
      if (err instanceof RedesError) return reply.code(err.status).send({ error: err.message, code: err.code });
      req.log.warn({ err }, 'La entrada de redes no responde');
      return reply.code(503).send({ error: 'La web no admite archivos en este momento. Si se está publicando una versión, repite la orden cuando termine.', code: 'web_no_disponible' });
    };
    scope.register(async (subidas) => {
      subidas.removeAllContentTypeParsers();
      subidas.addContentTypeParser('*', { parseAs: 'buffer', bodyLimit: MAX_UPLOAD_BYTES }, (_req, cuerpo, done) => done(null, cuerpo));
      subidas.put('/api/agentes/redes/:lote/:archivo', { bodyLimit: MAX_UPLOAD_BYTES }, async (req, reply) => {
        const { lote, archivo } = LOTE.extend({ archivo: z.string().regex(ARCHIVO_REDES, 'Solo se admiten vídeos mp4, imágenes jpg o png y orden.json.') }).parse(req.params);
        const contenido = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
        try {
          const web = webDeNubimio();
          await dejarEnLote(web, lote, archivo, contenido);
          audit(req, 'redes_archivo', { type: 'service', id: web.service.id, detail: `${lote}/${archivo} (${fmtBytesEs(contenido.length)})` });
          return reply.code(201).send({ ok: true, bytes: contenido.length });
        } catch (err) {
          return errorDeRedes(req, reply, err);
        }
      });
    });
    // Sin contestar todavía, null: la herramienta vuelve a preguntar.
    scope.get('/api/agentes/redes/:lote', async (req, reply) => {
      const { lote } = LOTE.parse(req.params);
      try {
        return { resultado: await resultadoDeLote(webDeNubimio(), lote) };
      } catch (err) {
        return errorDeRedes(req, reply, err);
      }
    });

    // ===== Solo las webs del proyecto de la clave =====

    scope.get('/api/agentes/webs', async (req) => {
      const project = proyectoDeWebs(req.agente!.project_id);
      if (!project) return { proyecto: null, webs: [] };
      const snap = await dockerSnapshot(FOTO_MS);
      const servicios = listServices(project.id);
      const ultimos = latestDeploymentsByService(servicios.map((s) => s.id));
      return {
        proyecto: project.id,
        webs: servicios.map((s) => {
          const ultimo = ultimos.get(s.id);
          return {
            id: s.id,
            nombre: s.name,
            dominios: dominiosDe(s),
            estado: runtimeIn(snap, s.id).state,
            ultimoDespliegue: ultimo ? vistaDespliegue(ultimo) : null,
          };
        }),
      };
    });

    /**
     * Crea una web vacía en `<subdominio>.<dominio de la clave>`: con otro
     * dominio podría servir contenido en el de un cliente o en el del panel.
     */
    scope.post('/api/agentes/webs', { preHandler: rateLimit({ max: 60, windowMs: 3600_000 }) }, async (req, reply) => {
      const project = proyectoDeWebs(req.agente!.project_id);
      const base = req.agente!.dominio;
      if (!project || !base) return reply.code(403).send({ error: 'Esta clave no tiene un proyecto de webs.', code: 'agentes_sin_proyecto' });
      const body = z
        .object({
          nombre: z.string().regex(NOMBRE_WEB, 'El nombre solo admite minúsculas, cifras y guiones.'),
          subdominio: z
            .string()
            .regex(NOMBRE_WEB, 'El subdominio es una sola palabra: minúsculas, cifras y guiones.')
            // Con «www», la pareja sería el propio dominio de la clave.
            .refine((s) => s !== 'www', '«www» no se admite como subdominio.'),
        })
        .strict('Una web nueva solo admite nombre y subdominio.')
        .parse(req.body);
      if (listServices(project.id).some((s) => s.name === body.nombre)) {
        return reply.code(409).send({ error: 'Ya hay una web con ese nombre en el proyecto.', code: 'nombre_ocupado' });
      }
      const claim = { projectId: project.id, serviceId: null, isAdmin: false };
      const pedidos = [`${body.subdominio}.${base}`];
      const conflicto = domainClaimError(pedidos, claim);
      if (conflicto) return reply.code(409).send({ error: conflicto, code: 'dominio_ocupado' });
      const { domains, sinPareja } = dominiosConPareja(pedidos, { claim });
      const service = createService(project.id, body.nombre, uniqueServiceSlug(project.id, body.nombre), 'image', configDeWebSubida({}, domains, sinPareja));
      audit(req, 'service_created', { type: 'service', id: service.id, detail: `${service.name} (web estática)` });
      return reply.code(201).send({ web: { id: service.id, nombre: service.name, dominios: domains } });
    });

    scope.get('/api/agentes/webs/:id', async (req, reply) => {
      const web = webPropia(req, reply);
      if (!web) return reply;
      const { service } = web;
      const sitio = await listarSitio(service.id);
      const ultimo = latestDeployment(service.id);
      return {
        id: service.id,
        nombre: service.name,
        dominios: dominiosDe(service),
        archivos: sitio.files.filter((f) => !esBasura(f.path)),
        bytes: sitio.bytes,
        sinPublicar: (await claveWebSubida(service)) !== lastSuccessfulBuildKey(service.id),
        ultimoDespliegue: ultimo ? vistaDespliegue(ultimo) : null,
      };
    });

    scope.post('/api/agentes/webs/:id/archivos/eliminar', async (req, reply) => {
      const web = webPropia(req, reply);
      if (!web) return reply;
      const { rutas } = z.object({ rutas: z.array(z.string().max(2000)).min(1).max(1000) }).parse(req.body);
      try {
        let eliminados = 0;
        for (const ruta of rutas) if (await borrarRuta(web.service.id, normalizarRuta(ruta))) eliminados += 1;
        audit(req, 'site_deleted', { type: 'service', id: web.service.id, detail: `${web.service.name}: ${eliminados} archivos` });
        return { ok: true, eliminados };
      } catch (err) {
        return enviarErrorSitio(reply, err);
      }
    });

    scope.post('/api/agentes/webs/:id/publicar', async (req, reply) => {
      const web = webPropia(req, reply);
      if (!web) return reply;
      const despliegue = publicarWeb(web.service.id, 'publicacion');
      audit(req, 'site_published', { type: 'service', id: web.service.id, detail: web.service.name });
      return reply.code(202).send({ despliegue: despliegue ? vistaDespliegue(despliegue) : null });
    });

    for (const [ruta, accion] of [['arrancar', 'start'], ['detener', 'stop']] as const) {
      scope.post(`/api/agentes/webs/:id/${ruta}`, async (req, reply) => {
        const web = webPropia(req, reply);
        return web ? responderAccion(req, reply, web, accion) : reply;
      });
    }

    scope.delete('/api/agentes/webs/:id', async (req, reply) => {
      const web = webPropia(req, reply);
      if (!web) return reply;
      const { confirmar } = z.object({ confirmar: z.string().max(200).default('') }).parse(req.query);
      if (!confirmsDeletion(confirmar, web.service)) {
        return reply.code(400).send({ error: 'Para eliminar la web, escribe su nombre en el parámetro «confirmar».', code: 'confirmacion' });
      }
      return eliminarServicio(req, reply, web.project, web.service);
    });

    /** Qué ha fallado en una aplicación de la empresa: la clase del error y dónde, nunca una línea del registro (`agenteserrores.ts`). */
    scope.get('/api/agentes/servicios/:id/errores', async (req, reply) => {
      const service = getService(idDe(req));
      const project = service ? getProject(service.project_id) : undefined;
      if (!service || !project || service.type !== 'git' || !esProyectoPropio(project)) {
        return reply.code(404).send({ error: 'Servicio no encontrado', code: 'servicio_no_encontrado' });
      }
      return (await erroresDeServicio(project, service)) ?? reply.code(503).send({ error: 'Docker no está disponible', code: 'sin_docker' });
    });

    // ===== De clientes: solo lo que dejan salir las vistas =====

    // Lo que tiene que hacer una persona: qué es, de qué cuenta y desde cuándo.
    scope.get('/api/agentes/pendientes', async () => pendientesParaAgentes());

    scope.get('/api/agentes/envios', async (req) => {
      const { dias, estado } = z
        .object({ dias: z.coerce.number().int().min(1).max(30).default(7), estado: z.enum(['sent', 'failed']).nullable().default(null) })
        .parse(req.query);
      return enviosParaAgentes(dias, estado);
    });

    // Los minutos de cambios y soporte de una cuenta. Eliminar una anotación y cobrar el exceso son de una persona.
    const cuentaDe = (req: FastifyRequest, reply: FastifyReply): string | null => {
      const ws = getWorkspace(idDe(req));
      if (!ws) reply.code(404).send({ error: 'Cuenta no encontrada', code: 'cuenta_no_encontrada' });
      return ws?.id ?? null;
    };
    scope.get('/api/agentes/cuentas/:id/minutos', async (req, reply) => {
      const cuenta = cuentaDe(req, reply);
      return cuenta ? minutosParaAgentes(cuenta) : reply;
    });
    const minutosDeAgente = apunteSchema
      .pick({ concepto: true, motivo: true, dia: true })
      .extend({
        minutos: z.number().int().min(1).max(480),
        referencia: z.string().regex(/^[A-Za-z0-9_-]{8,80}$/, 'La referencia es el código del trabajo: letras, cifras y guiones.'),
      })
      .strict('Una anotación no admite texto: solo concepto, minutos, motivo, dia y referencia.');
    scope.post('/api/agentes/cuentas/:id/minutos', async (req, reply) => {
      const b = minutosDeAgente.parse(req.body);
      const cuenta = cuentaDe(req, reply);
      if (!cuenta) return reply;
      const anotado = anotarMinutos(req, reply, cuenta, b, { quien: 'agente', actor: claveAgentes.actor(req.agente!) });
      return anotado === null ? reply : reply.code(anotado ? 201 : 200).send({ anotado, ...minutosParaAgentes(cuenta) });
    });

    scope.get('/api/agentes/servicios', async (req, reply) => {
      const { cuenta, repo } = z
        .object({ cuenta: z.string().max(60).optional(), repo: z.string().max(200).toLowerCase().optional() })
        .parse(req.query);
      if (repo && req.agente!.perfil === 'consulta') return reply.code(403).send({ error: 'Una clave de consulta no busca servicios por repositorio.', code: 'agentes_route_forbidden' });
      const cuentas = cuentasPorProyecto();
      const proyectos = [...cuentas].filter(([, ws]) => !cuenta || ws === cuenta).map(([id]) => id);
      const servicios = [...listServicesForProjects(proyectos).values()].flat().filter((s) => !repo || esDelRepo(s, repo));
      return { servicios: await vistasDeServicios(servicios, cuentas) };
    });

    scope.get('/api/agentes/servicios/:id', async (req, reply) => {
      const found = servicioDe(req, reply);
      if (!found) return reply;
      return { servicio: (await vistasDeServicios([found.service], cuentasPorProyecto()))[0] };
    });

    scope.get('/api/agentes/servicios/:id/despliegues', async (req, reply) => {
      const found = servicioDe(req, reply);
      if (!found) return reply;
      return { despliegues: listDeployments(found.service.id, 25).map(vistaDespliegue) };
    });

    /**
     * Despliega la rama configurada del repositorio: lo ya fusionado. Sin
     * commit a elegir, que permitiría desplegar uno de una rama sin revisar.
     */
    scope.post('/api/agentes/servicios/:id/desplegar', async (req, reply) => {
      const { forzar } = z.object({ forzar: z.boolean().default(false) }).strict('Desplegar solo admite «forzar».').parse(req.body ?? {});
      const found = servicioDe(req, reply);
      if (!found) return reply;
      if (found.service.type !== 'git') {
        return reply.code(400).send({ error: 'Solo se despliegan los servicios de repositorio.', code: 'not_git' });
      }
      if (cuentaParada(found.project, reply)) return reply;
      markManualAction(found.service.id);
      audit(req, 'service_deploy', { type: 'service', id: found.service.id, detail: `${found.service.name}${forzar ? ' (reconstrucción forzada)' : ''}` });
      return reply.code(202).send({ despliegue: vistaDespliegue(triggerDeploy(found.service.id, 'manual', { forceBuild: forzar })) });
    });

    scope.post('/api/agentes/servicios/:id/reiniciar', async (req, reply) => {
      const found = servicioDe(req, reply);
      if (!found || cuentaParada(found.project, reply)) return reply;
      return responderAccion(req, reply, found, 'restart');
    });

    scope.get('/api/agentes/despliegues/:id', async (req, reply) => {
      const d = deploymentSummary(idDe(req));
      if (!d) return reply.code(404).send({ error: 'Despliegue no encontrado', code: 'despliegue_no_encontrado' });
      return { despliegue: vistaDespliegue(d) };
    });

    /**
     * El registro de construcción y arranque: el único texto libre de esta
     * clase, porque sin él no se puede arreglar un despliegue fallido. El de la
     * aplicación en marcha (`runtime_logs` y Docker) no se lee: lleva nombres,
     * correos e IP de los visitantes. Este también puede llevar algo así (las
     * últimas líneas de un contenedor que no arranca), y sale tachado.
     */
    scope.get('/api/agentes/despliegues/:id/registro', async (req, reply) => {
      const d = getDeployment(idDe(req));
      if (!d) return reply.code(404).send({ error: 'Despliegue no encontrado', code: 'despliegue_no_encontrado' });
      const service = getService(d.service_id);
      return { despliegue: vistaDespliegue(d), registro: limpiarParaIA(d.logs ?? '', service ? secretosDelServicio(service) : []) };
    });

    scope.post('/api/agentes/despliegues/:id/volver', async (req, reply) => {
      const d = deploymentSummary(idDe(req));
      if (!d) return reply.code(404).send({ error: 'Despliegue no encontrado', code: 'despliegue_no_encontrado' });
      const project = getProject(getService(d.service_id)?.project_id ?? '');
      if (project && cuentaParada(project, reply)) return reply;
      const r = await volverAVersion(req, d);
      if (!r.ok) return reply.code(r.status).send(r.cuerpo);
      return reply.code(202).send({ despliegue: vistaDespliegue(r.deployment) });
    });

    scope.get('/api/agentes/alertas', async (req) => {
      const { todas } = z.object({ todas: z.enum(['0', '1']).default('0') }).parse(req.query);
      const cuentas = cuentasPorProyecto();
      return {
        alertas: listAlerts({ openOnly: todas === '0', limit: 200 }).map((a) => vistaAlerta(a, a.project_id ? (cuentas.get(a.project_id) ?? null) : null)),
      };
    });

    scope.get('/api/agentes/cuentas', async () => {
      const proyectos = new Map<string, number>();
      for (const ws of cuentasPorProyecto().values()) if (ws) proyectos.set(ws, (proyectos.get(ws) ?? 0) + 1);
      return { cuentas: listWorkspaces().map((ws) => vistaCuenta(ws, proyectos.get(ws.id) ?? 0)) };
    });

    const porCuenta = z.object({ cuenta: z.string().max(60).optional() });
    scope.get('/api/agentes/presupuestos', async (req) => {
      const { cuenta } = porCuenta.parse(req.query);
      return { presupuestos: listQuotes({ workspaceId: cuenta }).map((q) => vistaPresupuesto(quoteSummary(q))) };
    });

    scope.get('/api/agentes/facturas', async (req) => {
      const { cuenta } = porCuenta.parse(req.query);
      const plazo = getBillingProfile().paymentTermsDays;
      // El saldo de una factura depende de sus rectificativas: se calcula con todas.
      const todas = listAllInvoices();
      const { porCobrar } = saldosDeFacturas(todas);
      const ahora = Date.now();
      return {
        facturas: todas
          .filter((f) => !cuenta || f.workspace_id === cuenta)
          .map((f) => vistaFactura(f, porCobrar.get(f.id) ?? 0, effectiveDueAt(f, plazo), porCobrar.has(f.id) && isOverdue(f, plazo, ahora))),
      };
    });

    scope.get('/api/agentes/solicitudes', async () => {
      const correos = correosPorSolicitud();
      return { solicitudes: listRequests().map((r) => vistaSolicitud(r, correos.get(r.id))) };
    });
    scope.get('/api/agentes/altas', async (req) => ({ altas: listAltas({ workspaceId: porCuenta.parse(req.query).cuenta }).map(vistaAlta) }));
    scope.get('/api/agentes/trabajos', async (req) => ({ trabajos: listProvisionJobs({ workspaceId: porCuenta.parse(req.query).cuenta }).map(vistaTrabajo) }));

    scope.get('/api/agentes/actividad', async (req) => {
      const { accion, limite } = z
        .object({ accion: z.string().regex(/^[a-z0-9_]{1,60}$/, 'La acción solo admite minúsculas, cifras y guiones bajos.').optional(), limite: z.coerce.number().int().min(1).max(500).default(100) })
        .parse(req.query);
      return { actividad: actividad({ accion, limite }) };
    });

    // El resto de un encargo, en `routes/encargosweb.ts`: aquí solo su alta, que allí es de administración.
    scope.get('/api/agentes/encargos', async () => ({
      presupuestos: presupuestosSinEncargo().map((x) => vistaPresupuestoSinEncargo(x.presupuesto, x.tipos)),
    }));

    scope.post('/api/agentes/encargos', async (req, reply) => {
      const datos = z
        .object({
          quoteId: z.string().trim().min(1).max(60),
          tipo: z.enum(TIPOS_ENCARGO),
          rasgos: z.array(z.enum(RASGOS_ENCARGO)).max(RASGOS_ENCARGO.length),
        })
        .strict()
        .parse(req.body);
      const e = abrirEncargo(datos, { nombre: claveAgentes.actor(req.agente!), admin: false });
      audit(req, 'encargo_web_creado', { type: 'encargo_web', id: e.id, detail: e.titulo });
      return reply.code(201).send({ encargo: fichaEncargo(e, false) });
    });

    // El cuerpo es el archivo, sea del tipo que sea: sin analizadores (como en `routes/sitios.ts`).
    scope.register(async (subidas) => {
      subidas.removeAllContentTypeParsers();
      subidas.addContentTypeParser('*', (_req, payload, done) => done(null, payload));
      subidas.put('/api/agentes/webs/:id/archivos', async (req, reply) => {
        const web = webPropia(req, reply);
        if (!web) return reply;
        const { ruta } = z.object({ ruta: z.string().min(1).max(2000) }).parse(req.query);
        try {
          const rel = normalizarRuta(ruta);
          const origen = req.body instanceof Readable ? req.body : Buffer.alloc(0);
          await copiaAntesDeCambiar(web.service.id);
          const res = await escribirArchivo(web.service.id, rel, origen, { bytesSitio: bytesSitio(web.service) });
          audit(req, 'site_uploaded', { type: 'service', id: web.service.id, detail: `${web.service.name}: ${rel} (${fmtBytesEs(res.size)})` });
          return reply.code(res.created ? 201 : 200).send({ ok: true, ruta: rel, bytes: res.size, nuevo: res.created });
        } catch (err) {
          return enviarErrorSitio(reply, err);
        }
      });
    });
  });

  // ---------- crear, ver y revocar la clave: administración ----------
  app.register(async (admin) => {
    admin.addHook('preHandler', requireAdmin);

    admin.get('/api/agentes-admin/keys', async (req) => ({
      keys: listarClavesAgentes().map(vistaClave),
      dias: AGENTES_DIAS,
      proyectos: listProjects()
        .filter((p) => proyectoDeWebs(p.id))
        .map((p) => ({ id: p.id, nombre: p.name, webs: listServices(p.id).length, dominio: dominioComun(listServices(p.id)) })),
      rutas: Object.entries(TODAS_LAS_RUTAS).map(([ruta, clase]) => ({ ruta, clase })),
      rutasConsulta: Object.entries(rutasDeAgente('consulta')).map(([ruta, clase]) => ({ ruta, clase })),
      // Lo que se sustituye: los tokens de quien crea la clave y lo que aún se usa con uno de administrador.
      convivenciaDias: CONVIVENCIA_DIAS,
      tokens: tokensVigentes(currentUser(req)!.id).map((t) => ({ id: t.id, nombre: t.name, prefijo: t.prefix, caduca: t.expires_at, ultimoUso: t.last_used_at })),
      usoDeTokens: usoDeTokensAdministrador(),
    }));

    admin.post('/api/agentes-admin/keys', { preHandler: requireSession }, async (req, reply) => {
      const body = z
        .object({
          name: z.string().trim().min(1, 'Escribe un nombre para la clave.').max(80),
          perfil: z.enum(PERFILES_AGENTES).default('operacion'),
          projectId: z.string().max(60).nullable().default(null),
          dominio: z.string().trim().toLowerCase().max(190).nullable().default(null),
          /** El token `sky_` al que releva: desde hoy le queda una semana. */
          sustituye: z.string().max(60).nullable().default(null),
        })
        .parse(req.body);
      if (body.perfil === 'consulta' && (body.projectId || body.dominio || body.sustituye)) {
        return reply.code(400).send({ error: 'Una clave de consulta no publica webs ni sustituye tokens de operación.', code: 'perfil_consulta' });
      }
      if (body.projectId) {
        if (!proyectoDeWebs(body.projectId)) {
          return reply.code(400).send({ error: 'El proyecto debe ser propio, sin cuenta de cliente, y contener solo webs subidas.', code: 'proyecto_no_admitido' });
        }
        if (!body.dominio || !DOMINIO_BASE.test(body.dominio)) {
          return reply.code(400).send({ error: 'Escribe el dominio del que cuelgan las webs, por ejemplo propuestas.nubimio.com.', code: 'dominio_no_valido' });
        }
      }
      const anterior = body.sustituye ? tokensVigentes(currentUser(req)!.id).find((t) => t.id === body.sustituye) : null;
      if (anterior === undefined) return reply.code(400).send({ error: 'El token que se sustituye no existe o ya ha caducado.', code: 'token_no_encontrado' });
      const vivas = listarClavesAgentes().filter((k) => estadoClave(k) === 'active').length;
      if (vivas >= MAX_CLAVES_VIVAS) {
        return reply.code(409).send({ error: `No se pueden tener más de ${MAX_CLAVES_VIVAS} claves activas. Revoca alguna antes de crear otra.`, code: 'too_many_keys' });
      }
      const { key, secret } = crearClaveAgentes({
        name: body.name,
        perfil: body.perfil,
        projectId: body.projectId,
        dominio: body.projectId ? body.dominio : null,
        createdBy: currentUser(req)?.id ?? null,
      });
      audit(req, 'agentes_key_created', { type: 'agentes_key', id: key.id, detail: key.name });
      const caducaAnterior = anterior ? caducarTokenAnterior(anterior) : null;
      if (anterior) audit(req, 'token_relevado', { type: 'token', id: anterior.id, detail: anterior.name });
      reply.header('Cache-Control', 'no-store');
      return reply.code(201).send({ key: vistaClave(key), secret, caducaAnterior });
    });

    admin.delete('/api/agentes-admin/keys/:id', { preHandler: requireSession }, async (req, reply) => {
      const key = getClaveAgentes(idDe(req));
      if (!key) return reply.code(404).send({ error: 'La clave no existe.', code: 'not_found' });
      revocarClaveAgentes(key.id);
      audit(req, 'agentes_key_revoked', { type: 'agentes_key', id: key.id, detail: key.name });
      return { ok: true };
    });
  });
}

async function vistasDeServicios(servicios: ServiceRow[], cuentas: Map<string, string | null>) {
  const snap = await dockerSnapshot(FOTO_MS);
  const pendientes = servicesWithPendingChanges(servicios);
  const ultimos = latestDeploymentsByService(servicios.map((s) => s.id));
  return servicios.map((s) => vistaServicio(s, cuentas.get(s.project_id) ?? null, runtimeIn(snap, s.id), pendientes.has(s.id), ultimos.get(s.id)));
}

/** Iniciar, detener o reiniciar, sin el detalle de Docker: nombra el contenedor. */
async function responderAccion(
  req: FastifyRequest,
  reply: FastifyReply,
  { project, service }: { project: ProjectRow; service: ServiceRow },
  accion: 'start' | 'stop' | 'restart',
) {
  const r = await accionManual(req, project, service, accion);
  if (r.estado === 'hecha') return { ok: true };
  if (r.estado === 'sin_docker') return reply.code(503).send({ error: 'Docker no está disponible', code: 'sin_docker' });
  if (r.estado === 'sin_contenedor') return reply.code(409).send({ error: 'El servicio no se ha desplegado todavía.', code: 'sin_contenedor' });
  return reply.code(502).send({ error: 'Docker ha rechazado la operación. El detalle está en el panel.', code: 'operacion_fallida' });
}

function vistaClave(k: AgentesKeyRow) {
  return {
    id: k.id,
    name: k.name,
    prefix: k.prefix,
    perfil: k.perfil,
    status: estadoClave(k),
    projectId: k.project_id,
    dominio: k.dominio,
    createdAt: k.created_at,
    expiresAt: k.expires_at,
    lastUsedAt: k.last_used_at,
  };
}

/** El dominio del que cuelgan todas las webs de un proyecto (`propuestas.nubimio.com`), para proponerlo al crear la clave. */
function dominioComun(servicios: ServiceRow[]): string | null {
  const bases = new Set(servicios.flatMap(dominiosDe).map((d) => d.split('.').slice(1).join('.')));
  const [unica] = bases;
  return bases.size === 1 && DOMINIO_BASE.test(unica) ? unica : null;
}
