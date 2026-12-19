import { describe, expect, it } from 'vitest';
import { ApiError } from '../src/api';
import { mensajeError, tipoCorreo } from '../src/components/CorreoSaliente';

describe('tipoCorreo', () => {
  it('traduce los tipos conocidos', () => {
    expect(tipoCorreo('quote_reminder')).toBe('Recordatorio de presupuesto');
    expect(tipoCorreo('portal_access')).toBe('Acceso al Área de clientes');
  });
  it('cada tipo que envía el servidor tiene su texto en español', () => {
    // Los `kind` de `sendBrandMail` y `deliverMail`: ninguno debe caer en el texto de respaldo.
    const esperado: Record<string, string> = {
      quote: 'Presupuesto',
      quote_accepted: 'Presupuesto aceptado',
      quote_payment_reminder: 'Recordatorio de pago',
      invoice: 'Factura',
      welcome: 'Bienvenida',
      services_active: 'Servicios activos',
      ai_key: 'Clave de IA',
      invite: 'Invitación',
      password: 'Restablecer contraseña',
      brand: 'Aviso',
      admin_notice: 'Aviso interno',
      test: 'Prueba',
    };
    for (const [kind, texto] of Object.entries(esperado)) expect(tipoCorreo(kind)).toBe(texto);
  });
  it('deja legible un tipo desconocido', () => {
    expect(tipoCorreo('nuevo_tipo')).toBe('Nuevo tipo');
  });
});

describe('mensajeError', () => {
  it('traduce el código y conserva el mensaje si no lo conoce', () => {
    expect(mensajeError(new ApiError(409, 'x', 'mailbox_suspended'))).toContain('suspendido');
    expect(mensajeError(new ApiError(500, 'Fallo raro', 'otro'))).toBe('Fallo raro');
  });
});
