/**
 * Conexiones: todo lo que Skyway usa de otros servicios, en una sola lista. De
 * cada una dice para qué sirve, en qué estado está y dónde se cambia. Nunca
 * lleva una clave, ni entera ni en parte.
 *
 * - Que haya algo guardado no significa que funcione: el estado sale de
 *   preguntar al servicio. Ninguna comprobación gasta, envía ni cambia nada.
 * - Se repite cada seis horas y en cuanto cambia el ajuste, que se reconoce por
 *   la huella de lo guardado: el resultado de una clave anterior no vale.
 * - Lo opcional sin configurar no es un aviso: es una elección.
 * - Las conexiones que ya avisan de sus fallos por su cuenta (copias, saldo de
 *   Dondominio, buzones) solo enseñan aquí el resultado.
 */
import crypto from 'node:crypto';
import { AI_PROVIDERS, ajustesDeProveedor, anyProviderConfigured, getProviderApiKey, probarProveedor, providerLabel } from './aiproviders';
import { AJUSTES_SECRETOS, leerSecreto, secretoIlegible } from './ajustessecretos';
import { fireAlert } from './alerts';
import { vistaBuzones } from './captacionrespuestas';
import { CLOUDFLARE_SETTING, cloudflareConfigView, probarTokenCloudflare } from './cloudflareconfig';
import { getSmtpSettings, getStripeKeyMode, getStripeSecretKey, getStripeWebhookSecret } from './company';
import { ALERTA_COPIAS_ATRASADAS, ALERTA_COPIAS_FALLIDAS, situacionCopias } from './copiasexternas';
import { getMailTransport, getMailwaySender, mailReady, mailwayReady } from './correo';
import { getSetting, negocioAll, negocioGet, resolveAlertsByDedupe, setSetting } from './db';
import { githubAppConfig, probarGithubApp } from './github/app';
import { verifyGithubToken } from './github/client';
import { AJUSTES_IA_INTERNA, estadoIaInterna, paradaIaInterna, probarIaInterna } from './iainterna';
import { estadoRobinson } from './listarobinson';
import { MAILWAY_SETTING, getInfo, mailwayConfigured } from './mailway';
import { channelsConfigured, probarCanales } from './notify';
import { ClaveRechazada, probarClave } from './probarclave';
import { parseProvision } from './provision';
import { credencialesQonto, leerOrganizacion, qontoConectado } from './qonto';
import { SECRETO, probarDondominio, probarRegistroCloudflare, saldoDondominio, vistaAjustesRegistrador } from './registrador';
import { vistaAjustesRespuestas } from './respuestascorreo';
import { STRIPE_API, cabeceras } from './stripe';
import { safeParse } from './util';
import { hayTokenWhatsapp, leerAjustesWhatsapp } from './whatsappavisos';

export type GrupoConexion = 'ia' | 'cobros' | 'correo' | 'dominios' | 'plataforma';
/**
 * `sin_comprobar`: guardada, pero aún no se ha preguntado al servicio.
 * `falta`: sin ella hay algo que no funciona. `opcional`: sin configurar y no pasa nada.
 */
export type EstadoConexion = 'conectada' | 'pruebas' | 'sin_comprobar' | 'error' | 'falta' | 'opcional';

export interface Conexion {
  id: string;
  grupo: GrupoConexion;
  nombre: string;
  para: string;
  estado: EstadoConexion;
  /** Qué hay conectado o, si falla, el motivo. */
  detalle: string | null;
  comprobadaEn: number | null;
  /** Ruta del panel donde se cambia. */
  enlace: string;
}

/** Lo que se sabe de una conexión configurada sin salir a la red. */
interface Lectura {
  detalle?: string | null;
  problema?: string | null;
  pruebas?: boolean;
  /** De las que se comprueban solas en otro módulo. */
  comprobadaEn?: number | null;
}

interface Ficha {
  id: string;
  grupo: GrupoConexion;
  nombre: string;
  para: string;
  enlace: string;
  necesaria: () => boolean;
  /** Sin configurar no sale en la lista: ofrecerla confundiría. */
  soloSiHay?: true;
  /** null: sin configurar. */
  leer: () => Lectura | null;
  prueba?: Prueba;
  /** De las que se comprueban en otro módulo: cómo preguntar sin guardar ni avisar. */
  preguntar?: () => Promise<unknown>;
}

interface Prueba {
  /** Pregunta al servicio. Lanza el motivo si no contesta bien. */
  hacer: () => Promise<unknown>;
  /** Los ajustes de los que depende: si cambian, el resultado anterior no vale. */
  ajustes: readonly string[];
  /** Si se rechaza la clave no se avisa: ya lo hace quien la usa o no deja de funcionar nada. */
  sinAviso?: true;
  /** Qué hacer si se rechaza la clave, cuando no basta con decir que no vale. */
  siRechaza?: string;
}

// ---------------------------------------------------------------------------
// Qué se vende: decide qué hace falta
// ---------------------------------------------------------------------------

const productos = () => negocioAll<{ category: string; provision: string }>('SELECT category, provision FROM catalog_products WHERE active = 1 AND archived = 0 LIMIT 500');

export const vendeIa = (): boolean =>
  productos().some((p) => p.category === 'ia') || !!negocioGet<{ uno: number }>('SELECT 1 AS uno FROM workspaces WHERE ai_enabled = 1 LIMIT 1');

const vendeDominio = (extension: string): boolean =>
  productos().some((p) => {
    const activa = parseProvision(safeParse<unknown>(p.provision, null));
    return activa.kind === 'domain' && activa.extension === extension;
  });

// ---------------------------------------------------------------------------
// Las conexiones
// ---------------------------------------------------------------------------

const siempre = () => true;
const nunca = () => false;
const CANALES: Record<string, string> = { telegram: 'Telegram', discord: 'Discord', webhook: 'webhook', github: 'GitHub' };

const claveActiva = (tabla: 'portal_keys' | 'gestion_keys') =>
  negocioGet<{ n: number; uso: number | null }>(`SELECT COUNT(*) AS n, MAX(last_used_at) AS uso FROM ${tabla} WHERE revoked_at IS NULL`)!;

function leerCopias(): Lectura | null {
  const { instalada, estadoIlegible, estado } = situacionCopias();
  if (estadoIlegible) return { problema: 'No se ha podido leer su estado.' };
  if (!instalada) return null;
  const alerta = negocioGet<{ title: string }>('SELECT title FROM alerts WHERE resolved_at IS NULL AND type IN (?, ?) ORDER BY ts DESC LIMIT 1', ALERTA_COPIAS_ATRASADAS, ALERTA_COPIAS_FALLIDAS);
  const fin = Date.parse(estado?.ultimaCorrecta?.fin ?? '');
  return { problema: alerta?.title, comprobadaEn: Number.isFinite(fin) ? fin : null };
}

function leerWeb(): Lectura | null {
  const area = claveActiva('portal_keys');
  const panel = claveActiva('gestion_keys');
  if (area.n === 0 && panel.n === 0) return null;
  const falta = area.n === 0 ? 'Falta la clave del Área de clientes.' : panel.n === 0 ? 'Falta la clave del panel.' : null;
  return { problema: falta, comprobadaEn: Math.max(area.uso ?? 0, panel.uso ?? 0) || null };
}

const FICHAS: readonly Ficha[] = [
  ...AI_PROVIDERS.map(
    (p): Ficha => ({
      id: `ia_${p}`,
      grupo: 'ia',
      nombre: providerLabel(p),
      para: 'IA de los clientes',
      enlace: '/accounting?tab=ia#gateway',
      // Basta con uno de los tres.
      necesaria: () => !anyProviderConfigured() && vendeIa(),
      leer: () => (getProviderApiKey(p) ? {} : null),
      prueba: { hacer: () => probarProveedor(p), ajustes: ajustesDeProveedor(p) },
    }),
  ),
  {
    id: 'ia_interna',
    grupo: 'ia',
    nombre: 'IA interna',
    para: 'Resumen y borrador de las respuestas',
    enlace: '/accounting?tab=ia#ia-interna',
    necesaria: nunca,
    leer: () => {
      const parada = paradaIaInterna();
      if (parada?.code === 'sin_clave') return null;
      return { detalle: estadoIaInterna().origen === 'clientes' ? 'Con la clave de los clientes' : 'Con su propia clave', problema: parada?.message };
    },
    prueba: { hacer: probarIaInterna, ajustes: [...AJUSTES_IA_INTERNA, ...ajustesDeProveedor('anthropic')], sinAviso: true },
  },
  {
    id: 'stripe',
    grupo: 'cobros',
    nombre: 'Stripe',
    para: 'Cobro con tarjeta',
    enlace: '/accounting?tab=ajustes#stripe',
    necesaria: nunca,
    leer: () =>
      getStripeSecretKey() ? { pruebas: getStripeKeyMode() === 'test', problema: getStripeWebhookSecret() ? null : 'Falta el secreto del webhook.' } : null,
    prueba: {
      // Una clave restringida puede no tener permiso para leer el saldo, y aun así vale.
      hacer: () => probarClave('Stripe', `${STRIPE_API}/balance`, { headers: cabeceras(getStripeSecretKey()!), rechazo: [401], admite: [403] }),
      ajustes: ['stripeSecretKey'],
    },
  },
  {
    id: 'qonto',
    grupo: 'cobros',
    nombre: 'Qonto',
    para: 'Aviso de las transferencias recibidas',
    enlace: '/accounting?tab=ajustes#qonto',
    necesaria: nunca,
    leer: () => (qontoConectado() ? {} : null),
    prueba: { hacer: () => leerOrganizacion(credencialesQonto()!), ajustes: ['qontoLogin', 'qontoSecretKey'] },
  },
  {
    id: 'mailway',
    grupo: 'correo',
    nombre: 'Correo (Mailway)',
    para: 'Buzones de los clientes',
    enlace: '/settings#mailway',
    necesaria: siempre,
    leer: () => (mailwayConfigured() ? {} : null),
    prueba: { hacer: () => getInfo({ fresh: true }), ajustes: [MAILWAY_SETTING.baseUrl, MAILWAY_SETTING.token, MAILWAY_SETTING.serviceId] },
  },
  {
    id: 'correo_saliente',
    grupo: 'correo',
    nombre: 'Correo saliente',
    para: 'Presupuestos, facturas y avisos',
    enlace: '/settings#correo',
    necesaria: siempre,
    leer: () => {
      if (!mailReady()) return null;
      const porMailway = getMailTransport() === 'mailway' && mailwayReady();
      return { detalle: porMailway ? (getMailwaySender().senderEmail ?? 'Mailway') : (getSmtpSettings()?.from ?? 'SMTP') };
    },
  },
  ...vistaDeBuzones(),
  {
    id: 'lista_robinson',
    grupo: 'correo',
    nombre: 'Lista Robinson',
    para: 'Consulta antes de escribir a un negocio',
    enlace: '/client-area#lista-robinson',
    necesaria: nunca,
    // Sin `prueba`: cada petición a este servicio se cobra. Vale lo que respondió a la última.
    leer: () => {
      const { configurada, problema, comprobadaEn } = estadoRobinson();
      return configurada ? { problema, comprobadaEn } : null;
    },
  },
  {
    id: 'buzon_dominios',
    grupo: 'correo',
    nombre: 'Buzón de las altas',
    para: 'Dominio que elige cada cliente',
    enlace: '/settings#dominios',
    necesaria: nunca,
    leer: () => {
      const v = vistaAjustesRespuestas();
      return v.configurado ? { detalle: v.buzon } : null;
    },
  },
  {
    id: 'cloudflare_dns',
    grupo: 'dominios',
    nombre: 'Cloudflare (DNS automático)',
    para: 'DNS de los dominios de los servicios',
    enlace: '/settings#cloudflare',
    necesaria: nunca,
    leer: () => {
      const v = cloudflareConfigView();
      return v.configured ? { detalle: v.zones ? `${v.zones.total} ${v.zones.total === 1 ? 'dominio' : 'dominios'}` : null } : null;
    },
    prueba: { hacer: () => probarTokenCloudflare({}), ajustes: [CLOUDFLARE_SETTING.token] },
  },
  {
    id: 'cloudflare_registro',
    grupo: 'dominios',
    nombre: 'Cloudflare (compra de dominios)',
    para: 'Compra de los .com y zona DNS de los .es',
    enlace: '/settings#dominios',
    necesaria: () => vendeDominio('com') || vendeDominio('es'),
    leer: () => (vistaAjustesRegistrador().cloudflare.configurado ? {} : null),
    prueba: { hacer: probarRegistroCloudflare, ajustes: ['registrador.ajustes', SECRETO.cloudflare] },
  },
  {
    id: 'dondominio',
    grupo: 'dominios',
    nombre: 'Dondominio (dominios .es)',
    para: 'Compra y renovación de los .es',
    enlace: '/settings#dominios',
    necesaria: () => vendeDominio('es'),
    leer: () => {
      const { configurado, saldo, saldoError } = vistaAjustesRegistrador().dondominio;
      if (!configurado) return null;
      const euros = saldo && new Intl.NumberFormat('es-ES', { style: 'currency', currency: 'EUR' }).format(saldo.cents / 100);
      return { detalle: euros && `Saldo: ${euros}`, problema: saldoError, comprobadaEn: saldo?.leidoAt };
    },
    preguntar: probarDondominio,
  },
  {
    id: 'github',
    grupo: 'plataforma',
    nombre: 'GitHub',
    para: 'Código de las webs',
    enlace: '/settings#github',
    necesaria: siempre,
    leer: () => {
      const app = githubAppConfig();
      return app || leerSecreto('githubToken') ? { detalle: app?.name ?? 'Con el token global' } : null;
    },
    prueba: {
      hacer: async () => {
        if (githubAppConfig()) return probarGithubApp();
        await verifyGithubToken(leerSecreto('githubToken') ?? '');
      },
      ajustes: ['githubAppId', 'githubAppPrivateKey', 'githubToken'],
    },
  },
  {
    // Aparte: con la aplicación conectada, un token antiguo que ya no vale taparía un fallo de la aplicación.
    // Tampoco avisa: sin él no deja de funcionar nada, y si un repositorio lo necesita, avisa su despliegue.
    id: 'github_token',
    grupo: 'plataforma',
    nombre: 'Token global de GitHub',
    para: 'Repositorios sin la aplicación de GitHub',
    enlace: '/settings#github-token',
    necesaria: nunca,
    soloSiHay: true,
    leer: () => (githubAppConfig() && leerSecreto('githubToken') ? {} : null),
    prueba: {
      hacer: () => verifyGithubToken(leerSecreto('githubToken') ?? ''),
      ajustes: ['githubAppId', 'githubToken'],
      sinAviso: true,
      siRechaza: 'Ya no es válido. Si no lo necesitas, elimínalo.',
    },
  },
  {
    id: 'avisos',
    grupo: 'plataforma',
    nombre: 'Canal de avisos',
    para: 'Aviso inmediato de una avería',
    enlace: '/settings#avisos',
    necesaria: siempre,
    leer: () => {
      const canales = channelsConfigured();
      return canales.length > 0 ? { detalle: canales.map((c) => CANALES[c] ?? c).join(', ') } : null;
    },
    prueba: { hacer: probarCanales, ajustes: ['alertTelegramToken', 'alertTelegramChat', 'alertDiscordUrl', 'alertWebhookUrl', 'alertGithubRepo', 'alertGithubIssuesToken'] },
  },
  { id: 'copias', grupo: 'plataforma', nombre: 'Copias externas', para: 'Copia diaria fuera del servidor', enlace: '/settings#copias-externas', necesaria: siempre, leer: leerCopias },
  { id: 'web', grupo: 'plataforma', nombre: 'Web de Nubimio', para: 'Área de clientes y panel', enlace: '/client-area#claves', necesaria: siempre, leer: leerWeb },
  {
    id: 'whatsapp',
    grupo: 'plataforma',
    nombre: 'WhatsApp',
    para: 'Atención a los clientes',
    enlace: '/whatsapp',
    necesaria: nunca,
    leer: () => {
      const { activo } = leerAjustesWhatsapp();
      if (!hayTokenWhatsapp()) return activo ? { problema: 'Falta la clave de Meta.' } : null;
      return { detalle: activo ? null : 'Sin activar' };
    },
  },
];

/** Los buzones que se leen cada diez minutos: su estado ya lo lleva `captacionrespuestas.ts`. */
function vistaDeBuzones(): Ficha[] {
  const textos = { captacion: ['Buzón de captación', 'Respuestas de los negocios'], soporte: ['Buzón general', 'Mensajes de cualquier persona'], clientes: ['Buzón de clientes', 'Cambios, facturas y soporte'] } as const;
  return (['captacion', 'soporte', 'clientes'] as const).map((uso) => ({
    id: `buzon_${uso}`,
    grupo: 'correo',
    nombre: textos[uso][0],
    para: textos[uso][1],
    enlace: '/client-area#buzones',
    necesaria: nunca,
    leer: () => {
      const v = vistaBuzones().find((b) => b.uso === uso);
      return v?.buzon ? { detalle: v.buzon, problema: v.error, comprobadaEn: v.leidoAt } : null;
    },
  }));
}

// ---------------------------------------------------------------------------
// Comprobaciones
// ---------------------------------------------------------------------------

const AJUSTE = 'conexiones.comprobadas';
const CADA_MS = 6 * 3_600_000;
/** Tras un fallo se repite antes: un corte del servicio no debe quedarse medio día en rojo. */
const TRAS_FALLO_MS = 3_600_000;
const MAX_TEXTO = 160;

interface Comprobacion {
  huella: string;
  at: number;
  error: string | null;
}

const comprobaciones = (): Record<string, Comprobacion | undefined> => safeParse<Record<string, Comprobacion>>(getSetting(AJUSTE), {}) ?? {};

/** Cambia cuando cambia lo guardado. Los secretos ya están cifrados y aquí solo entra su resumen. */
const huella = (ajustes: readonly string[]): string =>
  crypto.createHash('sha256').update(JSON.stringify(ajustes.map((a) => getSetting(a)))).digest('hex').slice(0, 16);

const claveAviso = (id: string): string => `conexion:${id}`;

/** El servicio ha dicho que no con esa clave. Un corte de red no cuenta: se pasa con el tiempo. */
function esRechazo(e: unknown): boolean {
  if (e instanceof ClaveRechazada) return true;
  const { status, httpStatus, tipo, kind } = (e ?? {}) as { status?: unknown; httpStatus?: unknown; tipo?: unknown; kind?: unknown };
  return [status, httpStatus].some((s) => s === 401 || s === 403) || tipo === 'auth' || kind === 'auth';
}

function leer(f: Ficha): Lectura | null {
  try {
    return f.leer();
  } catch (err) {
    // Un dato roto de una conexión no puede dejar sin las demás.
    console.warn(`[conexiones] no se ha podido leer «${f.id}»: ${err instanceof Error ? err.message : String(err)}`);
    return { problema: 'No se ha podido leer su estado.' };
  }
}

/** Resultado que vale para lo guardado ahora; null si no se ha comprobado desde que cambió. */
function vigente(f: Ficha, hechas: Record<string, Comprobacion | undefined>): Comprobacion | null {
  const c = hechas[f.id];
  return c && f.prueba && c.huella === huella(f.prueba.ajustes) ? c : null;
}

/** Hay una clave guardada que no se puede descifrar: quien la usa la da por ausente, pero no es lo mismo que no tenerla. */
const ilegible = (f: Ficha): boolean => AJUSTES_SECRETOS.some((a) => f.prueba?.ajustes.includes(a) && secretoIlegible(a));

export function listarConexiones(): Conexion[] {
  const hechas = comprobaciones();
  return FICHAS.flatMap((f): Conexion | [] => {
    const { id, grupo, nombre, para, enlace } = f;
    const l = leer(f) ?? (ilegible(f) ? { problema: 'La clave guardada no se puede leer.' } : null);
    if (!l && f.soloSiHay) return [];
    if (!l) return { id, grupo, nombre, para, enlace, estado: f.necesaria() ? 'falta' : 'opcional', detalle: null, comprobadaEn: null };
    const c = vigente(f, hechas);
    const problema = l.problema || c?.error || null;
    return {
      id,
      grupo,
      nombre,
      para,
      enlace,
      estado: problema ? 'error' : f.prueba && !c ? 'sin_comprobar' : l.pruebas ? 'pruebas' : 'conectada',
      detalle: (problema ?? l.detalle ?? null)?.slice(0, MAX_TEXTO) ?? null,
      comprobadaEn: l.comprobadaEn ?? c?.at ?? null,
    };
  });
}

/** Dónde se arregla una alerta de este módulo, por su clave (`conexion:<id>`). */
export const enlaceDeConexion = (dedupe: string | null): string | null => FICHAS.find((f) => claveAviso(f.id) === dedupe)?.enlace ?? null;

function motivoDe(e: unknown, prueba?: Prueba): string {
  const motivo = esRechazo(e) ? (prueba?.siRechaza ?? 'La clave no es válida o no tiene permiso.') : (e instanceof Error && e.message) || 'El servicio no ha respondido.';
  return motivo.slice(0, MAX_TEXTO);
}

async function comprobar(f: Ficha, prueba: Prueba, ahora: number): Promise<void> {
  const antes = huella(prueba.ajustes);
  let error: string | null = null;
  let rechazada = false;
  try {
    await prueba.hacer();
  } catch (e) {
    rechazada = esRechazo(e);
    error = motivoDe(e, prueba);
  }
  // Leer y escribir va seguido, sin esperas en medio: las que acaban a la vez no se pisan.
  setSetting(AJUSTE, JSON.stringify({ ...comprobaciones(), [f.id]: { huella: antes, at: ahora, error } satisfies Comprobacion }));
  if (!error || prueba.sinAviso) resolveAlertsByDedupe(claveAviso(f.id));
  else if (rechazada) {
    fireAlert({ severity: 'warning', type: 'conexion', title: `Clave rechazada: ${f.nombre}`, message: `${f.para}: la clave no es válida o no tiene permiso.`, dedupeKey: claveAviso(f.id) });
  }
}

let enMarcha: Promise<void> = Promise.resolve();

/** Comprueba las configuradas que elija `toca`. De una en una pasada: la siguiente espera a la que esté en marcha. */
function comprobarLas(toca: (f: Ficha) => boolean, ahora: number): Promise<void> {
  enMarcha = enMarcha.catch(() => undefined).then(async () => {
    await Promise.all(FICHAS.map((f) => (f.prueba && leer(f) && toca(f) ? comprobar(f, f.prueba, ahora) : null)));
  });
  return enMarcha;
}

/** Las vuelve a comprobar todas ahora. El saldo de Dondominio también, que lleva su propio registro. */
export async function comprobarConexiones(ahora = Date.now()): Promise<void> {
  await Promise.all([comprobarLas(siempre, ahora), saldoDondominio()]);
}

export interface RevisionConexion {
  id: string;
  nombre: string;
  /** Si funcionaba la última vez que se comprobó. */
  funcionaba: boolean;
  /** Por qué no funciona ahora; null si contesta bien. */
  error: string | null;
}

/**
 * Pregunta ahora a cada servicio configurado, sin guardar el resultado ni avisar.
 * Es la comprobación de un traslado: el servidor nuevo tiene otra IP, puede estar
 * en espera y comparte los canales de aviso con el anterior.
 */
export async function revisarConexiones(): Promise<RevisionConexion[]> {
  const antes = new Map(listarConexiones().map((c) => [c.id, c.estado]));
  const revisar = async (f: Ficha): Promise<RevisionConexion | null> => {
    const preguntar = f.preguntar ?? f.prueba?.hacer;
    if (!preguntar || !leer(f)) return null;
    const estado = antes.get(f.id);
    const error = await preguntar().then(() => null, (e: unknown) => motivoDe(e, f.prueba));
    return { id: f.id, nombre: f.nombre, funcionaba: estado === 'conectada' || estado === 'pruebas', error };
  };
  return (await Promise.all(FICHAS.map(revisar))).filter((r) => r !== null);
}

/** Pasada del planificador: solo las que tocan. Nunca lanza. */
export async function conexionesTick(ahora = Date.now()): Promise<void> {
  try {
    await comprobarLas((f) => {
      const c = vigente(f, comprobaciones());
      return !c || ahora - c.at >= (c.error ? TRAS_FALLO_MS : CADA_MS);
    }, ahora);
    // Una conexión que se ha quitado ya no puede fallar.
    for (const f of FICHAS) if (f.prueba && !leer(f)) resolveAlertsByDedupe(claveAviso(f.id));
  } catch {
    /* aislado: se repite en la próxima pasada */
  }
}
