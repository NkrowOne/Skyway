/**
 * Panel de Nubimio: las claves de gestión (`skg_`) y las rutas propias del
 * panel de la web pública. El modelo de seguridad está en `gestionauth.ts`.
 *
 * Dos grupos de rutas con accesos opuestos:
 * - `/api/gestion-admin/keys`: administrar las claves desde el panel de
 *   Skyway. Crear y revocar exige sesión del navegador: ni un token `sky_` ni
 *   la propia clave de gestión pueden fabricarse otra credencial.
 * - `/api/gestion/*`: lo que solo pide el panel de Nubimio. Exigen una clave
 *   de gestión (`gestionAuth`); la cookie del panel y un token `sky_` no las
 *   abren. Responden solo metadatos: nunca variables, tokens, cadenas de
 *   conexión ni rutas de ficheros.
 */
import { inicioMesMadrid } from '../fechamadrid';
import { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { anyProviderConfigured } from '../aigateway';
import { audit } from '../audit';
import { currentUser, requireAdmin, requireSession } from '../auth';
import { brandName, canSendMail } from '../brandmail';
import { claveIp } from '../claveip';
import { getBillingProfile } from '../company';
import { config } from '../config';
import { cobradoDesde, cuadroDeMando } from '../cuadro';
import { facturasConSaldoPosible, getGestionKey, insertGestionKey, listGestionKeys, listProjects, listWorkspaces, revokeGestionKey } from '../db';
import { actorGestion, canjearTicketGestion, cerrarSesionGestion, crearSesionGestion, generateGestionKey, gestionAuth, hashGestion } from '../gestionauth';
import { MailwayPlan, mailwayConfigured, publicPanelUrl, workspaceExternalRef } from '../mailway';
import { MailwayClientConUso, listClientsConUsoWithin, listMailPlansWithin } from '../mailwayplanes';
import { awaitsPayment, listQuotes, paymentInstructions, quoteStatusCounts } from '../quotes';
import { workspaceQuotaSummary } from '../quota';
import { rateLimit } from '../ratelimit';
import { countNewRequests } from '../requests';
import { skywayPublicUrl } from '../sso';
import { UserRow } from '../types';
import { withTimeout } from '../util';
import { saldosDeFacturas } from '../saldofacturas';
import { isOverdue } from './accounting';
import { serviciosDeProyectos } from './portal';

/** Una para la web y otra para relevarla sin corte; el resto es margen. */
const MAX_CLAVES_VIVAS = 5;

/** Plazo de las consultas a Mailway: el panel espera la respuesta en pantalla. */
const MAILWAY_PLAZO_MS = 6000;

/**
 * Persona tal como la ve el panel de Nubimio. Skyway no guarda el nombre de
 * quien accede al panel: `name` es la parte local de su correo.
 */
function persona(user: UserRow): { id: string; email: string; name: string } {
  return { id: user.id, email: user.email, name: user.email.split('@')[0] || user.email };
}

function vistaClave(k: { id: string; name: string; prefix: string; revoked_at: number | null; created_at: number; last_used_at: number | null }) {
  return {
    id: k.id,
    name: k.name,
    prefix: k.prefix,
    status: k.revoked_at ? ('revoked' as const) : ('active' as const),
    createdAt: k.created_at,
    lastUsedAt: k.last_used_at,
  };
}

// ---------- correo de todas las cuentas ----------

interface CorreoDeCuenta {
  workspaceId: string;
  workspaceName: string;
  clientId: string;
  plan: { id: string; name: string } | null;
  suspended: boolean;
  domains: number;
  mailboxes: number;
  aliases: number;
  messagesLast30d: number;
}

function entero(v: unknown): number {
  return typeof v === 'number' && Number.isFinite(v) && v > 0 ? Math.floor(v) : 0;
}

function vistaPlan(p: MailwayPlan) {
  return {
    id: p.id,
    name: p.name,
    maxDomains: p.maxDomains,
    maxMailboxes: p.maxMailboxes,
    maxAliases: p.maxAliases ?? null,
    mailboxQuotaMb: p.mailboxQuotaMb,
  };
}

function correoDeCuentas(clientes: MailwayClientConUso[]): { accounts: CorreoDeCuenta[]; unlinked: number } {
  // El cliente de una cuenta es el que lleva su referencia externa; un cliente
  // con otra referencia (o sin ella) no es de ninguna cuenta de Skyway.
  const porReferencia = new Map<string, MailwayClientConUso>();
  for (const c of clientes) {
    if (typeof c.externalRef === 'string' && c.externalRef) porReferencia.set(c.externalRef, c);
  }
  const accounts: CorreoDeCuenta[] = [];
  const enlazados = new Set<string>();
  for (const ws of listWorkspaces()) {
    const c = porReferencia.get(workspaceExternalRef(ws.id));
    if (!c) continue;
    enlazados.add(c.id);
    const planId = typeof c.plan?.id === 'string' ? c.plan.id : (c.planId ?? '');
    accounts.push({
      workspaceId: ws.id,
      workspaceName: ws.name,
      clientId: c.id,
      plan: planId ? { id: planId, name: typeof c.plan?.name === 'string' ? c.plan.name : planId } : null,
      suspended: c.suspended === true,
      domains: entero(c.usage?.domains),
      mailboxes: entero(c.usage?.mailboxes),
      aliases: entero(c.usage?.aliases),
      messagesLast30d: entero(c.usage?.messagesLast30d),
    });
  }
  return { accounts, unlinked: clientes.filter((c) => !enlazados.has(c.id)).length };
}

export async function gestionRoutes(app: FastifyInstance): Promise<void> {
  // ---- Claves de gestión, desde el panel de Skyway ----
  app.register(async (admin) => {
    admin.addHook('preHandler', requireAdmin);

    admin.get('/api/gestion-admin/keys', async () => ({ keys: listGestionKeys().map(vistaClave) }));

    admin.post('/api/gestion-admin/keys', { preHandler: requireSession }, async (req, reply) => {
      const parsed = z.object({ name: z.string().trim().min(1, 'Indica un nombre para la clave.').max(80) }).safeParse(req.body ?? {});
      if (!parsed.success) return reply.code(400).send({ error: parsed.error.issues[0].message, code: 'validation' });
      if (listGestionKeys().filter((k) => !k.revoked_at).length >= MAX_CLAVES_VIVAS) {
        return reply
          .code(409)
          .send({ error: `No se pueden tener más de ${MAX_CLAVES_VIVAS} claves de gestión activas. Revoca alguna antes de crear otra.`, code: 'too_many_keys' });
      }
      const secret = generateGestionKey();
      const row = insertGestionKey({
        name: parsed.data.name,
        key_hash: hashGestion(secret),
        prefix: secret.slice(0, 12),
        created_by: currentUser(req)?.id ?? null,
      });
      audit(req, 'gestion_key_created', { type: 'gestion_key', id: row.id, detail: row.name });
      // El secreto solo sale aquí: que no se quede en ninguna caché.
      reply.header('Cache-Control', 'no-store');
      return reply.code(201).send({ key: vistaClave(row), secret });
    });

    admin.delete('/api/gestion-admin/keys/:id', { preHandler: requireSession }, async (req, reply) => {
      const { id } = req.params as { id: string };
      const row = getGestionKey(id);
      if (!row) return reply.code(404).send({ error: 'La clave no existe.', code: 'not_found' });
      revokeGestionKey(id);
      audit(req, 'gestion_key_revoked', { type: 'gestion_key', id, detail: row.name });
      return { ok: true };
    });
  });

  // ---- Rutas propias del panel de Nubimio (solo con clave de gestión) ----
  app.register(async (api) => {
    api.addHook('onRequest', gestionAuth);

    // Canjear accesos no es algo que el panel haga en bucle: 30 por minuto
    // bastan para que entre todo un equipo y acotan a quien pruebe tickets.
    const limiteAcceso = rateLimit({
      max: 30,
      windowMs: 60_000,
      key: (req) => `gestion-acceso:${req.gestion?.key.id ?? claveIp(req.ip)}`,
      code: 'rate_limited',
    });

    // Canjea el acceso de un solo uso que pidió un administrador desde su
    // sesión de Skyway (`POST /api/cuenta/panel`). Es la única ruta sin
    // `X-Gestion-Session`: su respuesta trae la sesión, que la web guardará en
    // la cookie de esa persona y enviará en cada petición.
    api.post('/api/gestion/acceso', { preHandler: limiteAcceso }, async (req, reply) => {
      const parsed = z.object({ ticket: z.string().max(200) }).safeParse(req.body ?? {});
      const user = parsed.success ? canjearTicketGestion(parsed.data.ticket) : null;
      if (!user) {
        return reply.code(401).send({ error: 'El acceso no es válido o ha caducado. Abre de nuevo el panel desde Skyway.', code: 'invalid_ticket' });
      }
      // Sin el ticket: aunque ya esté usado, no es un dato para el registro.
      audit(req, 'login_gestion', { type: 'user', id: user.id, detail: 'Panel de Nubimio' }, actorGestion(user, req.gestion!.key));
      const sesion = crearSesionGestion(req.gestion!.key, user);
      return { user: persona(user), epoch: user.session_epoch, session: sesion.session, sessionExpiresAt: sesion.expiresAt };
    });

    // Salir del panel: la sesión deja de valer aquí también, no solo la cookie
    // de la web. Idempotente.
    api.post('/api/gestion/salir', async (req) => {
      cerrarSesionGestion(req.gestion!);
      return { ok: true };
    });

    // Comprobación de la conexión y de la sesión, y lo que el panel necesita
    // para montar su menú: adónde enlazar y qué áreas tienen sentido.
    api.get('/api/gestion/ping', async (req) => {
      const mailway = mailwayConfigured();
      return {
        ok: true,
        version: config.version,
        brand: brandName(),
        user: persona(req.gestion!.user!),
        urls: { skyway: skywayPublicUrl() || null, mailway: mailway ? publicPanelUrl() : null },
        features: { mailway, ai: anyProviderConfigured(), mail: canSendMail() },
      };
    });

    // Cifras de la portada del panel. Cada una sale de la misma función que
    // usa su pantalla en Skyway, para que los dos paneles digan lo mismo.
    // Con `?cuadro=1` añade el cuadro de mando (`cuadro.ts`): el menú del panel
    // pide este resumen en cada página y no lo necesita.
    api.get('/api/gestion/resumen', async (req) => {
      const profile = getBillingProfile();
      const currency = profile.currency.toUpperCase();
      const termsDays = Number.isFinite(profile.paymentTermsDays) ? profile.paymentTermsDays : 30;
      const ahora = new Date();
      const inicioMes = inicioMesMadrid(ahora.getTime());

      const cuentas = listWorkspaces();
      const estados = quoteStatusCounts();
      // Pendiente de cobro de los presupuestos aceptados que esperan el pago
      // para empezar: lo mismo que se le pide al cliente al aceptar.
      let awaitingPaymentCents = 0;
      for (const q of listQuotes({ status: 'accepted' })) {
        if (!awaitsPayment(q) || q.currency.toUpperCase() !== currency) continue;
        awaitingPaymentCents += paymentInstructions(q)?.amountCents ?? 0;
      }

      // Los importes son de la moneda del perfil fiscal; una factura en otra
      // divisa cuenta en su número, no en la suma.
      const invoices = { draft: 0, issuedUnpaid: { count: 0, cents: 0 }, overdue: { count: 0, cents: 0 }, toRefund: { count: 0, cents: 0 }, paidThisMonthCents: cobradoDesde(inicioMes, currency) };
      const facturas = facturasConSaldoPosible();
      const saldos = saldosDeFacturas(facturas);
      for (const inv of facturas) {
        const propia = inv.currency.toUpperCase() === currency;
        if (inv.status === 'draft') invoices.draft += 1;
        const saldo = saldos.porCobrar.get(inv.id) ?? 0;
        if (saldo > 0) {
          invoices.issuedUnpaid.count += 1;
          if (propia) invoices.issuedUnpaid.cents += saldo;
          if (isOverdue(inv, termsDays, ahora.getTime())) {
            invoices.overdue.count += 1;
            if (propia) invoices.overdue.cents += saldo;
          }
        }
        const devolver = saldos.porDevolver.get(inv.id) ?? 0;
        if (devolver > 0) {
          invoices.toRefund.count += 1;
          if (propia) invoices.toRefund.cents += devolver;
        }
      }

      return {
        accounts: { total: cuentas.length, suspended: cuentas.filter((w) => w.status === 'suspended').length },
        quotes: { draft: estados.draft, sent: estados.sent, accepted: estados.accepted, awaitingPaymentCents },
        invoices,
        requests: { new: countNewRequests() },
        currency,
        ...((req.query as { cuadro?: string }).cuadro === '1' ? { cuadro: cuadroDeMando(currency, ahora.getTime()) } : {}),
      };
    });

    // El correo de todas las cuentas en una sola consulta a Mailway. Si no
    // está configurado o no responde, el panel sigue funcionando: 200 con las
    // listas vacías y el estado, nunca un 500.
    api.get('/api/gestion/correo', async () => {
      if (!mailwayConfigured()) {
        return { configured: false, status: 'not_configured' as const, plans: [], accounts: [], unlinked: 0 };
      }
      const leido = await withTimeout(
        Promise.all([listClientsConUsoWithin(MAILWAY_PLAZO_MS), listMailPlansWithin(MAILWAY_PLAZO_MS)]).then(([clientes, planes]) => ({ clientes, planes })),
        MAILWAY_PLAZO_MS,
        () => null,
      );
      if (!leido) {
        return {
          configured: true,
          status: 'unavailable' as const,
          error: 'No se ha podido consultar Mailway. Inténtalo de nuevo en unos minutos.',
          plans: [],
          accounts: [],
          unlinked: 0,
        };
      }
      return { configured: true, status: 'ok' as const, plans: leido.planes.map(vistaPlan), ...correoDeCuentas(leido.clientes) };
    });

    // Qué tiene alojado cada cuenta: proyectos, servicios y su plan con lo
    // usado. Solo metadatos; la configuración de un servicio no sale de aquí.
    api.get('/api/gestion/alojamiento', async () => {
      const proyectos = listProjects();
      const cuentas = listWorkspaces();
      const idsDeCuenta = new Set(cuentas.map((w) => w.id));
      // «type» es la clase que ve el cliente en su área (web, aplicación o base de datos).
      const vistas = new Map(
        serviciosDeProyectos(proyectos).map((p) => [
          p.id,
          { id: p.id, name: p.name, services: p.services.map((s) => ({ id: s.id, name: s.name, type: s.kind, status: s.status, domains: s.domains })) },
        ]),
      );
      const proyectosDe = (filtro: (workspaceId: string | null) => boolean) =>
        proyectos
          .filter((p) => filtro(p.workspace_id))
          .map((p) => vistas.get(p.id))
          .filter((p): p is NonNullable<typeof p> => !!p);

      return {
        accounts: cuentas.map((ws) => {
          const q = workspaceQuotaSummary(ws);
          return {
            workspaceId: ws.id,
            workspaceName: ws.name,
            status: ws.status,
            // Sin un plan contratado, `q.plan` es el predeterminado, que solo pone los límites.
            plan: q.plan ? { id: q.plan.id, name: q.plan.name, contracted: !!ws.plan_id, priceCents: q.plan.price_cents, currency: q.plan.currency, interval: q.plan.interval } : null,
            quota: q.quota,
            // Modo de consumo y tope real de la suma de límites (null en «sin tope»).
            consumption: q.consumption,
            usage: {
              cpuCores: q.allocation.cpuCores,
              memoryMb: q.allocation.memoryMb,
              diskMb: q.allocation.diskMb,
              projects: q.allocation.projects,
              services: q.allocation.services,
              members: q.allocation.members,
            },
            over: q.over,
            projects: proyectosDe((id) => id === ws.id),
          };
        }),
        // Proyectos sin cuenta (o con una que ya no existe): los de la casa.
        unassigned: proyectosDe((id) => !id || !idsDeCuenta.has(id)),
      };
    });
  });
}
