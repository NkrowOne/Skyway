// Conversaciones de prueba para la bandeja del WhatsApp. No hay ruta que las cree sin un mensaje firmado por
// Meta, así que se escriben con las mismas funciones que utiliza el servidor, en su misma carpeta de datos.
// Lo ejecuta index.mjs con tsx y lee de la salida las direcciones que tiene que abrir.
import { initDb, negocioAll, negocioRun } from '../../server/src/db';
import { cerrarConversacion, derivar, marcarSalida, registrarEntrada, registrarSalidaDelBot, responderACliente, tomarSalida } from '../../server/src/whatsapp';
import { anotarArchivo, descargarArchivos } from '../../server/src/whatsapparchivos';
import { guardarAjustesWhatsapp, guardarSecretoWhatsapp, leerAjustesWhatsapp } from '../../server/src/whatsappavisos';
import { crearNota, guardarEtiquetas, guardarResumen } from '../../server/src/whatsappbandeja';
import { guardarRespuestasRapidas } from '../../server/src/whatsappbandejaajustes';

const MIN = 60_000;
const HORA = 60 * MIN;
const ahora = Date.now();
const ADMIN = '34699000111';
let n = 0;

const escribe = (waId: string, texto: string, at: number, nombrePerfil?: string) =>
  registrarEntrada({ waId, wamid: `wamid.p${++n}`, tipo: 'texto', texto, nombrePerfil }, at).conversacion.id;

/** Lo que hay en la cola sale o, con `rechaza`, Meta no lo admite. */
function enviar(at: number, rechaza = false): void {
  for (const m of tomarSalida(50, at, true) as { id: string; envioId?: string; waId: string }[]) {
    marcarSalida(m.id, rechaza && m.waId !== ADMIN ? { estado: 'fallido', envioId: m.envioId, error: 'rechazo_meta' } : { estado: 'enviado', envioId: m.envioId, wamid: `wamid.s${++n}` }, at);
  }
}

/** Una imagen de verdad: un PNG de un punto, que la pantalla amplía. */
const IMAGEN = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64');

async function archivo(waId: string, clase: 'imagen' | 'documento' | 'audio', at: number, nombre: string | null, pie = ''): Promise<void> {
  const wamid = `wamid.a${++n}`;
  registrarEntrada({ waId, wamid, tipo: 'otro', texto: pie }, at);
  anotarArchivo(waId, wamid, { clase, mediaId: String(1000 + n), nombre, pie }, at);
  await descargarArchivos();
}

async function sembrar(): Promise<string[]> {
  initDb();
  guardarAjustesWhatsapp({ ...leerAjustesWhatsapp(), activo: true, adminNumber: ADMIN, phoneNumberId: '555' });
  guardarSecretoWhatsapp('token', 'prueba-de-pantallas');
  // Ninguna petición sale de aquí: Meta contesta siempre con la misma imagen.
  globalThis.fetch = (async (url: string | URL) =>
    String(url).startsWith('https://graph.facebook.com/')
      ? Response.json({ url: 'https://lookaside.fbsbx.com/whatsapp_business/attachments/?mid=1' })
      : new Response(new Uint8Array(IMAGEN))) as typeof fetch;
  guardarRespuestasRapidas([
    { atajo: 'pago', titulo: 'Formas de pago', texto: 'Puedes pagar por transferencia o con tarjeta desde el Área de clientes.' },
    { atajo: 'documentacion-larga', titulo: 'Un título de sesenta caracteres, que es lo máximo que admite', texto: `https://electrodomesticosysuministrosindustriales.test/${'documentacion-tecnica/'.repeat(12)}` },
  ]);

  const rutas: string[] = [];
  for (const [i, ws] of negocioAll<{ id: string; name: string }>('SELECT id, name FROM workspaces ORDER BY created_at').entries()) {
    const waId = `3460000001${i}`;
    negocioRun("INSERT INTO whatsapp_numbers (id, workspace_id, wa_id, method, verified_at, created_at) VALUES (?, ?, ?, 'telefono', ?, ?)", `wan_p${i}`, ws.id, waId, ahora, ahora);
    const id = escribe(waId, 'Hola', ahora - 5 * HORA, 'Maximiliana Fernández de Córdoba y Bustamante-Etxeberria');
    registrarSalidaDelBot({ waId, tipo: 'texto', texto: 'Hola. Soy el asistente de Nubimio. ¿En qué puedo ayudarte?' }, ahora - 5 * HORA + 1);
    derivar(waId, 'El cliente ha pedido hablar con una persona', ahora - 4 * HORA);
    responderACliente(id, 'Hola. ¿Qué quieres cambiar?', ahora - 3 * HORA);
    enviar(ahora - 3 * HORA);
    escribe(waId, `https://electrodomesticosysuministrosindustriales.test/${'catalogo-de-lavadoras-secadoras/'.repeat(8)} no funciona`, ahora - 2 * HORA);
    await archivo(waId, 'imagen', ahora - 119 * MIN, null, 'Esta es la fotografía');
    await archivo(waId, 'documento', ahora - 118 * MIN, `${'Presupuesto_definitivo_firmado_'.repeat(3)}2026.pdf`);
    // Lo que descarga no es un audio: sale el aviso de que no se puede escuchar.
    await archivo(waId, 'audio', ahora - 117 * MIN, null);
    crearNota(id, 'Lo mismo que el año pasado. AdministracionFacturacionProveedoresElectrodomesticosYSuministros', 'administracion@pantallas.test', ahora - HORA);
    guardarEtiquetas(id, ['Cambio de web', 'EtiquetaDeTreintaLetrasSeguidas', 'Urgente']);
    const conv = negocioAll<Parameters<typeof guardarResumen>[0]>('SELECT * FROM whatsapp_conversations WHERE id = ?', id)[0]!;
    guardarResumen(conv, { resumen: 'Pide revisar una dirección del catálogo que no funciona y envía una fotografía.', tema: 'Presupuesto' }, ahora - HORA);
    rutas.push(`/whatsapp?id=${id}`);
  }

  // Una petición sobre datos, sin cuenta y fuera de las 24 horas, con una respuesta que WhatsApp ha rechazado.
  const datos = escribe('34611222333', 'Quiero que eliminéis todos mis datos', ahora - 30 * HORA);
  derivar('34611222333', 'Petición sobre sus datos', ahora - 30 * HORA + 1);
  responderACliente(datos, 'Lo revisamos y te contestamos por aquí.', ahora - 9 * HORA);
  for (const h of [8, 7, 6, 5]) enviar(ahora - h * HORA, true);
  rutas.push(`/whatsapp?id=${datos}`);

  // Espera al cliente, con su cierre previsto; una la lleva el asistente y otra está resuelta.
  const espera = escribe('34611222444', '¿Cuánto cuesta una web?', ahora - 6 * HORA, 'Marta');
  derivar('34611222444', 'Pide un presupuesto', ahora - 6 * HORA + 1);
  responderACliente(espera, 'Depende de lo que necesites. ¿A qué se dedica tu negocio?', ahora - 5 * HORA);
  enviar(ahora - 5 * HORA);
  rutas.push(`/whatsapp?monton=en_espera&id=${espera}`);
  rutas.push(`/whatsapp?monton=asistente&id=${escribe('34611222555', '¿Qué horario tenéis?', ahora - HORA, 'Luis')}`);
  const resuelta = escribe('34611222666', 'Gracias', ahora - 20 * HORA, 'Nuria');
  cerrarConversacion(resuelta, 'cerrada', ahora - 19 * HORA);
  rutas.push(`/whatsapp?monton=resueltas&id=${resuelta}`);
  return rutas;
}

sembrar().then(
  (rutas) => {
    process.stdout.write(`\n${JSON.stringify(rutas)}\n`);
    process.exit(0);
  },
  (e: unknown) => {
    console.error(e);
    process.exit(1);
  },
);
