import { Suspense, useEffect, useLayoutEffect, useMemo, useRef, useState, type FocusEvent } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Link, Outlet, useLocation, useMatch, useNavigate } from 'react-router-dom';
import {
  Activity,
  ArrowUpRight,
  AlertCircle,
  AlertTriangle,
  Bell,
  BellRing,
  Boxes,
  Building2,
  ChevronDown,
  ChevronRight,
  CreditCard,
  FileText,
  FolderKanban,
  Globe,
  Hammer,
  Inbox,
  HardDrive,
  House,
  Landmark,
  LayoutDashboard,
  Keyboard,
  LifeBuoy,
  ListChecks,
  ClipboardCheck,
  LogOut,
  Mail,
  Menu,
  MessageCircle,
  Moon,
  Network,
  PanelLeftClose,
  PanelLeftOpen,
  Plug,
  Rocket,
  Search,
  Settings,
  ShieldCheck,
  Store,
  Sun,
  Sparkles,
  UserRound,
  Users2,
} from 'lucide-react';
import { createPortal } from 'react-dom';
import { api, listarProyectos } from '../api';
import { RUTA_SALTO_CORREO, urlDePanel } from '../cuentanubimio';
import { EnlaceDestino } from './EnlaceDestino';
import type { Lista } from './whatsapp/datos';
import { isEditableTarget, useMediaQuery, usePresence } from '../hooks';
import { Alert, Me, Project, Service, SystemInfo } from '../types';
import { CMD_K_LABEL, cx, fmtBytes, fmtNum, SEVERITY_LABEL, SEVERITY_TONE, timeAgo } from '../utils';
import { ModuleLogo, moduleKind } from './ModuleIcon';
import { Chip, Contador, Kbd, PuntoContador, Spinner, StatusBadge } from './ui';
import ErrorBoundary from './ErrorBoundary';
import { IconoSkyway, MarcaSkyway } from './Marca';
import ServidorEnEspera from './ServidorEnEspera';
import { usePendientes } from './pendientes/tipos';
import { useTema } from '../tema';

const PAGE_LABEL: Record<string, string> = {
  '/security': 'Seguridad',
  '/settings': 'Ajustes',
  '/connections': 'Conexiones',
  '/alerts': 'Alertas',
  '/help': 'Ayuda',
  '/users': 'Usuarios',
  '/account': 'Mi perfil',
  '/monitor': 'Monitor',
  '/projects': 'Proyectos por cliente',
  '/sites': 'Sitios web',
  '/workspaces': 'Cuentas y clientes',
  '/plans': 'Planes',
  '/catalog': 'Catálogo',
  '/accounting': 'Contabilidad',
  '/quotes': 'Presupuestos',
  '/requests': 'Solicitudes',
  '/whatsapp': 'WhatsApp',
  '/approvals': 'Por aprobar',
  '/custom-webs': 'Webs a medida',
  '/client-area': 'Área de clientes',
  '/launch': 'Lanzar cliente',
  '/ai-usage': 'Consumo de IA',
  '/network': 'Red de servidores',
};

// ---------- Paleta de comandos (⌘K) ----------

interface PaletteItem {
  key: string;
  group: 'Proyectos y Servicios' | 'Acciones rápidas';
  icon: React.ReactNode;
  label: React.ReactNode;
  meta?: React.ReactNode;
  keywords: string;
  to: string;
}

function CommandPalette({ open, onClose, unread, isAdmin, isManager }: { open: boolean; onClose: () => void; unread: number; isAdmin: boolean; isManager: boolean }) {
  const navigate = useNavigate();
  const { mounted, closing } = usePresence(open, 180);
  const [query, setQuery] = useState('');
  const [sel, setSel] = useState(0);
  const listRef = useRef<HTMLDivElement>(null);

  const projects = useQuery({
    queryKey: ['projects'],
    queryFn: listarProyectos,
    enabled: open,
    staleTime: 30_000,
  });

  useEffect(() => {
    if (open) {
      setQuery('');
      setSel(0);
    }
  }, [open]);

  // Cada fila lleva su posición en la lista filtrada: la necesita para saber si está seleccionada.
  const items = useMemo<(PaletteItem & { idx: number })[]>(() => {
    const list: PaletteItem[] = (projects.data?.projects ?? []).flatMap((p) => {
      const pItem: PaletteItem = {
        key: `p-${p.id}`,
        group: 'Proyectos y Servicios',
        icon: <Boxes size={15} className="text-acc-soft" />,
        label: <span className="font-semibold text-txt">{p.name}</span>,
        meta: p.client ? `${p.client} · ${p.serviceCount ?? 0} serv.` : `${p.serviceCount ?? 0} serv.`,
        keywords: `${p.name} ${p.slug} ${p.client ?? ''}`.toLowerCase(),
        to: `/projects/${p.id}`,
      };

      const sItems: PaletteItem[] = (p.services ?? []).map((s) => ({
        key: `s-${s.id}`,
        group: 'Proyectos y Servicios',
        icon: <ModuleLogo kind={moduleKind(s)} size={14} />,
        label: (
          <span>
            <span className="font-medium text-txt">{s.name}</span>
            <span className="ml-2 text-xs text-subtle font-normal">en {p.name}</span>
          </span>
        ),
        meta: s.type,
        keywords: `${s.name} ${s.type} ${p.name} ${p.slug} ${(s.config?.repoUrl ?? '')} ${(s.config?.image ?? '')} ${(s.config?.template ?? '')}`.toLowerCase(),
        to: `/projects/${p.id}?s=${s.id}`,
      }));

      return [pItem, ...sItems];
    });
    const actions: PaletteItem[] = [
      {
        key: 'a-monitor',
        group: 'Acciones rápidas',
        icon: <Activity size={15} className="text-subtle" />,
        label: 'Monitor: todos los servicios y búsqueda en registros',
        keywords: 'monitor debug logs estado cpu ram disco buscar depurar',
        to: '/monitor',
      },
      {
        key: 'a-sites',
        group: 'Acciones rápidas',
        icon: <Globe size={15} className="text-subtle" />,
        label: 'Sitios web',
        keywords: 'sitios webs servicios apps aplicaciones dominios paginas accesos tls https',
        to: '/sites',
      },
      {
        key: 'a-alerts',
        group: 'Acciones rápidas',
        icon: <BellRing size={15} className="text-subtle" />,
        label: 'Ver alertas activas',
        meta:
          unread > 0 ? (
            <Chip size="sm" tone="err">{unread}</Chip>
          ) : undefined,
        keywords: 'alertas avisos notificaciones',
        to: '/alerts',
      },
      {
        key: 'a-help',
        group: 'Acciones rápidas',
        icon: <LifeBuoy size={15} className="text-subtle" />,
        label: 'Ayuda y asistente',
        keywords: 'ayuda asistente faq preguntas frecuentes soporte error falla no arranca importar env dominio',
        to: '/help',
      },
      {
        key: 'a-account',
        group: 'Acciones rápidas',
        icon: <UserRound size={15} className="text-subtle" />,
        label: 'Mi perfil (llaves de acceso y tokens)',
        keywords: 'cuenta llave de acceso passkey token contraseña api',
        to: '/account',
      },
      ...(isManager
        ? [
            {
              key: 'a-workspaces',
              group: 'Acciones rápidas' as const,
              icon: <Building2 size={15} className="text-subtle" />,
              label: isAdmin ? 'Cuentas y clientes' : 'Tu cuenta',
              keywords: 'cuentas clientes workspaces cuota recursos facturacion planes empresa',
              to: '/workspaces',
            },
          ]
        : []),
      ...(isAdmin
        ? [
            {
              key: 'a-projects',
              group: 'Acciones rápidas' as const,
              icon: <FolderKanban size={15} className="text-subtle" />,
              label: 'Proyectos por cliente',
              keywords: 'proyectos clientes cuentas workspaces espacios servicios',
              to: '/projects',
            },
            {
              key: 'a-pendiente',
              group: 'Acciones rápidas' as const,
              icon: <ListChecks size={15} className="text-subtle" />,
              label: 'Pendiente: cobros, solicitudes y avisos por atender',
              keywords: 'pendiente pendientes tareas cobros cobrar transferencia solicitudes avisos puesta en marcha inicio hoy',
              to: '/',
            },
            {
              key: 'a-accounting',
              group: 'Acciones rápidas' as const,
              icon: <Landmark size={15} className="text-subtle" />,
              label: 'Contabilidad de la empresa',
              keywords: 'contabilidad ingresos facturacion cobros stripe impuestos iva empresa exportar',
              to: '/accounting',
            },
            {
              key: 'a-launch',
              group: 'Acciones rápidas' as const,
              icon: <Rocket size={15} className="text-subtle" />,
              label: 'Lanzar cliente: alta o ampliación con su presupuesto',
              keywords: 'lanzar cliente alta nuevo ampliar servicios recursos presupuesto web correo ia hosting',
              to: '/launch',
            },
            {
              key: 'a-quotes',
              group: 'Acciones rápidas' as const,
              icon: <FileText size={15} className="text-subtle" />,
              label: 'Presupuestos',
              keywords: 'presupuestos ofertas propuestas clientes enviar aceptar cobrar',
              to: '/quotes',
            },
            {
              key: 'a-requests',
              group: 'Acciones rápidas' as const,
              icon: <Inbox size={15} className="text-subtle" />,
              label: 'Solicitudes de clientes',
              keywords: 'solicitudes peticiones formulario web contacto cambios soporte',
              to: '/requests',
            },
            {
              key: 'a-plans',
              group: 'Acciones rápidas' as const,
              icon: <CreditCard size={15} className="text-subtle" />,
              label: 'Planes de facturación',
              keywords: 'planes precios cuotas facturacion suscripcion',
              to: '/plans',
            },
            {
              key: 'a-catalog',
              group: 'Acciones rápidas' as const,
              icon: <Boxes size={15} className="text-subtle" />,
              label: 'Catálogo de servicios',
              keywords: 'catalogo productos servicios web ia hosting bbdd dominio soporte precios uso tramos suscripcion',
              to: '/catalog',
            },
            {
              key: 'a-users',
              group: 'Acciones rápidas' as const,
              icon: <Users2 size={15} className="text-subtle" />,
              label: 'Gestionar usuarios',
              keywords: 'usuarios roles clientes workspaces permisos',
              to: '/users',
            },
            {
              key: 'a-security',
              group: 'Acciones rápidas' as const,
              icon: <ShieldCheck size={15} className="text-subtle" />,
              label: 'Abrir panel de seguridad',
              keywords: 'seguridad auditoria contraseña',
              to: '/security',
            },
            {
              key: 'a-settings',
              group: 'Acciones rápidas' as const,
              icon: <Settings size={15} className="text-subtle" />,
              label: 'Ajustes del servidor',
              keywords: 'ajustes configuracion dominios github telegram',
              to: '/settings',
            },
            {
              key: 'a-connections',
              group: 'Acciones rápidas' as const,
              icon: <Plug size={15} className="text-subtle" />,
              label: 'Conexiones: claves de otros servicios y su estado',
              keywords: 'conexiones claves api token tokens integraciones anthropic gemini openai stripe qonto mailway cloudflare dondominio github telegram whatsapp ia error',
              to: '/connections',
            },
            {
              key: 'a-network',
              group: 'Acciones rápidas' as const,
              icon: <Network size={15} className="text-subtle" />,
              label: 'Red de servidores',
              keywords: 'red servidores nodos repartir carga mailway skyway estado',
              to: '/network',
            },
            {
              key: 'a-orphans',
              group: 'Acciones rápidas' as const,
              icon: <HardDrive size={15} className="text-subtle" />,
              label: 'Datos sin proyecto',
              keywords: 'datos sin proyecto volumenes volúmenes huerfanos huérfanos espacio disco borrar eliminar copias',
              to: '/settings#datos-sin-proyecto',
            },
          ]
        : []),
    ];
    const q = query.trim().toLowerCase();
    const all = [...list, ...actions];
    // El índice se fija aquí una vez: buscarlo con indexOf al pintar cada fila
    // era cuadrático y se repetía con cada tecla.
    return (q ? all.filter((i) => i.keywords.includes(q)) : all).map((item, idx) => ({ ...item, idx }));
  }, [projects.data, query, unread, isAdmin, isManager]);

  useEffect(() => {
    setSel((s) => Math.min(s, Math.max(0, items.length - 1)));
  }, [items.length]);

  useEffect(() => {
    // Mantiene visible la fila seleccionada al navegar con flechas.
    listRef.current?.querySelector<HTMLElement>(`[data-idx="${sel}"]`)?.scrollIntoView({ block: 'nearest' });
  }, [sel]);

  if (!mounted) return null;

  const go = (item: PaletteRow) => {
    onClose();
    navigate(item.to);
  };

  const groups: PaletteItem['group'][] = ['Proyectos y Servicios', 'Acciones rápidas'];
  type PaletteRow = PaletteItem & { idx: number };

  return createPortal(
    <div
      className={cx(
        // Con el teclado del móvil abierto la paleta baja de sitio: dvh la deja pegada arriba.
        'fixed inset-0 z-50 flex items-start justify-center bg-black/65 px-3 pb-4 pt-[6dvh] sm:px-4 sm:pt-[15vh]',
        closing ? 'overlay-out' : 'overlay-in',
      )}
      onMouseDown={onClose}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label="Paleta de comandos"
        className={cx(
          'lit lit-alto w-full max-w-[36.25rem] overflow-hidden rounded-2xl border border-line bg-surface shadow-lvl3',
          closing ? 'panel-out' : 'panel-in',
        )}
        onMouseDown={(e) => e.stopPropagation()}
      >
        <div className="flex items-center gap-2.5 border-b border-line px-4 py-3.5">
          <Search size={16} className="shrink-0 text-subtle" />
          <input
            autoFocus
            value={query}
            onChange={(e) => {
              setQuery(e.target.value);
              setSel(0);
            }}
            onKeyDown={(e) => {
              if (e.key === 'ArrowDown') {
                e.preventDefault();
                setSel((s) => Math.min(s + 1, items.length - 1));
              } else if (e.key === 'ArrowUp') {
                e.preventDefault();
                setSel((s) => Math.max(s - 1, 0));
              } else if (e.key === 'Enter' && items[sel]) {
                e.preventDefault();
                go(items[sel]);
              }
            }}
            placeholder="Buscar proyectos, servicios o acciones"
            autoCapitalize="none"
            autoCorrect="off"
            enterKeyHint="go"
            className="min-w-0 flex-1 bg-transparent text-base text-txt outline-none placeholder:text-subtle focus-visible:[outline:none]"
          />
          <Kbd>esc</Kbd>
        </div>
        <div ref={listRef} className="max-h-[min(23.75rem,50dvh)] overflow-y-auto overscroll-contain p-2">
          {items.length === 0 && <p className="px-3 py-8 text-center text-sm text-subtle">Sin resultados para «{query}»</p>}
          {groups.map((g) => {
            const rows = items.filter((i) => i.group === g);
            if (rows.length === 0) return null;
            return (
              <div key={g}>
                <p className="mx-2 mb-1.5 mt-1.5 eyebrow text-subtle">{g}</p>
                {rows.map((item) => {
                  const idx = item.idx;
                  const selected = idx === sel;
                  return (
                    <button
                      key={item.key}
                      data-idx={idx}
                      onClick={() => go(item)}
                      onMouseMove={() => setSel(idx)}
                      className={cx(
                        'flex w-full items-center gap-2.5 rounded-lg px-2.5 py-2 text-left max-sm:min-h-11',
                        selected && 'bg-surface2 shadow-[inset_2px_0_0_var(--color-cursor)]',
                      )}
                    >
                      {item.icon}
                      <span className="flex-1 truncate text-sm text-txt">{item.label}</span>
                      {item.meta && <span className="shrink-0 text-xs text-subtle">{item.meta}</span>}
                      {selected && <Kbd>↵</Kbd>}
                    </button>
                  );
                })}
              </div>
            );
          })}
        </div>
        <div className="flex items-center gap-3.5 border-t border-line bg-bg px-4 py-2 text-xs text-subtle">
          <span className="flex items-center gap-1">
            <Kbd>↑↓</Kbd> navegar
          </span>
          <span className="flex items-center gap-1">
            <Kbd>↵</Kbd> abrir
          </span>
          <span className="flex items-center gap-1">
            <Kbd>esc</Kbd> cerrar
          </span>
          <span className="ml-auto flex items-center gap-1">
            <Kbd>?</Kbd> atajos
          </span>
        </div>
      </div>
    </div>,
    document.body,
  );
}

// ---------- Ayuda de atajos (?) ----------

function ShortcutsHelp({ open, onClose }: { open: boolean; onClose: () => void }) {
  const { mounted, closing } = usePresence(open, 180);
  if (!mounted) return null;
  const rows: { label: string; keys: string[] }[] = [
    { label: 'Paleta de comandos', keys: [CMD_K_LABEL] },
    { label: 'Ir a proyectos', keys: ['g', 'p'] },
    { label: 'Ir al monitor', keys: ['g', 'm'] },
    { label: 'Ir a sitios web', keys: ['g', 'w'] },
    { label: 'Ir a seguridad', keys: ['g', 's'] },
    { label: 'Ir a alertas', keys: ['g', 'a'] },
    { label: 'Cerrar panel lateral y diálogos', keys: ['esc'] },
    { label: 'Mostrar esta ayuda', keys: ['?'] },
  ];
  return createPortal(
    <div
      className={cx(
        'fixed inset-0 z-50 flex items-center justify-center bg-black/65 p-4',
        closing ? 'overlay-out' : 'overlay-in',
      )}
      onMouseDown={onClose}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label="Atajos de teclado"
        className={cx(
          'lit lit-alto w-full max-w-[26.25rem] rounded-2xl border border-line bg-surface p-5 shadow-lvl3',
          closing ? 'panel-out' : 'panel-in',
        )}
        onMouseDown={(e) => e.stopPropagation()}
      >
        <div className="mb-3.5 flex items-center gap-2">
          <Keyboard size={16} className="text-acc-soft" />
          <h2 className="text-base font-semibold">Atajos de teclado</h2>
        </div>
        <div className="flex flex-col gap-2.5 text-sm">
          {rows.map((r) => (
            <div key={r.label} className="flex items-center justify-between">
              <span className="text-sub">{r.label}</span>
              <span className="flex gap-1">
                {r.keys.map((k) => (
                  <Kbd key={k}>{k}</Kbd>
                ))}
              </span>
            </div>
          ))}
        </div>
      </div>
    </div>,
    document.body,
  );
}

// ---------- Campana de alertas ----------

function AlertBell() {
  const [tema] = useTema();
  const [open, setOpen] = useState(false);
  const menu = usePresence(open, 150);
  const ref = useRef<HTMLDivElement>(null);
  const queryClient = useQueryClient();

  const alerts = useQuery({
    queryKey: ['alerts', 'bell'],
    queryFn: () => api.get<{ alerts: Alert[]; unread: number }>('/alerts?limit=6'),
    refetchInterval: 15_000,
  });

  // Solo se escucha mientras está abierto: cerrado, cada toque en la página
  // pasaba por aquí para nada.
  useEffect(() => {
    if (!open) return;
    const onClick = (e: PointerEvent) => {
      if (ref.current && !ref.current.contains(e.target as Node)) setOpen(false);
    };
    window.addEventListener('pointerdown', onClick);
    return () => window.removeEventListener('pointerdown', onClick);
  }, [open]);

  const unread = alerts.data?.unread ?? 0;

  const toggle = async () => {
    const next = !open;
    setOpen(next);
    if (next && unread > 0) {
      try {
        await api.post('/alerts/read-all');
        queryClient.invalidateQueries({ queryKey: ['alerts'] });
        queryClient.invalidateQueries({ queryKey: ['projects'] });
      } catch {
        /* el contador se queda; se reintenta al abrir de nuevo */
      }
    }
  };

  return (
    <div className="relative" ref={ref}>
      <button
        type="button"
        onClick={toggle}
        className="press relative rounded-lg p-2 leading-none text-sub hover:bg-surface2 hover:text-txt max-sm:p-2.5"
        title="Alertas" aria-label="Alertas"
        aria-expanded={open}
      >
        <Bell size={16} />
        {unread > 0 && (
          <span
            key={unread}
            className="pop-in absolute -right-px -top-px flex h-[0.9375rem] min-w-[0.9375rem] items-center justify-center rounded-chip bg-[#d92d20] px-1 text-micro font-bold leading-none text-white"
          >
            {unread > 9 ? '9+' : unread}
          </span>
        )}
      </button>
      {menu.mounted && (
        <div
          data-tema={tema}
          className={cx(
            /*
             * En móvil se ancla a la pantalla, no a la campana: colgado de su
             * borde derecho con casi todo el ancho, se salía por la izquierda.
             * (La topbar lleva backdrop-filter y es el bloque contenedor del
             * fixed; como ocupa todo el ancho arriba, coincide con la pantalla.)
             */
            'lit lit-alto z-50 origin-top-right rounded-xl border border-line bg-surface shadow-lvl3',
            'max-sm:fixed max-sm:inset-x-3 max-sm:top-14 sm:absolute sm:right-0 sm:top-11 sm:w-96',
            menu.closing ? 'menu-out' : 'menu-in',
          )}
        >
          <div className="flex items-center justify-between border-b border-line px-4 py-2.5">
            <span className="text-sm font-semibold">Alertas</span>
            <Link to="/alerts" onClick={() => setOpen(false)} className="text-xs font-semibold text-acc-soft hover:underline">
              Ver todas
            </Link>
          </div>
          <div className="max-h-[min(24rem,60dvh)] overflow-y-auto overscroll-contain p-2">
            {alerts.isError ? (
              <p className="flex items-center justify-center gap-1.5 px-3 py-6 text-center text-xs text-err" role="alert">
                <AlertCircle size={13} aria-hidden /> No se han podido cargar las alertas
              </p>
            ) : (
              (alerts.data?.alerts ?? []).length === 0 && (
                <p className="px-3 py-6 text-center text-xs text-sub">No hay alertas.</p>
              )
            )}
            {alerts.data?.alerts.map((a) => (
              <EnlaceDestino
                key={a.id}
                destino={a}
                onClick={() => setOpen(false)}
                className="grid grid-cols-[minmax(0,1fr)_auto] items-baseline gap-x-2 gap-y-1 rounded-lg px-3 py-2 hover:bg-surface2 max-sm:py-2.5"
              >
                <span className={cx('truncate text-xs font-medium', !!a.resolved_at && 'text-sub')}>{a.title}</span>
                <span className="text-xs text-subtle tnum">{timeAgo(a.ts)}</span>
                <span className="col-span-2 flex min-w-0 items-center gap-1.5 text-xs text-sub">
                  <StatusBadge
                    size="sm"
                    tone={a.resolved_at ? 'ok' : SEVERITY_TONE[a.severity]}
                    label={a.resolved_at ? 'Resuelta' : SEVERITY_LABEL[a.severity]}
                  />
                  <span className="min-w-0 truncate">{a.message}</span>
                </span>
              </EnlaceDestino>
            ))}
          </div>
        </div>
      )}
    </div>
  );
}

// ---------- Menú principal (☰) ----------

const ROLE_LABEL: Record<string, string> = { admin: 'Administrador', owner: 'Propietario', member: 'Miembro' };

interface MenuItem {
  to: string;
  icon: React.ReactNode;
  label: string;
  /** Lo que espera ahí. Con el menú plegado, un punto de su color. */
  contador?: { n: number; tone?: 'warn' | 'err' };
  /** Sale del panel (otro producto de la cuenta): se abre en otra pestaña. */
  externo?: boolean;
}

/**
 * Fila del menú. Vive fuera de MainMenu a propósito: definida dentro era un
 * tipo de componente nuevo en cada render, y React desmontaba y volvía a
 * montar todas las filas con cada cambio de ruta o de contador.
 */
function MenuRow({ item, active, onNavigate }: { item: MenuItem; active: boolean; onNavigate: () => void }) {
  if (item.externo) {
    return (
      <a
        href={item.to}
        target="_blank"
        rel="noopener"
        role="menuitem"
        onClick={onNavigate}
        className="flex w-full items-center gap-2.5 rounded-lg px-2.5 py-2 text-left text-sm text-sub hover:bg-surface2 hover:text-txt max-sm:min-h-11"
      >
        <span className="text-subtle">{item.icon}</span>
        <span className="flex-1 truncate">{item.label}</span>
        <span className="sr-only">(se abre en otra pestaña)</span>
        <ArrowUpRight size={14} aria-hidden className="text-subtle" />
      </a>
    );
  }
  return (
    <Link
      to={item.to}
      role="menuitem"
      onClick={onNavigate}
      className={cx(
        'flex w-full items-center gap-2.5 rounded-lg px-2.5 py-2 text-left text-sm max-sm:min-h-11',
        active ? 'bg-surface2 font-medium text-txt' : 'text-sub hover:bg-surface2 hover:text-txt',
      )}
      aria-current={active ? 'page' : undefined}
    >
      <span className={active ? 'text-txt' : 'text-subtle'}>{item.icon}</span>
      <span className="flex min-w-0 flex-1 items-end gap-0.5">
        <span className="truncate">{item.label}</span>
        {/* «Aquí estás»: el cursor de la marca tras el nombre, como en Mailway y en el panel de Nubimio. */}
        {active && <span aria-hidden className="mb-[0.1875rem] h-[0.1875rem] w-[0.5625rem] shrink-0 bg-cursor" />}
      </span>
      {item.contador && <Contador {...item.contador} />}
    </Link>
  );
}

interface GrupoMenu {
  /** Vacío en el primero, que no necesita título. */
  label: string;
  items: MenuItem[];
  plegado?: boolean;
}

/** Los destinos del panel, por grupos: los mismos en el menú lateral y en el del móvil. */
function useMenu(isAdmin: boolean, isManager: boolean, unread: number) {
  const location = useLocation();
  // Solicitudes nuevas (formulario de la web y Área de clientes): contador en
  // el menú y un punto en su botón para que se vean sin abrirlo.
  // Cuenta Nubimio: «Correo» y «Panel de Nubimio» solo se ofrecen si esta
  // persona tiene adónde ir (el panel, solo la administración y ya configurado).
  const cuenta = useQuery({
    queryKey: ['cuenta'],
    queryFn: () => api.get<{ correo: boolean; panel?: string | null }>('/cuenta'),
    staleTime: 5 * 60_000,
    retry: false,
  });
  const solicitudes = useQuery({
    queryKey: ['requests-new'],
    queryFn: () => api.get<{ counts: { new: number } }>('/requests?status=new'),
    enabled: isAdmin,
    refetchInterval: 60_000,
    staleTime: 30_000,
    retry: false,
  });
  const nuevas = solicitudes.data?.counts?.new ?? 0;
  // Clientes que esperan respuesta en WhatsApp. La misma consulta que abre la bandeja.
  const whatsapp = useQuery({
    queryKey: ['whatsapp', 'bandeja', 'monton=por_responder'],
    queryFn: () => api.get<Lista>('/whatsapp/bandeja?monton=por_responder'),
    enabled: isAdmin,
    refetchInterval: 60_000,
    staleTime: 10_000,
    retry: false,
  });
  const porResponder = whatsapp.data?.recuento.por_responder ?? 0;
  // «Pendiente»: lo urgente y lo que requiere atención (la puesta en marcha no
  // cuenta: no es trabajo de hoy). Misma consulta que la página de inicio.
  const pendientes = usePendientes(isAdmin);
  const urgentes = pendientes.data?.totales.urgente ?? 0;
  const porAtender = urgentes + (pendientes.data?.totales.atencion ?? 0);
  const porAprobar = (pendientes.data?.pendientes ?? []).filter((p) => p.tipo === 'por_aprobar').length;
  const avisoMenu =
    porAtender > 0
      ? `${porAtender} ${porAtender === 1 ? 'asunto pendiente' : 'asuntos pendientes'}`
      : nuevas > 0
        ? `${nuevas} solicitud${nuevas === 1 ? '' : 'es'} nueva${nuevas === 1 ? '' : 's'}`
        : null;


  // `plegado`: el grupo empieza cerrado y se abre al pulsarlo.
  const groups: GrupoMenu[] = [];
  if (isAdmin)
    groups.push({
      label: '',
      items: [
        {
          to: '/',
          icon: <House size={16} />,
          label: 'Inicio',
          contador: porAtender > 0 ? { n: porAtender, tone: urgentes > 0 ? 'err' : 'warn' } : undefined,
        },
        { to: '/projects', icon: <FolderKanban size={16} />, label: 'Proyectos por cliente' },
        {
          to: '/approvals',
          icon: <ClipboardCheck size={16} />,
          label: 'Por aprobar',
          contador: porAprobar > 0 ? { n: porAprobar, tone: 'warn' } : undefined,
        },
        {
          to: '/whatsapp',
          icon: <MessageCircle size={16} />,
          label: 'WhatsApp',
          contador: porResponder > 0 ? { n: porResponder, tone: whatsapp.data?.conversaciones.some((c) => c.prioritaria) ? 'err' : 'warn' } : undefined,
        },
      ],
    });
  groups.push(
    {
      label: 'Plataforma',
      items: [
        { to: '/monitor', icon: <Activity size={16} />, label: 'Monitor' },
        { to: '/sites', icon: <Globe size={16} />, label: 'Sitios web' },
        // La misma cuenta abre el correo (Mailway), sin otra contraseña.
        ...(cuenta.data?.correo ? [{ to: RUTA_SALTO_CORREO, icon: <Mail size={16} />, label: 'Correo', externo: true }] : []),
        {
          to: '/alerts',
          icon: <BellRing size={16} />,
          label: 'Alertas',
          contador: unread > 0 ? { n: unread, tone: 'err' } : undefined,
        },
        { to: '/help', icon: <LifeBuoy size={16} />, label: 'Ayuda' },
      ],
    },
  );

  const negocio: MenuItem[] = [];
  // El panel de la web pública, donde se lleva el negocio con esta misma cuenta.
  const panelNubimio = isAdmin ? urlDePanel(cuenta.data?.panel) : null;
  const panel: MenuItem | null = panelNubimio ? { to: panelNubimio, icon: <LayoutDashboard size={16} />, label: 'Panel de Nubimio', externo: true } : null;
  if (panel) negocio.push(panel);
  if (isManager) negocio.push({ to: '/workspaces', icon: <Building2 size={16} />, label: isAdmin ? 'Cuentas y clientes' : 'Tu cuenta' });
  // Las secciones que también están en el panel de Nubimio.
  const compartidas: MenuItem[] = isAdmin
    ? [
        { to: '/launch', icon: <Rocket size={16} />, label: 'Lanzar cliente' },
        {
          to: '/requests',
          icon: <Inbox size={16} />,
          label: 'Solicitudes',
          contador: nuevas > 0 ? { n: nuevas } : undefined,
        },
        { to: '/quotes', icon: <FileText size={16} />, label: 'Presupuestos' },
        { to: '/catalog', icon: <Boxes size={16} />, label: 'Catálogo' },
        { to: '/plans', icon: <CreditCard size={16} />, label: 'Planes' },
        { to: '/accounting', icon: <Landmark size={16} />, label: 'Contabilidad' },
        { to: '/ai-usage', icon: <Sparkles size={16} />, label: 'Consumo de IA' },
      ]
    : [];
  const propias: MenuItem[] = isAdmin
    ? [
        { to: '/custom-webs', icon: <Hammer size={16} />, label: 'Webs a medida' },
        { to: '/client-area', icon: <Store size={16} />, label: 'Área de clientes' },
      ]
    : [];
  // Con el panel conectado, esas secciones salían dos veces, aquí y allí, y con
  // otros nombres («Contabilidad» y «Facturación»). Se quedan plegadas aparte,
  // por si el panel no responde. Sin panel conectado, el menú de siempre.
  if (!panelNubimio) negocio.push(...compartidas);
  negocio.push(...propias);
  if (negocio.length) groups.push({ label: 'Negocio', items: negocio });
  if (panelNubimio) groups.push({ label: 'También en el panel de Nubimio', items: compartidas, plegado: true });

  if (isAdmin)
    groups.push({
      label: 'Administración',
      items: [
        { to: '/users', icon: <Users2 size={16} />, label: 'Usuarios' },
        { to: '/security', icon: <ShieldCheck size={16} />, label: 'Seguridad' },
        { to: '/network', icon: <Network size={16} />, label: 'Red' },
        { to: '/connections', icon: <Plug size={16} />, label: 'Conexiones' },
        { to: '/settings', icon: <Settings size={16} />, label: 'Ajustes' },
      ],
    });

  // Marca también las rutas hijas: dentro de una cuenta (/workspaces/:id) el
  // menú no señalaba «Cuentas y clientes» y parecía que no estabas en ninguna parte.
  const activa = (to: string) =>
    location.pathname === to || (to === '/' ? !isAdmin && location.pathname.startsWith('/projects/') : location.pathname.startsWith(`${to}/`));

  return { groups, avisoMenu, urgentes, activa, panel };
}

/**
 * Menú de tres rayas: agrupa la navegación por lo que es cada destino
 * (Plataforma / Negocio / Administración / Sesión) para descargar la topbar, que
 * solo conserva los accesos de uso y mantenimiento diarios. Reutiliza el patrón de
 * menú del panel (usePresence + menu-in, cierre con clic fuera y Esc) y marca la
 * ruta actual, de modo que también es la navegación completa en móvil.
 */
function MainMenu({
  user,
  isAdmin,
  isManager,
  unread,
  onLogout,
}: {
  user: Me['user'];
  isAdmin: boolean;
  isManager: boolean;
  unread: number;
  onLogout: () => void;
}) {
  const [tema, setTema] = useTema();
  const [open, setOpen] = useState(false);
  // El grupo plegado: null = según la página actual; al pulsarlo manda lo que se elija.
  const [desplegado, setDesplegado] = useState<boolean | null>(null);
  const menu = usePresence(open, 160);
  const ref = useRef<HTMLDivElement>(null);
  const lista = useRef<HTMLDivElement>(null);
  const location = useLocation();
  const { groups, avisoMenu, urgentes, activa } = useMenu(isAdmin, isManager, unread);

  useEffect(() => {
    if (!open) {
      setDesplegado(null);
      return;
    }
    const onClick = (e: PointerEvent) => {
      if (ref.current && !ref.current.contains(e.target as Node)) setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setOpen(false);
    };
    window.addEventListener('pointerdown', onClick);
    window.addEventListener('keydown', onKey);
    return () => {
      window.removeEventListener('pointerdown', onClick);
      window.removeEventListener('keydown', onKey);
    };
  }, [open]);

  // Con la pantalla baja la lista se desplaza: se abre con la sección actual a la vista.
  useLayoutEffect(() => {
    if (!open || !menu.mounted) return;
    lista.current?.querySelector('[aria-current="page"]')?.scrollIntoView({ block: 'center' });
  }, [open, menu.mounted]);

  const close = () => setOpen(false);

  return (
    <div className="relative" ref={ref}>
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        className="press relative rounded-lg p-2 leading-none text-sub hover:bg-surface2 hover:text-txt max-sm:p-2.5"
        title={avisoMenu ? `Menú: ${avisoMenu}` : 'Menú'}
        aria-label={avisoMenu ? `Menú principal, ${avisoMenu}` : 'Menú principal'}
        aria-haspopup="menu"
        aria-expanded={open}
      >
        <Menu size={16} />
        {/* Rojo solo con algo urgente; lo demás, el punto discreto de siempre. */}
        {avisoMenu && <span aria-hidden className={cx('absolute right-1 top-1 h-2 w-2 rounded-full border border-surface', urgentes > 0 ? 'bg-err' : 'bg-acc-soft')} />}
      </button>
      {menu.mounted && (
        <div
          role="menu"
          aria-label="Menú principal"
          data-tema={tema}
          className={cx(
            'lit lit-alto absolute right-0 top-11 z-50 max-w-[calc(100vw-1.5rem)] origin-top-right overflow-hidden rounded-xl border border-line bg-surface shadow-lvl3',
            // La administración tiene más de veinte destinos: en dos columnas se ven todos sin desplazar.
            isAdmin ? 'w-[18rem] sm:w-[33.75rem]' : 'w-[18rem]',
            menu.closing ? 'menu-out' : 'menu-in',
          )}
        >
          {user && (
            <div className="flex items-center gap-2.5 border-b border-line px-3.5 py-3">
              <span className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full bg-surface3 text-txt">
                <UserRound size={15} />
              </span>
              <span className="min-w-0 flex-1">
                <span className="block truncate text-sm font-medium text-txt">{user.email}</span>
                <span className="block truncate text-xs text-subtle">
                  {ROLE_LABEL[user.role] ?? user.role}
                  {user.workspaceName ? ` · ${user.workspaceName}` : ''}
                </span>
              </span>
            </div>
          )}
          <div ref={lista} className={cx('max-h-[calc(100dvh-14.75rem)] overflow-y-auto overscroll-contain p-2', isAdmin && 'sm:columns-2 sm:gap-2')}>
            {groups.map((g) => {
              // Un grupo plegado se abre solo si la página actual es una de las suyas.
              const abierto = !g.plegado || (desplegado ?? g.items.some((it) => activa(it.to)));
              return (
                <div key={g.label || 'inicio'} className="mb-2 break-inside-avoid last:mb-0">
                  {g.plegado ? (
                    <button
                      type="button"
                      role="menuitem"
                      onClick={() => setDesplegado(!abierto)}
                      aria-expanded={abierto}
                      className="flex w-full items-center gap-2 rounded-lg px-2 py-1.5 text-left eyebrow text-subtle hover:bg-surface2 hover:text-txt max-sm:min-h-11"
                    >
                      <span className="flex-1">{g.label}</span>
                      {!abierto && g.items.filter((it) => it.contador).slice(0, 1).map((it) => <Contador key={it.to} {...it.contador!} />)}
                      <ChevronDown size={14} aria-hidden className={cx('transition-transform motion-reduce:transition-none', abierto && 'rotate-180')} />
                    </button>
                  ) : (
                    // Con relleno y no con margen: al saltar de columna el margen se pierde y los títulos no quedan a la misma altura.
                    g.label && <p className="px-2 pb-1 pt-1.5 eyebrow text-subtle">{g.label}</p>
                  )}
                  {abierto && g.items.map((it) => <MenuRow key={it.to} item={it} active={activa(it.to)} onNavigate={close} />)}
                </div>
              );
            })}
          </div>
          <div className="border-t border-line p-2">
            <MenuRow
              item={{ to: '/account', icon: <UserRound size={16} />, label: 'Mi perfil' }}
              active={location.pathname === '/account'}
              onNavigate={close}
            />
            <button
              role="menuitem"
              onClick={() => setTema(tema === 'noche' ? 'claro' : 'noche')}
              className="flex w-full items-center gap-2.5 rounded-lg px-2.5 py-2 text-left text-sm text-sub hover:bg-surface2 hover:text-txt max-sm:min-h-11"
            >
              <span className="text-subtle">{tema === 'noche' ? <Sun size={16} /> : <Moon size={16} />}</span>
              <span className="flex-1 truncate">{tema === 'noche' ? 'Aspecto claro' : 'Aspecto oscuro'}</span>
            </button>
            <button
              role="menuitem"
              onClick={() => {
                setOpen(false);
                onLogout();
              }}
              className="flex w-full items-center gap-2.5 rounded-lg px-2.5 py-2 text-left text-sm text-sub hover:bg-err/[.12] hover:text-err max-sm:min-h-11"
            >
              <span className="text-subtle">
                <LogOut size={16} />
              </span>
              <span className="flex-1 truncate">Cerrar sesión</span>
            </button>
          </div>
        </div>
      )}
    </div>
  );
}

// ---------- Menú lateral ----------

/** El menú recogido a iconos: lo elige la persona y se recuerda en este navegador. */
const CLAVE_PLEGADO = 'skyway-menu-plegado';

/*
 * Las medidas del menú (ancho, cabecera, filas, letra y pie) son las mismas en Skyway, Mailway y el panel de
 * Nubimio: docs/DISENO.md de Nubimio, «El menú lateral». Si cambia una, cambia en los tres.
 */

/**
 * El nombre de un apartado con el menú plegado: para el lector de pantalla y, con el teclado, a la vista junto al icono.
 * Fijo, para que el desplazamiento del menú no lo recorte; su altura la pone `colocarNombre`.
 */
const NOMBRE_PLEGADO =
  'sr-only group-focus-visible:not-sr-only group-focus-visible:fixed group-focus-visible:left-[4.25rem] group-focus-visible:-translate-y-1/2 group-focus-visible:z-50 group-focus-visible:rounded-md group-focus-visible:bg-white group-focus-visible:px-2.5 group-focus-visible:py-1 group-focus-visible:text-[0.8125rem] group-focus-visible:font-medium group-focus-visible:text-[#131928] group-focus-visible:shadow-lg';

/**
 * Al llegar con el teclado, el menú puede desplazarse para enseñar la fila: el nombre se coloca después, a la altura
 * en la que ha quedado.
 */
function colocarNombre(e: FocusEvent<HTMLAnchorElement>) {
  const fila = e.currentTarget;
  if (!fila.matches(':focus-visible')) return;
  requestAnimationFrame(() => {
    const nombre = fila.querySelector<HTMLElement>('[data-nombre]');
    const r = fila.getBoundingClientRect();
    if (nombre) nombre.style.top = `${r.top + r.height / 2}px`;
  });
}

function soltarNombre(e: FocusEvent<HTMLAnchorElement>) {
  e.currentTarget.querySelector<HTMLElement>('[data-nombre]')?.style.removeProperty('top');
}

/** Un destino del menú lateral. Recogido, solo el icono, con su nombre al pasar por encima. */
function FilaLateral({ item, active, plegado }: { item: MenuItem; active: boolean; plegado: boolean }) {
  const clase = cx(
    'group relative flex h-8 items-center gap-2.5 rounded-lg text-base transition-colors duration-[--dur-1] focus-visible:outline-offset-[-2px]',
    plegado ? 'w-10 justify-center' : 'w-full px-2.5',
    active ? 'bg-surface2 font-semibold text-txt' : 'font-medium text-sub hover:bg-surface hover:text-txt',
  );
  const cuerpo = (
    <>
      <span className={cx('shrink-0', active ? 'text-txt' : 'text-subtle group-hover:text-txt')}>{item.icon}</span>
      {plegado ? (
        <>
          <span data-nombre className={NOMBRE_PLEGADO}>{item.label}</span>
          {item.contador && <PuntoContador tone={item.contador.tone} className="absolute right-1.5 top-1.5" />}
        </>
      ) : (
        <>
          <span className="flex min-w-0 flex-1 items-end gap-0.5">
            <span className="truncate">{item.label}</span>
            {active && <span aria-hidden className="mb-[0.25rem] h-[0.1875rem] w-[0.5625rem] shrink-0 bg-cursor" />}
          </span>
          {item.contador && <Contador {...item.contador} />}
          {item.externo && <ArrowUpRight size={14} aria-hidden className="text-subtle" />}
        </>
      )}
    </>
  );
  const titulo = plegado ? item.label : undefined;
  const foco = plegado ? { onFocus: colocarNombre, onBlur: soltarNombre } : undefined;
  if (item.externo)
    return (
      <a href={item.to} target="_blank" rel="noopener" title={titulo} className={clase} {...foco}>
        {cuerpo}
        <span className="sr-only">(se abre en otra pestaña)</span>
      </a>
    );
  return (
    <Link to={item.to} title={titulo} aria-current={active ? 'page' : undefined} className={clase} {...foco}>
      {cuerpo}
    </Link>
  );
}

/**
 * El menú lateral del ordenador: siempre a la vista y siempre de noche, como en
 * el panel de Nubimio. Con más de veinte destinos detrás de un botón, llegar a
 * cualquiera costaba dos pulsaciones y no se sabía dónde se estaba.
 */
function MenuLateral({
  user,
  isAdmin,
  isManager,
  unread,
  sys,
  plegado,
  onPlegar,
  onBuscar,
  onLogout,
}: {
  user: Me['user'];
  isAdmin: boolean;
  isManager: boolean;
  unread: number;
  sys?: SystemInfo;
  plegado: boolean;
  onPlegar: () => void;
  onBuscar: () => void;
  onLogout: () => void;
}) {
  const { groups, activa, panel } = useMenu(isAdmin, isManager, unread);
  const [abiertos, setAbiertos] = useState<Record<string, boolean>>({});
  const [tema, setTema] = useTema();
  const Plegar = plegado ? PanelLeftOpen : PanelLeftClose;
  const boton = 'press flex h-8 w-8 shrink-0 items-center justify-center rounded-lg text-subtle hover:bg-surface hover:text-txt';
  const oscuro = tema === 'noche';

  return (
    <aside data-tema="skyway" className={cx('relative z-30 hidden shrink-0 flex-col bg-bg lg:flex', plegado ? 'w-16 items-center' : 'w-60')}>
      <div className={cx('flex shrink-0 items-center', plegado ? 'flex-col gap-1 pb-2 pt-4' : 'h-[4.5rem] justify-between pl-[1.375rem] pr-3')}>
        <Link to="/" aria-label="Inicio de Nubimio Skyway" className="flex items-center rounded-lg text-txt">
          {plegado ? <IconoSkyway size={24} suelto /> : <MarcaSkyway enMenu />}
        </Link>
        <button type="button" onClick={onPlegar} className={boton} title={plegado ? 'Desplegar el menú' : 'Plegar el menú'} aria-label={plegado ? 'Desplegar el menú' : 'Plegar el menú'}>
          <Plegar size={16} />
        </button>
      </div>

      <div className={cx('shrink-0', plegado ? 'pb-2' : 'px-3 pb-3')}>
        {plegado ? (
          <button type="button" onClick={onBuscar} className={boton} title={`Buscar (${CMD_K_LABEL})`} aria-label="Buscar">
            <Search size={16} />
          </button>
        ) : (
          <button
            type="button"
            onClick={onBuscar}
            className="flex h-campo w-full items-center gap-2.5 rounded-lg border border-line bg-surface px-2.5 text-campo text-subtle transition-colors duration-[--dur-1] hover:border-line2 hover:text-sub"
          >
            <Search size={16} className="shrink-0" />
            <span className="flex-1 text-left">Buscar</span>
            <Kbd className="!font-sans">{CMD_K_LABEL}</Kbd>
          </button>
        )}
      </div>

      <nav aria-label="Principal" className="menu-lateral min-h-0 flex-1 overflow-y-auto overscroll-contain px-3 pb-1">
        {groups.map((grupo, i) => {
          // El otro panel va en el pie, como en los de Mailway y Nubimio.
          const g = panel ? { ...grupo, items: grupo.items.filter((it) => it.to !== panel.to) } : grupo;
          const abierto = !g.plegado || (abiertos[g.label] ?? g.items.some((it) => activa(it.to)));
          return (
            <div key={g.label || 'inicio'} className={cx(i > 0 && (plegado ? 'mt-2 border-t border-line pt-2' : 'mt-3'))}>
              {!plegado && g.label && !g.plegado && <p className="px-2.5 pb-1 text-xs font-medium text-subtle">{g.label}</p>}
              {!plegado && g.plegado && (
                <button
                  type="button"
                  onClick={() => setAbiertos((v) => ({ ...v, [g.label]: !abierto }))}
                  aria-expanded={abierto}
                  className="flex h-8 w-full items-center gap-2 rounded-lg px-2.5 text-left text-xs font-medium text-subtle hover:text-txt"
                >
                  <span className="flex-1">{g.label}</span>
                  <ChevronDown size={14} aria-hidden className={cx('transition-transform motion-reduce:transition-none', abierto && 'rotate-180')} />
                </button>
              )}
              {(abierto || plegado) && g.items.map((it) => <FilaLateral key={it.to} item={it} active={activa(it.to)} plegado={plegado} />)}
            </div>
          );
        })}
      </nav>

      <div className={cx('shrink-0 border-t border-line', plegado ? 'flex flex-col items-center gap-1 py-2' : 'px-3 py-2')}>
        {panel && <FilaLateral item={panel} active={false} plegado={plegado} />}
        {isAdmin && sys && !plegado && (
          <Link to="/monitor" className="flex h-8 items-center justify-between gap-3 rounded-lg px-2.5 text-xs text-subtle hover:bg-surface hover:text-sub" title="Carga y memoria libre del servidor">
            <span>
              CPU <span className="tnum font-medium text-sub">{fmtNum(sys.host.load[0], 1)}</span> de {sys.host.cpus}
            </span>
            <span>
              <span className="tnum font-medium text-sub">{fmtBytes(sys.host.freeMem)}</span> libres
            </span>
          </Link>
        )}
        <div className={cx('flex items-center gap-1', plegado ? 'flex-col' : (panel || isAdmin) && 'mt-1')}>
          {!plegado && user && (
            <Link to="/account" className="flex min-w-0 flex-1 flex-col rounded-lg px-2.5 py-1 hover:bg-surface" title={`Mi perfil: ${user.email}`}>
              <span className="truncate text-base font-medium text-txt">{user.email}</span>
              <span className="truncate text-xs text-subtle">{ROLE_LABEL[user.role] ?? user.role}</span>
            </Link>
          )}
          <button
            type="button"
            onClick={() => setTema(oscuro ? 'claro' : 'noche')}
            className={boton}
            title={oscuro ? 'Usar el aspecto claro' : 'Usar el aspecto oscuro'}
            aria-label={oscuro ? 'Usar el aspecto claro' : 'Usar el aspecto oscuro'}
          >
            {oscuro ? <Sun size={16} /> : <Moon size={16} />}
          </button>
          <button type="button" onClick={onLogout} className={boton} title="Cerrar sesión" aria-label="Cerrar sesión">
            <LogOut size={16} />
          </button>
        </div>
      </div>
    </aside>
  );
}

// ---------- Layout ----------

export default function Layout() {
  const navigate = useNavigate();
  const location = useLocation();
  const queryClient = useQueryClient();
  const [cmdOpen, setCmdOpen] = useState(false);
  const [helpOpen, setHelpOpen] = useState(false);
  // La topbar gana sombra cuando el contenido pasa por debajo (elevación con propósito).
  const [scrolled, setScrolled] = useState(false);
  const pendingG = useRef<number | null>(null);
  const [plegado, setPlegado] = useState(() => localStorage.getItem(CLAVE_PLEGADO) === '1');
  const [plegadoAqui, setPlegadoAqui] = useState<boolean | null>(null);
  // En un portátil pequeño o una tableta apaisada, el menú entero dejaría sin sitio a las tablas.
  const estrecha = useMediaQuery('(max-width: 1279px)');
  useEffect(() => setPlegadoAqui(null), [estrecha]);
  // El menú se queda como lo deja cada persona, sea cual sea la página.
  const menuPlegado = plegadoAqui ?? (estrecha || plegado);
  const plegar = () => {
    if (estrecha) return setPlegadoAqui(!menuPlegado);
    setPlegado(!menuPlegado);
    localStorage.setItem(CLAVE_PLEGADO, menuPlegado ? '0' : '1');
  };

  const me = useQuery({
    queryKey: ['me'],
    queryFn: () => api.get<Me>('/auth/me'),
    staleTime: 60_000,
  });
  const role = me.data?.user?.role;
  const isAdmin = role === 'admin';
  const isManager = isAdmin || role === 'owner';

  // La píldora CPU/RAM de la topbar solo se ve a partir de `nav` (1100 px); por
  // debajo, /system solo alimenta el aviso de Docker, que tolera ir más lento.
  const wide = useMediaQuery('(min-width: 1100px)');
  const system = useQuery({
    queryKey: ['system'],
    queryFn: () => api.get<SystemInfo>('/system'),
    refetchInterval: wide ? 30_000 : 120_000,
  });

  const bell = useQuery({
    queryKey: ['alerts', 'bell'],
    queryFn: () => api.get<{ alerts: Alert[]; unread: number }>('/alerts?limit=6'),
    refetchInterval: 15_000,
  });

  const projectMatch = useMatch('/projects/:projectId');
  const projectId = projectMatch?.params.projectId;
  // Se suscribe a la caché que llena la página de proyecto (misma queryKey), sin lanzar otra petición.
  const projectData = useQuery<{ project: Project; services: Service[] }>({
    queryKey: ['project', projectId],
    queryFn: () => api.get(`/projects/${projectId}`),
    enabled: false,
  });

  // Para un cliente, la pantalla de cuentas es la suya.
  const enCuentas = location.pathname === '/workspaces' || location.pathname.startsWith('/workspaces/');
  const pageLabel =
    enCuentas && !isAdmin
      ? 'Tu cuenta'
      : PAGE_LABEL[location.pathname] ??
        (location.pathname.startsWith('/quotes/') ? PAGE_LABEL['/quotes'] : null) ??
        (location.pathname.startsWith('/workspaces/') ? PAGE_LABEL['/workspaces'] : null) ??
        (projectId ? projectData.data?.project.name ?? '…' : null);
  const clientPill = projectId ? projectData.data?.project.client : null;
  const isHome = location.pathname === '/';

  // Atajos globales: ⌘K, ?, esc, g+p/s/a.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault();
        setCmdOpen((v) => !v);
        setHelpOpen(false);
        return;
      }
      if (e.key === 'Escape') {
        if (cmdOpen || helpOpen) {
          e.preventDefault();
          setCmdOpen(false);
          setHelpOpen(false);
        }
        return;
      }
      if (isEditableTarget(e) || e.metaKey || e.ctrlKey || e.altKey) return;
      if (e.key === '?' && !cmdOpen) {
        e.preventDefault();
        setHelpOpen((v) => !v);
        return;
      }
      if (cmdOpen || helpOpen) return;
      if (e.key === 'g') {
        if (pendingG.current) window.clearTimeout(pendingG.current);
        pendingG.current = window.setTimeout(() => (pendingG.current = null), 800);
        return;
      }
      if (pendingG.current) {
        const dest = { p: '/', s: '/security', a: '/alerts', m: '/monitor', w: '/sites' }[
          e.key as 'p' | 's' | 'a' | 'm' | 'w'
        ];
        window.clearTimeout(pendingG.current);
        pendingG.current = null;
        if (dest) {
          e.preventDefault();
          navigate(dest);
        }
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [cmdOpen, helpOpen, navigate]);

  const logout = async () => {
    // Si el servidor no responde, la sesión local se cierra igual: antes el
    // fallo dejaba el panel abierto sin aviso, con el usuario creyendo haber salido.
    try {
      await api.post('/auth/logout');
    } finally {
      queryClient.clear();
      navigate('/login');
    }
  };

  const sys = system.data;

  return (
    <div className="flex h-full">
      <MenuLateral
        user={me.data?.user ?? null}
        isAdmin={isAdmin}
        isManager={isManager}
        unread={bell.data?.unread ?? 0}
        sys={sys}
        plegado={menuPlegado}
        onPlegar={plegar}
        onBuscar={() => setCmdOpen(true)}
        onLogout={logout}
      />
      <div className="flex min-w-0 flex-1 flex-col">
      {/* Solo en el móvil y la tableta: en el ordenador, todo esto está en el menú lateral. Barra opaca: el cristal translúcido solo tenía sentido sobre la nebulosa y la rejilla del fondo, que ya no están. */}
      <header
        data-tema="skyway"
        className={cx(
          'relative z-30 flex h-14 shrink-0 items-center justify-between gap-4 bg-bg px-3 transition-shadow duration-300 sm:px-5 lg:hidden',
          scrolled && 'shadow-[0_10px_28px_-18px_rgb(var(--color-sombra)/0.9)]',
        )}
      >
        {/* En Inicio solo está la firma y no encoge: con `min-w-0`, entre 640 y 680 px el
            buscador le tapaba la última letra. Cede el buscador, que sí puede. */}
        <div className={cx('flex items-center gap-2.5', pageLabel ? 'min-w-0' : 'shrink-0')}>
          {/* El icono y el nombre de Skyway. Dentro de una página, en el móvil estrecho
              solo cabe el avatar: la ruta (la miga) es lo que hay que leer. */}
          <Link to="/" aria-label="Inicio de Nubimio Skyway" className="-mx-1.5 -my-1 flex min-h-10 shrink-0 items-center rounded-lg px-1.5 py-1 text-txt">
            <MarcaSkyway enMenu className={cx(!isHome && 'max-md:hidden')} />
            {!isHome && <IconoSkyway size={22} suelto className="md:hidden" />}
          </Link>
          {pageLabel && (
            <>
              <ChevronRight size={14} className="shrink-0 text-subtle" />
              <span className="truncate text-sm font-medium">{pageLabel}</span>
              {clientPill && (
                <Chip className="hidden min-w-0 !shrink-[3] sm:inline-flex" title={clientPill} icon={<Building2 size={10} aria-hidden />}>
                  <span className="truncate">{clientPill}</span>
                </Chip>
              )}
            </>
          )}
        </div>

        {isHome && (
          <button
            onClick={() => setCmdOpen(true)}
            className="hidden h-9 min-w-0 flex-[0_1_20rem] items-center gap-2 rounded-lg border border-line bg-bg pl-3 pr-2 text-sm text-subtle transition-colors duration-[--dur-1] hover:border-line2 hover:text-sub sm:flex"
          >
            <Search size={14} className="shrink-0" />
            <span className="flex-1 truncate text-left">Buscar o ir a…</span>
            <Kbd>{CMD_K_LABEL}</Kbd>
          </button>
        )}

        <div className="flex shrink-0 items-center gap-1">
          {!isHome && (
            <button
              type="button"
              onClick={() => setCmdOpen(true)}
              className="mr-1 flex items-center gap-2 rounded-lg border border-line bg-bg px-2.5 py-1.5 text-xs text-subtle transition-colors duration-150 hover:border-line2 max-sm:h-10 max-sm:w-10 max-sm:justify-center max-sm:border-transparent max-sm:bg-transparent max-sm:px-0 max-sm:text-sub"
              title={`Buscar (${CMD_K_LABEL})`}
              aria-label="Buscar"
            >
              <Search size={13} />
              <span className="hidden sm:inline">Buscar</span>
              <Kbd className="hidden border-0 bg-transparent p-0 sm:inline">{CMD_K_LABEL}</Kbd>
            </button>
          )}
          {isHome && (
            <button
              type="button"
              onClick={() => setCmdOpen(true)}
              className="press rounded-lg p-2.5 leading-none text-sub hover:bg-surface2 hover:text-txt sm:hidden"
              title={`Buscar (${CMD_K_LABEL})`}
              aria-label="Buscar"
            >
              <Search size={16} />
            </button>
          )}
          {/* Carga y memoria del servidor: solo para quien lo administra. */}
          {isAdmin && sys && (
            <div className="mr-2 hidden items-center gap-3 rounded-lg border border-line bg-bg px-3 py-1 text-xs text-subtle nav:flex">
              <span title={`Carga media: ${fmtNum(sys.host.load[0])} de ${sys.host.cpus} núcleos`}>
                CPU <span className="tnum font-medium text-txt">{fmtNum(sys.host.load[0], 2, true)}</span>
                <span className="text-subtle">/{sys.host.cpus}</span>
              </span>
              <span aria-hidden className="h-3 w-px bg-line" />
              <span title="Memoria libre del host">
                RAM <span className="tnum font-medium text-txt">{fmtBytes(sys.host.freeMem)}</span>
              </span>
            </div>
          )}
          <Link
            to="/monitor"
            className="hidden press rounded-lg p-2 leading-none text-sub hover:bg-surface2 hover:text-txt sm:block"
            title="Monitor (g m)"
            aria-label="Monitor"
          >
            <Activity size={16} />
          </Link>
          <Link
            to="/sites"
            className="hidden press rounded-lg p-2 leading-none text-sub hover:bg-surface2 hover:text-txt sm:block"
            title="Sitios web (g w)"
            aria-label="Sitios web"
          >
            <Globe size={16} />
          </Link>
          <span aria-hidden className="mx-1 hidden h-4 w-px bg-line sm:block" />
          <AlertBell />
          <span aria-hidden className="mx-0.5 h-4 w-px bg-line" />
          <MainMenu user={me.data?.user ?? null} isAdmin={isAdmin} isManager={isManager} unread={bell.data?.unread ?? 0} onLogout={logout} />
        </div>
      </header>

      {sys?.espera && <ServidorEnEspera espera={sys.espera} isAdmin={isAdmin} />}
      {sys && !sys.docker && (
        <div className="flex items-center gap-2 border-b border-warn/30 bg-warn/10 px-4 py-2 text-xs text-warn">
          <AlertTriangle size={14} />
          {isAdmin
            ? 'Docker no está disponible: los despliegues fallarán hasta que el servicio de Docker vuelva a ser accesible.'
            : 'No es posible publicar cambios ahora. Nubimio está revisando la incidencia.'}
        </div>
      )}

      <main
        // overscroll-contain: al tocar fondo el scroll no se encadena al
        // documento, que en iOS hacía rebotar la pantalla entera con la topbar.
        // relative: sin él, un texto oculto (sr-only) de una página larga se
        // colocaba fuera de <main> y alargaba el documento: al llegar al final,
        // la pantalla entera se iba y quedaba vacía.
        className="relative flex-1 overflow-y-auto overscroll-y-contain"
        onScroll={(e) => setScrolled((e.target as HTMLElement).scrollTop > 8)}
      >
        {/* La clave por ruta reinicia la animación de entrada al navegar (los searchParams no la relanzan). */}
        {/* h-full (no min-h-full): da una altura DEFINIDA a las páginas de layout
            partido (Proyecto: lienzo + drawer con scroll propio). Con min-height el
            `h-full` de esas páginas no resolvía y sus paneles internos no scrolleaban.
            Las páginas de documento desbordan hacia el scroll de <main> igual que antes. */}
        <div key={location.pathname} className="page-in h-full">
          {/* Límite por página: si una revienta al pintar, el marco (barra
              lateral, campana, paleta) sigue vivo y se puede navegar a otra. */}
          <ErrorBoundary
            resetKey={location.pathname}
            scope="esta página"
            onReset={() => queryClient.resetQueries()}
          >
            <Suspense fallback={<div className="flex h-full items-center justify-center"><Spinner /></div>}>
              <Outlet />
            </Suspense>
          </ErrorBoundary>
        </div>
      </main>
      </div>

      <CommandPalette open={cmdOpen} onClose={() => setCmdOpen(false)} unread={bell.data?.unread ?? 0} isAdmin={isAdmin} isManager={isManager} />
      <ShortcutsHelp open={helpOpen} onClose={() => setHelpOpen(false)} />
    </div>
  );
}
