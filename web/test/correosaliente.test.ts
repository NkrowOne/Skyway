import { describe, expect, it } from 'vitest';
import { ApiError } from '../src/api';
import { mensajeError, tipoCorreo } from '../src/components/CorreoSaliente';

describe('tipoCorreo', () => {
  it('traduce los tipos conocidos', () => {
    expect(tipoCorreo('quote_reminder')).toBe('Recordatorio de presupuesto');
    expect(tipoCorreo('portal_access')).toBe('Acceso al Área de clientes');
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
