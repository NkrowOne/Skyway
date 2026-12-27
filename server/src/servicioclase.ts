/** Qué es un servicio para quien no entra en el panel: una web, otra aplicación o una base de datos. */
import type { ServiceRow } from './types';

export function claseDeServicio(s: ServiceRow): 'web' | 'app' | 'database' {
  if (s.type === 'database') return 'database';
  const cfg = s.config as { staticSite?: unknown; builder?: string; domains?: string[] };
  if (cfg.staticSite || cfg.builder === 'static' || (cfg.domains ?? []).length > 0) return 'web';
  return 'app';
}
