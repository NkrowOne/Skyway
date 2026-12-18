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
