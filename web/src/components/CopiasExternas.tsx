import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { AlertTriangle, CheckCircle2, ChevronDown, CloudUpload, Download, FileArchive, KeyRound, Loader2, ShieldCheck, Trash2 } from 'lucide-react';
import { api } from '../api';
import { cx, fmtBytes, timeAgo, Tone } from '../utils';
import { useSinGuardar } from './ajustes/PaginaPestanas';
import { Button, Chip, ConfirmModal, CopyButton, ErrorState, Field, NumberInput, Skeleton, useToast } from './ui';

// ---------- lo que devuelve /system/copias-externas ----------

interface UltimaHoraria {
  id: string | null;
  fin: string | null;
  resultado: string | null;
  detalle: string | null;
}

interface UltimaCopia {
  id: string | null;
  inicio: string | null;
  fin: string | null;
  resultado: string | null;
  motivo: string | null;
  alcance: string | null;
  detalle: string | null;
  avisos: string[] | null;
  elementos: number | null;
  bytesNuevos: number | null;
  duracionS: number | null;
}

interface EstadoCopias {
  formato: number;
  configuradas: boolean | null;
  /** En Google Drive, endpoint y bucket vienen en null y el prefijo es la carpeta. */
  destino: {
    proveedor: Proveedor | null;
    endpoint: string | null;
    region: string | null;
    bucket: string | null;
    prefijo: string | null;
  } | null;
  retencion: { diarias: number | null; semanales: number | null; mensuales: number | null } | null;
  /** Hay un vigilante externo configurado; su URL no sale del servidor. */
  avisoExterno: boolean | null;
  /** Los buzones eliminados se borran también de los ficheros del motor. Ausente con un servidor anterior. */
  borradoCorreo?: boolean | null;
  /** El servidor ya guarda la contraseña de las copias: no se puede cambiar desde el panel. */
  contrasenaGuardada: boolean | null;
  programacion: { activa: boolean | null; hora: string | null; proxima: string | null } | null;
  ultima: UltimaCopia | null;
  ultimaCorrecta: { id: string | null; fin: string | null } | null;
  /** Ausentes con un servidor sin las copias de cada hora. */
  ultimaHoraria?: UltimaHoraria | null;
  ultimaHorariaCorreo?: UltimaHoraria | null;
  /** Las programadas se omiten: está en espera u otro servidor atiende su panel. */
  sinCopias?: { desde: string | null; motivo: string | null } | null;
  enCurso: { accion: string | null; inicio: string | null; paso: string | null } | null;
  ultimaComprobacion: { fecha: string | null; resultado: string | null; detalle: string | null } | null;
  ultimaPruebaRestauracion: { fecha: string | null; ejecucion: string | null; resultado: string | null; detalle: string | null } | null;
  /** Ausente con un servidor anterior al ensayo. */
  ultimoEnsayo?: { fecha: string | null; ejecucion: string | null; resultado: string | null; detalle: string | null } | null;
  facturasAnuales?: { subidos: number[]; pendientes: number[]; fallidos: number[]; detalle: string | null; fecha: string | null } | null;
  ultimaPeticion: { id: string | null; accion: string | null; resultado: string | null; detalle: string | null; fecha: string | null } | null;
  actualizado: string | null;
}

interface ProyectoEjecucion {
  id: string;
  nombre: string | null;
  slug: string | null;
  /** El proyecto sigue en el panel: solo de esos se puede pedir un kit. */
  enPanel: boolean;
}

interface Ejecucion {
  id: string;
  fecha: string | null;
  motivo: string | null;
  alcance: string | null;
  resultado: string | null;
  elementos: number | null;
  tamano: number | null;
  versiones: { skyway: string | null; mailway: string | null } | null;
  proyectos: ProyectoEjecucion[];
  correo: boolean | null;
}

interface KitCopias {
  estado: 'preparando' | 'listo' | 'fallido';
  fichero: string | null;
  tamano: number | null;
  ejecucion: string | null;
  alcance: string | null;
  creado: string | null;
  caduca: string | null;
  detalle: string | null;
}

interface PeticionPendiente {
  id: string;
  accion: string | null;
  proveedor: string | null;
  alcance: string | null;
  proyecto: string | null;
  ejecucion: string | null;
  fecha: string | null;
}

interface SituacionCopias {
  instalada: boolean;
  estadoIlegible: boolean;
  estado: EstadoCopias | null;
  ejecuciones: Ejecucion[] | null;
  kit: KitCopias | null;
  kitDisponible: boolean;
  kitPreparando: boolean;
  kitInterrumpido: boolean;
  peticionesPendientes: number;
  peticiones: PeticionPendiente[];
  enCurso: boolean;
  enCursoInterrumpido: boolean;
  ocupada: boolean;
  /** El servidor ha publicado su clave pública y puede recibir la configuración cifrada. */
  receptor: boolean;
  /** Huella de la clave pública del servidor, para compararla con «sudo skyway copias huella». */
  huellaClave: string | null;
  /** Repositorios que la copia diaria guarda además de los que se despliegan. */
  repositorios: string[];
}

type Proveedor = 'drive' | 'backblaze' | 'otro';

interface Retencion {
  diarias: number;
  semanales: number;
  mensuales: number;
}

type AlcanceKit = 'todo' | 'skyway' | 'correo' | 'proyecto';

type NuevaPeticion =
  | { accion: 'copia' }
  | { accion: 'comprobar' }
  | { accion: 'kit'; alcance: AlcanceKit; proyecto?: string; ejecucion?: string };

// ---------- textos y formatos ----------

/** Copias que se enseñan antes de «Mostrar todas»: hay una por noche. */
const EJECUCIONES_VISIBLES = 7;
/** Una petición que el servidor no recoge en este tiempo indica que no las está atendiendo. */
const PETICION_SIN_ATENDER_MS = 5 * 60_000;

const RESULTADO: Record<string, { texto: string; tono: Tone }> = {
  correcta: { texto: 'Correcta', tono: 'ok' },
  'con-avisos': { texto: 'Con avisos', tono: 'warn' },
  incompleta: { texto: 'Incompleta', tono: 'warn' },
  fallida: { texto: 'Fallida', tono: 'err' },
};

const MOTIVO: Record<string, string> = {
  programada: 'Programada',
  manual: 'Manual',
  panel: 'Desde el panel',
  'antes-de-actualizar': 'Antes de actualizar',
  horaria: 'Cada hora',
  mudanza: 'Para una mudanza',
};

/** Lo que lleva una copia parcial. La completa no está: su resumen ya dice si va con correo. */
const ALCANCE: Record<string, string> = {
  skyway: 'Skyway',
  correo: 'correo',
};

const ACCION: Record<string, string> = {
  copia: 'Copia',
  horaria: 'Copia de cada hora',
  comprobar: 'Comprobación',
  kit: 'Preparación del kit',
  restaurar: 'Restauración',
  mantenimiento: 'Mantenimiento',
  configurar: 'Configuración del destino',
  ajustes: 'Cambio de ajustes',
  ensayo: 'Ensayo de restauración',
};

const PROVEEDOR: Record<Proveedor, string> = {
  drive: 'Google Drive',
  backblaze: 'Backblaze B2',
  otro: 'S3 compatible',
};

/** La retención que aplica el servidor si no se ha cambiado (`scripts/copias/copias.sh`). */
const RETENCION_POR_DEFECTO: Retencion = { diarias: 7, semanales: 4, mensuales: 6 };

/** El resultado de una configuración o un cambio de ajustes se muestra durante este tiempo. */
const RESULTADO_VISIBLE_MS = 24 * 3600_000;

/** Autorización de rclone limitada a los ficheros que crean las propias copias (`{"scope":"drive.file"}` en base64). */
/**
 * Orden de rclone con el cliente propio y solo el permiso drive.file. rclone
 * lee la configuración en base64 sin relleno (RawStdEncoding).
 */
function ordenAutorizarDrive(clienteId: string, clienteSecreto: string): string {
  const json = JSON.stringify({ scope: 'drive.file', client_id: clienteId, client_secret: clienteSecreto });
  const b64 = btoa(String.fromCharCode(...new TextEncoder().encode(json))).replace(/=+$/, '');
  return `rclone authorize "drive" "${b64}"`;
}

const ALCANCE_KIT: Record<string, string> = {
  todo: 'completo',
  skyway: 'de Skyway',
  correo: 'del correo',
  proyecto: 'de un proyecto',
};

// Un solo formateador: se usa por fila y en cada refresco.
const FECHA = new Intl.DateTimeFormat('es', { day: 'numeric', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit' });

function instante(valor: string | null | undefined): number | null {
  if (!valor) return null;
  const ms = Date.parse(valor);
  return Number.isFinite(ms) ? ms : null;
}

/** Fecha y hora en la zona del navegador. */
function fmtFecha(valor: string | null | undefined): string | null {
  const ms = instante(valor);
  return ms === null ? null : FECHA.format(new Date(ms));
}

/** Fecha de una copia a partir de su identificador (`AAAAMMDD-HHMMSS`, en UTC), en la zona del navegador. */
function fechaDeEjecucion(id: string): string | null {
  const m = /^(\d{4})(\d{2})(\d{2})-(\d{2})(\d{2})(\d{2})$/.exec(id);
  if (!m) return null;
  const [, a, mes, d, h, min, seg] = m.map(Number);
  const ms = Date.UTC(a, mes - 1, d, h, min, seg);
  return Number.isFinite(ms) ? FECHA.format(new Date(ms)) : null;
}

function fmtDuracion(segundos: number): string {
  const s = Math.round(segundos);
  if (s < 60) return `${s} s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m} min ${s % 60} s`;
  return `${Math.floor(m / 60)} h ${m % 60} min`;
}

/** Tiempo relativo hacia el futuro («dentro de 3 h») o el pasado («hace 3 h»). */
function relativo(ms: number): string {
  const falta = ms - Date.now();
  if (falta <= 0) return timeAgo(ms);
  const min = Math.round(falta / 60_000);
  if (min < 60) return `dentro de ${Math.max(1, min)} min`;
  const h = Math.round(min / 60);
  return h < 48 ? `dentro de ${h} h` : `dentro de ${Math.round(h / 24)} d`;
}

/** Alcance de un kit: el host escribe `proyecto-<slug>` en los de un proyecto. */
function alcanceKitDe(alcance: string): string {
  if (alcance.startsWith('proyecto-')) return `del proyecto «${alcance.slice('proyecto-'.length)}»`;
  return ALCANCE_KIT[alcance] ?? alcance;
}

function resultadoDe(resultado: string | null): { texto: string; tono: Tone } {
  if (!resultado) return { texto: 'Sin resultado', tono: 'neutral' };
  return RESULTADO[resultado] ?? { texto: resultado, tono: 'neutral' };
}

const esHoraria = (e: Ejecucion) => e.motivo === 'horaria';
const motivoDe = (motivo: string | null) => (motivo ? (MOTIVO[motivo] ?? motivo) : null);
const accionDe = (accion: string | null) => (accion ? (ACCION[accion] ?? accion) : 'Operación');

function plural(n: number, uno: string, varios: string): string {
  return `${n} ${n === 1 ? uno : varios}`;
}

/** Identifica un botón de petición para mostrar su estado de carga. */
function claveDe(p: NuevaPeticion | undefined): string {
  if (!p) return '';
  return p.accion === 'kit' ? `kit:${p.alcance}:${p.proyecto ?? ''}:${p.ejecucion ?? ''}` : p.accion;
}

function mensajeEnviada(p: NuevaPeticion, hayKit: boolean): string {
  if (p.accion === 'copia') return 'Petición enviada. El servidor empezará la copia en unos instantes.';
  if (p.accion === 'comprobar') return 'Petición enviada. El servidor comprobará las copias en unos instantes.';
  return `Petición enviada. El servidor preparará el kit; puede tardar varios minutos.${hayKit ? ' El kit actual se sustituirá por el nuevo.' : ''}`;
}

// ---------- piezas ----------

/** Orden para la terminal del servidor, con su botón de copiar. */
function Orden({ orden }: { orden: string }) {
  return (
    <div className="mt-1.5 flex items-start gap-1 rounded-md border border-line bg-term py-1 pl-2.5 pr-1">
      {/* Corta por los espacios: partida a mitad de palabra, una orden se lee mal antes de copiarla. */}
      <code className="min-w-0 flex-1 whitespace-pre-wrap break-words py-0.5 font-mono text-xs leading-5 text-txt/[.88]">{orden}</code>
      <CopyButton value={orden} title="Copiar orden" className="shrink-0" />
    </div>
  );
}

function Aviso({ tono, icono, children, accion }: { tono: 'warn' | 'err' | 'info'; icono?: React.ReactNode; children: React.ReactNode; accion?: React.ReactNode }) {
  const caja = {
    warn: 'border-warn/30 bg-warn/[.06]',
    err: 'border-err/30 bg-err/[.06]',
    info: 'border-acc/30 bg-acc/[.06]',
  }[tono];
  const color = { warn: 'text-warn', err: 'text-err', info: 'text-acc-soft' }[tono];
  return (
    <div role={tono === 'info' ? 'status' : 'alert'} className={cx('flex items-start gap-2 rounded-lg border px-3 py-2 text-xs leading-5 text-sub', caja)}>
      <span className={cx('mt-0.5 shrink-0', color)}>{icono ?? <AlertTriangle size={13} aria-hidden />}</span>
      <div className="min-w-0 flex-1">{children}</div>
      {accion && <div className="shrink-0">{accion}</div>}
    </div>
  );
}

function Dato({ etiqueta, valor, detalle }: { etiqueta: string; valor: React.ReactNode; detalle?: React.ReactNode }) {
  return (
    <div className="min-w-0 rounded-lg border border-line bg-bg px-3.5 py-3">
      <p className="text-xs text-subtle">{etiqueta}</p>
      <p className="tnum mt-0.5 truncate text-sm font-semibold">{valor}</p>
      {detalle && <div className="mt-1 text-xs text-sub">{detalle}</div>}
    </div>
  );
}

function LineaHoraria({ etiqueta, ultima }: { etiqueta: string; ultima?: UltimaHoraria | null }) {
  if (!ultima?.fin) return null;
  const correcta = ultima.resultado === 'correcta';
  return (
    <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-subtle">
      <span>
        {etiqueta}: {fmtFecha(ultima.fin)}
        {ultima.detalle && correcta ? `, ${ultima.detalle}` : ''}
      </span>
      {ultima.resultado && <ChipResultado resultado={ultima.resultado} />}
      {ultima.detalle && !correcta && <span className="basis-full break-words text-sub">{ultima.detalle}</span>}
    </div>
  );
}

function ChipResultado({ resultado }: { resultado: string | null }) {
  const r = resultadoDe(resultado);
  return (
    <Chip size="sm" tone={r.tono} dot>
      {r.texto}
    </Chip>
  );
}

/** Contraseña de las copias generada en el navegador: 32 bytes aleatorios en hexadecimal, en grupos de 8. */
function generarContrasena(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
  return hex.match(/.{8}/g)!.join('-');
}

/** Atributos de un campo secreto: sin autocompletar, sin corrector y sin sugerencias del gestor de contraseñas. */
const SECRETO = {
  autoComplete: 'off',
  autoCorrect: 'off',
  autoCapitalize: 'off',
  spellCheck: false,
  'data-1p-ignore': true,
  'data-lpignore': 'true',
} as const;

/** El servidor aún no ha publicado su clave pública: no se le puede enviar la configuración. */
function SinReceptor() {
  return (
    <Aviso tono="warn">
      El servidor todavía no puede recibir la configuración de las copias. Se prepara automáticamente con la próxima actualización
      de Skyway, o una sola vez con esta orden en el servidor:
      <Orden orden="sudo skyway copias preparar" />
    </Aviso>
  );
}

const OPCIONES_DESTINO: { clave: Proveedor; titulo: string; descripcion: string }[] = [
  {
    clave: 'drive',
    titulo: 'Google Drive',
    descripcion: 'Opción económica, con el espacio de tu cuenta. No bloquea la eliminación de las copias: protégelas con el archivo de Drive (docs/COPIAS.md §1.6).',
  },
  {
    clave: 'backblaze',
    titulo: 'Backblaze B2',
    descripcion: 'Opción recomendada: almacenamiento S3 que impide eliminar las copias durante 30 días. Pasado ese plazo, el servidor puede eliminarlas.',
  },
  {
    clave: 'otro',
    titulo: 'Otro S3 compatible',
    descripcion: 'Cualquier almacenamiento compatible con S3, con su endpoint y sus claves de acceso.',
  },
];

/**
 * Formulario del destino: Google Drive, Backblaze B2 u otro S3. Las claves se
 * escriben solo aquí y el panel las cifra para el servidor al recibirlas; nunca
 * se rellenan con valores guardados. La contraseña de las copias se genera en
 * el navegador la primera vez y no se puede cambiar después.
 */
function FormDestino({ datos, onCerrar }: { datos: SituacionCopias; onCerrar?: () => void }) {
  const toast = useToast();
  const queryClient = useQueryClient();
  const estado = datos.estado;
  const destino = estado?.destino ?? null;
  const guardada = estado?.contrasenaGuardada === true;

  const [proveedor, setProveedor] = useState<Proveedor>(destino?.proveedor ?? 'drive');
  // Los datos del destino actual que no son secretos se proponen para no tener que escribirlos de nuevo.
  const [bucket, setBucket] = useState(destino?.proveedor !== 'drive' ? (destino?.bucket ?? '') : '');
  const [prefijo, setPrefijo] = useState(destino?.proveedor !== 'drive' ? (destino?.prefijo ?? '') : '');
  const [endpoint, setEndpoint] = useState(destino?.proveedor === 'otro' ? (destino.endpoint ?? '') : '');
  const [region, setRegion] = useState(destino?.proveedor === 'otro' ? (destino.region ?? '') : '');
  const [carpeta, setCarpeta] = useState(destino?.proveedor === 'drive' ? (destino.prefijo ?? '') : '');
  const [claveId, setClaveId] = useState('');
  const [claveSecreta, setClaveSecreta] = useState('');
  const [driveToken, setDriveToken] = useState('');
  const [clienteId, setClienteId] = useState('');
  const [clienteSecreto, setClienteSecreto] = useState('');
  const [huellaComprobada, setHuellaComprobada] = useState(false);
  const [contrasena] = useState(() => (guardada ? '' : generarContrasena()));
  const [contrasenaAnotada, setContrasenaAnotada] = useState(false);
  useSinGuardar(!!(claveId || claveSecreta || driveToken || clienteId || clienteSecreto));

  const enviar = useMutation({
    mutationFn: (cuerpo: Record<string, unknown>) =>
      api.post<{ ok: boolean; peticion: { id: string; accion: string; proveedor: Proveedor } }>(
        '/system/copias-externas/configuracion',
        cuerpo,
      ),
    onSuccess: () => {
      // Los secretos no se conservan en el navegador más de lo necesario.
      setClaveId('');
      setClaveSecreta('');
      setDriveToken('');
      setClienteId('');
      setClienteSecreto('');
      toast('Configuración enviada. El servidor la aplicará en unos instantes.', 'ok');
      queryClient.invalidateQueries({ queryKey: ['copiasExternas'] });
      onCerrar?.();
    },
    onError: (err: Error) => {
      toast(err.message, 'err');
      queryClient.invalidateQueries({ queryKey: ['copiasExternas'] });
    },
  });

  const opcional = (v: string) => (v.trim() ? v.trim() : undefined);
  const faltan =
    proveedor === 'drive'
      ? !driveToken.trim() || !clienteId.trim() || !clienteSecreto.trim()
      : !claveId.trim() || !claveSecreta.trim() || (proveedor === 'otro' && (!endpoint.trim() || !bucket.trim()));
  const bloqueo = datos.ocupada
    ? 'Hay una operación o una petición en curso. Espera a que termine.'
    : faltan
      ? 'Completa los campos obligatorios del destino.'
      : !guardada && !contrasenaAnotada
        ? 'Confirma que has guardado la contraseña de las copias fuera del servidor.'
        : !huellaComprobada
          ? 'Confirma que la huella coincide con la del servidor.'
          : null;

  const enviarFormulario = (e: React.FormEvent) => {
    e.preventDefault();
    if (bloqueo) return;
    const comun = { contrasena: guardada ? undefined : contrasena };
    const cuerpo =
      proveedor === 'drive'
        ? {
            proveedor,
            carpeta: opcional(carpeta),
            driveToken: driveToken.trim(),
            driveClienteId: clienteId.trim(),
            driveClienteSecreto: clienteSecreto.trim(),
            ...comun,
          }
        : proveedor === 'otro'
          ? {
              proveedor,
              endpoint: endpoint.trim(),
              region: opcional(region),
              bucket: bucket.trim(),
              prefijo: opcional(prefijo),
              claveId: claveId.trim(),
              claveSecreta: claveSecreta.trim(),
              ...comun,
            }
          : {
              proveedor,
              bucket: opcional(bucket),
              prefijo: opcional(prefijo),
              claveId: claveId.trim(),
              claveSecreta: claveSecreta.trim(),
              ...comun,
            };
    enviar.mutate(cuerpo);
  };

  return (
    <form className="flex flex-col gap-3.5 rounded-lg border border-line bg-bg px-3.5 py-3.5" onSubmit={enviarFormulario} autoComplete="off">
      <fieldset className="min-w-0">
        <legend className="mb-1.5 text-xs font-medium text-sub">Destino de las copias</legend>
        <div className="grid gap-2 sm:grid-cols-3">
          {OPCIONES_DESTINO.map((o) => (
            <label
              key={o.clave}
              className={cx(
                'flex cursor-pointer items-start gap-2 rounded-lg border px-3 py-2.5 transition-colors',
                proveedor === o.clave ? 'border-acc/50 bg-acc/[.06]' : 'border-line bg-surface hover:border-line2',
              )}
            >
              <input
                type="radio"
                name="proveedor-copias"
                className="mt-0.5 h-4 w-4 shrink-0 accent-acc"
                checked={proveedor === o.clave}
                onChange={() => setProveedor(o.clave)}
              />
              <span className="min-w-0">
                <span className="block text-sm font-medium text-txt">{o.titulo}</span>
                <span className="mt-0.5 block text-xs leading-5 text-subtle">{o.descripcion}</span>
              </span>
            </label>
          ))}
        </div>
      </fieldset>

      {proveedor === 'drive' && (
        <>
          <ol className="list-decimal space-y-2 rounded-lg border border-line bg-surface py-3 pl-8 pr-3.5 text-xs leading-5 text-sub">
            <li>
              Crea un cliente de Google propio: en Google Cloud, habilita la Google Drive API y crea un «ID de cliente de OAuth»
              de tipo «App de escritorio», con la pantalla de consentimiento en producción. Tiene que ser el definitivo: las copias
              solo las ve el cliente que las creó.
            </li>
            <li>Escribe su ID y su secreto en los campos siguientes.</li>
            <li>
              Instala rclone en tu ordenador desde{' '}
              <a href="https://rclone.org/downloads/" target="_blank" rel="noreferrer noopener" className="text-acc-soft underline">
                rclone.org/downloads
              </a>
              .
            </li>
            <li>
              Ejecuta esta orden en la terminal de tu ordenador e inicia sesión con la cuenta de Google donde se guardarán las
              copias. Solo pide acceso a los ficheros que crean las propias copias.
              {clienteId.trim() && clienteSecreto.trim() ? (
                <Orden orden={ordenAutorizarDrive(clienteId.trim(), clienteSecreto.trim())} />
              ) : (
                <span className="mt-1 block text-subtle">La orden aparece al escribir el ID y el secreto.</span>
              )}
            </li>
            <li>Copia el texto JSON que muestra al terminar y pégalo en el campo «Token de Google Drive».</li>
          </ol>
          <div className="grid gap-2.5 sm:grid-cols-2">
            <Field label="ID de cliente de Google">
              <input className="input font-mono text-xs" value={clienteId} onChange={(e) => setClienteId(e.target.value)} {...SECRETO} />
            </Field>
            <Field label="Secreto de cliente de Google">
              <input
                type="password"
                className="input font-mono text-xs"
                value={clienteSecreto}
                onChange={(e) => setClienteSecreto(e.target.value)}
                {...SECRETO}
                autoComplete="new-password"
              />
            </Field>
          </div>
          <Field label="Token de Google Drive" hint="El texto JSON completo, entre llaves. Se envía cifrado al servidor y no se muestra de nuevo.">
            <textarea
              className="input min-h-[5.5rem] font-mono text-xs"
              value={driveToken}
              onChange={(e) => setDriveToken(e.target.value)}
              placeholder='{"access_token":"…","token_type":"Bearer","refresh_token":"…","expiry":"…"}'
              {...SECRETO}
            />
          </Field>
          <Field label="Carpeta en Google Drive" hint="Opcional. Si la dejas vacía, se utiliza la carpeta predeterminada del servidor.">
            <input className="input" value={carpeta} onChange={(e) => setCarpeta(e.target.value)} placeholder="Copias/skyway" />
          </Field>
        </>
      )}

      {proveedor !== 'drive' && (
        <>
          {proveedor === 'backblaze' ? (
            <p className="text-xs leading-5 text-sub">
              Indica la clave maestra de tu cuenta de Backblaze (en «Application Keys», la «Master Application Key»). Solo se utiliza
              para preparar el bucket con bloqueo contra eliminación y crear una clave limitada para este servidor; la clave maestra no
              se guarda. Cuando termine, genera una clave maestra nueva en Backblaze: así la que escribes aquí deja de ser válida.
            </p>
          ) : (
            <div className="grid gap-2.5 sm:grid-cols-2">
              <Field label="Endpoint" hint="Dirección del servicio S3, sin ruta.">
                <input className="input font-mono text-xs" value={endpoint} onChange={(e) => setEndpoint(e.target.value)} placeholder="https://s3.eu-central-1.example.com" />
              </Field>
              <Field label="Región" hint="Opcional. Solo si el proveedor la exige.">
                <input className="input font-mono text-xs" value={region} onChange={(e) => setRegion(e.target.value)} placeholder="eu-central-1" />
              </Field>
            </div>
          )}
          <div className="grid gap-2.5 sm:grid-cols-2">
            <Field
              label="Bucket"
              hint={proveedor === 'backblaze' ? 'Opcional. Si lo dejas vacío, el servidor crea uno.' : 'Minúsculas, números, puntos y guiones.'}
            >
              <input className="input font-mono text-xs" value={bucket} onChange={(e) => setBucket(e.target.value)} placeholder="copias-skyway" />
            </Field>
            <Field label="Carpeta dentro del bucket" hint="Opcional.">
              <input className="input font-mono text-xs" value={prefijo} onChange={(e) => setPrefijo(e.target.value)} placeholder="servidor-1" />
            </Field>
          </div>
          <div className="grid gap-2.5 sm:grid-cols-2">
            <Field label={proveedor === 'backblaze' ? 'keyID de la clave maestra' : 'ID de la clave de acceso'}>
              <input className="input font-mono text-xs" value={claveId} onChange={(e) => setClaveId(e.target.value)} {...SECRETO} />
            </Field>
            <Field label={proveedor === 'backblaze' ? 'applicationKey de la clave maestra' : 'Clave secreta'}>
              <input
                type="password"
                className="input font-mono text-xs"
                value={claveSecreta}
                onChange={(e) => setClaveSecreta(e.target.value)}
                {...SECRETO}
                autoComplete="new-password"
              />
            </Field>
          </div>
        </>
      )}

      {guardada ? (
        <p className="flex items-start gap-1.5 text-xs leading-5 text-subtle">
          <KeyRound size={12} className="mt-1 shrink-0" aria-hidden />
          Se mantiene la contraseña actual de las copias: cambiarla dejaría ilegibles las copias ya guardadas.
        </p>
      ) : (
        <div className="rounded-lg border border-warn/30 bg-warn/[.06] px-3.5 py-3 text-xs leading-5 text-sub">
          <p className="flex items-center gap-1.5 font-medium text-txt">
            <KeyRound size={13} aria-hidden className="text-warn" /> Contraseña de las copias
          </p>
          <p className="mt-1">
            Las copias se cifran con esta contraseña, generada en tu navegador. Sin ella no se pueden leer ni restaurar, y nadie
            puede recuperarla: guárdala ahora fuera del servidor, por ejemplo en tu gestor de contraseñas.
          </p>
          <div className="mt-2 flex items-start gap-1 rounded-md border border-line bg-term py-1 pl-2.5 pr-1">
            <code className="min-w-0 flex-1 break-all py-0.5 font-mono text-xs leading-5 text-txt">{contrasena}</code>
            <CopyButton value={contrasena} title="Copiar contraseña" className="shrink-0" />
          </div>
          <label className="mt-2.5 flex cursor-pointer items-start gap-2 text-sub">
            <input
              type="checkbox"
              className="mt-0.5 h-4 w-4 shrink-0 accent-acc"
              checked={contrasenaAnotada}
              onChange={(e) => setContrasenaAnotada(e.target.checked)}
            />
            He guardado la contraseña fuera del servidor
          </label>
        </div>
      )}

      {datos.instalada && (
        <p className="text-xs leading-5 text-subtle">Las copias anteriores permanecen en el destino actual.</p>
      )}

      <div className="rounded-md border border-line p-3 text-xs leading-5 text-sub">
        <p>
          Las claves se envían cifradas con la clave pública del servidor. Antes de enviarlas, comprueba que esta huella es la misma
          que muestra <code className="font-mono">sudo skyway copias huella</code> en el servidor. Si no coincide, no las envíes.
        </p>
        <code className="mt-2 block break-all rounded-md border border-line bg-term px-2.5 py-1 font-mono text-xs leading-5 text-txt">
          {datos.huellaClave ?? 'Sin clave del servidor'}
        </code>
        <label className="mt-2.5 flex cursor-pointer items-start gap-2 text-sub">
          <input
            type="checkbox"
            className="mt-0.5 h-4 w-4 shrink-0 accent-acc"
            checked={huellaComprobada}
            onChange={(e) => setHuellaComprobada(e.target.checked)}
          />
          He comprobado que la huella coincide con la del servidor
        </label>
      </div>

      <div className="flex flex-wrap items-center gap-2">
        <Button type="submit" size="sm" loading={enviar.isPending} disabled={bloqueo !== null} title={bloqueo ?? undefined}>
          <CloudUpload size={13} /> Guardar destino
        </Button>
        {onCerrar && (
          <Button type="button" size="sm" variant="ghost" onClick={onCerrar} disabled={enviar.isPending}>
            Cancelar
          </Button>
        )}
        {bloqueo && !enviar.isPending && <span className="text-xs text-subtle">{bloqueo}</span>}
      </div>
    </form>
  );
}

/** Hora, retención y vigilante externo de unas copias ya configuradas. */
function FormAjustes({ datos }: { datos: SituacionCopias }) {
  const toast = useToast();
  const queryClient = useQueryClient();
  const estado = datos.estado;
  const horaActual = estado?.programacion?.hora ?? '';
  const r = estado?.retencion;
  const retencionActual: Retencion = {
    diarias: r?.diarias ?? RETENCION_POR_DEFECTO.diarias,
    semanales: r?.semanales ?? RETENCION_POR_DEFECTO.semanales,
    mensuales: r?.mensuales ?? RETENCION_POR_DEFECTO.mensuales,
  };
  const [hora, setHora] = useState(horaActual);
  const [retencion, setRetencion] = useState<Retencion>(retencionActual);
  const [avisoUrl, setAvisoUrl] = useState('');

  const enviar = useMutation({
    mutationFn: (cuerpo: { hora?: string; retencion?: Retencion; avisoUrl?: string; quitarAviso?: true; borradoCorreo?: boolean }) =>
      api.post<{ ok: boolean }>('/system/copias-externas/ajustes', cuerpo),
    onSuccess: () => {
      setAvisoUrl('');
      toast('Ajustes enviados. El servidor los aplicará en unos instantes.', 'ok');
      queryClient.invalidateQueries({ queryKey: ['copiasExternas'] });
    },
    onError: (err: Error) => {
      toast(err.message, 'err');
      queryClient.invalidateQueries({ queryKey: ['copiasExternas'] });
    },
  });

  const cambiaHora = hora !== '' && hora !== horaActual;
  const cambiaRetencion =
    retencion.diarias !== retencionActual.diarias ||
    retencion.semanales !== retencionActual.semanales ||
    retencion.mensuales !== retencionActual.mensuales;
  const url = avisoUrl.trim();
  const sinCambios = !cambiaHora && !cambiaRetencion && !url;
  useSinGuardar(!sinCambios);
  const ocupada = datos.ocupada ? 'Hay una operación o una petición en curso. Espera a que termine.' : null;
  const quitando = enviar.isPending && enviar.variables?.quitarAviso === true;
  const cambiandoBorrado = enviar.isPending && enviar.variables?.borradoCorreo !== undefined;

  const guardar = (e: React.FormEvent) => {
    e.preventDefault();
    if (sinCambios || ocupada) return;
    enviar.mutate({
      hora: cambiaHora ? hora : undefined,
      retencion: cambiaRetencion ? retencion : undefined,
      avisoUrl: url || undefined,
    });
  };

  const numero = (clave: keyof Retencion, etiqueta: string, min: number, max: number) => (
    <Field label={etiqueta}>
      <NumberInput
        className="input tnum"
        min={min}
        max={max}
        step={1}
        value={retencion[clave]}
        emptyValue={min}
        onChange={(v) => setRetencion((actual) => ({ ...actual, [clave]: v }))}
      />
    </Field>
  );

  return (
    <form className="flex flex-col gap-3.5 rounded-lg border border-line bg-bg px-3.5 py-3.5" onSubmit={guardar} autoComplete="off">
      <div className="grid gap-2.5 sm:grid-cols-4">
        <Field label="Hora de la copia diaria" hint="Hora del servidor.">
          <input type="time" className="input tnum" value={hora} onChange={(e) => setHora(e.target.value)} />
        </Field>
        {numero('diarias', 'Copias diarias que se conservan', 1, 180)}
        {numero('semanales', 'Copias semanales', 0, 26)}
        {numero('mensuales', 'Copias mensuales', 0, 6)}
      </div>

      <div className="flex flex-col gap-2">
        <div className="flex flex-wrap items-center gap-2">
          <span className="text-xs font-medium text-sub">Vigilante externo</span>
          <Chip size="sm" tone={estado?.avisoExterno ? 'ok' : 'neutral'} dot>
            {estado?.avisoExterno ? 'Configurado' : 'Sin configurar'}
          </Chip>
          {estado?.avisoExterno && (
            <Button
              type="button"
              size="sm"
              variant="ghost"
              onClick={() => enviar.mutate({ quitarAviso: true })}
              loading={quitando}
              disabled={ocupada !== null || enviar.isPending}
              title={ocupada ?? 'Retirar el vigilante externo'}
            >
              Retirar
            </Button>
          )}
        </div>
        <p className="text-xs leading-5 text-subtle">
          Un servicio externo, como healthchecks.io, envía un aviso si el servidor deja de enviar la señal de cada copia, también cuando el
          propio servidor no responde. La URL se envía cifrada y no se muestra de nuevo.
        </p>
        <input
          type="url"
          className="input font-mono text-xs"
          value={avisoUrl}
          onChange={(e) => setAvisoUrl(e.target.value)}
          placeholder={estado?.avisoExterno ? 'Nueva URL para sustituir la actual' : 'https://hc-ping.com/…'}
          aria-label="URL del vigilante externo"
          {...SECRETO}
        />
      </div>

      {typeof estado?.borradoCorreo === 'boolean' && (
        <div className="flex flex-col gap-2">
          <div className="flex flex-wrap items-center gap-2">
            <span className="text-xs font-medium text-sub">Borrado completo del correo eliminado</span>
            <Chip size="sm" tone={estado.borradoCorreo ? 'ok' : 'neutral'} dot>
              {estado.borradoCorreo ? 'Activado' : 'Desactivado'}
            </Chip>
            <Button
              type="button"
              size="sm"
              variant="ghost"
              onClick={() => enviar.mutate({ borradoCorreo: !estado.borradoCorreo })}
              loading={cambiandoBorrado}
              disabled={ocupada !== null || enviar.isPending}
              title={ocupada ?? undefined}
              aria-label={`${estado.borradoCorreo ? 'Desactivar' : 'Activar'} el borrado completo del correo eliminado`}
            >
              {estado.borradoCorreo ? 'Desactivar' : 'Activar'}
            </Button>
          </div>
          <p className="text-xs leading-5 text-subtle">
            Los buzones eliminados se borran también de los ficheros del servicio de correo. El borrado se hace después de la copia
            diaria, como máximo una vez por semana, y detiene el correo unos minutos. Los certificados de supresión esperan a que
            termine este borrado.
          </p>
        </div>
      )}

      <div className="flex flex-wrap items-center gap-2">
        <Button
          type="submit"
          size="sm"
          variant="secondary"
          loading={enviar.isPending && !quitando && !cambiandoBorrado}
          disabled={sinCambios || ocupada !== null || enviar.isPending}
          title={ocupada ?? (sinCambios ? 'No hay cambios que guardar' : undefined)}
        >
          Guardar ajustes
        </Button>
        {ocupada && <span className="text-xs text-subtle">{ocupada}</span>}
      </div>
    </form>
  );
}

/** Código de la empresa que no despliega ningún servicio. Se guarda en Skyway: no pasa por el servidor. */
function OtrosRepositorios({ repositorios }: { repositorios: string[] }) {
  const toast = useToast();
  const queryClient = useQueryClient();
  const [nuevo, setNuevo] = useState('');
  const guardar = useMutation({
    mutationFn: (lista: string[]) => api.put<{ ok: boolean }>('/system/copias-externas/repositorios', { repositorios: lista }),
    onSuccess: (_r, lista) => {
      const anade = lista.length > repositorios.length;
      if (anade) setNuevo('');
      toast(anade ? 'Repositorio añadido. Se guardará en la próxima copia diaria.' : 'Repositorio retirado de las próximas copias.', 'ok');
      queryClient.invalidateQueries({ queryKey: ['copiasExternas'] });
    },
    onError: (err: Error) => toast(err.message, 'err'),
  });
  const escrito = nuevo.trim();
  useSinGuardar(!!escrito);

  return (
    <div>
      <h3 className="mb-1 text-sm font-semibold">Otros repositorios</h3>
      <p className="mb-2.5 text-xs leading-5 text-subtle">
        La copia diaria guarda el código de las webs que se despliegan desde GitHub. Añade aquí los repositorios de la empresa que no
        despliega ningún servicio.
      </p>
      <div className="flex flex-col gap-2.5 rounded-lg border border-line bg-bg px-3.5 py-3.5">
        {repositorios.length > 0 && (
          <ul className="flex flex-col gap-1">
            {repositorios.map((r) => (
              <li key={r} className="flex items-center justify-between gap-2">
                <span className="min-w-0 break-all font-mono text-xs">{r}</span>
                <Button
                  size="sm"
                  variant="ghost"
                  className="shrink-0"
                  disabled={guardar.isPending}
                  onClick={() => guardar.mutate(repositorios.filter((x) => x !== r))}
                  aria-label={`Quitar ${r}`}
                >
                  Quitar
                </Button>
              </li>
            ))}
          </ul>
        )}
        <form
          className="flex flex-wrap items-center gap-2"
          onSubmit={(e) => {
            e.preventDefault();
            if (escrito) guardar.mutate([...repositorios, escrito]);
          }}
        >
          <input
            className="input min-w-0 flex-1 basis-56 font-mono text-xs"
            value={nuevo}
            onChange={(e) => setNuevo(e.target.value)}
            placeholder="propietario/repositorio"
            aria-label="Repositorio de GitHub que se añade a las copias"
            autoCapitalize="none"
            autoCorrect="off"
            spellCheck={false}
          />
          <Button type="submit" size="sm" variant="secondary" loading={guardar.isPending} disabled={!escrito}>
            Añadir
          </Button>
        </form>
      </div>
    </div>
  );
}

/** Sin copias configuradas: qué son y el formulario del destino. */
function SinInstalar({ datos }: { datos: SituacionCopias }) {
  return (
    <div className="flex flex-col gap-3">
      {datos.estadoIlegible && (
        <Aviso tono="warn">
          No se puede leer el estado de las copias externas (<span className="font-mono">copias/estado.json</span>). Comprueba su
          estado en el servidor con <span className="font-mono">sudo skyway copias estado</span>.
        </Aviso>
      )}
      <p className="text-xs leading-5 text-sub">
        Las copias incluyen la configuración de Skyway y de Mailway, el correo y los volúmenes, bases de datos e imágenes de los
        servicios. Se cifran en el servidor y se guardan en Google Drive, Backblaze B2 u otro almacenamiento compatible con S3.
        Para activarlas, configura el destino.
      </p>
      <Actividad datos={datos} />
      {!datos.receptor ? <SinReceptor /> : datos.peticionesPendientes === 0 && <FormDestino datos={datos} />}
      <p className="text-xs leading-5 text-subtle">
        La guía completa está en <span className="font-mono">docs/COPIAS.md</span>, en la carpeta de Skyway.
      </p>
    </div>
  );
}

/** Operación en marcha, peticiones sin recoger y el resultado de la última petición. */
function Actividad({ datos }: { datos: SituacionCopias }) {
  const estado = datos.estado;
  const enCurso = estado?.enCurso;
  const ultimaPeticion = estado?.ultimaPeticion ?? null;
  const fallo = ultimaPeticion?.resultado === 'fallida' ? ultimaPeticion : null;
  const fechaPeticion = instante(ultimaPeticion?.fecha);
  // El resultado de configurar o de cambiar ajustes no se ve en otro sitio: se confirma durante un día.
  const aplicada =
    !fallo &&
    ultimaPeticion?.resultado &&
    (ultimaPeticion.accion === 'configurar' || ultimaPeticion.accion === 'ajustes') &&
    fechaPeticion !== null &&
    Date.now() - fechaPeticion < RESULTADO_VISIBLE_MS
      ? ultimaPeticion
      : null;
  if (!datos.enCurso && !datos.enCursoInterrumpido && datos.peticiones.length === 0 && !fallo && !aplicada) return null;
  return (
    <div className="flex flex-col gap-2">
      {datos.enCurso && enCurso && (
        <Aviso tono="info" icono={<Loader2 size={13} className="animate-spin" aria-hidden />}>
          <span className="font-medium text-txt">{accionDe(enCurso.accion)} en curso</span>
          {fmtFecha(enCurso.inicio) ? ` desde el ${fmtFecha(enCurso.inicio)}` : ''}.
          {enCurso.paso && <span className="block break-words text-subtle">Paso actual: {enCurso.paso}</span>}
        </Aviso>
      )}
      {datos.enCursoInterrumpido && enCurso && (
        <Aviso tono="warn">
          La operación «{accionDe(enCurso.accion).toLowerCase()}»
          {fmtFecha(enCurso.inicio) ? `, iniciada el ${fmtFecha(enCurso.inicio)},` : ''} no ha terminado en 12 horas y se
          considera interrumpida. Comprueba el estado en el servidor con <span className="font-mono">sudo skyway copias estado</span>.
        </Aviso>
      )}
      {datos.peticiones.map((p) => {
        const enviada = instante(p.fecha);
        const atascada = enviada !== null && Date.now() - enviada > PETICION_SIN_ATENDER_MS;
        const proveedor = p.proveedor && p.proveedor in PROVEEDOR ? PROVEEDOR[p.proveedor as Proveedor] : null;
        const que =
          `${accionDe(p.accion).toLowerCase()}` +
          (p.accion === 'kit' && p.alcance ? ` ${alcanceKitDe(p.alcance)}` : '') +
          (p.accion === 'configurar' && proveedor ? ` (${proveedor})` : '');
        return atascada ? (
          <Aviso key={p.id} tono="warn">
            La petición «{que}» lleva {enviada !== null ? timeAgo(enviada).replace(/^hace /, '') : 'un tiempo'} sin atenderse.
            Comprueba en el servidor que las copias estén activadas con <span className="font-mono">sudo skyway copias estado</span>.
          </Aviso>
        ) : (
          <Aviso key={p.id} tono="info" icono={<Loader2 size={13} className="animate-spin" aria-hidden />}>
            <span className="font-medium text-txt">Petición enviada: {que}</span>
            {enviada !== null ? ` (${timeAgo(enviada)})` : ''}. El servidor la atenderá en unos instantes.
          </Aviso>
        );
      })}
      {fallo && datos.peticiones.length === 0 && (
        <Aviso tono="err">
          La última petición del panel ({accionDe(fallo.accion).toLowerCase()}
          {fmtFecha(fallo.fecha) ? `, ${fmtFecha(fallo.fecha)}` : ''}) no se ha podido completar
          {fallo.detalle ? `: ${fallo.detalle}` : '.'}
        </Aviso>
      )}
      {aplicada && datos.peticiones.length === 0 && (
        <Aviso tono="info" icono={<CheckCircle2 size={13} aria-hidden />}>
          <span className="font-medium text-txt">
            {aplicada.accion === 'configurar' ? 'Se ha configurado el destino de las copias' : 'Se han aplicado los ajustes de las copias'}
          </span>
          {fmtFecha(aplicada.fecha) ? ` (${fmtFecha(aplicada.fecha)})` : ''}.
          {aplicada.detalle && <span className="block break-words text-subtle">{aplicada.detalle}</span>}
        </Aviso>
      )}
    </div>
  );
}

/** El kit actual: en preparación, listo para descargar o fallido. */
function KitActual({
  datos,
  onEliminar,
  onDescartar,
  descartando,
}: {
  datos: SituacionCopias;
  /** Kit listo: se pide confirmación antes de eliminarlo. */
  onEliminar: () => void;
  /** Kit fallido, interrumpido o caducado: no queda nada que perder y se retira directamente. */
  onDescartar: () => void;
  descartando: boolean;
}) {
  const kit = datos.kit;
  if (!kit) return null;
  const fechaCopia = kit.ejecucion ? fechaDeEjecucion(kit.ejecucion) : null;
  const deLaCopia = [
    kit.alcance ? `kit ${alcanceKitDe(kit.alcance)}` : 'kit',
    fechaCopia ? `de la copia del ${fechaCopia}` : kit.ejecucion ? `de la copia ${kit.ejecucion}` : null,
  ]
    .filter(Boolean)
    .join(' ');
  const eliminar = (
    <Button variant="ghost" size="sm" onClick={onDescartar} loading={descartando} title="Retirar el kit del servidor">
      <Trash2 size={13} /> Descartar
    </Button>
  );

  if (kit.estado === 'preparando') {
    return datos.kitPreparando ? (
      <Aviso tono="info" icono={<Loader2 size={13} className="animate-spin" aria-hidden />}>
        <span className="font-medium text-txt">Preparando el {deLaCopia}…</span> Puede tardar varios minutos, según el tamaño de la
        copia.
      </Aviso>
    ) : (
      <Aviso tono="warn" accion={eliminar}>
        La preparación del {deLaCopia} no ha terminado en 12 horas y se considera interrumpida.
      </Aviso>
    );
  }
  if (kit.estado === 'fallido') {
    return (
      <Aviso tono="err" accion={eliminar}>
        No se ha podido preparar el {deLaCopia}
        {kit.detalle ? `: ${kit.detalle}` : '.'}
      </Aviso>
    );
  }
  if (!datos.kitDisponible) {
    return (
      <Aviso tono="warn" accion={eliminar}>
        El {deLaCopia} ya no está disponible en el servidor; puede haber caducado. Prepáralo de nuevo desde la lista de copias.
      </Aviso>
    );
  }
  const caduca = instante(kit.caduca);
  return (
    <div className="rounded-lg border border-ok/30 bg-ok/[.05] px-3.5 py-3">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
        <FileArchive size={16} aria-hidden className="shrink-0 text-ok" />
        {/* Con un ancho mínimo, en el móvil los botones pasan debajo en vez de estrujar el texto. */}
        <div className="min-w-[13rem] flex-1">
          <p className="text-sm font-semibold">Kit preparado para descargar</p>
          <p className="mt-0.5 break-words font-mono text-xs text-sub">{kit.fichero}</p>
          <p className="tnum mt-0.5 text-xs text-subtle">
            {[
              kit.tamano !== null ? fmtBytes(kit.tamano) : null,
              caduca !== null ? `caduca ${relativo(caduca)} (${fmtFecha(kit.caduca)})` : null,
            ]
              .filter(Boolean)
              .join(' · ')}
          </p>
        </div>
        <div className="flex shrink-0 items-center gap-1.5">
          <a
            href="/api/system/copias-externas/kit"
            download
            className="inline-flex h-8 items-center justify-center gap-1.5 whitespace-nowrap rounded-lg border border-line bg-surface2 px-2.5 text-xs font-medium text-txt transition-colors hover:border-line2 hover:bg-surface3"
          >
            <Download size={13} /> Descargar
          </a>
          <Button variant="ghost" size="sm" onClick={onEliminar} className="text-err hover:bg-err/[.1]" title="Eliminar el kit del servidor">
            <Trash2 size={13} /> Eliminar
          </Button>
        </div>
      </div>
      <p className="mt-2.5 border-t border-line/60 pt-2.5 text-xs leading-5 text-subtle">
        El kit contiene las copias cifradas. Para leerlas en tu equipo, descomprímelo y ejecuta{' '}
        <span className="font-mono">descodificar.sh</span> (Linux y macOS) o <span className="font-mono">descodificar.bat</span>{' '}
        (Windows): piden la contraseña de las copias y dejan los datos legibles en la carpeta{' '}
        <span className="font-mono">descodificado</span>. Para restaurar en un servidor nuevo, utiliza{' '}
        <span className="font-mono">sudo bash restaurar.sh --kit {kit.fichero ?? 'kit.zip'}</span>.
      </p>
    </div>
  );
}

/** Una copia de la lista: resumen, kits que se pueden pedir y órdenes para restaurarla. */
function FilaEjecucion({
  ejecucion,
  abierta,
  onAlternar,
  pedir,
  cargando,
  bloqueo,
}: {
  ejecucion: Ejecucion;
  abierta: boolean;
  onAlternar: () => void;
  pedir: (p: NuevaPeticion) => void;
  cargando: (p: NuevaPeticion) => boolean;
  bloqueo: string | null;
}) {
  const e = ejecucion;
  const completa = !e.alcance || e.alcance === 'todo';
  // La de cada hora no lleva el código ni las imágenes que necesita un kit.
  const conSkyway = completa || (e.alcance === 'skyway' && !esHoraria(e));
  const conCorreo = e.correo === true && !esHoraria(e);
  const kit = (alcance: AlcanceKit, proyecto?: string): NuevaPeticion => ({ accion: 'kit', alcance, proyecto, ejecucion: e.id });
  const parte = ALCANCE[e.alcance ?? ''];
  const resumen = [
    // Las copias parciales dicen de qué son: hay dos cada hora y solo se distinguen por eso.
    [motivoDe(e.motivo), parte].filter(Boolean).join(', '),
    e.tamano !== null ? fmtBytes(e.tamano) : null,
    e.proyectos.length > 0 ? plural(e.proyectos.length, 'proyecto', 'proyectos') : null,
    parte ? null : e.correo === true ? 'con correo' : e.correo === false ? 'sin correo' : null,
  ]
    .filter(Boolean)
    .join(' · ');
  const detalle = [
    e.versiones?.skyway ? `Skyway ${e.versiones.skyway}` : null,
    e.versiones?.mailway ? `Mailway ${e.versiones.mailway}` : null,
    e.elementos !== null ? plural(e.elementos, 'elemento', 'elementos') : null,
    `ejecución ${e.id}`,
  ]
    .filter(Boolean)
    .join(' · ');

  return (
    <div className="border-b border-line/60 last:border-b-0">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-2 bg-bg px-3.5 py-2.5">
        <button
          type="button"
          onClick={onAlternar}
          aria-expanded={abierta}
          className="flex min-w-0 flex-1 items-start gap-2 text-left"
          title={abierta ? 'Ocultar detalles' : 'Ver detalles, kits y órdenes para restaurar'}
        >
          <ChevronDown
            size={13}
            aria-hidden
            className={cx('mt-0.5 shrink-0 text-subtle transition-transform duration-200', abierta && 'rotate-180')}
          />
          <span className="min-w-0">
            <span className="flex flex-wrap items-center gap-x-2 gap-y-1">
              <span className="tnum text-xs font-medium text-txt">{fmtFecha(e.fecha) ?? e.id}</span>
              <ChipResultado resultado={e.resultado} />
            </span>
            {resumen && <span className="mt-0.5 block text-xs text-subtle">{resumen}</span>}
          </span>
        </button>
        {completa && (
          <Button
            size="sm"
            variant="secondary"
            onClick={() => pedir(kit('todo'))}
            loading={cargando(kit('todo'))}
            disabled={bloqueo !== null}
            title={bloqueo ?? 'Prepara un ZIP con toda la copia para guardarlo en tu equipo'}
          >
            <FileArchive size={13} /> Preparar kit
          </Button>
        )}
      </div>

      {abierta && (
        <div className="flex flex-col gap-3 border-t border-line/60 bg-surface px-3.5 py-3 text-xs">
          <p className="tnum text-subtle">{detalle}</p>

          {(conSkyway || conCorreo) && (
            <div>
              <p className="font-medium text-sub">Kit de una parte</p>
              <div className="mt-1.5 flex flex-wrap gap-2">
                {conSkyway && (
                  <Button
                    size="sm"
                    variant="secondary"
                    onClick={() => pedir(kit('skyway'))}
                    loading={cargando(kit('skyway'))}
                    disabled={bloqueo !== null}
                    title={bloqueo ?? 'Prepara un ZIP solo con la parte de Skyway de esta copia'}
                  >
                    Preparar kit de Skyway
                  </Button>
                )}
                {conCorreo && (
                  <Button
                    size="sm"
                    variant="secondary"
                    onClick={() => pedir(kit('correo'))}
                    loading={cargando(kit('correo'))}
                    disabled={bloqueo !== null}
                    title={bloqueo ?? 'Prepara un ZIP solo con el correo (Mailway) de esta copia'}
                  >
                    Preparar kit del correo
                  </Button>
                )}
              </div>
            </div>
          )}

          <div>
            <p className="font-medium text-sub">Restaurar en el servidor</p>
            <p className="mt-0.5 leading-5 text-subtle">
              Ejecuta la orden en la terminal del servidor; pide confirmación antes de sustituir los datos actuales.
            </p>
            {completa && <Orden orden={`sudo skyway copias restaurar todo --ejecucion ${e.id}`} />}
            {e.alcance === 'skyway' && <Orden orden={`sudo skyway copias restaurar skyway --ejecucion ${e.id}`} />}
            {e.correo === true && <Orden orden={`sudo skyway copias restaurar correo --ejecucion ${e.id}`} />}
            {e.proyectos.length > 0 && (
              <p className="mt-1.5 text-subtle">Para restaurar un solo proyecto, utiliza la orden de su apartado en «Proyectos».</p>
            )}
          </div>

          {e.proyectos.length > 0 && (
            <div>
              <p className="font-medium text-sub">Proyectos</p>
              <div className="mt-1.5 flex flex-col gap-2.5">
                {e.proyectos.map((p) => (
                  <div key={p.id} className="rounded-lg border border-line bg-bg px-3 py-2">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <span className="min-w-0">
                        <span className="font-medium text-txt">{p.nombre ?? p.slug ?? p.id}</span>
                        {p.slug && <span className="ml-1.5 font-mono text-subtle">{p.slug}</span>}
                        {!p.enPanel && <span className="ml-1.5 text-subtle">· ya no está en el panel</span>}
                      </span>
                      <Button
                        size="sm"
                        variant="secondary"
                        onClick={() => pedir(kit('proyecto', p.id))}
                        loading={cargando(kit('proyecto', p.id))}
                        disabled={bloqueo !== null || !p.enPanel}
                        title={
                          !p.enPanel
                            ? 'El proyecto ya no existe en el panel: restáuralo desde el servidor con la orden indicada.'
                            : (bloqueo ?? 'Prepara un ZIP solo con este proyecto')
                        }
                      >
                        <FileArchive size={13} /> Preparar kit
                      </Button>
                    </div>
                    <Orden orden={`sudo skyway copias restaurar proyecto ${p.slug ?? p.id} --ejecucion ${e.id}`} />
                  </div>
                ))}
              </div>
            </div>
          )}
        </div>
      )}
    </div>
  );
}

function ListaEjecuciones({
  ejecuciones,
  pedir,
  cargando,
  bloqueo,
  programada,
}: {
  ejecuciones: Ejecucion[] | null;
  pedir: (p: NuevaPeticion) => void;
  cargando: (p: NuevaPeticion) => boolean;
  bloqueo: string | null;
  programada: string | null;
}) {
  const [abierta, setAbierta] = useState<string | null>(null);
  const [todas, setTodas] = useState(false);
  const [verHorarias, setVerHorarias] = useState(false);

  if (ejecuciones === null) {
    return (
      <Aviso tono="warn">
        No se puede leer la lista de copias (<span className="font-mono">copias/ejecuciones.json</span>). Consúltala en el servidor
        con <span className="font-mono">sudo skyway copias lista</span>.
      </Aviso>
    );
  }
  if (ejecuciones.length === 0) {
    return (
      <p className="rounded-lg border border-dashed border-line px-3.5 py-4 text-center text-xs text-subtle">
        Todavía no hay ninguna copia.{programada ? ` La primera se hará ${programada}` : ''}
        {programada ? '; también puedes pulsar «Hacer copia ahora».' : ' Pulsa «Hacer copia ahora» para hacer la primera.'}
      </p>
    );
  }
  // Las de cada hora van aparte: son tantas que esconderían las diarias.
  const horarias = ejecuciones.filter(esHoraria);
  const principales = ejecuciones.filter((e) => !esHoraria(e));
  const filas = (lista: Ejecucion[]) => (
    <div className="overflow-hidden rounded-lg border border-line">
      {lista.map((e) => (
        <FilaEjecucion
          key={e.id}
          ejecucion={e}
          abierta={abierta === e.id}
          onAlternar={() => setAbierta((actual) => (actual === e.id ? null : e.id))}
          pedir={pedir}
          cargando={cargando}
          bloqueo={bloqueo}
        />
      ))}
    </div>
  );
  return (
    <div>
      {principales.length > 0 && filas(todas ? principales : principales.slice(0, EJECUCIONES_VISIBLES))}
      <div className="mt-1.5 flex flex-wrap gap-1.5">
        {principales.length > EJECUCIONES_VISIBLES && (
          <Button variant="ghost" size="sm" onClick={() => setTodas((t) => !t)}>
            {todas ? 'Mostrar solo las recientes' : `Mostrar todas (${principales.length})`}
          </Button>
        )}
        {horarias.length > 0 && (
          <Button variant="ghost" size="sm" aria-expanded={verHorarias} onClick={() => setVerHorarias((v) => !v)}>
            {verHorarias ? 'Ocultar las de cada hora' : `Mostrar las de cada hora (${horarias.length})`}
          </Button>
        )}
      </div>
      {verHorarias && horarias.length > 0 && <div className="mt-1.5">{filas(horarias)}</div>}
    </div>
  );
}

/**
 * Ajustes → Copias externas. Las hace el servidor (`skyway copias`) y el panel
 * solo lee su estado y le deja peticiones: copia, comprobación o kit. Las
 * restauraciones se ofrecen como órdenes para la terminal del servidor, porque
 * deben funcionar aunque el panel no lo haga.
 */
export default function CopiasExternas() {
  const toast = useToast();
  const queryClient = useQueryClient();
  const [confirmarEliminar, setConfirmarEliminar] = useState(false);
  const [cambiarDestino, setCambiarDestino] = useState(false);

  const copias = useQuery({
    queryKey: ['copiasExternas'],
    queryFn: () => api.get<SituacionCopias>('/system/copias-externas'),
    // Mientras el servidor trabaja, o aún no ha recogido la petición, se sigue su avance.
    refetchInterval: (q) => (q.state.data?.ocupada ? 10_000 : false),
  });

  const pedir = useMutation({
    mutationFn: (p: NuevaPeticion) => api.post<{ ok: boolean }>('/system/copias-externas/peticiones', p),
    onSuccess: (_res, p) => {
      toast(mensajeEnviada(p, !!copias.data?.kitDisponible), 'ok');
      queryClient.invalidateQueries({ queryKey: ['copiasExternas'] });
    },
    onError: (err: Error) => {
      toast(err.message, 'err');
      // Un 409 suele significar que el estado ha cambiado: se muestra el actual.
      queryClient.invalidateQueries({ queryKey: ['copiasExternas'] });
    },
  });

  const eliminarKit = useMutation({
    mutationFn: () => api.del<{ ok: boolean }>('/system/copias-externas/kit'),
    onSuccess: () => {
      setConfirmarEliminar(false);
      toast('Kit eliminado del servidor', 'ok');
      queryClient.invalidateQueries({ queryKey: ['copiasExternas'] });
    },
    onError: (err: Error) => toast(err.message, 'err'),
  });

  if (copias.isLoading) return <Skeleton className="h-32 w-full rounded-lg" />;
  if (copias.isError || !copias.data) {
    return (
      <ErrorState
        compact
        className="rounded-lg border border-dashed border-line"
        title="No se ha podido consultar el estado de las copias externas"
        error={copias.error}
        onRetry={() => copias.refetch()}
        retrying={copias.isFetching}
      />
    );
  }

  const datos = copias.data;
  const estado = datos.estado;
  if (!datos.instalada || !estado) return <SinInstalar datos={datos} />;

  const programacion = estado.programacion;
  const desactivada = programacion?.activa === false;
  const bloqueo = desactivada
    ? 'La copia diaria está desactivada: el servidor no atiende las peticiones del panel.'
    : datos.ocupada
      ? 'Hay una operación o una petición en curso. Espera a que termine.'
      : pedir.isPending
        ? 'Enviando la petición…'
        : null;
  const cargando = (p: NuevaPeticion) => pedir.isPending && claveDe(pedir.variables) === claveDe(p);
  const lanzar = (p: NuevaPeticion) => pedir.mutate(p);

  const ultima = estado.ultima;
  const proxima = programacion?.activa ? fmtFecha(programacion.proxima) : null;
  const proximaCopia = (() => {
    if (estado.sinCopias) return { valor: 'En pausa', detalle: 'Consulta el motivo en el aviso de esta página.' };
    if (desactivada) return { valor: 'Sin programar', detalle: 'Copia diaria desactivada' };
    if (!programacion?.activa) return { valor: 'Sin datos', detalle: 'El servidor no indica la programación.' };
    return {
      valor: proxima ?? 'Programada',
      detalle: programacion.hora ? `Cada día a las ${programacion.hora}` : 'Copia diaria activada',
    };
  })();
  const programada = proxima ? `el ${proxima}` : programacion?.activa && programacion.hora ? `a las ${programacion.hora}` : null;
  const finCorrecta = instante(estado.ultimaCorrecta?.fin);
  const destino = estado.destino;
  const destinoTexto = destino
    ? [
        destino.proveedor ? PROVEEDOR[destino.proveedor] : null,
        destino.endpoint?.replace(/^https?:\/\//, ''),
        [destino.bucket, destino.prefijo].filter(Boolean).join('/'),
      ]
        .filter(Boolean)
        .join(' · ')
    : '';
  const actualizado = instante(estado.actualizado);
  const datosUltima = ultima
    ? [
        motivoDe(ultima.motivo),
        ultima.duracionS !== null ? `duración ${fmtDuracion(ultima.duracionS)}` : null,
        ultima.bytesNuevos !== null ? `${fmtBytes(ultima.bytesNuevos)} nuevos` : null,
        ultima.elementos !== null ? plural(ultima.elementos, 'elemento', 'elementos') : null,
      ]
        .filter(Boolean)
        .join(' · ')
    : '';
  // En una copia correcta el detalle del host resume lo mismo que la línea de datos; en una fallida trae el motivo.
  const detalleUltima = ultima && ultima.resultado !== 'correcta' && ultima.resultado !== 'con-avisos' ? ultima.detalle : null;
  const comprobacion = estado.ultimaComprobacion;
  const prueba = estado.ultimaPruebaRestauracion;
  const ensayo = estado.ultimoEnsayo;
  const facturas = estado.facturasAnuales;

  return (
    <div className="flex flex-col gap-3.5">
      <ConfirmModal
        open={confirmarEliminar}
        onClose={() => setConfirmarEliminar(false)}
        onConfirm={() => eliminarKit.mutate()}
        loading={eliminarKit.isPending}
        title="Eliminar el kit"
        message="Se eliminará el kit del servidor. Las copias del almacenamiento S3 no cambian: puedes preparar otro kit cuando lo necesites."
        confirmLabel="Eliminar kit"
      />

      <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5">
        {programacion?.activa ? (
          <Chip size="sm" tone="ok" dot>
            Copia diaria{programacion.hora ? ` a las ${programacion.hora}` : ' activada'}
          </Chip>
        ) : desactivada ? (
          <Chip size="sm" tone="warn" dot>
            Copia diaria desactivada
          </Chip>
        ) : null}
        {destinoTexto && (
          <span className="min-w-0 break-all font-mono text-xs text-subtle" title="Destino de las copias">
            {destinoTexto}
          </span>
        )}
        {actualizado !== null && <span className="text-xs text-subtle">Estado actualizado {timeAgo(actualizado)}</span>}
      </div>

      {desactivada && (
        <Aviso tono="warn">
          La copia diaria está desactivada y el servidor no atiende las peticiones de este panel. Para activarla, ejecuta en el
          servidor:
          <Orden orden="sudo skyway copias activar" />
        </Aviso>
      )}

      {estado.sinCopias && (
        <Aviso tono="warn">
          {estado.sinCopias.motivo ?? 'Este servidor no hace copias ahora.'}
          {fmtFecha(estado.sinCopias.desde) ? ` Desde: ${fmtFecha(estado.sinCopias.desde)}.` : ''}
        </Aviso>
      )}

      <Actividad datos={datos} />

      <div className="grid grid-cols-2 gap-2.5 sm:grid-cols-4">
        <Dato
          etiqueta="Última copia"
          valor={ultima ? (fmtFecha(ultima.fin ?? ultima.inicio) ?? ultima.id ?? 'Sin fecha') : 'Ninguna'}
          detalle={ultima ? <ChipResultado resultado={ultima.resultado} /> : 'Todavía no se ha hecho ninguna.'}
        />
        <Dato
          etiqueta="Última correcta"
          valor={fmtFecha(estado.ultimaCorrecta?.fin) ?? 'Ninguna'}
          detalle={finCorrecta !== null ? timeAgo(finCorrecta) : 'Todavía no hay ninguna copia correcta.'}
        />
        <Dato etiqueta="Próxima copia" {...proximaCopia} />
        <Dato
          etiqueta="Última comprobación"
          valor={fmtFecha(comprobacion?.fecha) ?? 'Ninguna'}
          detalle={comprobacion?.resultado ? <ChipResultado resultado={comprobacion.resultado} /> : 'Todavía no se han comprobado.'}
        />
      </div>

      <LineaHoraria etiqueta="Copia de Skyway de cada hora" ultima={estado.ultimaHoraria} />
      <LineaHoraria etiqueta="Copia del correo de cada hora" ultima={estado.ultimaHorariaCorreo} />

      {prueba?.fecha && (
        <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-subtle">
          <span>
            Última restauración de prueba: {fmtFecha(prueba.fecha)}
            {prueba.ejecucion ? `, de la copia ${prueba.ejecucion}` : ''}
          </span>
          {prueba.resultado && <ChipResultado resultado={prueba.resultado} />}
          {prueba.resultado && prueba.resultado !== 'correcta' && prueba.detalle && (
            <span className="basis-full break-words text-sub">{prueba.detalle}</span>
          )}
        </div>
      )}

      {ensayo?.fecha && (
        <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-subtle">
          <span>Último ensayo de restauración: {fmtFecha(ensayo.fecha)}</span>
          {ensayo.resultado && <ChipResultado resultado={ensayo.resultado} />}
          {ensayo.detalle && <span className="basis-full break-words text-sub">{ensayo.detalle}</span>}
        </div>
      )}

      {facturas && (facturas.subidos.length > 0 || facturas.pendientes.length > 0 || facturas.fallidos.length > 0) && (
        <div className="flex flex-col gap-1 text-xs text-subtle">
          {facturas.subidos.length > 0 && (
            <span>Facturas con bloqueo de 6 años (COMPLIANCE): {facturas.subidos.join(', ')}</span>
          )}
          {facturas.pendientes.length > 0 && (
            <span className="text-sub">
              Facturas pendientes de subir: {facturas.pendientes.join(', ')}
              {facturas.detalle ? `. ${facturas.detalle}` : ''}
            </span>
          )}
          {facturas.fallidos.length > 0 && (
            <span className="text-sub">No se ha podido subir el paquete de facturas de {facturas.fallidos.join(', ')}.</span>
          )}
        </div>
      )}

      {ultima && (datosUltima || detalleUltima || (ultima.avisos?.length ?? 0) > 0) && (
        <div className="rounded-lg border border-line bg-bg px-3.5 py-3 text-xs leading-5">
          <p className="font-medium text-sub">Última copia{ultima.id ? ` (${ultima.id})` : ''}</p>
          {datosUltima && <p className="tnum text-subtle">{datosUltima}</p>}
          {detalleUltima && <p className="mt-1 break-words text-sub">{detalleUltima}</p>}
          {(ultima.avisos?.length ?? 0) > 0 && (
            <ul className="mt-1.5 space-y-1 text-warn">
              {ultima.avisos!.map((aviso, i) => (
                <li key={i} className="flex items-start gap-1.5">
                  <AlertTriangle size={12} className="mt-1 shrink-0" aria-hidden />
                  <span className="break-words">{aviso}</span>
                </li>
              ))}
            </ul>
          )}
        </div>
      )}

      {comprobacion?.resultado && comprobacion.resultado !== 'correcta' && comprobacion.detalle && (
        <Aviso tono={comprobacion.resultado === 'fallida' ? 'err' : 'warn'}>
          Última comprobación: {comprobacion.detalle}
        </Aviso>
      )}

      <div className="flex flex-wrap items-center gap-2">
        <Button
          size="sm"
          variant="secondary"
          onClick={() => lanzar({ accion: 'copia' })}
          loading={cargando({ accion: 'copia' })}
          disabled={bloqueo !== null}
          title={bloqueo ?? 'Pide al servidor una copia completa ahora'}
        >
          <CloudUpload size={13} /> Hacer copia ahora
        </Button>
        <Button
          size="sm"
          variant="secondary"
          onClick={() => lanzar({ accion: 'comprobar' })}
          loading={cargando({ accion: 'comprobar' })}
          disabled={bloqueo !== null}
          title={bloqueo ?? 'Comprueba que el repositorio de copias del almacenamiento S3 está completo y sin errores'}
        >
          <ShieldCheck size={13} /> Comprobar copias
        </Button>
        {datos.ocupada && !desactivada && <span className="text-xs text-subtle">{bloqueo}</span>}
      </div>

      <KitActual
        datos={datos}
        onEliminar={() => setConfirmarEliminar(true)}
        onDescartar={() => eliminarKit.mutate()}
        descartando={eliminarKit.isPending && !confirmarEliminar}
      />

      <div>
        <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
          <div className="min-w-0">
            <h3 className="text-sm font-semibold">Destino</h3>
            <p className="break-all font-mono text-xs text-subtle">{destinoTexto || 'Sin datos del destino'}</p>
          </div>
          {!cambiarDestino && datos.receptor && (
            <Button size="sm" variant="secondary" onClick={() => setCambiarDestino(true)} disabled={datos.ocupada} title={datos.ocupada ? (bloqueo ?? undefined) : undefined}>
              Cambiar destino
            </Button>
          )}
        </div>
        {!datos.receptor ? <SinReceptor /> : cambiarDestino && <FormDestino datos={datos} onCerrar={() => setCambiarDestino(false)} />}
      </div>

      {datos.receptor && (
        <div>
          <h3 className="mb-1 text-sm font-semibold">Ajustes</h3>
          <p className="mb-2.5 text-xs leading-5 text-subtle">
            Hora de la copia diaria, cuántas copias se conservan y el vigilante externo que avisa si dejan de hacerse.
          </p>
          <FormAjustes key={`${programacion?.hora ?? ''}-${estado.retencion?.diarias ?? ''}-${estado.retencion?.semanales ?? ''}-${estado.retencion?.mensuales ?? ''}`} datos={datos} />
        </div>
      )}

      <OtrosRepositorios repositorios={datos.repositorios ?? []} />

      <div>
        <h3 className="mb-1 text-sm font-semibold">Copias disponibles</h3>
        <p className="mb-2.5 text-xs leading-5 text-subtle">
          Despliega una copia para preparar un kit (un ZIP con las copias cifradas para guardarlo en tu equipo) o para ver las
          órdenes que la restauran en el servidor.
        </p>
        <ListaEjecuciones
          ejecuciones={datos.ejecuciones}
          pedir={lanzar}
          cargando={cargando}
          bloqueo={bloqueo}
          programada={programada}
        />
      </div>

      <details className="group animate-details">
        <summary className="flex cursor-pointer items-center gap-1.5 text-xs font-medium text-sub hover:text-txt">
          <ChevronDown size={12} className="shrink-0 transition-transform duration-200 ease-out group-open:rotate-180" />
          Restaurar en un servidor nuevo
        </summary>
        <div className="details-body mt-1.5 text-xs leading-5 text-subtle">
          <p>
            Si el servidor no se puede recuperar, prepara uno nuevo con el sistema operativo instalado y ejecuta como root el script{' '}
            <span className="font-mono">restaurar.sh</span> (está en el kit y en <span className="font-mono">scripts/copias/</span>{' '}
            de Skyway). Pide los datos de recuperación, permite elegir la copia y restaura todo:
          </p>
          <Orden orden="sudo bash restaurar.sh" />
          <p className="mt-2">Con un kit descargado, sin acceder al almacenamiento S3:</p>
          <Orden orden="sudo bash restaurar.sh --kit kit.zip" />
        </div>
      </details>
    </div>
  );
}
