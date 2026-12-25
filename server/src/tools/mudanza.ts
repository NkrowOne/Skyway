/**
 * Traslado a otro servidor, por piezas: lo que necesita de Skyway la orden
 * `skyway mudanza` (`scripts/copias/mudanza.sh`), que corre en el host.
 *
 *   docker exec skyway node server/dist/tools/mudanza.js nombres --pieza <pieza>
 *     → stdout: {"pieza":"correo","nombres":["mail.ejemplo.es",…]}
 *   docker exec skyway node server/dist/tools/mudanza.js dns --pieza <pieza> --ip-nueva <IPv4>
 *       [--ip-anterior <IPv4>] [--ipv6-anterior <IPv6>] [--ipv6-nueva <IPv6>|ninguna] [--aplicar si]
 *     → stdout: {"ok":true,"aplicado":false,"cambio":null,"cambios":[…],"aMano":[…],"avisos":[…]}
 *   docker exec skyway node server/dist/tools/mudanza.js deshacer --cambio <referencia>
 *     → stdout: {"ok":true,"cambios":[…]}
 *   docker exec skyway node server/dist/tools/mudanza.js cerrar --pieza <pieza> [--servidor <IPv4>]
 *   docker exec skyway node server/dist/tools/mudanza.js abrir --pieza <pieza>
 *     → stdout: {"proyecto":{"id":…,"slug":…,"nombre":…},"servicios":[{"id":…,"nombre":…,"tipo":…}]}
 *   docker exec skyway node server/dist/tools/mudanza.js avisos --pieza <pieza>
 *     → stdout: {"proyecto":{…},"cliente":false,"avisos":[…]}
 *   … mudanza.js conexiones
 *     → stdout: [{"id":"stripe","nombre":"Stripe","funcionaba":true,"error":null},…]. Pregunta, y no guarda ni avisa
 *   … mudanza.js canales
 *     → stdout: ["telegram"]. Los canales de avisos de este panel, sin sus datos
 *   … mudanza.js despliegues
 *     → stdout: ["«Web» (Tienda)"]. Los que no han terminado, de cualquier proyecto
 *   … mudanza.js puertos --nombre <servidor de correo> [--ip <IPv4>]
 *     → stdout: {"25":"220","993":"* OK · certificado 3f2a…"}. Sin --ip, los de este servidor
 *   … mudanza.js exportar --pieza <pieza> | … mudanza.js importar
 *     → stdout de importar: {"proyecto":{…},"nuevo":true,"servicios":[…],"ajustes":[…],"avisos":[…]}
 *   … mudanza.js certificados --nombres <a,b> --origen <acme.json> --destino <acme.json> [--aplicar si]
 *     → stdout: {"nuevos":["web.ejemplo.es"],"sin":[]}
 *
 * Una pieza es `todo`, `correo`, `skyway` (todo menos el correo) o
 * `proyecto:<slug>`. `dns` solo simula sin `--aplicar si`; al aplicar devuelve en
 * `cambio` la referencia con la que `deshacer` deja los registros como estaban.
 * La IP anterior, si no se indica, es la de este servidor. No toca Ajustes: el
 * servidor de origen conserva su dirección, y la del nuevo la pone la
 * restauración (`copias.js repuntar --nombres ninguno`).
 *
 * Código 1 y el motivo en stderr si algo falla o si queda un registro por
 * cambiar. La salida nunca lleva secretos, salvo la de `exportar`: solo escribe en
 * una tubería, hacia `importar`.
 */
import { z } from 'zod';
import { auditSystem } from '../audit';
import { revisarConexiones } from '../conexiones';
import { initDb } from '../db';
import { aplicarPlan, CambioDns, deshacerCambio, leerCambio, nombresDePieza, Pieza, PIEZA_RE, planDns } from '../dnsservidor';
import { getServerIp, getServerIpv6 } from '../domains';
import { channelsConfigured } from '../notify';
import { respuestasDelCorreo } from '../puertoscorreo';
import { guardarAcme, leerAcme, unirCertificados } from '../trasladocertificados';
import { abrirProyecto, avisosDeTraslado, cerrarProyecto, comprobarCorreoTrasladable, comprobarProyectoTrasladable, desplieguesEnCurso, exportarProyecto, importarProyecto, proyectoDePieza } from '../trasladoproyecto';
import type { ProjectRow } from '../types';
import { ENTRADA_SALIDA_PROCESO, EntradaSalida, ErrorHerramienta, leerOpciones, mensajeDeError } from './argumentos';
import { direccionesDe, direccionesShape, falloDe, ipsDistintas, OPCIONES_DIRECCIONES } from './direcciones';

const USO = [
  'Uso:',
  '  mudanza nombres --pieza <todo|correo|skyway|proyecto:slug>',
  '  mudanza dns --pieza <pieza> --ip-nueva <IPv4> [--ip-anterior <IPv4>] [--ipv6-nueva <IPv6>|ninguna] [--aplicar si]',
  '  mudanza deshacer --cambio <referencia>',
  '  mudanza cerrar --pieza <pieza> [--servidor <IPv4>]',
  '  mudanza abrir --pieza <pieza>',
  '  mudanza avisos --pieza <pieza>',
  '  mudanza conexiones',
  '  mudanza canales',
  '  mudanza despliegues',
  '  mudanza puertos --nombre <servidor de correo> [--ip <IPv4>]',
  '  mudanza exportar --pieza <pieza> | mudanza importar',
  '  mudanza certificados --nombres <a,b> --origen <fichero> --destino <fichero> [--aplicar si]',
].join('\n');

const piezaSchema = z
  .string({ error: (issue) => issue.code === 'invalid_type' ? (issue.input === undefined ? 'Indica qué se traslada con --pieza.' : undefined) : undefined })
  .trim()
  .regex(PIEZA_RE, 'La opción --pieza admite «todo», «correo», «skyway» o «proyecto:<slug>».')
  .transform((v) => v as Pieza);

/** Nombres de la pieza; sin ninguno no hay nada que trasladar en el DNS. */
function nombresDe(pieza: Pieza): string[] {
  const nombres = nombresDePieza(pieza);
  if (!nombres) throw new ErrorHerramienta(`No existe ningún proyecto con el identificador «${pieza.slice('proyecto:'.length)}».`);
  return nombres;
}

function nombres(argv: readonly string[], io: EntradaSalida): number {
  const pieza = piezaSchema.parse(leerOpciones(argv, ['pieza']).pieza);
  io.out(JSON.stringify({ pieza, nombres: nombresDe(pieza) }));
  return 0;
}

/** Lo que se enseña de un cambio: sin los identificadores internos de Cloudflare. */
const vista = ({ accion, tipo, zona, nombre, antes, despues, proxied, estado, error }: CambioDns) => ({
  accion,
  tipo,
  zona,
  nombre,
  antes,
  despues,
  proxied,
  estado,
  ...(error ? { error } : {}),
});

const aplicarSchema = z
  .literal('si', { error: () => ({ message: 'La opción --aplicar solo admite «si». Sin ella, la orden solo simula los cambios.' }) })
  .optional();

const dnsSchema = z
  .object({ pieza: piezaSchema, ...direccionesShape, aplicar: aplicarSchema })
  .refine(...ipsDistintas);

async function dns(argv: readonly string[], io: EntradaSalida): Promise<number> {
  const dadas = leerOpciones(argv, ['pieza', ...OPCIONES_DIRECCIONES, 'aplicar']);
  const deAqui = dadas['ip-anterior'] ?? (await getServerIp()).ip ?? undefined;
  const opts = dnsSchema.parse({ ...dadas, 'ip-anterior': deAqui });
  nombresDe(opts.pieza);
  const d = direccionesDe(opts, getServerIpv6());
  const plan = await planDns(opts.pieza, d);
  if (!plan.configurado) throw new ErrorHerramienta('No hay ningún token de Cloudflare configurado (Ajustes → Cloudflare).');

  const aplicar = opts.aplicar === 'si';
  // Medio plan no se aplica: con una zona sin leer, parte de la pieza se quedaría en el servidor anterior sin decirlo.
  const cambio = aplicar && !plan.error ? await aplicarPlan(opts.pieza, d, plan) : null;
  const fallidos = plan.cambios.filter((c) => c.estado === 'error');
  const ok = !plan.error && fallidos.length === 0;
  if (cambio) {
    auditSystem(
      'server_dns_moved',
      `${opts.pieza} · ${d.ipAnterior} → ${d.ipNueva} · ${plan.cambios.length - fallidos.length} registro(s) cambiado(s)${fallidos.length > 0 ? `, ${fallidos.length} con error` : ''} · ${cambio}`,
      { type: 'system', id: 'server_dns' },
    );
  }
  io.out(JSON.stringify({ ok, aplicado: cambio !== null, cambio, direcciones: d, cambios: plan.cambios.map(vista), aMano: plan.aMano, avisos: plan.avisos }));
  if (plan.error) io.err(plan.error);
  for (const c of fallidos) io.err(falloDe(c));
  return ok ? 0 : 1;
}

async function deshacer(argv: readonly string[], io: EntradaSalida): Promise<number> {
  const { cambio } = leerOpciones(argv, ['cambio']);
  if (!cambio) throw new ErrorHerramienta('Indica la referencia del cambio con --cambio.');
  const guardado = leerCambio(cambio);
  if (!guardado) throw new ErrorHerramienta('No hay ningún cambio de DNS con esa referencia en este servidor.');
  const { cambios, ok } = await deshacerCambio(guardado);
  const fallidos = cambios.filter((c) => c.estado === 'error');
  auditSystem(
    'server_dns_restored',
    `${guardado.pieza} · ${cambios.length - fallidos.length} registro(s) como estaban${fallidos.length > 0 ? `, ${fallidos.length} sin cambiar` : ''} · ${cambio}`,
    { type: 'system', id: 'server_dns' },
  );
  io.out(JSON.stringify({ ok, cambio, cambios: cambios.map(vista) }));
  for (const c of fallidos) io.err(`${c.nombre} (${c.tipo}) no se ha devuelto a ${c.despues ?? 'su estado anterior'}: ${c.error}`);
  return ok ? 0 : 1;
}

/* ------------------------------ Proyecto ------------------------------- */

/** Un proyecto con todas sus variables cabe de sobra; más que esto no es un proyecto. */
const MAX_ENTRADA = 32 * 1024 * 1024;

export interface EntradaSalidaMudanza extends EntradaSalida {
  /** Lo que llega por la entrada estándar. */
  leerEntrada: () => Promise<string>;
  /** Si la salida es una pantalla: ahí no se escribe un secreto. */
  aPantalla: boolean;
}

const deProyecto = ({ id, slug, name }: ProjectRow) => ({ id, slug, nombre: name });

function cerrar(argv: readonly string[], io: EntradaSalida): number {
  const { pieza, servidor } = leerOpciones(argv, ['pieza', 'servidor']);
  const proyecto = proyectoDePieza(piezaSchema.parse(pieza));
  const ip = z.string().pipe(z.ipv4({ error: 'La opción --servidor es una dirección IPv4.' })).optional().parse(servidor);
  // Entre «avisos» y este paso puede haber pasado una hora esperando al otro servidor.
  if (ip && pieza !== 'correo') comprobarProyectoTrasladable(proyecto);
  io.out(JSON.stringify({ proyecto: deProyecto(proyecto), servicios: cerrarProyecto(proyecto, ip ?? null) }));
  return 0;
}

/** El proyecto que nombra `--pieza`, sin más opciones. */
const proyectoDe = (argv: readonly string[]): ProjectRow => proyectoDePieza(piezaSchema.parse(leerOpciones(argv, ['pieza']).pieza));

function abrir(argv: readonly string[], io: EntradaSalida): number {
  const proyecto = proyectoDe(argv);
  io.out(JSON.stringify({ proyecto: deProyecto(proyecto), servicios: abrirProyecto(proyecto) }));
  return 0;
}

function avisos(argv: readonly string[], io: EntradaSalida): number {
  const pieza = piezaSchema.parse(leerOpciones(argv, ['pieza']).pieza);
  const proyecto = proyectoDePieza(pieza);
  if (pieza === 'correo') comprobarCorreoTrasladable();
  else comprobarProyectoTrasladable(proyecto);
  io.out(JSON.stringify({ proyecto: deProyecto(proyecto), avisos: avisosDeTraslado(proyecto) }));
  return 0;
}

const puertosSchema = z.object({
  nombre: z.string({ error: (issue) => issue.code === 'invalid_type' ? (issue.input === undefined ? 'Indica el nombre del servidor de correo con --nombre.' : undefined) : undefined }).regex(/^[a-z0-9.-]+$/i, 'La opción --nombre es un nombre de servidor.'),
  ip: z.string({ error: (issue) => issue.code === 'invalid_type' ? (issue.input === undefined ? 'No se conoce la dirección de este servidor: indícala con --ip.' : undefined) : undefined }).pipe(z.ipv4({ error: 'La opción --ip es una dirección IPv4.' })),
});

async function puertos(argv: readonly string[], io: EntradaSalida): Promise<number> {
  const dadas = leerOpciones(argv, ['nombre', 'ip']);
  const { nombre, ip } = puertosSchema.parse({ ...dadas, ip: dadas.ip ?? (await getServerIp()).ip ?? undefined });
  io.out(JSON.stringify(await respuestasDelCorreo(ip, nombre)));
  return 0;
}

async function conexiones(argv: readonly string[], io: EntradaSalida): Promise<number> {
  leerOpciones(argv, []);
  io.out(JSON.stringify(await revisarConexiones()));
  return 0;
}

function canales(argv: readonly string[], io: EntradaSalida): number {
  leerOpciones(argv, []);
  io.out(JSON.stringify(channelsConfigured()));
  return 0;
}

function despliegues(argv: readonly string[], io: EntradaSalida): number {
  leerOpciones(argv, []);
  io.out(JSON.stringify(desplieguesEnCurso()));
  return 0;
}

function exportar(argv: readonly string[], io: EntradaSalidaMudanza): number {
  const pieza = piezaSchema.parse(leerOpciones(argv, ['pieza']).pieza);
  if (io.aPantalla) throw new ErrorHerramienta('La salida lleva las variables y las claves del proyecto: solo se envía a «mudanza importar», nunca a la pantalla.');
  if (pieza === 'correo') throw new ErrorHerramienta('El correo no se exporta como un proyecto: se traslada con sus buzones y sus claves.');
  io.out(JSON.stringify(exportarProyecto(proyectoDePieza(pieza))));
  return 0;
}

async function importar(argv: readonly string[], io: EntradaSalidaMudanza): Promise<number> {
  leerOpciones(argv, []);
  let datos: unknown;
  try {
    datos = JSON.parse(await io.leerEntrada());
  } catch (err) {
    if (err instanceof ErrorHerramienta) throw err;
    // Sin repetir nada de lo recibido: puede llevar claves.
    throw new ErrorHerramienta('No ha llegado ningún proyecto por la entrada estándar.');
  }
  io.out(JSON.stringify(importarProyecto(datos)));
  return 0;
}

const certificadosSchema = z.object({
  nombres: z
    .string({ error: (issue) => issue.code === 'invalid_type' ? (issue.input === undefined ? 'Indica los nombres con --nombres, separados por comas.' : undefined) : undefined })
    .transform((v) => v.split(',').map((n) => n.trim().toLowerCase()).filter(Boolean))
    .pipe(z.array(z.string().regex(/^[a-z0-9*.-]+$/, 'La opción --nombres solo admite nombres de dominio.')).min(1, 'Indica al menos un nombre.')),
  origen: z.string({ error: (issue) => issue.code === 'invalid_type' ? (issue.input === undefined ? 'Indica el fichero de origen con --origen.' : undefined) : undefined }).min(1),
  destino: z.string({ error: (issue) => issue.code === 'invalid_type' ? (issue.input === undefined ? 'Indica el fichero de destino con --destino.' : undefined) : undefined }).min(1),
  aplicar: aplicarSchema,
});

/** No abre la base de datos: trabaja con los dos `acme.json`, en un contenedor aparte. */
function certificados(argv: readonly string[], io: EntradaSalida): number {
  const o = certificadosSchema.parse(leerOpciones(argv, ['nombres', 'origen', 'destino', 'aplicar']));
  const { acme, nuevos, sin } = unirCertificados(leerAcme(o.destino), leerAcme(o.origen), o.nombres);
  if (o.aplicar === 'si' && nuevos.length > 0) guardarAcme(o.destino, acme);
  io.out(JSON.stringify({ nuevos, sin }));
  return 0;
}

async function leerEntradaEstandar(): Promise<string> {
  if (process.stdin.isTTY) throw new ErrorHerramienta('El proyecto se recibe por una tubería: «mudanza exportar … | mudanza importar».');
  const trozos: Buffer[] = [];
  let total = 0;
  for await (const trozo of process.stdin) {
    const buf = Buffer.isBuffer(trozo) ? trozo : Buffer.from(String(trozo));
    total += buf.length;
    if (total > MAX_ENTRADA) throw new ErrorHerramienta('La entrada estándar es demasiado larga para ser un proyecto.');
    trozos.push(buf);
  }
  return Buffer.concat(trozos).toString('utf8');
}

export async function ejecutarMudanza(argv: readonly string[], io: EntradaSalidaMudanza): Promise<number> {
  const [orden, ...resto] = argv;
  try {
    if (orden === 'nombres') return nombres(resto, io);
    if (orden === 'dns') return await dns(resto, io);
    if (orden === 'deshacer') return await deshacer(resto, io);
    if (orden === 'cerrar') return cerrar(resto, io);
    if (orden === 'abrir') return abrir(resto, io);
    if (orden === 'avisos') return avisos(resto, io);
    if (orden === 'conexiones') return await conexiones(resto, io);
    if (orden === 'canales') return canales(resto, io);
    if (orden === 'despliegues') return despliegues(resto, io);
    if (orden === 'puertos') return await puertos(resto, io);
    if (orden === 'exportar') return exportar(resto, io);
    if (orden === 'importar') return await importar(resto, io);
    if (orden === 'certificados') return certificados(resto, io);
    throw new ErrorHerramienta(USO);
  } catch (err) {
    io.err(mensajeDeError(err));
    return 1;
  }
}

if (require.main === module) {
  void (async () => {
    try {
      if (process.argv[2] !== 'certificados') initDb();
      process.exitCode = await ejecutarMudanza(process.argv.slice(2), {
        ...ENTRADA_SALIDA_PROCESO,
        leerEntrada: leerEntradaEstandar,
        aPantalla: process.stdout.isTTY === true,
      });
    } catch (err) {
      console.error(mensajeDeError(err));
      process.exitCode = 1;
    }
  })();
}
