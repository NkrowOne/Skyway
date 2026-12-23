/**
 * Avisos del panel que nombran a una cuenta sin llevar su identificador.
 *
 * Los de Captación («Panadería ha respondido a la propuesta»), los del alta o
 * los del resumen de pendientes nacen sin cuenta: borrar por `workspace_id` los
 * dejaba con el nombre de un cliente ya suprimido y, sin resolver, no caducan.
 * Se buscan por su clave, que lleva el alta, la propuesta, la solicitud o el
 * presupuesto, y por los datos del cliente en el texto. Así un aviso nuevo no
 * necesita apuntarse aquí.
 */
import { avisosSinCuenta, quitarAvisos } from './avisosporenviar';
import { negocioAll, negocioRun } from './db';

/** Un nombre más corto está dentro de demasiadas palabras. */
const LARGO_MINIMO = 4;

const porCuenta = (sql: string, workspaceId: string): string[] => {
  const veces = (sql.match(/\?/g) ?? []).length;
  return negocioAll<{ v: string | null }>(sql, ...Array<string>(veces).fill(workspaceId))
    .map((f) => (f.v ?? '').trim())
    .filter(Boolean);
};

/** Las propuestas de captación de las que nació la cuenta: por su alta o por un presupuesto. */
export const SLUGS_DE_LA_CUENTA = `SELECT propuesta_slug AS v FROM altas_web WHERE workspace_id = ? AND propuesta_slug IS NOT NULL
  UNION SELECT propuesta_slug FROM quotes WHERE workspace_id = ? AND propuesta_slug IS NOT NULL`;

const CLAVES = `${SLUGS_DE_LA_CUENTA}
  UNION SELECT id FROM altas_web WHERE workspace_id = ?
  UNION SELECT id FROM quotes WHERE workspace_id = ?
  UNION SELECT id FROM requests WHERE workspace_id = ?`;

const DATOS = `SELECT name AS v FROM workspaces WHERE id = ?
  UNION SELECT contact_phone FROM workspaces WHERE id = ?
  UNION SELECT billing_email FROM workspaces WHERE id = ?
  UNION SELECT email FROM users WHERE workspace_id = ?
  UNION SELECT negocio FROM altas_web WHERE workspace_id = ?
  UNION SELECT customer_name FROM quotes WHERE workspace_id = ?
  UNION SELECT email FROM quotes WHERE workspace_id = ?
  UNION SELECT number FROM quotes WHERE workspace_id = ?
  UNION SELECT company FROM requests WHERE workspace_id = ?
  UNION SELECT email FROM requests WHERE workspace_id = ?
  UNION SELECT nombre FROM captacion_oportunidades WHERE slug IN (${SLUGS_DE_LA_CUENTA})`;

/** Las personas de contacto. Un nombre de pila suelto no identifica a nadie y borraría avisos de otros clientes. */
const PERSONAS = `SELECT contact_name AS v FROM workspaces WHERE id = ?
  UNION SELECT contact_name FROM quotes WHERE workspace_id = ?
  UNION SELECT name FROM requests WHERE workspace_id = ?`;

/** Los borra, también los que esperan a salir por correo. Antes de vaciar los datos de la cuenta: después ya no se sabe qué buscar. */
export function borrarAvisosQueNombran(workspaceId: string): number {
  const claves = new Set(porCuenta(CLAVES, workspaceId));
  const datos = [...porCuenta(DATOS, workspaceId), ...porCuenta(PERSONAS, workspaceId).filter((p) => /\s/.test(p))].filter((d) => d.length >= LARGO_MINIMO);
  // Palabras completas: «Bar Sol» no borra los avisos de «Bar Soledad».
  const nombra = datos.length > 0 ? new RegExp(`(?<![\\p{L}\\p{N}])(?:${datos.map((d) => d.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|')})(?![\\p{L}\\p{N}])`, 'iu') : null;
  let borrados = 0;
  for (const a of negocioAll<{ id: string; texto: string; dedupe_key: string | null }>(
    "SELECT id, title || ' ' || message || ' ' || COALESCE(explanation, '') AS texto, dedupe_key FROM alerts WHERE workspace_id IS NULL",
  )) {
    if (!a.dedupe_key?.split(':').some((parte) => claves.has(parte)) && !nombra?.test(a.texto)) continue;
    borrados += negocioRun('DELETE FROM alerts WHERE id = ?', a.id);
  }
  // El correo de esos avisos espera en su cola hasta un mes. Allí la clave solo puede ir en el enlace.
  const correos = avisosSinCuenta().filter(({ correo }) => correo.action?.url.split(/[/?&=#:]/).some((parte) => claves.has(parte)) || nombra?.test(textosDe(correo)));
  if (correos.length > 0) quitarAvisos(correos.map((c) => c.id));
  return borrados + correos.length;
}

/** Todo lo escrito en el correo, campo a campo: dentro del JSON, un salto de línea pega una letra a la palabra siguiente. */
function textosDe(valor: unknown): string {
  if (typeof valor === 'string') return valor;
  return valor && typeof valor === 'object' ? Object.values(valor).map(textosDe).join('\n') : '';
}
