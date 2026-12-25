import fs from 'fs';
import os from 'os';
import { spawn } from 'child_process';
import { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { guardarSecreto, leerSecreto } from '../ajustessecretos';
import { currentUser, requireAdmin, requireAdminSinGestion, requireAuth, requireSession } from '../auth';
import { audit } from '../audit';
import { pideAprobacion } from '../borradosintoken';
import { conToken, exigeSesion, sesionOToken } from '../sinsesion';
import { tapaSecretos, VALOR_TAPADO } from '../valorestapados';
import { config } from '../config';
import { getProject, getSetting, setSetting } from '../db';
import { dockerDiskTotals, hostDisk } from '../disk';
import { dockerAvailable } from '../docker/client';
import { dockerErrorText } from '../docker/resources';
import { enEspera, INSTANCIA } from '../espera';
import { findOrphanBackups, findOrphanVolumes, OrphanVolume, purgeOrphans } from '../purge';
import { nixpacksAvailable } from '../deploy/builder';
import { channelsConfigured, claveIncidenciasGithub, dispatchToChannels, guardarClaveIncidenciasGithub, REPO_GITHUB_RE } from '../notify';
import { verifyGithubToken } from '../github/client';
import { DEFAULT_KEEP_IMAGES } from '../deploy/deployer';
import { refreshTraefikAcme } from '../tls';
import { esIpv6Publicable } from '../domains';
import { aplicarAislamiento, estadoAislamiento, MigracionEnCurso, revisarAislamiento } from '../aislamientored';
import { aislamientoActivo, conciliarYAnotar, fijarAislamiento, fijarProyectosElegidos, proyectosElegidos } from '../redesborde';
import { domainSchema } from './services';
import { registroScheduler } from '../schedulerregistro';
import {
  SYSTEM_BACKUP_RETENTION,
  createSystemBackup,
  deleteSystemBackup,
  listSystemBackups,
  pruneSystemBackups,
  resolveSystemBackupFile,
} from '../sysbackup';

/** Palabra que hay que escribir para eliminar datos sin proyecto. */
export const ORPHAN_CONFIRM_WORD = 'eliminar';

/** Tope de cada `docker … prune`: liberar espacio no debería llevar más. */
const PRUNE_TIMEOUT_MS = 5 * 60_000;

const SETTINGS_KEYS = [
  'rootDomain',
  'letsencryptEmail',
  'serverIp',
  'serverIpv6',
  'alertCpuPercent',
  'alertMemPercent',
  'alertSustainMinutes',
  'alertWebhookUrl',
  'alertDiscordUrl',
  'alertTelegramChat',
  'alertGithubRepo',
  'keepImages',
] as const;

/** Núcleos del host: no cambian en caliente, y `os.cpus()` construye la lista entera en cada llamada. */
const HOST_CPUS = os.cpus().length;

export async function systemRoutes(app: FastifyInstance): Promise<void> {
  // `instancia` y `enEspera`: así sabe un servidor si es él quien atiende el nombre del panel (`esperavigia.ts`).
  app.get('/api/health', async () => ({ ok: true, name: 'skyway', version: config.version, instancia: INSTANCIA, enEspera: enEspera() !== null }));

  app.register(async (secured) => {
    secured.addHook('preHandler', requireAuth);

    // Lo consulta cualquier usuario (el Layout pinta CPU/RAM), pero la ruta del
    // directorio de datos del host es detalle interno: solo la ve el admin.
    secured.get('/api/system', async (req) => ({
      version: config.version,
      docker: await dockerAvailable(),
      nixpacks: await nixpacksAvailable(),
      host: {
        platform: os.platform(),
        arch: os.arch(),
        cpus: HOST_CPUS,
        totalMem: os.totalmem(),
        freeMem: os.freemem(),
        load: os.loadavg().map((n) => Math.round(n * 100) / 100),
        uptime: os.uptime(),
      },
      disk: await hostDisk(),
      espera: enEspera(),
      ...(currentUser(req)?.role === 'admin' ? { dataDir: config.dataDir } : {}),
    }));

    // Diagnóstico del servidor, no de un proyecto ni de una cuenta.
    secured.get('/api/system/scheduler', { preHandler: requireAdminSinGestion }, async () => registroScheduler.resumen());

    /** Desglose de lo que ocupa Docker (imágenes, contenedores, volúmenes, caché). */
    secured.get('/api/system/docker-usage', { preHandler: requireAdmin }, async (_req, reply) => {
      if (!(await dockerAvailable())) return reply.code(503).send({ error: 'Docker no está disponible' });
      try {
        // Del mismo `df` cacheado (60 s) que usa Monitor: no un segundo `df` sin tope por petición.
        return await dockerDiskTotals();
      } catch (err: any) {
        return reply.code(503).send({ error: err?.message || 'No se pudo consultar el uso de Docker' });
      }
    });

    /** Libera espacio: imágenes colgantes y caché de build (nunca volúmenes). */
    secured.post('/api/system/prune', { preHandler: requireAdmin }, async (req, reply) => {
      if (!(await dockerAvailable())) return reply.code(503).send({ error: 'Docker no está disponible' });
      const run = (args: string[]) =>
        new Promise<string>((resolve) => {
          const p = spawn('docker', args, { stdio: ['ignore', 'pipe', 'pipe'] });
          let out = '';
          p.stdout.on('data', (c) => (out += c.toString()));
          p.stderr.on('data', (c) => (out += c.toString()));
          // Un daemon que se atasca borrando capas dejaba la petición colgada
          // sin límite; pasado el plazo se corta y se contesta con lo que hay.
          const timer = setTimeout(() => {
            try {
              p.kill('SIGKILL');
            } catch {
              /* ya terminó */
            }
            out += '\n(se interrumpió: la limpieza tardó demasiado)';
          }, PRUNE_TIMEOUT_MS);
          p.on('error', (e) => {
            clearTimeout(timer);
            resolve(`error: ${e.message}`);
          });
          p.on('exit', () => {
            clearTimeout(timer);
            resolve(out);
          });
        });
      const imageOut = await run(['image', 'prune', '-f']);
      const builderOut = await run(['builder', 'prune', '-f']);
      const reclaimed = [imageOut, builderOut]
        .map((o) => o.match(/Total reclaimed space:\s*(.+)/i)?.[1]?.trim())
        .filter(Boolean)
        .join(' + ') || '0B';
      audit(req, 'system_prune', { type: 'system', id: 'docker', detail: `liberado: ${reclaimed}` });
      return { ok: true, reclaimed };
    });

    // ---------- aislamiento de red ----------
    /**
     * Por dónde llega Traefik a cada servicio con dominio: la red de borde de
     * su proyecto o la compartida (`redesborde.ts`, `aislamientored.ts`).
     */
    secured.get('/api/system/red', { preHandler: requireAdmin }, async () => estadoAislamiento());

    /**
     * Activa o desactiva el aislamiento (`aislamiento`) y fija los proyectos
     * que se quedan en la red de plataforma (`plataforma`, la lista entera).
     * Las dos cosas abren la red compartida, donde los contenedores de un
     * proyecto alcanzan los de otro y el panel: solo con sesión de navegador,
     * no con un token. No recrea ningún contenedor; lo ya desplegado cambia
     * con «aplicar» o al desplegarse. A un proyecto recién marcado sí se le
     * conecta ya a la red de plataforma, para que recupere lo que tuviera en ella.
     */
    secured.put('/api/system/red', { preHandler: [requireAdmin, requireSession] }, async (req, reply) => {
      const body = z
        .object({
          aislamiento: z.boolean().optional(),
          plataforma: z.array(z.string().trim().min(1).max(64)).max(500).optional(),
        })
        .refine((b) => b.aislamiento !== undefined || b.plataforma !== undefined, 'Indica «aislamiento» o «plataforma».')
        .parse(req.body ?? {});
      if (body.plataforma !== undefined) {
        const desconocido = body.plataforma.find((id) => !getProject(id));
        if (desconocido) return reply.code(400).send({ error: 'Alguno de los proyectos indicados no existe.', code: 'invalid_project' });
      }
      let cambiado = false;
      if (body.aislamiento !== undefined && body.aislamiento !== aislamientoActivo()) {
        fijarAislamiento(body.aislamiento);
        audit(req, 'network_isolation_changed', { type: 'system', id: 'red', detail: body.aislamiento ? 'activado' : 'desactivado' });
        cambiado = true;
      }
      if (body.plataforma !== undefined) {
        const antes = new Set(proyectosElegidos());
        const ahora = new Set(body.plataforma);
        const anadidos = [...ahora].filter((id) => !antes.has(id));
        const quitados = [...antes].filter((id) => !ahora.has(id));
        if (anadidos.length > 0 || quitados.length > 0) {
          fijarProyectosElegidos([...ahora]);
          const nombres = (ids: string[]) => ids.map((id) => getProject(id)?.name ?? id).join(', ');
          audit(req, 'network_platform_projects_changed', {
            type: 'system',
            id: 'red',
            detail: [anadidos.length > 0 ? `añadidos: ${nombres(anadidos)}` : '', quitados.length > 0 ? `quitados: ${nombres(quitados)}` : '']
              .filter(Boolean)
              .join(' · ')
              .slice(0, 500),
          });
          cambiado = true;
        }
      }
      if (cambiado) {
        if (await dockerAvailable()) await conciliarYAnotar('cambio en el aislamiento de red');
        await revisarAislamiento();
      }
      return estadoAislamiento();
    });

    /**
     * Pasa a la red que les toca los servicios en marcha que aún no están en
     * ella (todos, o los de `serviceIds`): un despliegue por servicio con la
     * imagen que tiene en marcha, de uno en uno y en segundo plano.
     */
    secured.post('/api/system/red/aplicar', { preHandler: requireAdmin }, async (req, reply) => {
      const body = z
        .object({ serviceIds: z.array(z.string().trim().min(1).max(64)).max(2000).optional() })
        .parse(req.body ?? {});
      if (!(await dockerAvailable(true))) {
        return reply.code(503).send({ error: 'Docker no está disponible: no se ha cambiado nada.' });
      }
      try {
        const { total } = await aplicarAislamiento(body.serviceIds ? { serviceIds: body.serviceIds } : {});
        if (total > 0) {
          audit(req, 'network_isolation_applied', {
            type: 'system',
            id: 'red',
            detail: `${total} ${total === 1 ? 'servicio' : 'servicios'} · ${aislamientoActivo() ? 'a la red de su proyecto' : 'a la red compartida'}`,
          });
        }
        reply.code(total > 0 ? 202 : 200);
        return { total, estado: await estadoAislamiento() };
      } catch (err) {
        if (err instanceof MigracionEnCurso) return reply.code(409).send({ error: err.message });
        throw err;
      }
    });

    /** Vuelve a conectar Traefik a las redes de borde ahora, sin esperar a la revisión periódica. */
    secured.post('/api/system/red/conciliar', { preHandler: requireAdmin }, async (_req, reply) => {
      if (!(await dockerAvailable(true))) {
        return reply.code(503).send({ error: 'Docker no está disponible.' });
      }
      const resultado = await conciliarYAnotar('petición de un administrador');
      return { resultado, estado: await estadoAislamiento() };
    });

    // ---------- datos sin proyecto ----------
    /**
     * Volúmenes y copias de seguridad que dejaron proyectos o servicios ya
     * borrados (ver la regla en `purge.ts`). Solo el administrador y con
     * sesión de navegador: borrar datos no es algo que deba poder hacer un
     * token de API, ni siquiera el de un administrador. Listarlos, sí.
     */
    secured.get('/api/system/orphans', { preHandler: [requireAdmin, sesionOToken] }, async () => {
      const docker = await dockerAvailable();
      let volumes: OrphanVolume[] = [];
      let volumesError: string | null = null;
      if (docker) {
        try {
          volumes = await findOrphanVolumes();
        } catch (err) {
          volumesError = `No se ha podido consultar Docker: ${dockerErrorText(err)}`;
        }
      }
      return { docker, volumes, volumesError, backups: findOrphanBackups(), confirmWord: ORPHAN_CONFIRM_WORD };
    });

    /**
     * Elimina los datos sin proyecto indicados. El servidor vuelve a calcular
     * la lista y solo borra lo que sigue siendo huérfano; el resto vuelve en
     * `skipped` con el motivo. Cada borrado queda en la auditoría.
     */
    secured.post('/api/system/orphans/purge', { preHandler: [requireAdmin, requireSession] }, async (req, reply) => {
      const body = z
        .object({
          confirm: z.string().max(100).default(''),
          volumes: z.array(z.string().trim().min(1).max(255)).max(1000).default([]),
          backups: z.array(z.string().trim().min(1).max(64)).max(1000).default([]),
        })
        .parse(req.body ?? {});
      if (body.confirm.trim().toLowerCase() !== ORPHAN_CONFIRM_WORD) {
        return reply.code(400).send({ error: `Escribe «${ORPHAN_CONFIRM_WORD}» para confirmar. No se ha eliminado nada.` });
      }
      if (body.volumes.length === 0 && body.backups.length === 0) {
        return reply.code(400).send({ error: 'Indica qué volúmenes o copias de seguridad quieres eliminar.' });
      }
      if (body.volumes.length > 0 && !(await dockerAvailable(true))) {
        return reply.code(503).send({ error: 'Docker no está disponible: no se ha eliminado nada.' });
      }
      const result = await purgeOrphans({ volumes: body.volumes, backups: body.backups }, (kind, _name, detail) => {
        audit(req, kind === 'volume' ? 'orphan_volume_deleted' : 'orphan_backup_deleted', {
          type: 'system',
          id: kind === 'volume' ? 'docker' : 'backups',
          detail,
        });
      });
      return result;
    });

    secured.get('/api/settings', { preHandler: requireAdmin }, async (req) => {
      const out: Record<string, string | boolean | null> = {};
      for (const key of SETTINGS_KEYS) out[key] = getSetting(key);
      // La dirección de estos dos canales es su clave: quien la tiene escribe en ellos.
      if (tapaSecretos(req)) for (const key of ['alertWebhookUrl', 'alertDiscordUrl']) if (out[key]) out[key] = VALOR_TAPADO;
      out.hasGithubToken = !!leerSecreto('githubToken');
      out.hasTelegramToken = !!leerSecreto('alertTelegramToken');
      // La clave de las incidencias nunca sale: solo si está puesta.
      out.hasGithubIssuesToken = !!claveIncidenciasGithub();
      // El correo con el que Traefik se registra en Let's Encrypt (del .env del
      // servidor), que es el que decide si se emiten certificados (ver tls.ts).
      const acme = await refreshTraefikAcme();
      return {
        settings: out,
        traefikAcme: { status: acme.status, email: acme.email },
        defaults: { keepImages: DEFAULT_KEEP_IMAGES },
      };
    });

    secured.put('/api/settings', { preHandler: requireAdmin }, async (req, reply) => {
      const body = z
        .object({
          // Del dominio raíz salen los subdominios que el panel propone para
          // los servicios, y esos acaban en reglas Host() de Traefik.
          rootDomain: z.union([domainSchema, z.literal('')]).optional(),
          letsencryptEmail: z.union([z.string().trim().email(), z.literal('')]).optional(),
          serverIp: z.union([z.string().trim().regex(/^\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3}$/, 'IP inválida'), z.literal('')]).optional(),
          // Solo para dar por buenos los AAAA que apuntan a este servidor: si
          // no se indica, cualquier AAAA de un dominio se trata como ajeno.
          serverIpv6: z
            .union([
              z
                .string()
                .trim()
                .toLowerCase()
                .refine(esIpv6Publicable, 'IPv6 no válida: indica la dirección pública, sin identificador de zona («%eth0»).'),
              z.literal(''),
            ])
            .optional(),
          githubToken: z.string().trim().optional(),
          alertCpuPercent: z.union([z.coerce.number().min(10).max(100), z.literal('')]).optional(),
          alertMemPercent: z.union([z.coerce.number().min(10).max(100), z.literal('')]).optional(),
          alertSustainMinutes: z.union([z.coerce.number().min(1).max(120), z.literal('')]).optional(),
          alertWebhookUrl: z.union([z.string().trim().url(), z.literal('')]).optional(),
          alertDiscordUrl: z.union([z.string().trim().url(), z.literal('')]).optional(),
          alertTelegramToken: z.string().trim().optional(),
          alertTelegramChat: z.string().trim().optional(),
          alertGithubRepo: z.union([z.string().trim().regex(REPO_GITHUB_RE, 'Indica el repositorio como «propietario/nombre».'), z.literal('')]).optional(),
          alertGithubIssuesToken: z.string().trim().max(400).optional(),
          // Versiones por servicio cuya imagen se conserva para volver a ellas.
          keepImages: z.union([z.string(), z.number()]).optional(),
        })
        .parse(req.body);
      // Quien cambia los canales deja de avisar a la administración de lo que hace.
      if (conToken(req) && Object.keys(body).some((k) => k.startsWith('alert'))) return exigeSesion(reply, 'Cambiar los avisos');
      const keepImages = body.keepImages === undefined ? undefined : String(body.keepImages).trim();
      if (keepImages !== undefined && keepImages !== '' && !(/^\d{1,2}$/.test(keepImages) && Number(keepImages) >= 1 && Number(keepImages) <= 50)) {
        return reply.code(400).send({ error: 'Las versiones conservadas por servicio deben ser un número entre 1 y 50.', code: 'invalid_keep_images' });
      }

      const setIf = (key: string, value: string | number | undefined) => {
        if (value !== undefined) setSetting(key, value === '' ? null : String(value));
      };
      setIf('rootDomain', body.rootDomain);
      setIf('letsencryptEmail', body.letsencryptEmail);
      setIf('serverIp', body.serverIp);
      setIf('serverIpv6', body.serverIpv6);
      if (body.githubToken !== undefined) guardarSecreto('githubToken', body.githubToken);
      setIf('alertCpuPercent', body.alertCpuPercent);
      setIf('alertMemPercent', body.alertMemPercent);
      setIf('alertSustainMinutes', body.alertSustainMinutes);
      setIf('alertWebhookUrl', body.alertWebhookUrl);
      setIf('alertDiscordUrl', body.alertDiscordUrl);
      if (body.alertTelegramToken !== undefined) guardarSecreto('alertTelegramToken', body.alertTelegramToken);
      setIf('alertTelegramChat', body.alertTelegramChat);
      setIf('alertGithubRepo', body.alertGithubRepo);
      if (body.alertGithubIssuesToken !== undefined) guardarClaveIncidenciasGithub(body.alertGithubIssuesToken);
      setIf('keepImages', keepImages);
      audit(req, 'settings_updated');
      return { ok: true };
    });

    /** Valida el token de GitHub: el guardado, o uno pasado para probar antes de guardar. */
    secured.post('/api/settings/github/test', { preHandler: requireAdmin }, async (req, reply) => {
      const body = z.object({ token: z.string().trim().optional() }).parse(req.body ?? {});
      const token = body.token || leerSecreto('githubToken');
      if (!token) return reply.code(400).send({ error: 'No hay ningún token de GitHub configurado' });
      try {
        const identity = await verifyGithubToken(token);
        return { ok: true, ...identity };
      } catch (err: any) {
        return reply.code(502).send({ error: err?.message || 'No se pudo validar el token' });
      }
    });

    /** Elimina el token de GitHub guardado. */
    secured.delete('/api/settings/github', { preHandler: requireAdmin }, async (req) => {
      guardarSecreto('githubToken', null);
      audit(req, 'github_token_removed', { type: 'system', id: 'github' });
      return { ok: true };
    });

    // ---------- backups del propio panel (skyway.db) ----------
    /** Lista los snapshots de la base de datos del panel. */
    secured.get('/api/system/backups', { preHandler: requireAdmin }, async () => ({
      backups: listSystemBackups(),
      retention: SYSTEM_BACKUP_RETENTION,
      dataDir: config.dataDir,
    }));

    /** Crea un snapshot ahora (en otro hilo, consistente con la BD en uso). */
    secured.post('/api/system/backups', { preHandler: requireAdmin }, async (req, reply) => {
      try {
        const backup = await createSystemBackup();
        pruneSystemBackups();
        audit(req, 'system_backup_created', { type: 'system', id: 'skyway-db', detail: backup.file });
        reply.code(201);
        return { backup };
      } catch (err: any) {
        return reply.code(500).send({ error: err?.message || 'No se pudo crear el backup del panel' });
      }
    });

    /**
     * Descarga un snapshot (para guardarlo fuera del servidor). Exige sesión de
     * navegador: la copia lleva en claro los secretos que la API nunca
     * devuelve (el token de Cloudflare del operador, el de Mailway, el de
     * GitHub…), y un token de API de administrador —el de una automatización o
     * uno robado— no debe poder llevárselos. Crearla, listarla y borrarla sí
     * se puede con token: no sacan nada del servidor.
     */
    secured.get('/api/system/backups/:file/download', { preHandler: [requireAdmin, requireSession] }, async (req, reply) => {
      const { file } = req.params as { file: string };
      const full = resolveSystemBackupFile(file);
      if (!full) return reply.code(404).send({ error: 'Backup no encontrado' });
      audit(req, 'system_backup_downloaded', { type: 'system', id: 'skyway-db', detail: file });
      reply.header('Content-Disposition', `attachment; filename="${file}"`);
      reply.type('application/octet-stream');
      return reply.send(fs.createReadStream(full));
    });

    secured.delete('/api/system/backups/:file', { preHandler: requireAdmin }, async (req, reply) => {
      const { file } = req.params as { file: string };
      if (pideAprobacion(req, reply, 'borrar_copia_panel')) return reply;
      if (!deleteSystemBackup(file)) return reply.code(404).send({ error: 'Backup no encontrado' });
      audit(req, 'system_backup_deleted', { type: 'system', id: 'skyway-db', detail: file });
      return { ok: true };
    });

    /** Envía una notificación de prueba a los canales configurados. */
    secured.post('/api/settings/alerts/test', { preHandler: requireAdmin }, async (_req, reply) => {
      const channels = channelsConfigured();
      if (channels.length === 0) {
        return reply.code(400).send({ error: 'No hay ningún canal configurado. Guarda primero los ajustes.' });
      }
      const failures = await dispatchToChannels({
        severity: 'info',
        title: 'Notificación de prueba',
        message: 'Si recibes este mensaje, Skyway puede enviarte avisos por este canal.',
        prueba: true,
      });
      return { ok: failures.length === 0, channels, failures };
    });
  });
}
