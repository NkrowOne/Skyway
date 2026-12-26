import { idDelAncla } from '../useAncla';

/** Una pestaña de una página de ajustes y las secciones que contiene, por su ancla. */
export interface PestanaAjustes {
  key: string;
  label: string;
  secciones: readonly string[];
}

/** «Ajustes» (`/settings`). */
export const PESTANAS_AJUSTES: readonly PestanaAjustes[] = [
  { key: 'dominios', label: 'Dominios', secciones: ['dominios-tls', 'cloudflare', 'dominios', 'comprobar-dominio'] },
  { key: 'correo', label: 'Correo y avisos', secciones: ['mailway', 'correo', 'avisos'] },
  { key: 'claves', label: 'GitHub y claves', secciones: ['github', 'github-clientes', 'github-token', 'resenas-google', 'agentes'] },
  { key: 'copias', label: 'Copias', secciones: ['copias-panel', 'copias-externas'] },
  { key: 'servidor', label: 'Servidor', secciones: ['sistema', 'aislamiento-red', 'registros-contenedores', 'datos-sin-proyecto'] },
];

/** «Área de clientes» (`/client-area`). */
export const PESTANAS_AREA_CLIENTES: readonly PestanaAjustes[] = [
  { key: 'general', label: 'General', secciones: ['portal', 'autoservicio', 'verificacion-movil'] },
  { key: 'claves', label: 'Claves', secciones: ['claves', 'panel-nubimio', 'captacion'] },
  { key: 'correos', label: 'Correos', secciones: ['buzones', 'envio-comercial', 'lista-robinson'] },
  { key: 'contratos', label: 'Contratos', secciones: ['documentos-legales', 'firma-automatica', 'certificados'] },
  { key: 'presupuestos', label: 'Presupuestos', secciones: ['presupuestos', 'recomendaciones'] },
];

/**
 * Pestaña que pide una dirección: la de su ancla (`/settings#correo`, como enlazan
 * las alertas y las conexiones); sin ella, la de `?tab=`; sin ninguna, la primera.
 */
export function pestanaDe(pestanas: readonly PestanaAjustes[], tab: string | null, hash = ''): string {
  const ancla = idDelAncla(hash);
  return (pestanas.find((p) => p.secciones.includes(ancla)) ?? pestanas.find((p) => p.key === tab) ?? pestanas[0]).key;
}
