import { useCallback } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { api } from '../../api';
import { CorreoAjustes } from '../../plataforma';
import { BillingAutomation, BillingProfileResponse } from '../../types';
import { useToast } from '../ui';
import { FacturaContable, ResumenContable } from './contabilidad';

/*
 * Consultas que comparten las pestañas de «Contabilidad». Las claves son las
 * de siempre, porque otras pantallas las invalidan (un presupuesto cobrado
 * refresca `accounting-invoices`; los ajustes de correo, `mailSettings`).
 */
export const CLAVES = {
  resumen: ['accounting-summary'],
  facturas: ['accounting-invoices'],
  perfil: ['billing-profile'],
  automatizacion: ['billing-automation'],
  correo: ['mailSettings'],
} as const;

export function useResumen() {
  return useQuery({ queryKey: CLAVES.resumen, queryFn: () => api.get<ResumenContable>('/accounting/summary?months=12') });
}

/**
 * Todas las facturas, en una sola consulta: el estado y la búsqueda se filtran
 * en el navegador, así cambiar de filtro es inmediato y los contadores de cada
 * estado salen de la misma lista que se pinta.
 */
export function useFacturas() {
  return useQuery({ queryKey: CLAVES.facturas, queryFn: () => api.get<{ invoices: FacturaContable[] }>('/accounting/invoices') });
}

export function usePerfil() {
  return useQuery({ queryKey: CLAVES.perfil, queryFn: () => api.get<BillingProfileResponse>('/billing/profile') });
}

export function useAutomatizacion() {
  return useQuery({ queryKey: CLAVES.automatizacion, queryFn: () => api.get<{ automation: BillingAutomation }>('/billing/automation') });
}

export function useCorreo() {
  return useQuery({ queryKey: CLAVES.correo, queryFn: () => api.get<CorreoAjustes>('/mail/settings') });
}

/**
 * Tras emitir o cobrar una factura cambian el resumen, la lista y la ficha de
 * su cuenta (sus facturas, sus avisos de impago y el «facturado hasta»). Se
 * refresca todo a la vez para que ninguna pantalla enseñe el estado anterior.
 */
export function useRefrescarFacturas(): (workspaceId?: string) => Promise<void> {
  const queryClient = useQueryClient();
  return useCallback(
    async (workspaceId?: string) => {
      const claves: readonly (readonly string[])[] = [
        CLAVES.resumen,
        CLAVES.facturas,
        ...(workspaceId ? [['ws-invoices', workspaceId], ['ws-alerts', workspaceId], ['workspace', workspaceId]] : []),
      ];
      await Promise.all(claves.map((queryKey) => queryClient.invalidateQueries({ queryKey })));
    },
    [queryClient],
  );
}

/**
 * Guarda una parte del perfil de facturación. El servidor fusiona lo que
 * recibe con lo que tiene, así que cada sección envía solo sus campos. La
 * mutación no termina hasta que han vuelto los datos nuevos: el botón sigue
 * ocupado y el formulario no enseña ni un momento lo anterior.
 */
export function useGuardarPerfil(mensaje: string, tambien: readonly (readonly string[])[] = []) {
  const toast = useToast();
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async (cuerpo: Record<string, unknown>) => {
      await api.put('/billing/profile', cuerpo);
      await Promise.all([CLAVES.perfil, ...tambien].map((queryKey) => queryClient.invalidateQueries({ queryKey })));
    },
    onSuccess: () => toast(mensaje, 'ok'),
    onError: (err: Error) => toast(err.message, 'err'),
  });
}
