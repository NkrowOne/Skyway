import { lazy, Suspense } from 'react';
import { useQuery } from '@tanstack/react-query';
import { Navigate, Route, Routes, useLocation } from 'react-router-dom';
import { api } from './api';
import { RUTA_SALTO_CORREO, RUTA_SALTO_PANEL, estadoParaAcceder } from './cuentanubimio';
import { precargarAlSenalar } from './precarga';
import { Spinner } from './components/ui';
import Layout from './components/Layout';
import { Me } from './types';

// Carga diferida por ruta: el arranque solo trae el marco (Layout) y cada página
// llega en su propio chunk al visitarla. Reduce mucho el bundle inicial.
const AccountPage = lazy(() => import('./pages/Account'));
const AlertsPage = lazy(() => import('./pages/Alerts'));
const Dashboard = lazy(() => import('./pages/Dashboard'));
const Login = lazy(() => import('./pages/Login'));
const AbrirCorreoPage = lazy(() => import('./pages/AbrirCorreo'));
const AbrirPanelPage = lazy(() => import('./pages/AbrirPanel'));
const MonitorPage = lazy(() => import('./pages/Monitor'));
const ProjectPage = lazy(() => import('./pages/Project'));
const PublicStatusPage = lazy(() => import('./pages/PublicStatus'));
const SecurityPage = lazy(() => import('./pages/Security'));
const SettingsPage = lazy(() => import('./pages/Settings'));
const Setup = lazy(() => import('./pages/Setup'));
const SitesPage = lazy(() => import('./pages/Sites'));
const UsersPage = lazy(() => import('./pages/Users'));
const WorkspacesPage = lazy(() => import('./pages/Workspaces'));
const WorkspacePage = lazy(() => import('./pages/Workspace'));
const VistaClientePage = lazy(() => import('./pages/VistaCliente'));
const PlansPage = lazy(() => import('./pages/Plans'));
const CatalogPage = lazy(() => import('./pages/Catalog'));
const ConexionesPage = lazy(() => import('./pages/Conexiones'));
const AccountingPage = lazy(() => import('./pages/Accounting'));
const AiUsagePage = lazy(() => import('./pages/AiUsage'));
const HelpPage = lazy(() => import('./pages/Help'));
// Negocio: presupuestos, solicitudes y Área de clientes.
const PresupuestosPage = lazy(() => import('./pages/Presupuestos'));
const PresupuestoPage = lazy(() => import('./pages/Presupuesto'));
const PresupuestoEditorPage = lazy(() => import('./pages/PresupuestoEditor'));
const SolicitudesPage = lazy(() => import('./pages/Solicitudes'));
const ProyectosPage = lazy(() => import('./pages/Proyectos'));
const WhatsAppPage = lazy(() => import('./pages/WhatsApp'));
const EncargosPage = lazy(() => import('./pages/Encargos'));
const AprobacionesPage = lazy(() => import('./pages/Aprobaciones'));
const AreaClientesPage = lazy(() => import('./pages/AreaClientes'));
// Lanzar un cliente desde un solo sitio (alta o ampliación, con su presupuesto) y la red de servidores.
const LanzarPage = lazy(() => import('./pages/Lanzar'));
const RedPage = lazy(() => import('./pages/Red'));
// Crear o restablecer la contraseña con un enlace de un solo uso: pública, como /acceso.
const CrearContrasenaPage = lazy(() => import('./pages/CrearContrasena'));
// Acceso de un solo uso desde el Área de clientes: pública, como /status/.
const AccesoPage = lazy(() => import('./pages/Acceso'));
// «Skyway Web»: el panel sencillo de las webs estáticas, con su propio marco y su propia entrada.
const HostingApp = lazy(() => import('./hosting/HostingApp'));
const HostingEntrar = lazy(() => import('./hosting/Entrar'));

/*
 * Precarga del chunk de la ruta de entrada. Sin ella, la primera visita
 * encadena tres viajes en serie antes de pedir un solo dato: el marco, luego
 * /auth/me y solo entonces el chunk de la página, que a su vez lanza sus
 * consultas. Pedirlo ya, en paralelo con /auth/me, ahorra un viaje entero;
 * Vite reutiliza este mismo import para el `lazy` de la ruta. Una página nueva
 * se añade también a PRECARGAS (server/test/precargas.test.ts lo comprueba).
 */
/** ¿La ruta es del panel sencillo «Skyway Web»? */
function esRutaDeWebs(pathname: string): boolean {
  return pathname === '/web' || pathname.startsWith('/web/');
}

const PRECARGAS: [RegExp, () => Promise<unknown>][] = [
  [/^\/$/, () => import('./pages/Dashboard')],
  [/^\/projects\//, () => import('./pages/Project')],
  [/^\/web(\/|$)/, () => import('./hosting/HostingApp')],
  [/^\/projects$/, () => import('./pages/Proyectos')],
  [/^\/monitor$/, () => import('./pages/Monitor')],
  [/^\/sites$/, () => import('./pages/Sites')],
  [/^\/account$/, () => import('./pages/Account')],
  [/^\/alerts$/, () => import('./pages/Alerts')],
  [/^\/help$/, () => import('./pages/Help')],
  [/^\/workspaces$/, () => import('./pages/Workspaces')],
  [/^\/workspaces\/[^/]+\/vista$/, () => import('./pages/VistaCliente')],
  [/^\/workspaces\//, () => import('./pages/Workspace')],
  [/^\/plans$/, () => import('./pages/Plans')],
  [/^\/catalog$/, () => import('./pages/Catalog')],
  [/^\/accounting$/, () => import('./pages/Accounting')],
  [/^\/ai-usage$/, () => import('./pages/AiUsage')],
  [/^\/settings$/, () => import('./pages/Settings')],
  [/^\/connections$/, () => import('./pages/Conexiones')],
  [/^\/security$/, () => import('./pages/Security')],
  [/^\/users$/, () => import('./pages/Users')],
  [/^\/quotes$/, () => import('./pages/Presupuestos')],
  [/^\/quotes\/(new|[^/]+\/edit)$/, () => import('./pages/PresupuestoEditor')],
  [/^\/quotes\/(?!new$)[^/]+$/, () => import('./pages/Presupuesto')],
  [/^\/requests$/, () => import('./pages/Solicitudes')],
  [/^\/whatsapp$/, () => import('./pages/WhatsApp')],
  [/^\/approvals$/, () => import('./pages/Aprobaciones')],
  [/^\/custom-webs$/, () => import('./pages/Encargos')],
  [/^\/client-area$/, () => import('./pages/AreaClientes')],
  [/^\/launch$/, () => import('./pages/Lanzar')],
  [/^\/network$/, () => import('./pages/Red')],
];

/** Solo adelanta la descarga: si falla, el `lazy` de la ruta la repite y muestra su error. */
function precargarRuta(pathname: string) {
  const ruta = pathname.replace(/(.)\/+$/, '$1');
  PRECARGAS.find(([patron]) => patron.test(ruta))?.[1]().catch(() => undefined);
}
precargarRuta(window.location.pathname);
// Al señalar un enlace (ratón, dedo o tabulador), el código de su página ya se está descargando cuando se pulsa.
precargarAlSenalar(document, window.location.origin, precargarRuta);

const pageFallback = (
  <div className="flex h-full items-center justify-center">
    <Spinner />
  </div>
);

export default function App() {
  const location = useLocation();
  // La página de estado pública no requiere sesión (la ven los clientes).
  // `/acceso` canjea un acceso de un solo uso: se decide antes de /auth/me,
  // que sin sesión todavía mandaría al login.
  const isPublic =
    location.pathname.startsWith('/status/') || location.pathname === '/acceso' || location.pathname === '/crear-contrasena';
  const me = useQuery({
    queryKey: ['me'],
    queryFn: () => api.get<Me>('/auth/me'),
    staleTime: 60_000,
    enabled: !isPublic,
  });

  if (isPublic) {
    return (
      <Suspense fallback={pageFallback}>
        <Routes>
          <Route path="/status/:token" element={<PublicStatusPage />} />
          <Route path="/acceso" element={<AccesoPage />} />
          <Route path="/crear-contrasena" element={<CrearContrasenaPage />} />
          {/* /status/ sin token: al panel (que pedirá login si toca). */}
          <Route path="*" element={<Navigate to="/" replace />} />
        </Routes>
      </Suspense>
    );
  }

  const enWebs = esRutaDeWebs(location.pathname);

  if (me.isLoading) {
    // El panel sencillo es claro: el indicador oscuro del panel principal desentonaría un instante.
    return <div className="flex h-full items-center justify-center">{!enWebs && <Spinner label="Cargando Skyway…" />}</div>;
  }

  if (me.isError) {
    return (
      <div className="flex h-full flex-col items-center justify-center gap-2 text-sm text-sub">
        <p>No se ha podido conectar con el servidor de Skyway.</p>
        <p className="font-mono text-xs">{String((me.error as Error).message)}</p>
      </div>
    );
  }

  const { needsSetup, user } = me.data!;

  if (needsSetup && location.pathname !== '/setup') return <Navigate to="/setup" replace />;
  // Quien llega a «Skyway Web» sin sesión entra allí mismo, con su aspecto, y se queda en /web.
  if (!needsSetup && !user && enWebs) {
    return (
      <Suspense fallback={null}>
        <HostingEntrar />
      </Suspense>
    );
  }
  if (!needsSetup && !user && location.pathname !== '/login') {
    // Quien llega a abrir el correo con su cuenta (desde la pantalla de acceso
    // de Mailway) o el panel de Nubimio (desde la web) sigue allí después de acceder.
    return <Navigate to="/login" replace state={estadoParaAcceder(location.pathname, location.search)} />;
  }
  if (user && (location.pathname === '/login' || location.pathname === '/setup')) return <Navigate to="/" replace />;

  return (
    <Suspense fallback={pageFallback}>
      <Routes>
        <Route path="/setup" element={<Setup />} />
        <Route path="/login" element={<Login />} />
        {/* Fuera del marco del panel: tiene el suyo. */}
        <Route path="/web/*" element={<HostingApp />} />
        {/* Cuenta Nubimio: pide el acceso al correo y lleva allí; sin el marco del panel. */}
        <Route path={RUTA_SALTO_CORREO} element={<AbrirCorreoPage />} />
        {/* Lo mismo para el panel de Nubimio (solo administración). */}
        <Route path={RUTA_SALTO_PANEL} element={<AbrirPanelPage />} />
        <Route element={<Layout />}>
          <Route path="/" element={<Dashboard />} />
          <Route path="/projects/:projectId" element={<ProjectPage />} />
          <Route path="/monitor" element={<MonitorPage />} />
          <Route path="/sites" element={<SitesPage />} />
          <Route path="/account" element={<AccountPage />} />
          <Route path="/alerts" element={<AlertsPage />} />
          <Route path="/help" element={<HelpPage />} />
          {/* Cuentas de cliente: admin (todas) y propietario (la suya). */}
          {(user?.role === 'admin' || user?.role === 'owner') && (
            <>
              <Route path="/workspaces" element={<WorkspacesPage />} />
              <Route path="/workspaces/:id" element={<WorkspacePage />} />
            </>
          )}
          {user?.role === 'admin' && (
            <>
              <Route path="/projects" element={<ProyectosPage />} />
              <Route path="/workspaces/:id/vista" element={<VistaClientePage />} />
              <Route path="/plans" element={<PlansPage />} />
              <Route path="/catalog" element={<CatalogPage />} />
              <Route path="/accounting" element={<AccountingPage />} />
              <Route path="/ai-usage" element={<AiUsagePage />} />
              <Route path="/settings" element={<SettingsPage />} />
              <Route path="/connections" element={<ConexionesPage />} />
              <Route path="/security" element={<SecurityPage />} />
              <Route path="/users" element={<UsersPage />} />
              <Route path="/quotes" element={<PresupuestosPage />} />
              <Route path="/quotes/new" element={<PresupuestoEditorPage />} />
              <Route path="/quotes/:id" element={<PresupuestoPage />} />
              <Route path="/quotes/:id/edit" element={<PresupuestoEditorPage />} />
              <Route path="/requests" element={<SolicitudesPage />} />
              <Route path="/whatsapp" element={<WhatsAppPage />} />
              <Route path="/approvals" element={<AprobacionesPage />} />
              <Route path="/custom-webs" element={<EncargosPage />} />
              <Route path="/client-area" element={<AreaClientesPage />} />
              <Route path="/launch" element={<LanzarPage />} />
              <Route path="/network" element={<RedPage />} />
            </>
          )}
        </Route>
        <Route path="*" element={<Navigate to="/" replace />} />
      </Routes>
    </Suspense>
  );
}
