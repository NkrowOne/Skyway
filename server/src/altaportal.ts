/**
 * El alta de la web o del correo (`altaweb.ts`) vista desde el Área de clientes:
 * en qué paso está y qué espera del cliente. Solo lectura.
 *
 * El enlace `/dominio/<token>` llega por correo; sin esto, quien pierde ese
 * correo no puede continuar. Se entrega solo al propietario de la cuenta, que es
 * el destinatario del correo, y mientras el enlace siga vigente.
 */
import { AltaRow, EstadoAlta, FaseAlta, ModoAlta, TipoAlta, enlaceAlta, enlaceCaducado, listAltas, vistaPortal } from './altaweb';

/** Lo que el alta necesita del cliente. Lista cerrada: la web tiene un texto para cada una. */
export type PendienteAlta = 'titular' | 'elegir_dominio' | 'indicar_dominio' | 'pagar_dominio' | 'indicar_buzones' | 'registros' | 'aviso';

export interface AltaPortal {
  id: string;
  negocio: string;
  tipo: TipoAlta;
  estado: EstadoAlta;
  modo: ModoAlta;
  fase: FaseAlta;
  dominio: string | null;
  /** Por orden: el primero es el siguiente paso del cliente. Vacía si no se espera nada de él. */
  pendiente: PendienteAlta[];
  /** Su página del alta, o null si el enlace ha caducado. */
  url: string | null;
  createdAt: number;
  hechaAt: number | null;
}

const MAX_ALTAS = 10;

function pendienteDe(a: AltaRow): PendienteAlta[] {
  const v = vistaPortal(a);
  const p: PendienteAlta[] = [];
  if (v.faltaTitular.length > 0) p.push('titular');
  if (v.puedeElegir) p.push('elegir_dominio');
  if (v.puedeIndicarPropio) p.push('indicar_dominio');
  if (a.estado === 'esperando_pago_extra') p.push('pagar_dominio');
  if (v.puedeIndicarBuzones && v.buzones.length === 0) p.push('indicar_buzones');
  if (a.estado === 'esperando_dns' && v.registros.some((r) => !r.listo)) p.push('registros');
  if (v.aviso && !v.aviso.confirmado) p.push('aviso');
  return p;
}

/** Las altas de la cuenta, de la más reciente a la más antigua; las canceladas y las que detuvo el fin del contrato no se enseñan. */
export function altasDeCuenta(workspaceId: string, ahora = Date.now()): AltaPortal[] {
  return listAltas({ workspaceId })
    .filter((a) => vistaPortal(a).estado !== 'cancelada')
    .slice(0, MAX_ALTAS)
    .map((a) => ({
      id: a.id,
      negocio: a.negocio,
      tipo: a.tipo,
      estado: a.estado,
      modo: a.modo,
      fase: a.fase,
      dominio: a.dominio,
      pendiente: a.estado === 'hecho' ? [] : pendienteDe(a),
      url: enlaceCaducado(a, ahora) ? null : enlaceAlta(a),
      createdAt: a.created_at,
      hechaAt: a.hecha_at,
    }));
}
