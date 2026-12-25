/**
 * Las paradas del envío comercial: qué las causa, quién las levanta y qué correo
 * recibido es una queja o un rechazo por reputación. El resto del freno, en
 * `enviocomercial.ts`.
 *
 * Va aparte porque lo llama quien lee los buzones (`captacionrespuestas.ts` y
 * `captacionrebotes.ts`): aquí no se importa ninguno de los dos.
 */
import { auditSystem } from './audit';
import type { Correo, UsoLeido } from './captacionrespuestas';
import { tipoDeEntrega } from './correosdevueltos';
import { insertAlert, negocioAll, negocioGet, negocioRun, resolveAlertsByDedupe, transaction } from './db';
import { fechaLargaMadrid } from './fechamadrid';
import { id as newId } from './util';

export const CAUSAS = ['queja', 'netcup', 'proveedor', 'lista', 'reputacion', 'devueltos', 'retrasos', 'prueba', 'otra'] as const;
export type Causa = (typeof CAUSAS)[number];
/** Las que apunta una persona o un agente; las demás las detecta Skyway. */
export const CAUSAS_MANUALES = ['queja', 'netcup', 'proveedor', 'lista', 'reputacion', 'prueba', 'otra'] as const satisfies readonly Causa[];
/** Quién tiene que dar su conformidad antes de reanudar. */
export type Conforme = 'legal' | 'ciberseguridad';

export const QUE_HA_PASADO: Readonly<Record<Causa, string>> = {
  queja: 'Un negocio se ha quejado de un correo.',
  netcup: 'El proveedor del servidor principal ha enviado un aviso.',
  proveedor: 'Ha llegado un aviso sobre uno de los servidores que envían. Si es de netcup, hay que indicarlo antes de reanudar.',
  lista: 'Una dirección de envío está en una lista de bloqueo.',
  reputacion: 'Un servidor ha rechazado un correo por la reputación del remitente.',
  devueltos: 'Se han devuelto dos de los últimos cuarenta correos.',
  retrasos: 'Los servidores de destino han retrasado correos en dos días distintos.',
  prueba: 'Una prueba ha llegado a la carpeta de correo no deseado.',
  otra: 'Se ha detenido manualmente.',
};

const CONFORME: Readonly<Partial<Record<Causa, Conforme>>> = {
  lista: 'ciberseguridad',
  reputacion: 'ciberseguridad',
  retrasos: 'ciberseguridad',
  prueba: 'ciberseguridad',
  netcup: 'legal',
  proveedor: 'legal',
};

export interface FilaParada {
  id: string;
  causa: Causa;
  clave: string;
  detalle: string | null;
  conforme: Conforme | null;
  desde: number;
  hasta: number | null;
  por: string;
  levantada_at: number | null;
  levantada_por: string | null;
  nota: string | null;
}

export const claveAlerta = (id: string) => `envio-comercial:${id}`;

export const VIVAS = 'levantada_at IS NULL AND (hasta IS NULL OR hasta > ?)';
export const paradasVivas = (now: number): FilaParada[] => negocioAll<FilaParada>(`SELECT * FROM envio_comercial_paradas WHERE ${VIVAS} ORDER BY desde ASC`, now);

/**
 * Un aviso del proveedor del servidor principal, donde están los clientes, lo cierra
 * para siempre a los correos a negocios (Legal, 23-12-2026): reanudar solo vale para
 * el otro servidor, y no hay ninguna ruta que lo abra de nuevo.
 */
export const principalCerrado = (): boolean => !!negocioGet("SELECT 1 AS n FROM envio_comercial_paradas WHERE causa = 'netcup' LIMIT 1");

export const envioDetenido = (now = Date.now()): boolean => !!negocioGet(`SELECT 1 AS n FROM envio_comercial_paradas WHERE ${VIVAS} LIMIT 1`, now);

/**
 * Detiene el envío en los dos servidores. `clave` identifica el hecho: el mismo
 * no detiene dos veces, tampoco después de que una persona lo haya resuelto.
 */
export function detenerEnvio(p: { causa: Causa; clave: string; detalle?: string; conforme?: Conforme; hasta?: number; por?: string }, now = Date.now()): boolean {
  const id = newId('ecp');
  const nueva =
    negocioRun(
      'INSERT OR IGNORE INTO envio_comercial_paradas (id, causa, clave, detalle, conforme, desde, hasta, por) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
      id,
      p.causa,
      p.clave,
      p.detalle ?? null,
      p.conforme ?? CONFORME[p.causa] ?? null,
      now,
      p.hasta ?? null,
      p.por ?? 'sistema',
    ) > 0;
  if (!nueva) return false;
  if (!p.por) auditSystem('envio_comercial_detenido', p.causa, { type: 'envio_comercial', id });
  insertAlert({
    severity: 'critical',
    type: 'envio_comercial',
    title: 'Envío de correos a negocios detenido',
    message: `${QUE_HA_PASADO[p.causa]} ${p.hasta ? `El envío seguirá detenido hasta el ${fechaLargaMadrid(p.hasta)}.` : 'El envío seguirá detenido hasta que lo reanudes en el panel de Nubimio, en Captación.'}`,
    dedupe_key: claveAlerta(id),
  });
  return true;
}

export class EnvioComercialError extends Error {
  constructor(
    readonly status: 400 | 404 | 409,
    readonly code: string,
    message: string,
    readonly motivos: readonly Motivo[] = [],
  ) {
    super(message);
  }
}

/**
 * Levanta exactamente las paradas que ha visto la persona: una que llegue entretanto
 * sigue en pie. Las que tienen fecha no se acortan: terminan ese día.
 */
export function reanudarEnvio(p: { paradas: readonly string[]; nota: string; conformes: readonly Conforme[]; por: string }, now = Date.now()): void {
  transaction(() => {
    const vivas = paradasVivas(now).filter((v) => v.hasta === null);
    if (!vivas.length) throw new EnvioComercialError(409, 'no_detenido', 'No hay ninguna parada que tenga que reanudar una persona.');
    if (vivas.some((v) => !p.paradas.includes(v.id))) throw new EnvioComercialError(409, 'parada_nueva', 'Hay otro motivo que no estaba al abrir la página. Revísalo antes de reanudar.');
    const falta = vivas.find((v) => v.conforme && !p.conformes.includes(v.conforme));
    if (falta) throw new EnvioComercialError(409, 'falta_conformidad', `Antes de reanudar es necesaria la conformidad de ${falta.conforme === 'legal' ? 'Legal' : 'Ciberseguridad'}.`);
    for (const v of vivas) {
      negocioRun('UPDATE envio_comercial_paradas SET levantada_at = ?, levantada_por = ?, nota = ? WHERE id = ?', now, p.por, p.nota, v.id);
      resolveAlertsByDedupe(claveAlerta(v.id));
    }
  });
}

/** Por qué no puede salir ningún correo ahora. */
export interface Motivo {
  code: 'detenido' | 'cerrado' | 'sin_comprobar' | 'sin_leer' | 'devuelto_hoy' | 'retraso_hoy' | 'sin_envio' | 'tope' | 'reparto' | 'pausa' | 'sin_servidor' | 'solo_aparte';
  texto: string;
}

export interface VistaParada {
  id: string;
  causa: Causa;
  texto: string;
  detalle: string | null;
  conforme: Conforme | null;
  desde: number;
  hasta: number | null;
  levantadaAt: number | null;
  nota: string | null;
}

/** Lo que escribe una persona (`detalle` y `nota`) puede llevar un nombre: los agentes no lo ven. */
export const vistaParada = (p: FilaParada, persona: boolean): VistaParada => ({
  id: p.id,
  causa: p.causa,
  texto: QUE_HA_PASADO[p.causa],
  detalle: persona || p.por === 'sistema' ? p.detalle : null,
  conforme: p.conforme,
  desde: p.desde,
  hasta: p.hasta,
  levantadaAt: p.levantada_at,
  nota: persona ? p.nota : null,
});

// ---------- lo que dice un correo recibido ----------

const sinTildes = (t: string) => t.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();

/**
 * El aviso legal del pie nombra a la Agencia y las denuncias sin quejarse de nada: ahí acaba lo que
 * escribe la persona. Un título («Aviso legal») lo es siempre; una frase («En cumplimiento de…»),
 * solo si sigue lo propio de un aviso. Ante la duda no es el pie: una parada de más se levanta y
 * una queja que no se ve sigue enviando.
 */
const TITULO_PIE = /^\W*(aviso (legal|de confidencialidad|importante)|clausula|(politica de )?(proteccion de datos|privacidad)|informacion basica|responsable( del tratamiento)?:|antes de imprimir|disclaimer)/;
const FRASE_PIE =
  /^\W*(confidencial|este (mensaje|correo|e-?mail)( electronico)?,? (y (sus|cualquier|los|todos)|incluid|es (confidencial|privado)|contiene|puede contener|pudiera contener|(va|esta|ha sido) (dirigido|enviado)|se dirige|tiene caracter)|la informacion (contenida|incluida)|en cumplimiento|de (conformidad|acuerdo) con|conforme a lo|(le|les|te|os) informamos|this (message|e-?mail) (and|is|may|contains|was))/;
const PROPIO_DEL_PIE = /confidencial|destinatari|adjunt|tratamiento|datos personales|reglamento|\brgpd\b|\bgdpr\b|2016\/679|3\/2018|finalidad|responsable|por error|difusion|privacidad|proteccion de datos|confidential|recipient|attachment/;
/** La persona nos habla a nosotros. */
const DIRIGIDO = /\b(voy|vamos) a\b|\b(he|hemos) (puesto|presentado|interpuesto|denunciado)\b|\bdenunciar(e|emos)\b|\bexij(o|a|an)\b|\bexigimos\b|\b(dej(ad|en|eis)|parad|paren) de\b|\bspam\b/;
/** Una línea que solo saluda. «Hola, sí» ya contesta. */
const SALUDO = /^\W*(hola( \w+){0,3}|buen(os|as)( \w+){0,3}|(estimad|apreciad|muy (senor|buen)|a quien)[^.]{0,40}|re:.*|\w+[:,])\W*$/;

/** Lo que ha escrito la persona, en minúsculas, sin tildes y hasta el aviso legal del pie. */
export function sinPie(texto: string): string {
  const lineas = sinTildes(texto).split('\n');
  const primera = lineas.findIndex((l) => /\w/.test(l) && !SALUDO.test(l));
  const pie = lineas.findIndex((l, i) => {
    if (DIRIGIDO.test(l)) return false;
    // Lo primero que dice, después del saludo, es suyo aunque empiece como un aviso.
    return TITULO_PIE.test(l) || (i !== primera && FRASE_PIE.test(l) && PROPIO_DEL_PIE.test(`${l} ${lineas[i + 1] ?? ''}`));
  });
  return (pie < 0 ? lineas : lineas.slice(0, pie)).join('\n');
}

const loEscrito = (c: Pick<Correo, 'asunto' | 'texto'>): string => `${sinTildes(c.asunto)}. ${sinPie(c.texto)}`.replace(/\s+/g, ' ');

/** Nombra a la Agencia, a un abogado o una denuncia: antes de seguir lo ve Legal. */
const LEGAL = /\b(aepd|agencia (espanola )?de proteccion de datos|lssi|abogad\w*|letrad\w*|bufete|denunci\w*|demandar\w*|juzgado|burofax|querella\w*|accion(es)? (legal|judicial)\w*)\b/;
/**
 * Molestia por haber recibido el correo. Decir que llegó a la carpeta de no
 * deseados también detiene: es la señal que busca la prueba de llegada.
 */
const MOLESTIA =
  /\b(spam|(correos?|publicidad|mensajes?) (basura|no (dese|solicit)ad[oa]s?)|acos(o|ar|ando)|reclamacion|ilegal(es)?|no es legal|(incumpl|infring|vulner)(is|en|e|ido|iendo|a|an|ais|ado|ando)|estafa(dores)?|timo|sinverguenzas?|(poca|que) verguenza|vergonzoso|falta de respeto|(habeis|han) (copiado|robado|plagiado)|((dej(ad|en|eis|e|a)|parad|paren) de|no( me| nos)?) molest(ar(me|nos)?|es|eis|en)|sin (mi |nuestro |previo )?(permiso|consentimiento|autorizacion)|(no|nunca) (os |le |les |te )?(he|hemos) (dado|autorizado)|(quien|como) (os|te|le|les) ha dado (mi|nuestro) (correo|email)|no (os |te |le |les )?(he|hemos) (pedido|solicitado) (esto|eso|nada|ningun\w*)|no (os )?l[oa]s? (he|hemos) (pedido|solicitado)|nadie (os|te|le|les) ha (pedido|solicitado|llamado))\b/;
/** El informe de abuso que envía un proveedor cuando alguien marca el correo como no deseado (RFC 5965). */
const INFORME_ABUSO = /feedback[- ]type:|\babuse (report|complaint)\b|complaint about (your )?(message|e-?mail)|email feedback report/;
/** El proveedor del servidor principal, cuando habla de abuso o de un bloqueo; no sus facturas ni sus mantenimientos. */
const PROVEEDOR = /@([a-z0-9-]+\.)*netcup\.(de|com|eu|net)$/;
const AVISO_PROVEEDOR = /\b(abus|spam|unsolicited|complain|missbrauch|beschwerde|sperr|gesperrt|suspen|block|denunci|quej)/;

/**
 * Un correo recién llegado a uno de los buzones: si es una queja, detiene el
 * envío. `deNegocio`: lo escribe alguien a quien se le envió una propuesta; de un
 * cliente que habla de sus propios correos no deseados solo cuenta un informe de abuso.
 */
export function vigilarCorreo(uso: UsoLeido, c: Correo, deNegocio: boolean): void {
  if (PROVEEDOR.test(c.de.toLowerCase()) && AVISO_PROVEEDOR.test(sinTildes(`${c.asunto}\n${c.texto}`))) {
    // Si es de verdad un aviso para el principal lo apunta una persona: eso lo cierra para siempre.
    detenerEnvio({ causa: 'proveedor', clave: `proveedor:${uso}:${c.id}` });
    return;
  }
  // También en el de soporte: ahí vuelven los correos a los clientes, y su rechazo es el que más importa.
  if (tipoDeEntrega(c)) vigilarDevuelto(c);
  const texto = deNegocio && !c.automatico ? loEscrito(c) : '';
  const legal = LEGAL.test(texto);
  if (c.informe || legal || MOLESTIA.test(texto) || INFORME_ABUSO.test(sinTildes(`${c.asunto}\n${c.texto}`))) {
    detenerEnvio({ causa: 'queja', clave: `queja:${uso}:${c.id}`, ...(legal ? { conforme: 'legal' as const } : {}) });
  }
}

/** Un rechazo que no es de la dirección, sino de quien envía. */
const REPUTACION =
  /\b5\.7\.\d{1,3}\b|\b(spamhaus|spamcop|barracuda|sorbs|proofpoint|dnsbl|rbl|blacklist\w*|blocklist\w*|black list|block list|lista (negra|de bloqueo))\b|poor reputation|(low|bad) reputation|reputacion|unsolicited|likely (spam|suspicious)|(considered|classified|detected|rejected|identified) as spam|spam (message|content|detected|rejected)|\bblocked\b.{0,60}\b(ip|sender|spam|abuse|policy)\b/;

/** Un correo devuelto por la reputación de la dirección o del contenido. */
export function vigilarDevuelto(c: Correo): void {
  if (REPUTACION.test(sinTildes(`${c.asunto} ${c.texto}`).replace(/\s+/g, ' '))) detenerEnvio({ causa: 'reputacion', clave: `reputacion:${c.id}` });
}
