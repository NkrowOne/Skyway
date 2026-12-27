/**
 * Lo que cambia de persona cuando llega el teléfono de alguien que no lo enseñaba,
 * o cuando un teléfono conocido llega con otro identificador de WhatsApp: lo tiene
 * otra persona, que no hereda nada y se identifica de nuevo.
 */
import { negocioAll, negocioGet, negocioRun, transaction, vaciarBandejaWhatsapp } from './db';
import { SIN_CUENTA, anotarAvisoDelSistema, anularTelefonoDeFicha, cancelarSalidasNumero, quitarNumero } from './whatsapp';
import { Remitente, anotarUsuario } from './whatsappidentidad';

const conversacion = (waId: string) => negocioGet<{ id: string; workspace_id: string | null; baja_at: number | null }>('SELECT id, workspace_id, baja_at FROM whatsapp_conversations WHERE wa_id = ?', waId);
const numero = (waId: string) => negocioGet<{ id: string; workspace_id: string }>('SELECT id, workspace_id FROM whatsapp_numbers WHERE wa_id = ?', waId);

/** Lo que dice un aviso firmado de quien escribe. Va antes que la entrada de su mensaje. */
export function recibirRemitente(r: Remitente, ahora = Date.now()): void {
  const { usuario, telefono } = r;
  if (!usuario) return;
  transaction(() => {
    // Pasar de ninguno al primero no es un cambio: antes Meta no mandaba el identificador.
    if (telefono && negocioGet('SELECT 1 FROM whatsapp_usuarios WHERE wa_id = ? AND user_id <> ?', telefono, usuario)) soltarTelefono(telefono, ahora);
    anotarUsuario(usuario, r, ahora);
    if (telefono) pasarATelefono(usuario, telefono, ahora);
  });
}

/** El teléfono lo tiene otra persona: pierde la cuenta, lo que estaba a medias y lo hablado hasta ahora. */
function soltarTelefono(telefono: string, ahora: number): void {
  const n = numero(telefono);
  if (n) quitarNumero(n.workspace_id, n.id);
  anularTelefonoDeFicha(telefono, ahora);
  negocioRun('DELETE FROM whatsapp_verifications WHERE wa_id = ? AND used_at IS NULL', telefono);
  negocioRun('DELETE FROM whatsapp_acciones WHERE wa_id = ? AND used_at IS NULL', telefono);
  // Si era el de la administración, su PIN tampoco sigue abierto.
  negocioRun("DELETE FROM whatsapp_bloqueos WHERE tipo = 'pin_vigente'");
  cancelarSalidasNumero(telefono, true, ahora);
  const conv = conversacion(telefono);
  if (!conv) return;
  // Siempre después de lo último hablado, aunque sea del mismo milisegundo.
  const ultimo = negocioGet<{ at: number | null }>('SELECT MAX(created_at) AS at FROM whatsapp_messages WHERE conversation_id = ?', conv.id)?.at ?? 0;
  const desde = Math.max(ahora, ultimo + 1);
  negocioRun('UPDATE whatsapp_conversations SET nombre_perfil = NULL, negocio_slug = NULL, historial_desde = MAX(COALESCE(historial_desde, 0), ?), updated_at = ? WHERE id = ?', desde, ahora, conv.id);
  vaciarBandejaWhatsapp({ waId: telefono });
  anotarAvisoDelSistema(conv.id, 'Este teléfono lo utiliza ahora otra persona. Lo anterior es de quien lo tenía antes.', desde);
}

/** Lo que tenía con su identificador pasa a su teléfono. */
function pasarATelefono(usuario: string, telefono: string, ahora: number): void {
  const suya = conversacion(usuario);
  const vinculado = numero(usuario);
  const ambas = !!suya && !!conversacion(telefono);
  // Con dos conversaciones no se mezclan: la del identificador se cierra con su cuenta, que la sigue pudiendo pedir o suprimir.
  if (vinculado && (ambas || numero(telefono))) {
    const aLaCuenta = !numero(telefono);
    const fila = negocioGet<Record<string, string | number>>('SELECT * FROM whatsapp_numbers WHERE id = ?', vinculado.id)!;
    quitarNumero(vinculado.workspace_id, vinculado.id);
    // Un número habla por una sola cuenta: si el teléfono ya tiene la suya, se queda con ella.
    if (aLaCuenta) {
      negocioRun('INSERT INTO whatsapp_numbers (id, workspace_id, wa_id, method, verified_at, created_at) VALUES (?, ?, ?, ?, ?, ?)', fila.id, fila.workspace_id, telefono, fila.method, fila.verified_at, fila.created_at);
    }
  } else negocioRun('UPDATE whatsapp_numbers SET wa_id = ? WHERE wa_id = ?', telefono, usuario);
  for (const tabla of ['whatsapp_verifications', 'whatsapp_acciones']) negocioRun(`UPDATE ${tabla} SET wa_id = ? WHERE wa_id = ?`, telefono, usuario);
  negocioRun("UPDATE whatsapp_intentos SET clave = ? WHERE tipo = 'verificacion' AND clave = ?", telefono, usuario);
  // El bloqueo más largo de los dos: enseñar el teléfono nunca lo acorta.
  negocioRun(
    `INSERT INTO whatsapp_bloqueos (clave, tipo, hasta, created_at) SELECT ?, tipo, hasta, created_at FROM whatsapp_bloqueos WHERE tipo = 'verificacion' AND clave = ?
     ON CONFLICT(tipo, clave) DO UPDATE SET hasta = MAX(hasta, excluded.hasta)`,
    telefono, usuario,
  );
  negocioRun("DELETE FROM whatsapp_bloqueos WHERE tipo = 'verificacion' AND clave = ?", usuario);
  for (const antes of ['', SIN_CUENTA]) {
    for (const u of negocioAll<{ dia: string; n: number }>('SELECT dia, n FROM whatsapp_ia_usos WHERE wa_id = ?', antes + usuario)) {
      negocioRun('INSERT INTO whatsapp_ia_usos (dia, wa_id, n) VALUES (?, ?, ?) ON CONFLICT(dia, wa_id) DO UPDATE SET n = n + excluded.n', u.dia, antes + telefono, u.n);
    }
    negocioRun('DELETE FROM whatsapp_ia_usos WHERE wa_id = ?', antes + usuario);
  }
  if (!suya) return;
  if (!ambas) {
    for (const tabla of ['whatsapp_conversations', 'whatsapp_messages', 'whatsapp_archivos', 'whatsapp_salida']) {
      negocioRun(`UPDATE ${tabla} SET wa_id = ? WHERE wa_id = ?`, telefono, usuario);
    }
    return;
  }
  // Lo que esperaba salir hacia el identificador ya no tiene a quién ir.
  cancelarSalidasNumero(usuario, true, ahora);
  // Su «no me escribáis» vale en las dos.
  if (suya.baja_at !== null) negocioRun('UPDATE whatsapp_conversations SET baja_at = COALESCE(baja_at, ?), avisos_whatsapp = 0 WHERE wa_id = ?', suya.baja_at, telefono);
}
