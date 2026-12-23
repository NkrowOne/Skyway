/**
 * Los avisos a la administración cuyo correo aún no ha salido.
 *
 * `notifyAdmin` avisa una sola vez de cada cosa (una transferencia notificada,
 * un alta que necesita a una persona), y casi nadie que la llama lo repite. Si
 * justo entonces el servidor de correo no responde o Skyway se reinicia, el
 * aviso quedaría solo en la campana del panel. Por eso el correo se apunta aquí
 * antes de enviarlo y se borra cuando sale; el planificador envía lo que quede
 * (`avisosTick`, en `avisoseguro.ts`).
 *
 * Aquí solo está la cola. Guarda el correo entero, con datos del cliente: se
 * borra al salir, al mes como mucho y con la cuenta.
 */
import { createHash } from 'node:crypto';
import type { BrandMail } from './brandmail';
import { negocioAll, negocioRun } from './db';
import { id as newId, safeParse } from './util';

/** Un aviso, sin lo que pone quien lo envía. */
export type CorreoAviso = Omit<BrandMail, 'to' | 'kind' | 'internal' | 'idempotencyKey' | 'attachments'>;

/** Un mes sin correo es que nadie lo va a arreglar: queda la alerta del panel. */
const PLAZO_MS = 30 * 86_400_000;
/** Los que se miran en cada pasada. */
const POR_PASADA = 100;
/** Los que se están enviando ahora: el planificador no los repite. Un reinicio la vacía, que es lo que se busca. */
const enMarcha = new Set<string>();

/**
 * La misma para el mismo aviso: si el proceso se corta entre el envío y la
 * marca, repetirlo no lo duplica. Lleva el contenido: con otro texto es otro correo.
 */
export function claveDeEnvio(familia: string, to: string, ids: string[], correo: CorreoAviso): string {
  return `${familia}:${createHash('sha256').update(JSON.stringify([to, ids, correo])).digest('hex')}`;
}

export function apuntarAviso(correo: CorreoAviso): string {
  const id = newId('avs');
  negocioRun('INSERT INTO avisos_por_enviar (id, workspace_id, correo, created_at) VALUES (?, ?, ?, ?)', id, correo.workspaceId ?? null, JSON.stringify(correo), Date.now());
  enMarcha.add(id);
  return id;
}

/** Ha terminado el primer intento: si no ha salido, desde ahora le toca al planificador. */
export function cerrarIntento(id: string, enviado: boolean): void {
  enMarcha.delete(id);
  if (enviado) quitarAvisos([id]);
}

export function quitarAvisos(ids: string[]): void {
  negocioRun(`DELETE FROM avisos_por_enviar WHERE id IN (${ids.map(() => '?').join(',')})`, ...ids);
}

export function quitarAvisosDeCuenta(workspaceId: string): void {
  negocioRun('DELETE FROM avisos_por_enviar WHERE workspace_id = ?', workspaceId);
}

const correoDe = (f: { correo: string }): CorreoAviso => safeParse<CorreoAviso>(f.correo, { subject: 'Aviso', heading: 'Aviso', paragraphs: [] });

/** Los que no llevan cuenta (Captación, altas): al suprimir un cliente se buscan por su contenido. */
export function avisosSinCuenta(): { id: string; correo: CorreoAviso }[] {
  return negocioAll<{ id: string; correo: string }>('SELECT id, correo FROM avisos_por_enviar WHERE workspace_id IS NULL').map((f) => ({ id: f.id, correo: correoDe(f) }));
}

/** Los que siguen sin salir, del más antiguo al más reciente. Olvida los de hace más de un mes. */
export function avisosPorEnviar(ahora: number): { id: string; correo: CorreoAviso }[] {
  negocioRun('DELETE FROM avisos_por_enviar WHERE created_at < ?', ahora - PLAZO_MS);
  return negocioAll<{ id: string; correo: string }>('SELECT id, correo FROM avisos_por_enviar ORDER BY created_at, rowid LIMIT ?', POR_PASADA)
    .filter((f) => !enMarcha.has(f.id))
    .map((f) => ({ id: f.id, correo: correoDe(f) }));
}

/** Solo para pruebas: olvida lo que estaba en marcha, como un reinicio. */
export function _olvidarAvisosEnMarcha(): void {
  enMarcha.clear();
}
