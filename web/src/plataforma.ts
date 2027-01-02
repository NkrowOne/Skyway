/** Tipos de las pantallas de correo saliente y de la red de servidores. */

export type TransporteCorreo = 'smtp' | 'mailway';

export interface CorreoMailwayVista {
  configured: boolean;
  connected: boolean;
  clientId: string | null;
  clientName: string | null;
  senderEmail: string | null;
  keyPrefix: string | null;
}

export interface CorreoAjustes {
  transport: TransporteCorreo;
  fallbackSmtp: boolean;
  smtpConfigured: boolean;
  ready: boolean;
  mailway: CorreoMailwayVista;
}

export interface ClienteMailway {
  id: string;
  name: string;
}

export interface BuzonMailway {
  id: string;
  email: string;
  status: string;
}

export interface PruebaCorreo {
  ok: boolean;
  to: string;
  transport?: string;
  error?: string;
}

/** Acción preparada que espera el sí de una persona (`server/src/aprobaciones.ts`). */
export interface Aprobacion {
  id: string;
  accion: string;
  titulo: string;
  nota: string;
  estado: 'pendiente' | 'ejecutando' | 'hecha' | 'fallida' | 'rechazada' | 'retirada' | 'caducada';
  creadaPor: string;
  creadaEn: number;
  caducaEn: number;
  decididaPor: string | null;
  decididaEn: number | null;
  error: string | null;
}

export interface FichaAprobacion {
  titulo: string;
  efecto: string;
  afecta: string;
  coste: string;
  deshacer: string;
  datos: { etiqueta: string; valor: string; enlace?: string }[];
  previa?: string;
}

export interface AprobacionCompleta extends Aprobacion {
  /** Solo mientras está pendiente. */
  ficha: FichaAprobacion | null;
  /** Null si ya no se puede aprobar; `motivo` dice por qué. */
  huella: string | null;
  motivo: string | null;
}

/** Correo suelto que se revisa en el panel antes de enviarlo. */
export interface CorreoPreparado {
  id: string;
  estado: 'borrador' | 'enviando' | 'enviado' | 'fallido' | 'descartado';
  para: string;
  huella: string;
  adjunto: { nombre: string; bytes: number; sha256: string } | null;
  creadoAt: number;
  enviadoAt: number | null;
  error: string | null;
  messageId: string | null;
  /** Falso cuando el texto y el adjunto ya se han eliminado. */
  disponible: boolean;
}

export interface CorreoPreparadoCompleto extends CorreoPreparado {
  de: string;
  asunto: string;
  html: string;
  texto: string;
}

export interface EnvioCorreo {
  id: string;
  ts: number;
  workspaceId: string | null;
  workspaceName: string | null;
  kind: string;
  to: string;
  subject: string;
  transport: string;
  status: 'sent' | 'failed';
  error: string | null;
  /** La respuesta del servidor de correo, tal cual. */
  errorOriginal: string | null;
}

export type TipoServidor = 'skyway' | 'mailway';
export type EstadoServidor = 'ok' | 'down' | 'unknown';

export interface Servidor {
  id: string;
  name: string;
  kind: TipoServidor;
  baseUrl: string;
  region: string | null;
  notes: string | null;
  isLocal: boolean;
  hasToken: boolean;
  status: EstadoServidor;
  lastCheckedAt: number | null;
  lastOkAt: number | null;
  lastError: string | null;
  version: string | null;
  stats: Record<string, unknown>;
  accounts: number;
  createdAt: number;
}
