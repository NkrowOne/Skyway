/**
 * Cuentas de cliente creadas desde el negocio: al aceptar un presupuesto o al
 * dar de alta un cliente en un paso. Una cuenta (workspace) y, si procede, su
 * usuario propietario, con una contraseña aleatoria que nunca se comunica: el
 * cliente entra por enlace desde el Área de clientes.
 *
 * `ensureClientAccount` es síncrona a propósito: la aceptación de un
 * presupuesto la llama dentro de su transacción, y la cuenta tiene que nacer o
 * no nacer junto con todo lo demás.
 */
import { auditSystem } from './audit';
import { brandName, portalPublicUrl, saludoCorreo, sendBrandMail, supportEmail } from './brandmail';
import { normalizeCountry } from './countries';
import { createUser, createWorkspaceRow, getPlan, getUser, getUserByEmail, getWorkspace, listWorkspaceUsers, updateWorkspace } from './db';
import { suscribirExcesoDelPlan } from './tope';
import { UserRow, WorkspaceRow } from './types';
import { hashPassword, randomToken } from './util';
import { normalizeTags } from './workspacetags';
import { anotarSinOfertas, llevaEtiquetaDeOfertas, sinEtiquetaDeOfertas } from './ofertas';

export interface EnsureClientAccountInput {
  workspaceId?: string | null;
  name: string;
  taxId?: string;
  address?: string;
  country?: string;
  billingEmail?: string;
  contactName?: string;
  contactPhone?: string;
  ownerEmail?: string;
  planId?: string | null;
  billingDay?: number;
  notes?: string;
  /** Etiquetas del operador; solo se ponen al crear la cuenta (una que ya existe conserva las suyas). */
  tags?: string[];
  /**
   * Si el correo es de un propietario que ya tiene cuenta, usar esa cuenta en vez
   * de crear otra (por defecto, sí: es lo que se quiere al aceptar un
   * presupuesto). El alta explícita de un cliente lo desactiva.
   */
  reuseOwnerAccount?: boolean;
}

export interface EnsureClientAccountResult {
  workspace: WorkspaceRow;
  owner: UserRow | null;
  workspaceCreated: boolean;
  ownerCreated: boolean;
  warnings: string[];
}

/** Error de entrada de la cuenta (lo traduce cada llamante a su respuesta). */
export class ClientAccountError extends Error {
  constructor(
    message: string,
    public code: string,
  ) {
    super(message);
    this.name = 'ClientAccountError';
  }
}

/** El nombre de la cuenta es también el titular de sus facturas, su dominio y su aviso legal: cabe la razón social entera. */
export const MAX_NOMBRE_CUENTA = 160;

const limpio = (v: string | undefined | null, max: number): string => (v ?? '').replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '').trim().slice(0, max);

/**
 * Completa los datos de una cuenta existente SOLO donde estaban vacíos: lo que
 * el administrador ya tenía escrito manda sobre lo que escribe el cliente.
 */
function completarVacios(ws: WorkspaceRow, input: EnsureClientAccountInput): void {
  const fields: Record<string, unknown> = {};
  const taxId = limpio(input.taxId, 60);
  const address = limpio(input.address, 400);
  const email = limpio(input.billingEmail, 200).toLowerCase();
  const contactName = limpio(input.contactName, 120);
  const contactPhone = limpio(input.contactPhone, 40);
  if (taxId && !ws.billing_tax_id?.trim()) fields.billing_tax_id = taxId;
  if (address && !ws.billing_address?.trim()) {
    fields.billing_address = address;
    // El país acompaña al domicilio: solo se fija si el domicilio estaba vacío.
    if (input.country) fields.billing_country = normalizeCountry(input.country);
  }
  if (email && !ws.billing_email?.trim()) fields.billing_email = email;
  if (contactName && !ws.contact_name?.trim()) fields.contact_name = contactName;
  if (contactPhone && !ws.contact_phone?.trim()) fields.contact_phone = contactPhone;
  if (Object.keys(fields).length > 0) updateWorkspace(ws.id, fields);
}

function crearPropietario(email: string, workspaceId: string): UserRow {
  // Contraseña aleatoria que nadie conoce: el cliente entra por enlace.
  return createUser(email, hashPassword(randomToken(24)), 'owner', workspaceId);
}

/**
 * A quién se avisa de lo que hay que firmar: a su titular o, si la cuenta no tiene a nadie, al correo de
 * la ficha, que recibirá acceso (`acceso`). Null si ese correo falta o ya es de otra persona.
 */
export function destinatarioDe(ws: WorkspaceRow): { correo: string; acceso: boolean } | null {
  const owner = listWorkspaceUsers(ws.id).find((u) => u.role === 'owner');
  if (owner) return { correo: owner.email, acceso: true };
  const correo = limpio(ws.billing_email, 200).toLowerCase();
  return correo && !getUserByEmail(correo) ? { correo, acceso: false } : null;
}

/** Da acceso al destinatario si aún no lo tiene. Solo tras confirmar una persona su correo. */
export function darAcceso(ws: WorkspaceRow, correo: string): boolean {
  const d = destinatarioDe(ws);
  if (!d || d.acceso || d.correo !== correo) return false;
  crearPropietario(correo, ws.id);
  return true;
}

/** Crea o reutiliza la cuenta del cliente (y su propietario). Síncrona. */
export function ensureClientAccount(input: EnsureClientAccountInput): EnsureClientAccountResult {
  const warnings: string[] = [];
  const email = limpio(input.ownerEmail, 200).toLowerCase();
  const usuario = email ? getUserByEmail(email) : undefined;

  // 1. Cuenta ya indicada.
  if (input.workspaceId) {
    const ws = getWorkspace(input.workspaceId);
    if (!ws) throw new ClientAccountError('La cuenta indicada no existe.', 'workspace_not_found');
    completarVacios(ws, input);
    let owner: UserRow | null = null;
    let ownerCreated = false;
    if (email) {
      if (usuario) {
        if (usuario.role === 'owner' && usuario.workspace_id === ws.id) owner = usuario;
        else warnings.push(`El correo ${email} pertenece a otro usuario de Skyway y no se ha vinculado a la cuenta «${ws.name}».`);
      } else if (listWorkspaceUsers(ws.id).some((u) => u.role === 'owner')) {
        // No se da acceso a una cuenta que ya tiene propietario solo porque
        // alguien acepte con otro correo: lo decide el administrador.
        warnings.push(`La cuenta «${ws.name}» ya tiene propietario; no se ha creado un usuario para ${email}.`);
      } else {
        owner = crearPropietario(email, ws.id);
        ownerCreated = true;
      }
    }
    return { workspace: getWorkspace(ws.id)!, owner, workspaceCreated: false, ownerCreated, warnings };
  }

  // 2. El correo es de un propietario con cuenta: se usa esa cuenta.
  if (usuario && input.reuseOwnerAccount !== false && usuario.role === 'owner' && usuario.workspace_id) {
    const ws = getWorkspace(usuario.workspace_id);
    if (ws) {
      completarVacios(ws, input);
      return { workspace: getWorkspace(ws.id)!, owner: usuario, workspaceCreated: false, ownerCreated: false, warnings };
    }
  }

  // 3. Cuenta nueva.
  const name = limpio(input.name, MAX_NOMBRE_CUENTA) || email || 'Cliente';
  const plan = input.planId ? getPlan(input.planId) : undefined;
  if (input.planId && (!plan || plan.archived)) {
    warnings.push('El plan indicado no existe o está archivado; la cuenta se ha creado sin plan.');
  }
  const billingDay = input.billingDay && input.billingDay >= 1 && input.billingDay <= 28 ? Math.floor(input.billingDay) : undefined;
  const ws = createWorkspaceRow(name, {
    plan_id: plan && !plan.archived ? plan.id : null,
    billing_email: limpio(input.billingEmail, 200).toLowerCase() || email || null,
    billing_day: billingDay,
    notes: limpio(input.notes, 2000) || null,
  });
  // Un plan `ampliable` trae los productos que cobran su exceso.
  suscribirExcesoDelPlan(ws, plan && !plan.archived ? plan : undefined);
  const fields: Record<string, unknown> = {};
  const taxId = limpio(input.taxId, 60);
  const address = limpio(input.address, 400);
  if (taxId) fields.billing_tax_id = taxId;
  if (address) fields.billing_address = address;
  fields.billing_country = normalizeCountry(input.country);
  const contactName = limpio(input.contactName, 120);
  const contactPhone = limpio(input.contactPhone, 40);
  if (contactName) fields.contact_name = contactName;
  if (contactPhone) fields.contact_phone = contactPhone;
  const tags = normalizeTags(sinEtiquetaDeOfertas(input.tags ?? []));
  if (tags.length > 0) fields.tags = JSON.stringify(tags);
  updateWorkspace(ws.id, fields);
  if (llevaEtiquetaDeOfertas(input.tags ?? [])) anotarSinOfertas(ws.id);

  let owner: UserRow | null = null;
  let ownerCreated = false;
  if (email) {
    if (!usuario) {
      owner = crearPropietario(email, ws.id);
      ownerCreated = true;
    } else if (usuario.role === 'admin') {
      warnings.push(`El correo ${email} es de un administrador de Skyway: la cuenta se ha creado sin usuario propietario.`);
    } else {
      warnings.push(`El correo ${email} ya es de un usuario de otra cuenta: la cuenta se ha creado sin usuario propietario.`);
    }
  }
  return { workspace: getWorkspace(ws.id)!, owner, workspaceCreated: true, ownerCreated, warnings };
}

/**
 * Correo de bienvenida al Área de clientes, con el enlace para entrar. Devuelve
 * si se ha enviado. Nunca lanza.
 */
export async function sendPortalWelcome(userId: string): Promise<boolean> {
  try {
    const user = getUser(userId);
    if (!user || user.role === 'admin' || !user.workspace_id) return false;
    const base = portalPublicUrl();
    if (!base) return false;
    const ws = getWorkspace(user.workspace_id);
    const marca = brandName();
    const soporte = supportEmail();
    const res = await sendBrandMail({
      to: user.email,
      subject: `Tu acceso al Área de clientes de ${marca}`,
      heading: `Te damos la bienvenida a ${marca}`,
      label: 'Bienvenida',
      preheader: 'Tu cuenta está creada. Así accedes al Área de clientes.',
      paragraphs: [
        saludoCorreo(ws?.contact_name || ws?.name),
        'Hemos creado tu cuenta con este correo electrónico.',
        'Desde el Área de clientes puedes consultar tus presupuestos, facturas y servicios. Para acceder, introduce tu correo electrónico y recibirás un enlace de acceso: **no necesitas contraseña**.',
      ],
      details: [...(ws ? [{ label: 'Cuenta', value: ws.name }] : []), { label: 'Correo de acceso', value: user.email }],
      action: { label: 'Acceder al Área de clientes', url: `${base}/clientes/entrar` },
      kind: 'welcome',
      workspaceId: user.workspace_id,
      footnote: soporte ? `Si tienes cualquier duda, responde a este correo o escribe a ${soporte}.` : 'Si tienes cualquier duda, responde a este correo.',
    });
    if (!res.ok) {
      auditSystem('portal_welcome_failed', `${user.email}: ${res.error}`, { type: 'user', id: user.id });
      return false;
    }
    auditSystem('portal_welcome_sent', user.email, { type: 'user', id: user.id });
    return true;
  } catch {
    return false;
  }
}
