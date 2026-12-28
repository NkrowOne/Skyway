import { countFailedLogins, getSetting, listProjects, listServicesForProjects } from './db';
import { refreshTraefikAcme, tlsBlocked } from './tls';
import { channelsConfigured } from './notify';
import { hostDisk } from './disk';
import { describirPuertos } from './puertospublicos';
import { DatabaseConfig, SecurityFinding, ServiceRow } from './types';

const DAY_MS = 24 * 3600 * 1000;

/**
 * Escáner de seguridad: revisa la configuración real de proyectos y servicios
 * y devuelve hallazgos con explicación y solución.
 */
export async function securityFindings(): Promise<{ findings: SecurityFinding[]; score: number; grade: string }> {
  const findings: SecurityFinding[] = [];
  const projects = listProjects();
  const tlsConfigured = !!getSetting('letsencryptEmail');
  // Con el ajuste puesto pero un correo de ejemplo en Traefik no se emite
  // ningún certificado: contarlo como TLS activo era dar por bueno lo roto.
  await refreshTraefikAcme();
  const tlsRoto = tlsBlocked();

  const servicesWithDomains: string[] = [];

  // Todos los servicios en una consulta en vez de una por proyecto.
  const servicesByProject = listServicesForProjects(projects.map((p) => p.id));
  for (const project of projects) {
    for (const service of servicesByProject.get(project.id) ?? []) {
      const cfg = service.config as any;
      const base = {
        projectId: project.id,
        projectName: project.name,
        serviceId: service.id,
        serviceName: service.name,
      };

      if (service.type === 'database' && cfg.hostPort) {
        findings.push({
          id: `db-exposed-${service.id}`,
          severity: 'critical',
          title: `Base de datos expuesta a internet: ${service.name}`,
          detail: `"${service.name}" (${(cfg as DatabaseConfig).template}) publica el puerto TCP ${cfg.hostPort} en el host. Cualquiera que alcance la IP del servidor puede intentar conectarse y lanzar ataques de fuerza bruta contra las credenciales.`,
          fix: 'Elimina el «Puerto público» en Ajustes del servicio: los demás servicios del proyecto ya acceden por la red privada. Si necesitas acceso externo (p. ej. desde tu equipo), utiliza un túnel SSH (`ssh -L 5432:localhost:5432 servidor`) o una VPN como WireGuard/Tailscale.',
          ...base,
        });
      }

      if ((service.type === 'git' || service.type === 'image') && cfg.hostPort) {
        findings.push({
          id: `app-hostport-${service.id}`,
          severity: 'warning',
          title: `Aplicación con puerto directo: ${service.name}`,
          detail: `"${service.name}" publica el puerto ${cfg.hostPort} directamente, sin pasar por Traefik: sin TLS, sin dominio y expuesto en la IP del servidor.`,
          fix: 'Utiliza un dominio (Ajustes del servicio → Dominios) para servir el tráfico a través de Traefik con TLS, y elimina el puerto público salvo que sea imprescindible.',
          ...base,
        });
      }

      if (cfg.extraPorts?.length) {
        findings.push({
          id: `app-extraports-${service.id}`,
          severity: 'info',
          title: `Puertos adicionales abiertos: ${service.name}`,
          detail: `"${service.name}" publica ${describirPuertos(cfg.extraPorts)} en la IP del servidor, sin pasar por Traefik ni por el escudo. Skyway no limita cuántos paquetes llegan por ellos.`,
          fix: 'Mantén solo los puertos en uso, define límites de CPU y RAM en el servicio y utiliza el cortafuegos y la protección contra ataques del proveedor del servidor.',
          ...base,
        });
      }

      if (!cfg.cpus && !cfg.memoryMb) {
        findings.push({
          id: `no-limits-${service.id}`,
          severity: 'warning',
          title: `Sin límites de recursos: ${service.name}`,
          detail: `"${service.name}" puede consumir toda la CPU y RAM del servidor. Un pico de tráfico, una fuga de memoria o un ataque pueden detener los proyectos de todas las empresas a la vez.`,
          fix: 'Define límites en Ajustes del servicio → Recursos (se aplican en caliente). Con varias empresas en el mismo servidor, limita todos los servicios y deja margen para el sistema.',
          ...base,
        });
      }

      // Aquí se ven los que ya están así, vengan de donde vengan: la importación
      // de Railway y las pilas llaman a createService directamente y no pasan por
      // la validación de las rutas, así que sin esto un dominio muerto solo se
      // descubre abriéndolo en el navegador.
      if (service.type === 'image' && (cfg.domains?.length ?? 0) > 0 && !cfg.port) {
        findings.push({
          id: `domain-no-port-${service.id}`,
          severity: 'warning',
          title: `Dominio que no enruta: ${service.name}`,
          detail: `"${service.name}" tiene dominio (${(cfg.domains as string[]).join(', ')}) pero ningún puerto interno: Traefik no puede saber a qué puerto del contenedor entregar la petición, por lo que no crea la ruta ni solicita certificado. El dominio responde 404 y con un certificado que no le corresponde, aunque el panel lo muestre configurado.`,
          fix: 'Indica el puerto en el que escucha el servicio en Ajustes del servicio → Puerto interno y vuelve a desplegar. Si es un worker sin HTTP, elimina el dominio.',
          ...base,
        });
      }

      if ((service.type === 'git' || service.type === 'image') && (cfg.domains?.length ?? 0) > 0) {
        servicesWithDomains.push(service.name);
      }
    }
  }

  if (servicesWithDomains.length > 0 && tlsConfigured && tlsRoto) {
    findings.push({
      id: 'tls-blocked',
      severity: 'critical',
      title: 'TLS sin certificados: Traefik no tiene un correo válido para Let\'s Encrypt',
      detail: `Hay servicios con dominio (${servicesWithDomains.slice(0, 5).join(', ')}) y el correo de Let's Encrypt está configurado en el panel, pero Traefik se inició con un correo de ejemplo, que Let's Encrypt rechaza: no se emite ningún certificado. Mientras tanto, Skyway no redirige los dominios a HTTPS.`,
      fix: 'Define LETSENCRYPT_EMAIL en el .env del servidor (junto a docker-compose.yml) con un correo real, o déjalo vacío, y recrea Traefik: docker compose up -d traefik. Después vuelve a desplegar los servicios con dominio.',
    });
  }

  if (servicesWithDomains.length > 0 && !tlsConfigured) {
    findings.push({
      id: 'no-tls',
      severity: 'warning',
      title: 'Dominios sin TLS automático',
      detail: `Hay servicios con dominio (${servicesWithDomains.slice(0, 5).join(', ')}) pero no hay correo electrónico de Let's Encrypt configurado: el tráfico circula por HTTP sin cifrar, incluidas las contraseñas y cookies de tus clientes.`,
      fix: 'Configura el correo electrónico de Let\'s Encrypt en Ajustes → Dominios y TLS. Traefik emitirá y renovará los certificados automáticamente para cada dominio.',
    });
  }

  const failed = countFailedLogins(DAY_MS);
  if (failed.count >= 10) {
    findings.push({
      id: 'bruteforce',
      severity: 'critical',
      title: `${failed.count} intentos de login fallidos en 24 h`,
      detail: `Posible ataque de fuerza bruta contra el panel. IPs implicadas: ${failed.ips.join(', ')}. Skyway limita los intentos por IP, pero el panel sigue siendo un objetivo.`,
      fix: 'Si no reconoces los intentos: cambia la contraseña (Panel de seguridad → Sesiones), sitúa el panel detrás de una VPN o restringe el puerto mediante firewall, y utiliza el dominio con TLS en lugar del puerto 4000 abierto.',
    });
  } else if (failed.count > 0) {
    findings.push({
      id: 'failed-logins',
      severity: 'info',
      title: `${failed.count} intento(s) de inicio de sesión fallido(s) en 24 h`,
      detail: `IPs: ${failed.ips.join(', ')}. Puede tratarse de un error al introducir la contraseña o de un escaneo automático.`,
      fix: 'Supervisa el registro de actividad. Si el número aumenta, trata el panel como expuesto: VPN o firewall.',
    });
  }

  const disk = await hostDisk();
  if (disk && disk.total > 0) {
    const freePct = (disk.free / disk.total) * 100;
    if (freePct < 10) {
      findings.push({
        id: 'disk-low',
        severity: freePct < 5 ? 'critical' : 'warning',
        title: `Disco casi lleno: ${Math.round(freePct)}% libre`,
        detail: 'Sin espacio en disco fallan las compilaciones, los registros e incluso las escrituras de las bases de datos de todos los proyectos.',
        fix: 'Utiliza «Liberar espacio» en Ajustes → Sistema (purga imágenes huérfanas y caché de compilación sin afectar a los volúmenes) y elimina las copias de seguridad antiguas que ya hayas descargado.',
      });
    }
  }

  if (channelsConfigured().length === 0) {
    findings.push({
      id: 'no-channels',
      severity: 'info',
      title: 'Sin canal de notificaciones configurado',
      detail: 'Las alertas (caídas, CPU/RAM, despliegues fallidos) solo se muestran dentro del panel. Si un servicio de una empresa deja de funcionar fuera del horario laboral, no recibirás ningún aviso.',
      fix: 'Configura Discord, Telegram o un webhook en Ajustes → Canal de avisos, y utiliza el botón de prueba.',
    });
  }

  findings.push({
    id: 'socket-info',
    severity: 'info',
    title: 'Skyway controla el Docker del host',
    detail: 'El panel tiene acceso a /var/run/docker.sock: quien acceda a Skyway controla todos los contenedores del servidor, de todas las empresas.',
    fix: 'Utiliza una contraseña larga y única, mantén el panel accesible solo por dominio con TLS (o VPN) y revisa el registro de actividad periódicamente.',
  });

  const critical = findings.filter((f) => f.severity === 'critical').length;
  const warning = findings.filter((f) => f.severity === 'warning').length;
  const score = Math.max(5, 100 - critical * 25 - warning * 10);
  const grade = score >= 90 ? 'A' : score >= 75 ? 'B' : score >= 55 ? 'C' : score >= 35 ? 'D' : 'E';
  return { findings, score, grade };
}
