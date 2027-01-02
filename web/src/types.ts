import type { AiPriceSource, AiProvider, AiProviderStatus } from './aitypes';

export type UserRole = 'admin' | 'owner' | 'member';

export interface Me {
  needsSetup: boolean;
  user: {
    id: string;
    email: string;
    role: UserRole;
    workspaceId?: string | null;
    workspaceName?: string | null;
  } | null;
  /** Vías de recuperación que ofrece el servidor. Sin el campo, ninguna por correo. */
  recuperacion?: { enlacePorCorreo: boolean };
}

/** Estado de los códigos de recuperación de la cuenta (nunca los códigos). */
export interface EstadoCodigosRecuperacion {
  total: number;
  remaining: number;
  createdAt: number | null;
}

export interface UserSummary {
  id: string;
  email: string;
  role: UserRole;
  created_at: number;
  workspaceId?: string | null;
  workspaceName?: string | null;
  projectIds: string[];
  passkeys: number;
  tokens: number;
}

export interface Passkey {
  id: string;
  name: string;
  rp_id: string;
  device_type: string | null;
  backed_up: boolean;
  created_at: number;
  last_used_at: number | null;
}

export interface ApiToken {
  id: string;
  name: string;
  prefix: string;
  created_at: number;
  last_used_at: number | null;
  expires_at: number | null;
}

/** Conector de GitHub de un proyecto: el token queda en el servidor, aquí solo metadatos. */
export interface GithubConnector {
  id: string;
  project_id: string;
  name: string;
  gh_login: string;
  token_type: string;
  created_by: string;
  created_at: number;
  last_used_at: number | null;
  project_name?: string; // solo en la vista global del admin
  project_client?: string | null;
}

/**
 * Instalación de la GitHub App sobre una cuenta u organización. No caduca y no
 * guarda credenciales: el token de clonado lo emite Skyway al desplegar.
 * `projectId` null = conexión global del administrador.
 */
export interface GithubInstallation {
  id: string;
  installationId: number;
  accountLogin: string;
  accountType: string;
  /** 'all' (toda la cuenta) o 'selected' (solo los repos elegidos en GitHub). */
  repoSelection: string;
  projectId: string | null;
  projectName: string | null;
  createdBy: string;
  createdAt: number;
  lastUsedAt: number | null;
  suspended: boolean;
  manageUrl: string | null;
}

export interface GithubAppStatus {
  configured: boolean;
  canConfigure: boolean;
  app: { slug: string; name: string; htmlUrl: string } | null;
  /** URL del webhook que corresponde al panel (con su dominio). */
  webhookUrl: string;
  /** La que tiene la App en GitHub (solo para el administrador; null si no se pudo leer). */
  webhookUrlActual?: string | null;
  webhookUrlError?: string | null;
  /** false si el panel no tiene dominio público: GitHub no podría entregar los push. */
  panelReachable?: boolean;
}

/** Una propuesta de variable a partir de lo detectado en el repo (.env.example, package.json, schema.prisma…). */
export interface EnvSuggestion {
  /** Clave a crear en este servicio. */
  key: string;
  /** Referencia lista para usar (`${{Postgres.DATABASE_URL}}`), o null si primero hay que crear la base de datos. */
  value: string | null;
  /** Motor implicado (postgres, redis, mysql, mongo, minio) o null si es la URL pública del propio servicio. */
  template: string | null;
  /** Etiqueta del motor para la UI (PostgreSQL, Redis…) o null. */
  label: string | null;
  /** Servicio del proyecto al que apunta `value`, si existe. */
  service: string | null;
  /** Variable del servicio destino que se referencia (DATABASE_URL…). Con `value` null, la que tendrá la base recién creada. */
  refVar: string | null;
  /** Por qué se sugiere: «.env.example: REDIS_URL», «package.json: pg», «schema.prisma: provider postgresql»… */
  reason: string;
}

/** Lo que la detección de dependencias propone para un servicio (GET /services/:id/env y /projects/:id/github/needs). */
export interface EnvAdvice {
  /** Motores detectados con su pista; null si nada o si no es un servicio de repositorio. */
  needs: { engines: { template: string; label: string; evidence: string }[]; sources: string[] } | null;
  suggestions: EnvSuggestion[];
  /** Variables que el repositorio espera, sin propuesta automática y sin definir. */
  missing: string[];
  /** La web envía correo: modo propuesto y variables de correo que espera (las rellena «Correo → Conectar»). */
  mail?: { mode: 'smtp' | 'api'; vars: { name: string; role: string }[]; evidence: string[] } | null;
  /** skyway.json del repositorio y, si no es válido, el motivo. */
  manifest?: { file: string; error: string | null } | null;
}

// ---------- plan de integraciones (skyway.json o detección) ----------

export type PlanStatus = 'apply' | 'done' | 'manual' | 'blocked';

export interface PlanVar {
  name: string;
  /** postgres.DATABASE_URL, mail.password, self.public_url, generate, value o empty. */
  from: string;
  resource: string | null;
  /** Requiere que una persona lo apruebe (ver `PlanResource.canApprove`): en un despliegue no se aplica solo. */
  privileged: boolean;
  status: PlanStatus;
  /** Lo que se escribirá (una referencia, «32 bytes aleatorios»…). Nunca un secreto. */
  detail: string | null;
  reason: string | null;
}

export interface PlanResource {
  key: string;
  label: string;
  action: 'create' | 'reuse' | null;
  target: string | null;
  mode: 'smtp' | 'api' | null;
  status: PlanStatus;
  reason: string | null;
  evidence: string | null;
  /** Solo en `volumes`: carpetas que faltan por conservar. */
  folders?: string[];
  /** Quien mira puede aprobarlo: las bases y las carpetas, cualquiera con acceso al proyecto; el correo, quien lo gestiona. */
  canApprove: boolean;
  /** Lo que hay que confirmar expresamente para aprobarlo (reutilizar un buzón que ya existe), o null. */
  confirmation: string | null;
}

export interface IntegrationPlan {
  source: 'manifest' | 'detection' | null;
  manifestFile: string | null;
  manifestError: string | null;
  resources: PlanResource[];
  vars: PlanVar[];
  pendingApproval: string[];
  canApprove: boolean;
  /** Huella de lo privilegiado: aprobar la envía, y si el plan ha cambiado el servidor responde 409. */
  fingerprint: string;
}

export interface PlanApplyResult {
  applied: string[];
  pending: string[];
  kept: string[];
  blocked: { name: string; reason: string }[];
  created: string[];
  errors: string[];
}

export interface GithubRepo {
  fullName: string;
  private: boolean;
  defaultBranch: string;
  pushedAt: string | null;
  description: string | null;
}

export type ContainerState =
  | 'running'
  | 'restarting'
  | 'exited'
  | 'paused'
  | 'created'
  | 'removing'
  | 'dead'
  | 'not_created'
  | 'unknown';

export interface Runtime {
  state: ContainerState;
  startedAt: string | null;
  exitCode: number | null;
  restartCount: number;
  image: string | null;
}

export interface ProjectServiceSummary {
  id: string;
  name: string;
  type: 'git' | 'database' | 'image';
  /** Solo su origen (`?resumen=1`): la configuración completa se lee en el servicio. */
  config: { repoUrl?: string; image?: string; template?: string; icon?: string; staticSite?: boolean };
}

export interface Project {
  id: string;
  name: string;
  slug: string;
  client: string | null;
  workspace_id?: string | null;
  created_at: number;
  serviceCount?: number;
  services?: ProjectServiceSummary[];
  lastDeployAt?: number | null;
  openAlerts?: number;
  /** Despliegues en marcha en el proyecto: la tarjeta anuncia la versión que sale. */
  activeDeploys?: number;
}

// ---------- cuentas de cliente: workspaces, planes, facturación ----------

export type WorkspaceStatus = 'active' | 'suspended';
export type BillingInterval = 'monthly' | 'yearly';

export interface EffectiveQuota {
  cpuCores: number;
  memoryMb: number;
  diskMb: number;
  maxProjects: number;
  maxServices: number;
  maxMembers: number;
}

export interface WorkspaceAllocation {
  cpuCores: number;
  memoryMb: number;
  diskMb: number;
  projects: number;
  services: number;
  members: number;
  unlimited: { cpu: number; memory: number; disk: number };
}

export type ConsumptionMode = 'cerrado' | 'ampliable' | 'sin_tope';

/** Modo de consumo de la cuenta y su tope real (la suma de límites de sus servicios). */
export interface WorkspaceConsumption {
  mode: ConsumptionMode;
  /** La cuenta sigue el modo de su plan. */
  inherited: boolean;
  cpuCeiling: number;
  memoryCeilingMb: number;
  /** Techos propios de la cuenta; null = los del plan. */
  cpuCeilingOwn: number | null;
  memoryCeilingMbOwn: number | null;
  /** Dimensiones cuyo exceso se puede cobrar. */
  overage: { cpu: boolean; memory: boolean };
  /** Tope de la suma de límites; null en «sin tope». */
  cap: { cpuCores: number; memoryMb: number } | null;
}

/** Una fila del reparto de límites al poner tope a una cuenta. */
export interface RepartoLinea {
  serviceId: string;
  name: string;
  replicas: number;
  cpus: number;
  memoryMb: number;
  cpuAsignada: boolean;
  memoriaAsignada: boolean;
  usoMemoriaMb: number | null;
  riesgoRam: boolean;
  aviso: string | null;
}

export interface Reparto {
  cap: { cpuCores: number; memoryMb: number };
  lineas: RepartoLinea[];
  total: { cpuCores: number; memoryMb: number };
  bloqueos: { code: string; dimension: 'cpu' | 'memory'; message: string }[];
  riesgos: string[];
  cambios: boolean;
}

/** Respuesta de la vista previa del reparto (`POST /workspaces/:id/consumption/preview`). */
export interface ConsumoPrevia {
  consumption: WorkspaceConsumption;
  reparto: Reparto | null;
  error: string | null;
  requiereForzar: boolean;
}

export interface WorkspaceModules {
  granted: string[];
  disabled: string[];
  effective: string[];
}

export interface WorkspacePlanRef {
  id: string;
  name: string;
  price_cents: number;
  currency: string;
  interval: BillingInterval;
}

/** Recomendación de otros servicios: si el cliente está informado, se ha opuesto o no consta. */
export interface EstadoOfertas {
  state: 'informado' | 'sin_ofertas' | 'sin_informar';
  at: number | null;
}

export interface Workspace {
  id: string;
  name: string;
  slug: string;
  status: WorkspaceStatus;
  plan_id: string | null;
  billing_email: string | null;
  billing_tax_id: string | null;
  billing_address: string | null;
  /** País del cliente (ISO 3166-1 alfa-2). «ES» por defecto. */
  billing_country?: string;
  /** Persona de contacto y teléfono de la cuenta (alta de cliente y presupuestos). */
  contact_name?: string | null;
  contact_phone?: string | null;
  /** Si se le pueden recomendar otros servicios (solo para la administración). */
  offers?: EstadoOfertas;
  billing_day: number;
  /** Descuento comercial (%) de la cuenta; null = hereda el del plan. */
  discount_pct: number | null;
  /** Contratación del plan vigente: ancla del aniversario de las cuotas anuales. */
  plan_since?: number | null;
  /** Facturado hasta aquí: desde este instante arranca el próximo ciclo. */
  last_billed_period_end?: number | null;
  /** Notas internas del operador: solo llegan a los administradores. */
  notes?: string | null;
  /** Corte del proxy de IA por impago (0/1). */
  ai_suspended: number;
  /** Cuenta exenta del corte automático por impago. */
  dunning_exempt?: number;
  billing_exempt?: number;
  /** El aviso de impago ha vuelto sin entregar y el paso siguiente espera (solo para la administración). */
  overdue_notice_issue?: 'devuelto' | 'buzon_cerrado' | null;
  /** Fin del contrato: ya terminado o con fecha. */
  contract_end?: { at: number; ended: boolean; downloadUntil: number } | null;
  /** Etapa de morosidad: 0 al día · 1 vencida · 2 suspendida · 3 cancelada. */
  dunning_stage: number;
  created_at: number;
  plan: WorkspacePlanRef | null;
  quota: EffectiveQuota;
  consumption: WorkspaceConsumption;
  allocation: WorkspaceAllocation;
  modules: WorkspaceModules;
  over: { cpu: boolean; memory: boolean; disk: boolean; projects: boolean; services: boolean; members: boolean };
  inheriting: {
    cpuCores: boolean;
    memoryMb: boolean;
    diskMb: boolean;
    maxProjects: boolean;
    maxServices: boolean;
    maxMembers: boolean;
    modules: boolean;
  };
  /** Servidor asignado (`null`: el local). El detalle de la cuenta aún no lo envía. */
  server_id?: string | null;
}

export interface WorkspaceProject {
  id: string;
  name: string;
  slug: string;
  serviceCount: number;
  created_at: number;
}

export interface WorkspaceMember {
  id: string;
  email: string;
  role: UserRole;
  created_at: number;
  projectIds: string[];
}

export interface WorkspaceUsage {
  days: number;
  cpuCoreHours: number;
  ramGbHours: number;
  cpuMaxCores: number;
  ramMaxGb: number;
  diskMaxGb: number;
}

export interface Plan {
  id: string;
  name: string;
  slug: string;
  price_cents: number;
  currency: string;
  interval: BillingInterval;
  cpu_cores: number;
  memory_mb: number;
  disk_mb: number;
  max_projects: number;
  max_services: number;
  max_members: number;
  modules: string[];
  is_default: boolean;
  archived: boolean;
  /** Descuento comercial (%) aplicado a las facturas de las cuentas de este plan. */
  discount_pct: number;
  /** Modo de consumo de sus cuentas, techos en `ampliable` y productos que cobran el exceso. */
  consumption_mode: 'cerrado' | 'ampliable';
  cpu_ceiling: number | null;
  memory_ceiling_mb: number | null;
  overage_products: string[];
  created_at: number;
  inUse: number;
}

export type ModuleGroup = 'Cómputo' | 'Datos' | 'Red' | 'Operación';

export interface ModuleDef {
  key: string;
  label: string;
  description: string;
  group: ModuleGroup;
}

export type InvoiceStatus = 'draft' | 'issued' | 'paid' | 'void';
export type PaymentMethod = 'bank_transfer' | 'stripe' | 'card' | 'cash' | 'other';
export type InvoiceType = 'normal' | 'simplificada' | 'rectificativa';
export type VatRegime =
  | 'general'
  | 'exento_intracom_art25'
  | 'exento_export_art21'
  | 'inversion_sujeto_pasivo'
  | 'recargo_equivalencia'
  | 'exento_otros'
  | 'no_sujeto';

export interface InvoiceLine {
  label: string;
  kind: 'plan' | 'usage' | 'custom' | 'product' | 'subscription' | 'discount';
  qty: number;
  unitCents: number;
  amountCents: number;
  taxRate?: number;
  /** Tipo de retención de IRPF (%) de la línea. */
  irpfRate?: number;
  /**
   * Cargo puntual del que nace la línea. Viaja de vuelta al editar: es lo que
   * permite al servidor devolver a «pendiente» el cargo cuya línea se elimina.
   */
  chargeId?: string;
  /** Anualidad que cobra la línea (suscripción y vencimiento): constancia de que ya está facturada. */
  annualFee?: { subscriptionId: string; dueAt: number; domain?: boolean };
  /** Premio de una invitación que gasta la línea: constancia de lo utilizado. */
  recomendacionId?: string;
  /** Descuento de bienvenida de una invitación. */
  invitacionId?: string;
}

export interface TaxBreakdownEntry {
  rate: number;
  base_cents: number;
  quota_cents: number;
  re_rate?: number;
  re_cents?: number;
}

export interface IssuerSnapshot {
  /** Nombre comercial al emitir; las facturas anteriores al campo no lo llevan. */
  tradeName?: string;
  companyName: string;
  taxId: string;
  address: string;
  email: string;
  phone: string;
}

export interface Invoice {
  id: string;
  workspace_id: string;
  series_id: string | null;
  number: string | null;
  invoice_type: InvoiceType;
  rectifies_invoice_id: string | null;
  /** Borrador que calcula el ciclo: al eliminarlo se puede dejar su periodo sin facturar. */
  cycle_draft?: boolean;
  rectify_reason: string | null;
  /** Causa para el libro registro: devolución o descuento, impagada o error en los datos. */
  rectify_cause: 'R1' | 'R3' | 'R4' | null;
  period_start: number;
  period_end: number;
  operation_date: number | null;
  status: InvoiceStatus;
  currency: string;
  subtotal_cents: number;
  tax_cents: number;
  tax_rate: number;
  tax_breakdown: TaxBreakdownEntry[];
  vat_regime: VatRegime;
  legal_mentions: string | null;
  irpf_rate: number;
  irpf_cents: number;
  total_cents: number;
  /** Lo que queda por cobrar tras sus rectificativas. */
  pending_cents?: number;
  /** Solo en la lista de una cuenta: vencimiento que cuenta y si ya pasó. */
  effective_due_at?: number | null;
  overdue?: boolean;
  lines: InvoiceLine[];
  plan_name: string | null;
  issuer_snapshot: IssuerSnapshot | null;
  client_name: string | null;
  client_tax_id: string | null;
  client_address: string | null;
  client_country?: string | null;
  payment_method: PaymentMethod | null;
  stripe_url: string | null;
  issued_at: number | null;
  paid_at: number | null;
  locked: number;
  notes: string | null;
  created_at: number;
}

/** Perfil fiscal de la empresa emisora (nosotros). */
export interface BillingProfile {
  /** Nombre comercial que encabeza facturas y presupuestos; vacío = la razón social. */
  tradeName?: string;
  companyName: string;
  taxId: string;
  address: string;
  email: string;
  phone: string;
  currency: string;
  vatRate: number;
  invoicePrefix: string;
  paymentTermsDays: number;
  defaultIrpfRate: number;
  sifMode: 'verifactu' | 'no_verifactu';
  iban: string;
  bic: string;
  bankName: string;
  /** Titular de la cuenta bancaria; vacío = la razón social. */
  accountHolder?: string;
  footer: string;
}

/** Periodo que se decidió no facturar al eliminar su borrador. */
export interface PeriodoSinFacturar {
  start: number;
  end: number;
  reason: string;
  reason_text: string;
  base_cents: number;
  currency: string;
  created_by: string;
  created_at: number;
}

export interface InvoicesResponse {
  invoices: Invoice[];
  skipped?: PeriodoSinFacturar[];
  issuer: BillingProfile;
  client: { name: string; billing_email: string | null; billing_tax_id: string | null; billing_address: string | null; billing_country?: string };
  stripeEnabled: boolean;
}

// ---------- series de uso e insights ----------

export interface UsagePoint {
  t: number;
  cpuCoreHours: number;
  ramGbHours: number;
  diskGb: number;
  netBytes: number;
}

export interface UsageByProject {
  projectId: string;
  name: string;
  cpuCoreHours: number;
  ramGbHours: number;
}

export interface UsageSeries {
  days: number;
  bucketHours: number;
  series: UsagePoint[];
  byProject: UsageByProject[];
}

// ---------- contabilidad de empresa ----------

export interface AccountingTotals {
  invoiced: number;
  paid: number;
  pending: number;
  draft: number;
  void: number;
  count: number;
}

export interface RevenuePoint {
  t: number;
  invoiced: number;
  paid: number;
}

export interface AccountingSummary {
  /** Moneda de la empresa emisora: la de `totals` y la de la serie mensual. */
  currency: string;
  totals: AccountingTotals;
  /** Totales desglosados POR MONEDA (no se suman entre sí). */
  byCurrency?: (AccountingTotals & { currency: string })[];
  series: RevenuePoint[];
  byClient: { workspaceId: string; name: string; currency: string; invoiced: number; paid: number }[];
}

export interface AccountingInvoice {
  id: string;
  number: string | null;
  invoice_type: InvoiceType;
  workspace_id: string;
  workspace_name: string | null;
  client_tax_id: string | null;
  status: InvoiceStatus;
  currency: string;
  subtotal_cents: number;
  tax_cents: number;
  irpf_cents: number;
  total_cents: number;
  payment_method: PaymentMethod | null;
  period_start: number;
  period_end: number;
  issued_at: number | null;
  paid_at: number | null;
}

export interface BillingProfileResponse {
  profile: BillingProfile;
  stripe: { hasSecretKey: boolean; secretKeyMode?: 'test' | 'live' | 'unknown' | null; hasWebhookSecret: boolean; publishableKey: string; testAccounts?: string[]; bankTransfer?: boolean };
  /** Servidor de correo saliente. La contraseña nunca viaja: solo si la hay. */
  smtp: { configured: boolean; host: string; port: number; secure: boolean; user: string; from: string; fromName: string; hasPassword: boolean };
  invoiceSeq: number;
}

export interface BillingAutomation {
  autoGenerate: boolean;
  autoIssue: boolean;
  dunningGraceDays: number;
  dunningCancelDays: number;
  /** Enviar la factura en PDF al cliente al emitirla. Requiere SMTP configurado. */
  emailOnIssue: boolean;
  /** Avisar al cliente por correo en cada etapa de impago. Requiere correo saliente. */
  emailOnOverdue: boolean;
  /** Recordar al cliente por correo, 30 y 7 días antes, cada renovación anual. Requiere correo saliente. */
  emailOnRenewal: boolean;
  /** Confirmar al cliente cada pago recibido, con su factura. */
  emailOnPaid: boolean;
  emailOnMailboxFull: boolean;
  /** Ofrecer guardar la tarjeta y cobrar con ella las renovaciones anuales. Requiere correo saliente y Stripe. */
  cardRenewal: boolean;
  /** Cobrar cada factura mensual en la tarjeta guardada, 5 días después de enviarla. Requiere `cardRenewal`. */
  monthlyAutopay: boolean;
  /** Ofrecer también la domiciliación bancaria. Requiere `monthlyAutopay` y activarla antes en Stripe. */
  directDebit: boolean;
}

// ---------- catálogo multimodular ----------

export type ProductCategory = 'web' | 'correo' | 'ia' | 'app' | 'hosting' | 'bbdd' | 'dominio' | 'soporte' | 'custom';
export type BillingModel = 'flat_one_off' | 'subscription' | 'metered' | 'tiered';
export type UsageMeter = 'cpu_core_hour' | 'mem_gb_hour' | 'cpu_core_hour_overage' | 'mem_gb_hour_overage' | 'ai_tokens_in' | 'ai_tokens_cache_in' | 'ai_tokens_out' | 'ai_requests' | 'ai_bytes' | 'unit';

export interface PriceTier {
  up_to: number | null;
  unit_cents: number;
  flat_cents: number;
}

export interface Product {
  id: string;
  name: string;
  slug: string;
  category: ProductCategory;
  billing_model: BillingModel;
  price_cents: number;
  currency: string;
  interval: 'monthly' | 'yearly' | 'one_off' | 'metered';
  unit: string;
  unit_size: number;
  meter: UsageMeter | null;
  tier_mode: 'graduated' | 'volume' | null;
  tax_rate: number;
  irpf_rate: number;
  tax_exempt: number;
  modules: string[];
  description: string | null;
  active: number;
  archived: number;
  in_use: boolean;
  tiers: PriceTier[];
  created_at: number;
  /** Qué activa al contratarse (`provision.ts` del servidor). */
  provision?: import('./lanzamiento').Provision;
  /** 1 si se ofrece en el Área de clientes para ampliar servicios. */
  portal_offer?: number;
  /** Meses desde la contratación hasta la primera cuota (0 = desde el primer ciclo). */
  first_charge_months?: number;
  /** Servicio al que pertenece: une su pago único y sus cuotas. Null = el producto es el servicio. */
  service_group?: string | null;
  /** Buzones que puede crear el cliente por cada unidad, mientras paga su cuota. */
  mailboxes?: number;
  /** Producto con el que se contrata un buzón más. */
  extra_mailbox_product_id?: string | null;
  /** Minutos de cambios: incluidos al mes en una cuota; los que cubre un pago único (60 = la hora de cambios). */
  change_minutes?: number;
}

export interface Subscription {
  id: string;
  workspace_id: string;
  product_id: string;
  product_name: string;
  category: ProductCategory;
  service_group?: string | null;
  billing_model: BillingModel;
  meter: UsageMeter | null;
  unit: string;
  service_id: string | null;
  qty: number;
  unit_cents: number;
  frozen: boolean;
  currency: string;
  interval: 'monthly' | 'yearly';
  status: 'active' | 'paused' | 'cancelled';
  anchor_day: number;
  started_at: number;
  cancelled_at: number | null;
}

export interface PendingCharge {
  id: string;
  label: string;
  kind: 'product' | 'custom';
  qty: number;
  unit_cents: number;
  tax_rate: number;
  irpf_rate: number;
  status: 'pending' | 'invoiced' | 'cancelled';
  created_at: number;
}

export interface SubscriptionsResponse {
  subscriptions: Subscription[];
  charges: PendingCharge[];
}

// ---------- gateway de IA ----------

export interface WorkspaceApiKey {
  id: string;
  name: string;
  prefix: string;
  provider: string;
  /** Proyecto al que pertenece la clave (IA del proyecto); null si es de la cuenta. */
  project_id?: string | null;
  status: 'active' | 'suspended' | 'revoked';
  allowed_models: string[];
  budget_cents_month: number | null;
  spend_cents_cycle: number;
  rate_limit_rpm: number | null;
  last_used_at: number | null;
  expires_at: number | null;
  created_at: number;
}

export interface WorkspaceKeysResponse {
  keys: WorkspaceApiKey[];
  geminiConfigured: boolean;
  anthropicConfigured: boolean;
  openaiConfigured: boolean;
}

export interface AiGatewayConfig {
  /** Proveedores del gateway y si tienen clave del operador (la clave nunca se devuelve). */
  providers: AiProviderStatus[];
  hasGeminiKey: boolean;
  hasAnthropicKey: boolean;
  hasOpenaiKey: boolean;
  baseUrl: string;
  allowedModels: string[];
  /** Botón «Explicar con IA» en los despliegues fallidos. */
  explainEnabled: boolean;
  explainModel: string;
}

/** Coste del operador por modelo (céntimos por millón de tokens) y PVP de referencia. */
export interface AiModelCost {
  model: string;
  provider: AiProvider;
  currency: string;
  /** Margen objetivo sobre venta (%); guía el PVP sugerido. */
  margin_pct: number;
  cost_cents_mtok_in: number;
  cost_cents_mtok_cache: number;
  cost_cents_mtok_out: number;
  /** PVP sugerido (céntimos/Mtok) = coste/(1−margen/100); null si margen 0. */
  pvp_cents_mtok_in: number | null;
  pvp_cents_mtok_cache: number | null;
  pvp_cents_mtok_out: number | null;
  /** `auto` = lo mantiene al día la tarifa del proveedor; `manual` = fijado por el operador. */
  source: 'auto' | 'manual';
  synced_at: number | null;
  updated_at: number;
}

/** Resultado del último pase de autoactualización de la tarifa. */
export interface AiPriceSync {
  ok: boolean;
  at: number;
  /** De dónde salió la tarifa de Gemini (se conserva por compatibilidad; ver `sources`). */
  source: AiPriceSource;
  /** Fuente de cada proveedor en el último pase. */
  sources?: Partial<Record<AiProvider, AiPriceSource>>;
  currency: string;
  fxRate: number | null;
  added: string[];
  updated: string[];
  unchanged: string[];
  manual: string[];
  missing: string[];
  discovered: string[];
  error: string | null;
}

/** Ajustes de la autoactualización + resultado del último pase. */
export interface AiPriceSyncState {
  auto: boolean;
  url: string | null;
  currency: string;
  fxRate: number | null;
  fxAt: number | null;
  defaultMarginPct: number;
  autoAllow: boolean;
  lastAt: number | null;
  last: AiPriceSync | null;
  catalogDate: string;
  /** Fecha del catálogo interno de cada proveedor (AAAA-MM-DD). */
  catalogDates?: Partial<Record<AiProvider, string>>;
}

/** Tarifa de lista de un modelo (USD por millón de tokens). */
export interface AiListUsd {
  in: number;
  cache: number;
  out: number;
  /** Escritura de caché corta y larga, en los proveedores que la cobran aparte. */
  cacheWrite5m?: number;
  cacheWrite1h?: number;
  /** Tarifa cuando la entrada de la petición supera `threshold` tokens. */
  long?: { threshold: number; in: number; cache: number; out: number };
}

/** Modelo con tarifa conocida que todavía no está permitido. */
export interface AiModelAvailable {
  provider: AiProvider;
  model: string;
  usd: AiListUsd;
  source: AiPriceSource;
  /** Fecha de la tarifa (AAAA-MM-DD). */
  date: string;
  /** Si la clave del proveedor lo lista; null si no se ha podido comprobar. */
  listed: boolean | null;
}

export interface AiModelPrices {
  models: AiModelCost[];
  sell_cents_mtok: { in: number | null; cache: number | null; out: number | null };
  sync: AiPriceSyncState;
  /** Tarifa de lista conocida de cada modelo (USD por millón de tokens). */
  list_usd: Record<string, AiListUsd>;
  available: AiModelAvailable[];
  providers: AiProviderStatus[];
}

export interface WorkspaceAlert {
  id: string;
  ts: number;
  severity: 'info' | 'warning' | 'serious' | 'critical';
  type: string;
  title: string;
  message: string;
  explanation: string | null;
}

/** Opciones de una web estática (`staticSite`). La API nunca devuelve la contraseña ni su hash. */
export interface StaticSiteOptions {
  /** Aplicación de una sola página: una ruta que no existe sirve la página de inicio. */
  spa?: boolean;
  /** `/contacto` sirve `contacto.html`. Ausente = activado. */
  cleanUrls?: boolean;
  /** Direcciones de la web anterior que llevan a su página en esta (301). */
  redirecciones?: { desde: string; hacia: string }[];
  /** Protección por contraseña: solo se informa del usuario. */
  auth?: { user: string } | null;
}

/** Archivo de una web estática subida a Skyway. */
export interface SiteFile {
  /** Ruta relativa a la raíz de la web, con `/`. */
  path: string;
  size: number;
  mtime: number;
}

/** Estado del contenido de una web estática (`GET /services/:id/site`). */
export interface SiteState {
  files: SiteFile[];
  /** Carpetas, también las vacías. */
  dirs: string[];
  bytes: number;
  /** Página que se sirve en la raíz, o null si no hay ninguna. */
  index: string | null;
  /** El contenido o las opciones no son los que están publicados. */
  pending: boolean;
  /** Tiene alguna publicación correcta. */
  published: boolean;
  /** Hay cambios hechos con credenciales que se publican solos en unos segundos. */
  scheduled: boolean;
  limits: { siteBytes: number; fileBytes: number; zipBytes: number; files: number };
  /** Credenciales propias de la web, si las tiene (la contraseña no se puede consultar). */
  access: { username: string; createdAt: number; lastUsedAt: number | null } | null;
  /** Dónde conecta FileZilla, la clave temporal del equipo y el último cambio del cliente. */
  sftp: { servidor: string; puerto: number; huella: string | null };
  /** Archivos que no se pueden cambiar (textos legales). */
  protected: string[];
  /** Aviso de riesgo que acepta un cliente antes de crear su contraseña. */
  notice: { accepted: boolean; text: string; box: string } | null;
  /** Por qué ahora un cliente no puede cambiar nada. */
  blocked: string | null;
  teamAccess: { username: string; expiresAt: number; lastUsedAt: number | null } | null;
  clientChangedAt: number | null;
  endpoints: { dav: string; deploy: string };
}

export interface GitConfig {
  repoUrl: string;
  branch: string;
  connectorId?: string | null;
  rootDir?: string;
  dockerfilePath?: string;
  /** Constructor elegido a mano; ausente = lo decide Skyway. `static` publica la carpeta como web estática. */
  builder?: 'auto' | 'dockerfile' | 'nixpacks' | 'static';
  /**
   * Opciones de una web estática: en un servicio de imagen, su presencia lo
   * marca como web subida a Skyway; en uno de repositorio, valen con el
   * constructor `static`.
   */
  staticSite?: StaticSiteOptions;
  startCmd?: string;
  port: number;
  buildArgs?: Record<string, string>;
  domains: string[];
  /** Dominios cuya pareja con o sin www se ha descartado expresamente (`dominiosSinPareja` del servidor). */
  dominiosSinPareja?: string[];
  hostPort?: number | null;
  /** Puertos públicos adicionales, TCP o UDP. */
  extraPorts?: PuertoExtra[];
  cpus?: number | null;
  memoryMb?: number | null;
  /** Límites que puso Skyway al aplicar el tope de la cuenta. */
  limitesAuto?: { cpu?: boolean; memory?: boolean };
  diskMb?: number | null;
  webhookSecret: string;
  healthcheckPath?: string | null;
  replicas?: number;
  /**
   * Cómo se sustituye la versión en marcha: 'recreate' («Una sola copia») o
   * 'overlap' («Sin corte»). Ausente = lo decide Skyway (ver `ServiceDeployInfo`).
   */
  deployStrategy?: 'overlap' | 'recreate';
  /** Segundos entre SIGTERM y SIGKILL al parar (0–600); ausente = RAILWAY_DEPLOYMENT_DRAINING_SECONDS o 30. */
  stopGraceSeconds?: number;
  /** Orden que se ejecuta dentro del contenedor antes del SIGTERM (hasta 1000 caracteres). */
  stopCommand?: string;
  autoDeploy?: boolean;
  /** Contar las visitas de la web; 'auto' (los servicios nuevos) = cuando la cuenta tiene contrato; ausente = no. */
  visitas?: boolean | 'auto';
  /** Medir solo las rutas que empiezan así («/» es la portada); ausente = toda la web. */
  visitasSolo?: string[];
  /** Analítica completa, con aviso de cookies: solo webs propias y solo la cambia un administrador. */
  analitica?: 'propia' | null;
  /** Guardar la prueba del permiso de cookies: solo la cambia un administrador. */
  pruebaCookies?: boolean;
  /** La web muestra las reseñas de Google de su negocio; solo lo cambia un administrador. */
  resenasGoogle?: boolean;
  /** Importar el .env del repositorio al desplegar; ausente = activado. */
  autoImportEnv?: boolean;
  /** Última importación del .env del repositorio (sin valores). */
  envImport?: EnvImportReport;
  /** Variables que pide el skyway.json y esperan aprobación (bases: cualquiera con acceso; correo: quien gestiona el proyecto). */
  integrationsPending?: string[];
  /** Rutas que la imagen del último despliegue declara con VOLUME. */
  imageVolumes?: string[];
}

// ---------- importación del .env del repositorio ----------

export type EnvSkipReason = 'invalid_key' | 'reserved' | 'placeholder' | 'localhost' | 'exists' | 'handled';

export interface EnvImportSkipped {
  key: string;
  file: string;
  reason: EnvSkipReason;
}

export interface EnvImportPlan {
  /** Ficheros encontrados, en orden de precedencia creciente (p. ej. ['.env.example', '.env']). */
  files: string[];
  /** Variables con valor útil que se van a crear (o se han creado). `value` solo en la vista previa. */
  imported: { key: string; file: string; value?: string }[];
  /** Clave válida pero sin valor útil (vacía o placeholder): hay que rellenarla a mano. */
  pending: { key: string; file: string }[];
  skipped: EnvImportSkipped[];
}

export interface EnvImportReport extends EnvImportPlan {
  at: number;
  applied: boolean;
  /** Claves ya tratadas en cualquier pasada: nunca se vuelven a proponer. */
  handled: string[];
  source: 'deploy' | 'manual';
}

export interface EnvImportResponse {
  report: EnvImportReport;
  message: string;
  needsRedeploy?: boolean;
}

// ---------- ayuda y asistente ----------

export type FaqCategory =
  | 'primeros-pasos'
  | 'despliegues'
  | 'variables'
  | 'dominios'
  | 'bases-de-datos'
  | 'logs-y-errores'
  | 'github'
  | 'cuenta-y-facturacion'
  | 'seguridad';

/** Ruta interna de la web ('/projects/ID?s=SVC&tab=variables') o URL https externa. */
export interface HelpLink {
  label: string;
  to: string;
}

export interface FaqEntry {
  id: string;
  category: FaqCategory;
  question: string;
  answer: string;
  keywords: string[];
  links?: HelpLink[];
}

export type IssueSeverity = 'critical' | 'warning' | 'info';

export interface HelpIssue {
  id: string;
  severity: IssueSeverity;
  serviceId: string;
  serviceName: string;
  projectId: string;
  projectName: string;
  title: string;
  cause: string;
  fix: string;
  /** Línea de log que lo delata, recortada y sin secretos. */
  evidence?: string;
  links: HelpLink[];
}

export interface AskResponse {
  /** Párrafos separados por '\n\n'; puede llevar **negritas** y listas con '- '. */
  answer: string;
  matches: FaqEntry[];
  issues: HelpIssue[];
  links: HelpLink[];
}

/** Puerto público adicional al principal (`hostPort`, siempre TCP). */
export interface PuertoExtra {
  protocol: 'tcp' | 'udp';
  /** Puerto en el que escucha el servicio. */
  port: number;
  /** Puerto del servidor. */
  hostPort: number;
}

export interface DatabaseConfig {
  template: string;
  version: string;
  hostPort?: number | null;
  cpus?: number | null;
  memoryMb?: number | null;
  /** Límites que puso Skyway al aplicar el tope de la cuenta. */
  limitesAuto?: { cpu?: boolean; memory?: boolean };
  diskMb?: number | null;
  backupSchedule?: 'daily' | 'weekly' | null;
  backupRetention?: number;
  /** Segundos entre SIGTERM y SIGKILL al parar (10–600); ausente = 30 (RAILWAY_DEPLOYMENT_DRAINING_SECONDS no se aplica a las bases). */
  stopGraceSeconds?: number;
}

/** Cómo se despliega y se para el servicio (`deploy` de GET /api/services/:id). */
export interface ServiceDeployInfo {
  /** Estrategia efectiva: 'recreate' = una sola copia; 'overlap' = sin corte. */
  strategy: 'overlap' | 'recreate';
  /** Por qué: elegida en Ajustes, base de datos, volúmenes o puerto público, o la regla automática (`bot`: Telegram o Discord sin dominio). */
  reason: 'elegida' | 'base_de_datos' | 'estado' | 'sin_trafico' | 'bot' | 'con_trafico';
  /** true si no hay estrategia elegida y la decide Skyway. */
  automatic: boolean;
  /** Otro servicio del proyecto lo llama por la red interna (`${{svc.INTERNAL_URL}}`, `svc:3000`…). */
  calledByOthers: boolean;
  /** Ruta de healthcheck del repositorio (railway.json o railway.toml) en la versión en marcha; cuenta como la de Ajustes. */
  repoHealthcheckPath: string | null;
  /** Bibliotecas de Telegram o Discord del repositorio («package.json: telegraf»): sin dominio, una sola copia. */
  botLibraries: string[];
  /** Gracia de parada efectiva, en segundos. */
  stopGraceSeconds: number;
  /** De dónde sale la gracia: el servicio, RAILWAY_DEPLOYMENT_DRAINING_SECONDS o el valor por defecto. */
  stopGraceSource: 'servicio' | 'railway' | 'defecto';
}

export interface Service {
  id: string;
  project_id: string;
  name: string;
  slug: string;
  type: 'git' | 'database' | 'image';
  config: GitConfig & DatabaseConfig & { image?: string; icon?: string; stack?: string };
  created_at: number;
  /** Instante en que alguien lo detuvo desde el panel; null si no. */
  stopped_at?: number | null;
  runtime?: Runtime;
  /** Cambios guardados que su último despliegue correcto no lleva (vista de proyecto). */
  pendingChanges?: boolean;
}

/** Estado del sondeo del despliegue automático (Ajustes del servicio). */
export interface AutoDeployStatus {
  pollSeconds: number;
  checkedAt: number | null;
  okAt: number | null;
  error: string | null;
  failingSince: number | null;
  lastSeenSha: string | null;
}

/** Webhook manual del servicio: con el dominio del panel, y si ya lo cubre la GitHub App. */
export interface ServiceWebhookInfo {
  url: string;
  coveredByApp: boolean;
}

export type DeploymentStatus = 'queued' | 'building' | 'deploying' | 'success' | 'failed' | 'canceled';

export interface ArregloPropuesto {
  id: string;
  titulo: string;
  cambios: string[];
}

export interface Diagnosis {
  id: string;
  title: string;
  cause: string;
  fix: string;
  /** Línea del registro que delata el fallo. */
  evidence?: string;
  arreglos?: ArregloPropuesto[];
}

/** Explicación del fallo redactada por la IA (Gemini). */
export interface ExplicacionIA {
  resumen: string;
  causa: string;
  pasos: string[];
  modelo: string;
  creada: number;
}

/** Diagnóstico recalculado con el estado actual del servicio. */
export interface DiagnosticoEnVivo {
  diagnostico: Diagnosis | null;
  ia: { disponible: boolean; modelo: string | null; explicacion: ExplicacionIA | null };
}

export interface Deployment {
  id: string;
  service_id: string;
  status: DeploymentStatus;
  trigger: string;
  commit_sha: string | null;
  commit_msg: string | null;
  image_tag: string | null;
  logs?: string;
  runtime_logs?: string | null;
  error: string | null;
  diagnosis: string | null;
  /** Commit concreto que se pidió reconstruir. */
  target_commit?: string | null;
  /** En los correctos de un repositorio: si su imagen sigue en el servidor (ausente = no se sabe). */
  imageAvailable?: boolean;
  created_at: number;
  finished_at: number | null;
}

/**
 * Despliegue vivo tal y como lo anuncia el feed del proyecto: la carga inicial
 * de /projects/:id y el stream /projects/:id/deploys/stream usan esta forma, de
 * modo que la rejilla sabe qué servicio tiene una versión nueva saliendo sin
 * abrir el panel de nadie.
 */
export interface ActiveDeploy {
  id: string;
  serviceId: string;
  projectId: string;
  status: DeploymentStatus;
  trigger: string;
  commitSha: string | null;
  commitMsg: string | null;
  createdAt: number;
  finishedAt: number | null;
}

export type AlertSeverity = 'critical' | 'warning' | 'info';

export interface Alert {
  id: string;
  ts: number;
  severity: AlertSeverity;
  type: string;
  project_id: string | null;
  service_id: string | null;
  title: string;
  message: string;
  explanation: string | null;
  resolved_at: number | null;
  read_at: number | null;
  /** Despliegue fallido o interrumpido que volvía a una versión: el despliegue correcto al que volver. */
  rollback_to?: string | null;
  /** `false` cuando reintentar no sirve: el fallo es del servidor y lo revisa la administración. */
  reintentable?: boolean;
  /** Pantalla del panel donde se arregla; null si es algo del servidor. */
  enlace?: string | null;
  /** Si se resuelve en el panel de Nubimio, su dirección allí. */
  enNubimio?: string | null;
  /** El tipo en palabras; null en uno sin nombre. */
  nombre?: string | null;
}

export interface AuditEntry {
  id: string;
  ts: number;
  actor: string;
  action: string;
  /** La acción en palabras. */
  title: string;
  target_type: string | null;
  target_id: string | null;
  detail: string | null;
  ip: string | null;
}

export interface SecurityFinding {
  id: string;
  severity: AlertSeverity;
  title: string;
  detail: string;
  fix: string;
  projectId?: string;
  projectName?: string;
  serviceId?: string;
  serviceName?: string;
}

export interface SecurityReport {
  score: number;
  grade: string;
  findings: SecurityFinding[];
  failedLogins24h: number;
  jwtFromEnv: boolean;
}

export interface ServiceStats {
  cpuPercent: number;
  memUsage: number;
  memLimit: number;
  netRx: number;
  netTx: number;
}

export interface MetricsSnapshot {
  ts: number;
  docker: boolean;
  host?: {
    cpus: number;
    load: number;
    totalMem: number;
    freeMem: number;
  };
  services: Record<
    string,
    { state: ContainerState; stats: ServiceStats | null; replicas?: { running: number; total: number } }
  >;
}

// ---------- histórico de consumo ----------

/** Un punto (cubo) del histórico de consumo de un servicio. */
export interface ServiceMetricPoint {
  t: number;
  /** Muestras que respaldan el cubo (para ponderar la media del periodo). */
  samples: number;
  /** Media de CPU en el cubo (100 = un núcleo). null si el servicio no corría. */
  cpuAvg: number | null;
  cpuMax: number | null;
  memAvg: number | null;
  memMax: number | null;
  memLimit: number | null;
  netRx: number;
  netTx: number;
  disk: number | null;
}

export interface ServiceMetricHistory {
  hours: number;
  points: ServiceMetricPoint[];
}

/** Un punto (cubo) del histórico de consumo del host. */
export interface HostMetricPoint {
  t: number;
  loadAvg: number | null;
  loadMax: number | null;
  memUsedAvg: number | null;
  memUsedMax: number | null;
  memTotal: number | null;
  diskUsed: number | null;
  diskTotal: number | null;
}

export interface HostMetricHistory {
  hours: number;
  points: HostMetricPoint[];
}

export interface DbTemplate {
  key: string;
  label: string;
  description: string;
  image: string;
  defaultVersion: string;
  port: number;
  /** Qué variables de conexión exporta el motor, por su papel (ver `templates.ts` en el servidor). */
  conn: {
    main: string;
    host?: string;
    port?: string;
    user?: string;
    password?: string;
    database?: string;
    connect: string[];
  };
}

/** Servicio de una pila de aplicaciones, tal y como lo describe el catálogo. */
export interface StackServiceInfo {
  key: string;
  description: string;
  icon: string;
  image: string;
  public: boolean;
}

/** Servicio de una plantilla de Railway, ya traducido a lo que Skyway crearía. */
export interface RailwayTemplateServicePlan {
  templateName: string;
  slug: string;
  kind: 'image' | 'git';
  image: string;
  port: number | null;
  public: boolean;
  stage: number;
  varCount: number;
  volumes: string[];
  notes: string[];
}

/** Vista previa de una plantilla pública del catálogo de Railway. */
export interface RailwayTemplatePlan {
  code: string;
  name: string;
  description: string | null;
  prefix: string;
  warnings: string[];
  services: RailwayTemplateServicePlan[];
}

/** Pila de aplicaciones: plantilla que despliega varios servicios a la vez. */
export interface Stack {
  key: string;
  label: string;
  description: string;
  icon: string;
  logos: string[];
  docsUrl: string;
  memoryHintMb: number;
  notes: string[];
  defaultPrefix: string;
  services: StackServiceInfo[];
}

export interface SystemInfo {
  version: string;
  docker: boolean;
  nixpacks: boolean;
  host: {
    platform: string;
    arch: string;
    cpus: number;
    totalMem: number;
    freeMem: number;
    load: number[];
    uptime: number;
  };
  disk: { total: number; free: number } | null;
  /** Restaurado o sustituido por otro: enseña el panel, pero no cobra ni escribe a nadie hasta que se active. */
  espera?: { motivo: 'restauracion' | 'mudanza' | 'otro_servidor'; desde: number; copia: string | null } | null;
  /** Directorio de datos del host: solo llega a los administradores. */
  dataDir?: string;
}

export interface DockerUsage {
  images: { count: number; size: number };
  containers: { count: number; size: number };
  volumes: { count: number; size: number };
  buildCache: { size: number };
}

// ---------- monitor global ----------

export interface MonitorService {
  id: string;
  projectId: string;
  projectName: string;
  client: string | null;
  name: string;
  slug: string;
  type: 'git' | 'database' | 'image';
  template?: string;
  image?: string;
  domains: string[];
  state: ContainerState;
  startedAt: string | null;
  exitCode: number | null;
  exitExplanation: string | null;
  /** Parada pedida desde el panel: se enseña como «detenido», no como caída. */
  stoppedAt: number | null;
  restartCount: number;
  replicas: { running: number; total: number };
  stats: { cpuPercent: number; memUsage: number; memLimit: number } | null;
  memoryMb: number | null;
  cpus: number | null;
  alerts: number;
  lastDeploy: { id: string; status: DeploymentStatus; created_at: number } | null;
  disk: { totalBytes: number | null; quotaMb: number | null };
  uptime24h: number | null;
}

export interface MonitorOverview {
  docker: boolean;
  host: {
    cpus: number;
    load: number;
    totalMem: number;
    freeMem: number;
    disk: { total: number; free: number } | null;
  };
  services: MonitorService[];
}

export interface LogSearchResult {
  serviceId: string;
  serviceName: string;
  projectId: string;
  projectName: string;
  replica: number | null;
  ts: number | null;
  line: string;
}

export interface DiskBreakdown {
  host: { total: number; free: number } | null;
  docker: DockerUsage | null;
  services: {
    serviceId: string;
    name: string;
    type: string;
    projectId: string;
    projectName: string;
    totalBytes: number;
    containerBytes: number;
    logBytes: number | null;
    volumes: { name: string; sizeBytes: number }[];
    quotaMb: number | null;
  }[];
}

// ---------- sitios web ----------

export interface WebsiteEntry {
  id: string;
  name: string;
  type: 'git' | 'image';
  image?: string;
  /** Web estática: subida a Skyway (`upload`) o publicada desde un repositorio (`git`). */
  static?: 'upload' | 'git';
  repoUrl?: string;
  projectId: string;
  projectName: string;
  client: string | null;
  domains: string[];
  hostPort: number | null;
  extraPorts: PuertoExtra[];
  state: ContainerState;
  startedAt: string | null;
  stoppedAt?: number | null;
  exitCode?: number | null;
  replicas: { running: number; total: number };
  alerts: number;
  lastDeploy: { status: DeploymentStatus; created_at: number; finished_at: number | null } | null;
}

// ---------- consola de base de datos ----------

export interface DbObject {
  name: string;
  rows: number | null;
  sizeBytes: number | null;
}

export interface DbOverview {
  engine: 'postgres' | 'mysql' | 'mongo' | 'redis';
  version: string | null;
  sizeBytes: number | null;
  objectLabel: string;
  objects: DbObject[];
}

export interface DbSnippet {
  label: string;
  query: string;
  hint?: string;
}

export interface DbQueryResult {
  kind: 'table' | 'text';
  columns?: string[];
  rows?: string[][];
  raw?: string;
  rowCount: number;
  truncated: boolean;
  durationMs: number;
  notice?: string;
}

// ---------- explorador de archivos ----------

export interface FileEntry {
  name: string;
  type: 'file' | 'dir' | 'symlink' | 'other';
  size: number;
  perms: string;
  target?: string;
}

export interface DirListing {
  path: string;
  entries: FileEntry[];
}

// ---------- página de estado pública ----------

export type PublicServiceState = 'operational' | 'degraded' | 'down' | 'unknown';

export interface StatusPageConfig {
  enabled: boolean;
  token: string | null;
  notice: string | null;
}

export interface PublicStatusService {
  name: string;
  type: string;
  state: PublicServiceState;
  uptime24h: number | null;
  uptime7d: number | null;
  uptime90d: number | null;
  days: { date: number; pct: number | null }[];
}

export interface PublicStatus {
  project: { name: string; client: string | null };
  overall: PublicServiceState;
  notice: string | null;
  services: PublicStatusService[];
  incidents: {
    id: string;
    title: string;
    startedAt: number;
    resolvedAt: number | null;
    severity: AlertSeverity;
  }[];
  generatedAt: number;
}

// ---------- correo (integración con Mailway) ----------

export interface MailwayStatus {
  configured: boolean;
  panelUrl: string | null;
}

export interface MailwayBridgeStatus {
  routers: number;
  dropped: string[];
  syncedAt: number | null;
  error: string | null;
}

export interface MailwayConfigView {
  configured: boolean;
  baseUrl: string | null;
  serviceId: string | null;
  serviceName: string | null;
  internalUrl: string | null;
  hasToken: boolean;
  panelUrl: string | null;
  /** Plan con el que se crea el cliente cuando no lo elige un administrador. */
  defaultPlanId: string | null;
  traefik: MailwayBridgeStatus | null;
  /**
   * Nombres que fueron de la instancia (un servidor de correo o un webmail
   * anteriores): siguen reservados hasta que el administrador los libera.
   */
  previousHosts?: { host: string; lastSeen: number }[];
}

/** Ajustes → Cloudflare: el token del administrador nunca vuelve, solo su pista. */
export interface CloudflareConfigView {
  configured: boolean;
  /** Últimos 4 caracteres del token guardado. */
  hint: string | null;
  zones: { names: string[]; total: number; checkedAt: number } | null;
  lastError: { message: string; at: number } | null;
  createTokenUrl: string;
}

export interface CloudflareTestResult {
  ok: true;
  zones: { names: string[]; total: number; checkedAt: number };
}

/**
 * Registro A que creó el DNS automático del administrador: el nombre queda
 * reservado al proyecto para el que se creó hasta que se borra aquí.
 */
export interface CloudflareDnsRecord {
  domain: string;
  zone: string;
  content: string;
  project: { id: string; name: string } | null;
  usedBy: { id: string; name: string; project: string } | null;
  createdAt: number;
  /** Registros del hosting anterior que sustituyó (se pueden restaurar), o null. */
  replaced?: { type: string; content: string; proxied: boolean }[] | null;
  /** Con `replaced`: true si el reemplazo creó el A (restaurar lo retira); false si ya estaba y se conserva. */
  replacedCreated?: boolean | null;
}

/**
 * Resultado del DNS automático en Cloudflare de un dominio de servicio (solo
 * llega en las respuestas de un administrador con token configurado).
 */
export interface DnsAutoResult {
  domain: string;
  action: 'created' | 'kept' | 'conflict' | 'skipped' | 'error';
  message: string;
}

/**
 * Resultado de «Activar proxy en Cloudflare» (`proxied: true`) o «Desactivar
 * proxy en Cloudflare» (`POST /services/:id/cloudflare-proxy`).
 */
export interface CloudflareProxyResult {
  result: { domain: string; changed: number; message: string };
  /** El DNS comprobado de nuevo tras el cambio. */
  check: DomainCheck;
}

/** Lo que el servidor cuenta del dominio raíz y el TLS a cualquier usuario (`GET /domains/config`). */
export interface DomainsConfig {
  rootDomain: string | null;
  tls: boolean;
  /** El ajuste está puesto, pero Traefik no tiene un correo válido para Let's Encrypt (ver server/src/tls.ts). */
  tlsBlocked?: boolean;
}

/** Revisión del reemplazo en Cloudflare del registro de la web del hosting anterior (solo administrador). */
export interface PlanReemplazoDns {
  domain: string;
  zone: string | null;
  ip: string | null;
  /** A/AAAA/CNAME del nombre que no apuntan a este servidor: lo que se sustituiría. */
  actuales: { id: string; type: string; content: string; proxied: boolean; ttl: number }[];
  /** Ya hay un A hacia este servidor: solo se retiran los demás. */
  conservaA: boolean;
  /** El A nuevo lleva el proxy de Cloudflare (hoy nunca: ver `PROXY_AL_CREAR` en el servidor). */
  proxied: boolean;
  avisos: string[];
  /** Por qué no se puede reemplazar desde aquí; null si se puede. */
  motivo: string | null;
}

/** Comprobación del DNS de un dominio (`POST /domains/check`, `DomainCheck` de server/src/domains.ts). */
export interface DomainCheck {
  domain: string;
  /**
   * `cloudflare_proxy`: resuelve al proxy de Cloudflare (nube naranja) y no se
   * ha podido comprobar a dónde lleva el tráfico; no es un error.
   * `cloudflare_flexible`: pasa por el proxy y apunta a este servidor, pero
   * Cloudflare entra en un bucle de redirecciones porque el modo SSL/TLS de la
   * zona es «Flexible». `caa`: apunta aquí, pero un registro CAA no autoriza a
   * Let's Encrypt y el certificado no se puede emitir.
   */
  status: 'ok' | 'wrong_ip' | 'cloudflare_proxy' | 'cloudflare_flexible' | 'no_record' | 'caa' | 'unknown';
  resolvedIps: string[];
  resolvedIpv6?: string[];
  expectedIp: string | null;
  /** Zona del dominio y nombre del registro dentro de ella («@» para el propio dominio). */
  zone?: string | null;
  name?: string | null;
  /** Con `caa`: el nombre que publica el CAA que impide el certificado y a quién autoriza. */
  caa?: { name: string; issuers: string[] } | null;
  message: string;
  /** Comprobado con la API de Cloudflare: apunta a este servidor con el proxy activo. Solo en respuestas a un administrador. */
  viaCloudflare?: boolean;
  /** Los A y AAAA se preguntaron a los servidores DNS del dominio, sin la caché del servidor. */
  sinCache?: boolean;
}

/** DNS automático del alta de un dominio de correo (Mailway, solo administrador). */
export interface MailAutoDnsResult {
  applied: { action: string; type: string; name: string }[];
  errors: { type: string; name: string; error: string }[];
  skipped: { type: string; name: string; reason: string }[];
}

export interface MailPlan {
  id: string;
  name: string;
  maxDomains: number;
  maxMailboxes: number;
  mailboxQuotaMb: number;
}

export interface MailwayTestResult {
  ok: boolean;
  info: {
    version: string;
    brandName: string;
    mailHostname: string;
    webmailUrl: string | null;
    panelUrl: string | null;
    role: 'admin' | 'client' | null;
    email: string | null;
    features: { cloudflare: boolean; autoconfig: boolean; portal: boolean };
  };
  warnings: string[];
}

export type MailDnsCheckStatus = 'ok' | 'missing' | 'mismatch' | 'unknown';

/** El TXT que demuestra que un dominio de correo es del cliente. */
export interface RegistroPropiedad {
  type: string;
  name: string;
  content: string;
}

export interface MailDomain {
  id: string;
  domain: string;
  status: 'pending_dns' | 'active' | 'error';
  verifiedAt: number | null;
  lastCheckedAt: number | null;
  createdAt: number | null;
  cloudflare: boolean;
  /** Cuándo probó Mailway que el dominio es del cliente (MX o TXT). */
  ownershipVerifiedAt: number | null;
  /** Propiedad sin probar: Mailway no deja crear buzones en el dominio. */
  ownershipPending: boolean;
  /** Registro TXT que prueba la propiedad sin cambiar el MX. */
  ownershipRecord: RegistroPropiedad | null;
  dns: {
    requiredTotal: number;
    requiredOk: number;
    allRequiredOk: boolean;
    checkedAt: number | null;
    checks: {
      id: string;
      label: string;
      type: string;
      name: string;
      expected: string;
      found: string | null;
      status: MailDnsCheckStatus;
      required: boolean;
      help: string | null;
      /**
       * Valor con el que sustituir el registro que ya existe (el SPF actual
       * con lo que le falta): pegar `expected` en su lugar dejaría sin
       * autorizar al resto de remitentes del dominio.
       */
      suggested?: string | null;
    }[];
  };
  /**
   * true: el correo del dominio se recibe en otro servidor y Mailway encamina
   * allí lo que se le envía desde aquí. false: Mailway lo entrega en local (el
   * MX apunta aquí, hay MX de los dos o aún no se ha medido). null: el Mailway
   * conectado no lo informa (hasta la 1.2) y lo entrega en local.
   */
  recepcionExterna?: boolean | null;
}

/** ¿El dominio recibe ya el correo en otro proveedor? (lo mide Mailway). */
export interface MailDomainConflict {
  hayOtroProveedor: boolean;
  mxActuales: string[];
  spfActual: string | null;
  dmarcPolitica: 'none' | 'quarantine' | 'reject' | null;
  /** Qué hacer con la política MTA-STS del proveedor actual antes del cambio. */
  avisoMtaSts: string | null;
}

/** Comprobación previa al alta de un dominio de correo. */
export interface MailDomainPrecheck {
  domain: string;
  recepcion: 'otro' | 'aqui' | 'sin_mx' | 'desconocido';
  mx: string[];
  /** Al administrador se le ofrece configurar el DNS en Cloudflare. */
  dnsAutomatico: boolean;
}

export interface MailMailbox {
  id: string;
  domainId: string;
  domain: string;
  localPart: string;
  email: string;
  displayName: string;
  quotaMb: number;
  usedBytes: number | null;
  status: 'active' | 'suspended';
  createdAt: number | null;
  /** Usuario con el que entra: tras un cambio de dominio, el anterior hasta actualizar sus dispositivos (`loginPending`). */
  login: string;
  loginPending: boolean;
}

export interface MailApiKey {
  id: string;
  name: string;
  prefix: string;
  senderMailboxId: string | null;
  senderEmail: string;
  /** La creó Skyway al conectar un servicio (nombre «Skyway · <servicio>»). */
  createdBySkyway: boolean;
  lastUsedAt: number | null;
  revokedAt: number | null;
  createdAt: number | null;
}

export interface MailAppPassword {
  id: string;
  mailboxId: string;
  email: string;
  name: string;
  createdAt: number | null;
  revokedAt: number | null;
  /** Dejó de funcionar al cambiar Mailway de motor de correo; null si no (o con un Mailway anterior). */
  invalidatedAt?: number | null;
}

/**
 * Renovación automática de la contraseña de aplicación de un servicio
 * conectado por SMTP, cuando Mailway la invalida al cambiar de motor.
 * `renewed`: hecha; `waiting`: se hará cuando se pueda (servicio detenido,
 * despliegue en curso…); `failed`: no se ha podido hacer (`reason`).
 */
export interface MailRenewal {
  status: 'renewed' | 'waiting' | 'failed';
  reason: string | null;
  /** Última renovación completada, aunque después haya fallado otra. */
  renewedAt: number | null;
  mailbox: string | null;
  /** Despliegue que la aplica; null si el servicio no se había desplegado nunca. */
  deployment: { id: string; status: DeploymentStatus } | null;
}

export interface MailSummary {
  client: { id: string; name: string; slug: string; suspended: boolean };
  plan: { id: string; name: string; maxDomains: number; maxMailboxes: number; mailboxQuotaMb: number } | null;
  usage: { domains: number; mailboxes: number };
  domains: MailDomain[];
  mailboxes: MailMailbox[];
  apiKeys: MailApiKey[];
  appPasswords: MailAppPassword[];
  connection: {
    imap: { host: string; port: number; security: string } | null;
    submission: { host: string; port: number; security: string } | null;
    webmailUrl: string | null;
  };
  /** Webmail propio del cliente; null si el Mailway conectado no tiene el webmail automático. */
  webmail: MailWebmailAuto | null;
}

/** Webmail de marca del cliente de correo (`webmail.<dominio>`), creado a mano o por el webmail automático. */
export interface MailWebmailAutoDomain {
  hostname: string;
  status: MailWebmailStatus;
  /** Último resultado de la comprobación, redactado por Mailway. */
  detail: string;
  /** Lo creó el webmail automático: se retira al desactivarlo. */
  automatico: boolean;
  isPrimary: boolean;
  /** Solo en servicio y sin conflicto. */
  url: string | null;
  /** Motivo por el que el nombre no funciona (lo sirve un servicio, es el del panel…). */
  conflict: string | null;
}

export interface MailWebmailAuto {
  /** Interruptor del webmail automático del cliente de correo. */
  automatico: boolean;
  domains: MailWebmailAutoDomain[];
}

/** Respuesta de `PUT …/mail/webmail-automatico`. */
export interface MailWebmailAutoResult {
  automatico: boolean;
  /** Interruptor global de Mailway: apagado, el del cliente no tiene efecto. */
  global: boolean;
  domains: MailWebmailAutoDomain[];
}

/** El cliente de correo del proyecto visto desde su cuenta. */
export interface MailAccountView {
  workspaceName: string;
  /** El cliente es el de la cuenta: lo comparten sus proyectos con el correo activado. */
  shared: boolean;
  /** Otros proyectos de la cuenta que lo utilizan (de los que el usuario puede ver). */
  projects: { id: string; name: string }[];
  /** El proyecto conserva su propio cliente: la cuenta ya tenía otro. */
  ownClient: { workspaceClientName: string } | null;
}

export type MailInviteStatus = 'pending' | 'accepted' | 'expired' | 'revoked';

/** Enlace de bienvenida (configuración inicial) de la persona de contacto del cliente. */
export interface MailInvite {
  id: string;
  email: string;
  name: string;
  createdAt: number | null;
  expiresAt: number | null;
  openedAt: number | null;
  acceptedAt: number | null;
  revokedAt: number | null;
  status: MailInviteStatus;
  /** Pendiente y se puede volver a mostrar. */
  recoverable: boolean;
}

/** Enlace de bienvenida con su URL: al crearlo y al volver a mostrarlo. */
export interface MailInviteLink {
  id: string;
  url: string;
  email: string;
  name: string;
  expiresAt: number | null;
  /** El correo ya tiene acceso al panel del cliente (elegirá una contraseña nueva); null si no se sabe. */
  existingUser: boolean | null;
}

export interface MailInvitesView {
  invites: MailInvite[];
  /** Correo de contacto del cliente o del propietario de la cuenta. */
  suggestedEmail: string | null;
  clientName: string;
}

export interface ProjectMailView {
  moduleEnabled: boolean;
  configured: boolean;
  canManage: boolean;
  isAdmin: boolean;
  /** La cuenta del proyecto está suspendida: no se puede crear nada. */
  accountSuspended: boolean;
  linked: boolean;
  notice?: string | null;
  panelUrl: string | null;
  /** `webmailAutomatico`: interruptor global del webmail automático; null si Mailway no lo tiene. */
  features: {
    cloudflare: boolean;
    autoconfig: boolean;
    portal: boolean;
    webmailAutomatico: boolean | null;
    /** El Mailway conectado admite los enlaces de bienvenida («Enviar configuración inicial»). */
    invites: boolean;
    /** El cliente accede a Mailway con su cuenta Nubimio: el enlace de bienvenida no hace falta. */
    cuentaNubimioObligatoria?: boolean;
  } | null;
  link?: { clientId: string; clientName: string; createdAt: number; createdBy: string | null };
  summary?: MailSummary;
  /** El cliente visto desde la cuenta del proyecto; null sin cuenta. */
  account?: MailAccountView | null;
  /** Dominios registrables de los servicios del proyecto que el cliente de correo aún no tiene. */
  suggestedDomains: string[];
  /** Renovaciones automáticas de las contraseñas de aplicación, por servicio (solo con el correo activado). */
  renewals?: Record<string, MailRenewal>;
}

export type MailWebmailStatus = 'pending_dns' | 'issuing' | 'active' | 'error';

/** Webmail de un dominio de correo en `webmail.<dominio>` (marca blanca de Mailway). */
export interface MailWebmail {
  hostname: string;
  kind: 'webmail' | 'panel';
  status: MailWebmailStatus;
  /** Último resultado de la comprobación, redactado por Mailway. */
  detail: string;
  lastCheckedAt: number | null;
  activatedAt: number | null;
  createdAt: number | null;
  /** Webmail principal del cliente: el que usan sus enlaces y datos de conexión. */
  isPrimary: boolean;
  /** Solo en servicio. */
  url: string | null;
  /** Registro que hay que crear para apuntar el nombre al servidor (CNAME recomendado o A). */
  instructions: { type: string; name: string; value: string; recommended: boolean; help: string | null }[];
}

export interface MailWebmailView {
  hostname: string;
  webmail: MailWebmail | null;
  /** Motivo por el que el nombre no se puede utilizar (lo sirve un servicio, es el del panel…). */
  conflict: string | null;
}

export interface MailWebmailCloudflareResult {
  applied: { action: string; type: string; name: string }[];
  errors: { type: string; name: string; error: string }[];
  skipped: { type: string; name: string; reason: string }[];
  webmail: MailWebmail | null;
}

export interface MailOptions {
  /** Todos los planes para el administrador; para el propietario, solo el que se le asignará. */
  plans: MailPlan[];
  clients: { id: string; name: string; available: boolean; linkedTo: string | null }[];
  defaultPlanId: string | null;
  canChoosePlan: boolean;
  defaultName: string;
  /** Cliente que el proyecto tenía antes de desactivar el correo. */
  previous: { clientName: string; available: boolean; reason: string | null } | null;
  /** Cuenta del proyecto y el cliente de correo que ya tiene (lo comparten sus proyectos); null sin cuenta. */
  workspace: { name: string; client: { name: string; planName: string | null } | null } | null;
}

export interface MailCloudflarePlan {
  available: boolean;
  reason: string | null;
  account: { label: string } | null;
  zone: { name: string; status: string } | null;
  changes: {
    action: 'create' | 'update' | 'keep' | 'conflict';
    type: string;
    name: string;
    content: string;
    priority: number | null;
    current: string | null;
    reason: string;
    required: boolean;
    /** Se puede reemplazar desde aquí (null: el Mailway conectado no lo dice). */
    reemplazable?: boolean | null;
    /** Parte del cambio de proveedor: el MX y el SPF y el DMARC que se crean con él. */
    alCambiar?: boolean;
  }[];
  summary: { create: number; update: number; keep: number; conflict: number };
  /** El Mailway conectado elige los conflictos uno a uno y guarda copia para deshacer. */
  porRegistro?: boolean;
  /** Lo que borró el último cambio (para «Deshacer el cambio»). */
  copia?: {
    createdAt: number | null;
    borrados: { type: string; name: string; content: string; priority: number | null }[];
  } | null;
}

export interface MailCloudflareResult {
  applied: { action: string; type: string; name: string }[];
  errors: { type: string; name: string; error: string }[];
  domain: MailDomain | null;
}

/** Ajustes → Compra de dominios (`GET /api/registrador/ajustes`). Los secretos nunca vuelven: solo `configurado`. */
export interface RegistradorAjustesView {
  topeCents: number;
  usdEurCents: number;
  cloudflare: { configurado: boolean; accountId: string | null };
  dondominio: { configurado: boolean; usuario: string | null; saldo: { cents: number; leidoAt: number } | null; saldoError: string | null };
  respuestas: { configurado: boolean; sessionUrl: string | null; usuario: string | null; buzon: string | null };
}

/** Resultado de `POST /api/registrador/comprobar`. */
export interface DisponibilidadDominio {
  dominio: string;
  libre: boolean;
  precioCents: number | null;
  registrador: 'cloudflare' | 'dondominio' | null;
  premium: boolean;
  motivo?: string;
}
