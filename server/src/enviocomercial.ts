/**
 * El freno de los correos a negocios. Un solo estado para los dos servidores que
 * envían, el principal (donde están los clientes) y el aparte: una queja o una
 * lista de bloqueo que llega por uno detiene también al otro.
 *
 * - Quien envía pide permiso para cada negocio (`pedirPermiso`). Aquí se leen los
 *   buzones, se consultan las listas de bloqueo y se cuentan los topes en ese
 *   momento. Lo que no se puede comprobar cuenta como un «no».
 * - Detener puede cualquiera con una clave de captación; reanudar, solo una
 *   persona con su sesión. Dos correos devueltos detienen una semana y se reanudan
 *   automáticamente (norma de Ventas); lo demás espera a esa persona.
 * - Las paradas no se borran: queda qué las causó, quién las levantó y por qué.
 *   Nunca llevan el texto, la dirección ni el nombre de quien escribió.
 *
 * Las cifras, en `enviocomercialtopes.ts`; lo que detiene, en
 * `empresa/ventas/calendario-por-pasos.md`, apartado 4.
 */
import dns from 'dns';
import { contactoDe } from './captacionficha';
import { ajuste, respuestasCaptacionTick, type UsoLeido } from './captacionrespuestas';
import { AVISO_PERSONA } from './captacionrebotes';
import { getCaptacionOportunidad, getSetting, negocioAll, negocioGet, negocioRun, resolveAlertsByDedupe, setSetting, transaction } from './db';
import { getServerIp, getServerIpv6 } from './domains';
import { ENTRE_CORREOS_MS, lunesDe, maximoPorProveedor, sumarDias, topesDe, type Servidor, type Tope } from './enviocomercialtopes';
import {
  EnvioComercialError,
  QUE_HA_PASADO,
  VIVAS,
  claveAlerta,
  detenerEnvio,
  paradasVivas,
  principalCerrado,
  vistaParada,
  type FilaParada,
  type Motivo,
} from './enviocomercialparadas';
import { diaMadrid } from './fechamadrid';
import { anotarUsoRobinson } from './listarobinson';
import { consultarListas, type ResultadoLista } from './listasbloqueo';
import { safeParse } from './util';

const MINUTO_MS = 60_000;
const DIA_MS = 86_400_000;

// ---------- lo que dicen los datos ----------

/** Cuántos correos se miran, con cuántos devueltos se para y cuánto dura la parada (Ventas, 23-12-2026). */
const VENTANA = 40;
const DEVUELTOS = 2;
const DIAS_DE_PARADA = 7;
/** Una parada por devueltos baja un paso las cuatro semanas siguientes. */
const DIAS_PASO_MENOS = 28;
const DIAS_RETRASOS = 14;

interface Enviado {
  slug: string;
  servidor: Servidor;
  /** El servicio de correo de quien lo recibe. Null: salió sin pedir permiso. */
  proveedor: string | null;
  at: number;
}

/** Cada correo permitido o ya enviado. El que salió sin pedir permiso, por una orden anterior, cuenta en el servidor aparte, que es el único que envía. */
const enviados = (desde: number): Enviado[] =>
  negocioAll<Enviado>(
    `SELECT slug, servidor, proveedor, at FROM envio_comercial_permisos WHERE at >= ?
     UNION ALL
     SELECT o.slug, 'nuevo' AS servidor, NULL AS proveedor, o.presentada_at AS at FROM captacion_oportunidades o
      WHERE o.presentada_at >= ? AND NOT EXISTS (SELECT 1 FROM envio_comercial_permisos p WHERE p.slug = o.slug)
      ORDER BY at ASC`,
    desde,
    desde,
  );

const llegados = (tipo: 'rebote' | 'retraso', desde: number): { id: string; recibida_at: number }[] =>
  negocioAll('SELECT id, recibida_at FROM captacion_envio WHERE tipo = ? AND recibida_at >= ? ORDER BY recibida_at ASC', tipo, desde);

/** Detiene por lo que ya consta: quejas que ha reconocido la IA, devueltos y retrasos. Barato y se puede repetir. */
export function vigilarEnvio(now = Date.now()): void {
  for (const r of negocioAll<{ clave: string }>(
    "SELECT uso || ':' || jmap_id AS clave FROM captacion_respuestas WHERE categoria = 'queja' AND (uso = 'captacion' OR slug IS NOT NULL) AND recibida_at >= ?",
    now - 30 * DIA_MS,
  )) {
    detenerEnvio({ causa: 'queja', clave: `queja:${r.clave}` }, now);
  }

  // Los que consta que salieron: un permiso sin usar haría parecer menor la proporción.
  const primero = negocioGet<{ at: number }>(
    'SELECT min(presentada_at) AS at FROM (SELECT presentada_at FROM captacion_oportunidades WHERE presentada_at IS NOT NULL ORDER BY presentada_at DESC LIMIT ?)',
    VENTANA,
  )?.at;
  const devueltos = primero ? llegados('rebote', primero) : [];
  const ultimo = devueltos.at(-1);
  if (ultimo && devueltos.length >= DEVUELTOS) {
    const hasta = ultimo.recibida_at + DIAS_DE_PARADA * DIA_MS;
    if (hasta > now) detenerEnvio({ causa: 'devueltos', clave: `devueltos:${ultimo.id}`, hasta }, now);
  }

  const retrasos = llegados('retraso', now - DIAS_RETRASOS * DIA_MS);
  const dias = [...new Set(retrasos.map((r) => diaMadrid(r.recibida_at)))];
  if (dias.length >= 2) detenerEnvio({ causa: 'retrasos', clave: `retrasos:${dias.at(-1)}` }, now);

  // Una parada con fecha termina sin que nadie la levante: su aviso, también.
  for (const p of negocioAll<{ id: string }>('SELECT id FROM envio_comercial_paradas WHERE levantada_at IS NULL AND hasta BETWEEN ? AND ?', now - 2 * DIA_MS, now)) {
    resolveAlertsByDedupe(claveAlerta(p.id));
  }
}

// ---------- listas de bloqueo ----------

const AJUSTE_LISTAS = 'envio_comercial.listas';
const AJUSTE_NUEVO = 'envio_comercial.servidor_nuevo';
const LISTAS_VALEN_MS = 15 * MINUTO_MS;
/** Sin nadie enviando, también se mira: una lista de bloqueo afecta al correo de los clientes. */
const REPASO_MS = 6 * 60 * MINUTO_MS;

interface ConsultaListas {
  at: number;
  resultados: ResultadoLista[];
}

export const servidorNuevo = (): string | null => getSetting(AJUSTE_NUEVO);
export const guardarServidorNuevo = (ip: string | null): void => setSetting(AJUSTE_NUEVO, ip);

const ultimaConsulta = (): ConsultaListas | null => safeParse<ConsultaListas | null>(getSetting(AJUSTE_LISTAS), null);

let consultaEnCurso: Promise<ConsultaListas> | null = null;

async function consultar(now: number): Promise<ConsultaListas> {
  const { ip } = await getServerIp();
  const dominio = ajuste('envio')?.buzon.split('@')[1];
  const objetivos = [ip, getServerIpv6(), servidorNuevo(), dominio].filter((o): o is string => !!o);
  const consulta: ConsultaListas = { at: now, resultados: await consultarListas(objetivos) };
  // Sin saber nuestra propia dirección no se ha comprobado nada.
  if (!ip) consulta.resultados.push({ objetivo: 'servidor principal', lista: 'Dirección del servidor', estado: 'sin_respuesta' });
  setSetting(AJUSTE_LISTAS, JSON.stringify(consulta));
  for (const r of consulta.resultados) {
    if (r.estado === 'en_lista') detenerEnvio({ causa: 'lista', clave: `lista:${r.lista}:${r.objetivo}:${diaMadrid(now)}`, detalle: `${r.lista}: ${r.objetivo}` }, now);
  }
  return consulta;
}

function comprobarListas(now: number): Promise<ConsultaListas> {
  const u = ultimaConsulta();
  if (u && now - u.at < LISTAS_VALEN_MS && u.resultados.every((r) => r.estado !== 'sin_respuesta')) return Promise.resolve(u);
  return (consultaEnCurso ??= consultar(now).finally(() => (consultaEnCurso = null)));
}

/** Tarea periódica. Nunca lanza. */
export async function envioComercialTick(now = Date.now()): Promise<void> {
  try {
    vigilarEnvio(now);
    // Sin el buzón de envío conectado no hay correos a negocios.
    if (ajuste('envio') && now - (ultimaConsulta()?.at ?? 0) >= REPASO_MS) await comprobarListas(now);
  } catch (err) {
    console.warn(`[envío comercial] no se ha podido repasar: ${err instanceof Error ? err.message : String(err)}`);
  }
}

// ---------- quién recibe el correo ----------

const GRANDES: readonly (readonly [RegExp, string])[] = [
  [/(^|\.)(google|googlemail|gmail)\.com$/, 'Google'],
  [/(^|\.)(outlook|hotmail|microsoft)\.com$/, 'Microsoft'],
  [/(^|\.)yahoodns\.net$/, 'Yahoo'],
];

/** El servicio que recibe el correo de un dominio, por su registro MX: la web de un bar puede tener su correo en Google. */
export async function proveedorDeCorreo(dominio: string): Promise<string> {
  let mx: { exchange: string; priority: number }[];
  try {
    mx = await new dns.promises.Resolver({ timeout: 4_000, tries: 2 }).resolveMx(dominio);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code !== 'ENOTFOUND' && code !== 'ENODATA') throw new EnvioComercialError(409, 'envio_detenido', `No se ha podido consultar quién recibe el correo de ${dominio}. Inténtalo de nuevo.`, [{ code: 'sin_comprobar', texto: 'El DNS del negocio no contesta.' }]);
    mx = [];
  }
  const primero = [...mx].sort((a, b) => a.priority - b.priority)[0]?.exchange.toLowerCase().replace(/\.$/, '');
  // Sin MX, o con el MX nulo (RFC 7505), ese dominio no recibe correo: volvería devuelto.
  if (!primero) throw new EnvioComercialError(409, 'sin_correo', `${dominio} no recibe correo: revisa la dirección del negocio.`);
  return GRANDES.find(([re]) => re.test(primero))?.[1] ?? primero.split('.').slice(-2).join('.');
}

// ---------- ¿puede salir uno ahora? ----------

const LECTURA_VALE_MS = 10 * MINUTO_MS;
const BUZONES: Readonly<Record<UsoLeido, string>> = { envio: 'de envío', captacion: 'de respuestas', soporte: 'general', clientes: 'de clientes' };

/**
 * Lo que ha escrito alguien y todavía no ha leído ni la IA ni una persona. En el de soporte también
 * escriben los clientes: lo que se deja a una persona solo cuenta si es de un negocio con propuesta.
 */
const mensajesSinLeer = (): number =>
  negocioGet<{ n: number }>(
    `SELECT (SELECT count(*) FROM captacion_respuestas WHERE atendida_at IS NULL AND tipo <> 'automatica' AND ia_estado IS NOT 'hecha'
        AND (uso = 'captacion' OR slug IS NOT NULL OR ia_estado IS NOT 'a_mano'))
      + (SELECT count(*) FROM alerts WHERE resolved_at IS NULL AND substr(dedupe_key, 1, ?) = ?) AS n`,
    AVISO_PERSONA.length,
    AVISO_PERSONA,
  )!.n;

function motivosComunes(now: number): Motivo[] {
  const motivos: Motivo[] = paradasVivas(now).map((p) => ({ code: 'detenido', texto: QUE_HA_PASADO[p.causa] }));
  for (const uso of Object.keys(BUZONES) as UsoLeido[]) {
    const a = ajuste(uso);
    // El de clientes es opcional; una vez conectado, una queja puede llegar también ahí.
    if (uso === 'clientes' && !a) continue;
    if (!a?.leidoAt || a.error || now - a.leidoAt > LECTURA_VALE_MS) motivos.push({ code: 'sin_comprobar', texto: `No se ha podido leer el buzón ${BUZONES[uso]}. Puede haber una queja o un correo devuelto.` });
  }
  const sinLeer = mensajesSinLeer();
  if (sinLeer) motivos.push({ code: 'sin_leer', texto: `Hay ${sinLeer === 1 ? 'un mensaje sin leer: puede' : `${sinLeer} mensajes sin leer: pueden`} ser una queja.` });
  const u = ultimaConsulta();
  const dudosas = u && now - u.at < LISTAS_VALEN_MS ? u.resultados.filter((r) => r.estado === 'sin_respuesta') : null;
  if (!dudosas) motivos.push({ code: 'sin_comprobar', texto: 'Falta la consulta de las listas de bloqueo.' });
  else if (dudosas.length) {
    const nombres = [...new Set(dudosas.map((r) => r.lista))];
    motivos.push({ code: 'sin_comprobar', texto: `${nombres.length === 1 ? 'La lista de bloqueo no responde' : 'Las listas de bloqueo no responden'}: ${nombres.join(', ')}.` });
  }
  if (u?.resultados.some((r) => r.estado === 'en_lista') && !motivos.some((m) => m.code === 'detenido')) motivos.push({ code: 'detenido', texto: QUE_HA_PASADO.lista });

  const hoy = diaMadrid(now);
  const esDeHoy = (tipo: 'rebote' | 'retraso') => llegados(tipo, now - 2 * DIA_MS).some((r) => diaMadrid(r.recibida_at) === hoy);
  if (esDeHoy('rebote')) motivos.push({ code: 'devuelto_hoy', texto: 'Hoy se ha devuelto un correo. El envío continúa mañana.' });
  if (esDeHoy('retraso')) motivos.push({ code: 'retraso_hoy', texto: 'Hoy un servidor de destino ha retrasado un correo. El envío continúa mañana.' });
  return motivos;
}

export interface EstadoServidor {
  puede: boolean;
  motivos: Motivo[];
  enviados: Tope;
  tope: Tope | null;
  /** Cuántos más caben hoy. */
  quedan: number;
}

function estadoServidores(now: number, para?: string): Record<Servidor, EstadoServidor> {
  const hoy = diaMadrid(now);
  const lunes = lunesDe(hoy);
  const semanaAnterior = sumarDias(lunes, -7);
  const salidos = enviados(now - 9 * DIA_MS).map((e) => ({ ...e, dia: diaMadrid(e.at) }));
  const { n: pasosMenos } = negocioGet<{ n: number }>("SELECT count(*) AS n FROM envio_comercial_paradas WHERE causa = 'devueltos' AND desde >= ?", now - DIAS_PASO_MENOS * DIA_MS)!;
  const mitad = llegados('retraso', now - 15 * DIA_MS).some((r) => lunesDe(diaMadrid(r.recibida_at)) === semanaAnterior);
  const topes = topesDe(hoy, { pasosMenos, mitad });
  const comunes = motivosComunes(now);
  const deLaSemana = salidos.filter((e) => e.dia >= lunes);
  const estado = (servidor: Servidor): EstadoServidor => {
    const suyos = deLaSemana.filter((e) => e.servidor === servidor);
    const enviadosYa = { dia: suyos.filter((e) => e.dia === hoy).length, semana: suyos.length };
    const tope = topes?.[servidor] ?? null;
    const caben = tope && topes ? Math.max(0, Math.min(tope.dia - enviadosYa.dia, tope.semana - enviadosYa.semana, topes.total - deLaSemana.length)) : 0;
    const motivos = [...comunes];
    if (servidor === 'principal' && principalCerrado()) motivos.push({ code: 'cerrado', texto: 'El servidor principal ya no puede enviar correos a negocios, porque su proveedor envió un aviso.' });
    if (servidor === 'nuevo' && !servidorNuevo()) motivos.push({ code: 'sin_servidor', texto: 'El servidor de correos comerciales no está en marcha.' });
    if (!topes) motivos.push({ code: 'sin_envio', texto: 'Hoy no hay ningún envío previsto en el calendario.' });
    else if (servidor === 'principal' && !tope!.semana) motivos.push({ code: 'solo_aparte', texto: 'Los correos a negocios salen solo del servidor de correos comerciales.' });
    else if (!caben) motivos.push({ code: 'tope', texto: `Se ha alcanzado el límite: ${enviadosYa.dia} de ${tope!.dia} hoy y ${enviadosYa.semana} de ${tope!.semana} esta semana.` });
    const iguales = para ? suyos.filter((e) => e.dia === hoy && e.proveedor === para).length : 0;
    if (tope && iguales >= maximoPorProveedor(tope.dia)) motivos.push({ code: 'reparto', texto: `Hoy ya ${iguales === 1 ? 'se ha enviado 1 correo' : `se han enviado ${iguales} correos`} al mismo servicio (${para}), el máximo permitido. Envía antes a otros negocios o continúa mañana.` });
    const espera = Math.max(0, ...suyos.map((e) => e.at + ENTRE_CORREOS_MS - now));
    if (para && espera) motivos.push({ code: 'pausa', texto: `Entre dos correos pasan al menos ${ENTRE_CORREOS_MS / MINUTO_MS} minutos: faltan ${Math.ceil(espera / 1000)} segundos.` });
    return { puede: motivos.length === 0, motivos, enviados: enviadosYa, tope, quedan: motivos.length ? 0 : caben };
  };
  return { principal: estado('principal'), nuevo: estado('nuevo') };
}

export function estadoEnvio({ persona, now = Date.now() }: { persona: boolean; now?: number }) {
  const vivas = paradasVivas(now);
  return {
    detenido: vivas.length > 0,
    principalCerrado: principalCerrado(),
    paradas: vivas.map((p) => vistaParada(p, persona)),
    anteriores: negocioAll<FilaParada>(`SELECT * FROM envio_comercial_paradas WHERE NOT (${VIVAS}) ORDER BY desde DESC LIMIT 10`, now).map((p) => vistaParada(p, persona)),
    servidores: estadoServidores(now),
    listas: ultimaConsulta(),
  };
}

/** Lee los buzones y consulta las listas. Lo que falle se ve después como «sin comprobar». */
export async function comprobarEnvio(leerDevueltos: () => Promise<void>, now?: number): Promise<void> {
  await Promise.all([respuestasCaptacionTick(now), leerDevueltos(), comprobarListas(now ?? Date.now()).catch(() => undefined)]);
  vigilarEnvio(now);
}

/**
 * El permiso para escribir a un negocio, ahora y desde ese servidor. Contar y
 * apuntar van en la misma transacción: dos órdenes a la vez no pasan del tope.
 * Pedirlo otra vez el mismo día para el mismo negocio no gasta otro. `proveedor`:
 * el de `proveedorDeCorreo`. `esperaMs`: lo que tiene que pasar antes del siguiente.
 */
export function darPermiso(slug: string, servidor: Servidor, proveedor: string, now = Date.now()): { dia: string; quedan: number; esperaMs: number } {
  return transaction(() => {
    const o = getCaptacionOportunidad(slug);
    if (!o) throw new EnvioComercialError(404, 'not_found', 'No existe esa oportunidad.');
    if (o.no_contactar) throw new EnvioComercialError(409, 'baja', 'Ese negocio ha solicitado la baja: no se le escribe.');
    if (o.presentada_at) throw new EnvioComercialError(409, 'ya_presentada', 'Ese negocio ya ha recibido su propuesta: un solo correo por negocio.');
    const dia = diaMadrid(now);
    const previo = negocioGet<{ servidor: Servidor; at: number }>('SELECT servidor, at FROM envio_comercial_permisos WHERE slug = ?', slug);
    // El suyo se devuelve antes de contar: si no, el último del día no se podría repetir tras un corte.
    if (previo) negocioRun('DELETE FROM envio_comercial_permisos WHERE slug = ?', slug);
    const e = estadoServidores(now, proveedor)[servidor];
    if (!e.puede) throw new EnvioComercialError(409, 'envio_detenido', `No se puede enviar ahora. ${e.motivos.map((m) => m.texto).join(' ')}`, e.motivos);
    negocioRun('INSERT INTO envio_comercial_permisos (slug, servidor, proveedor, at) VALUES (?, ?, ?, ?)', slug, servidor, proveedor, now);
    anotarUsoRobinson(contactoDe(o).correos, now);
    return { dia, quedan: e.quedan - 1, esperaMs: ENTRE_CORREOS_MS };
  });
}
