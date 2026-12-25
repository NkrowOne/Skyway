
/** Diagnóstico de una sola zona del operador, declarado fuera de la API. Nunca escribe en Cloudflare. */
const API = 'https://api.cloudflare.com/client/v4';
const LIMIT = 100;
const QUERY = `query DiagnosticoGoogle($zoneTag: string, $filter: FirewallEventsAdaptiveFilter_InputObject) {
  viewer { zones(filter: { zoneTag: $zoneTag }) {
    firewallEventsAdaptive(filter: $filter, limit: 100, orderBy: [datetime_DESC]) { action userAgent }
  } }
}`;
type Estado = 'ok' | 'sin_permiso' | 'no_disponible' | 'respuesta_invalida';
type Lectura = { estado: 'ok'; data: unknown } | { estado: Exclude<Estado, 'ok'> };
type Json = Record<string, unknown>;
const objeto = (v: unknown): v is Json => !!v && typeof v === 'object' && !Array.isArray(v);
const lista = (v: unknown): Json[] | null => Array.isArray(v) && v.every(objeto) ? v : null;
/** Un nombre DNS, no una URL, wildcard, entrada de usuario o ID de zona. */
export function zonaDiagnostico(valor: string | undefined): string | null {
  const name = valor?.trim().toLowerCase();
  return name && name.length <= 253 && /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/.test(name) ? name : null;
}

async function leer(token: string, path: string, fetcher: typeof fetch, body?: unknown): Promise<Lectura> {
  try {
    const res = await fetcher(API + path, {
      method: body === undefined ? 'GET' : 'POST',
      headers: { Authorization: 'Bearer ' + token, Accept: 'application/json',
        ...(body === undefined ? {} : { 'Content-Type': 'application/json' }) },
      body: body === undefined ? undefined : JSON.stringify(body),
      redirect: 'error', signal: AbortSignal.timeout(8_000),
    });
    if (res.status === 401 || res.status === 403) return { estado: 'sin_permiso' };
    if (!res.ok || !res.body) return { estado: 'no_disponible' };
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let bytes = 0, texto = '';
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        bytes += value.byteLength;
        if (bytes > 1_000_000) { await reader.cancel(); return { estado: 'respuesta_invalida' }; }
        texto += decoder.decode(value, { stream: true });
      }
      texto += decoder.decode();
    } finally { reader.releaseLock(); }
    const data: unknown = JSON.parse(texto);
    if (!objeto(data)) return { estado: 'respuesta_invalida' };
    // GraphQL puede devolver errores con HTTP 200: nunca interpretarlos como cero.
    if (body !== undefined) {
      if (data.errors !== null && data.errors !== undefined && (!Array.isArray(data.errors) || data.errors.length)) return { estado: 'no_disponible' };
      return { estado: 'ok', data: data.data };
    }
    if (data.success !== true) return { estado: 'no_disponible' };
    return { estado: 'ok', data: data.result };
  } catch { return { estado: 'no_disponible' }; }
}

function resumenDns(lectura: Lectura, hostname: string) {
  if (lectura.estado !== 'ok') return { hostname, estado: lectura.estado };
  const filas = lista(lectura.data);
  if (!filas || filas.length >= LIMIT) return { hostname, estado: 'respuesta_invalida' as const };
  const records = filas.filter(x => x.name === hostname && ['A','AAAA','CNAME'].includes(String(x.type)));
  if (records.some(x => typeof x.proxied !== 'boolean')) return { hostname, estado: 'respuesta_invalida' as const };
  return { hostname, estado: 'ok' as const, registrosWeb: records.length,
    proxy: records.length === 0 ? 'sin_registros' : records.every(x => x.proxied === true) ? 'proxied' :
      records.every(x => x.proxied === false) ? 'directo' : 'mixto' };
}

export async function diagnosticoCloudflare(zona: string | undefined, token: string | null, fetcher: typeof fetch = fetch, hasta = new Date()) {
  const name = zonaDiagnostico(zona);
  if (!name) return { estado: 'zona_no_configurada' as const };
  if (!token) return { estado: 'token_no_configurado' as const, zona: name };
  // No enumera zonas ni admite un nombre recibido desde la petición.
  const zonaLectura = await leer(token, '/zones?' + new URLSearchParams({ name, per_page: '5' }), fetcher);
  if (zonaLectura.estado !== 'ok') return { estado: zonaLectura.estado, zona: name };
  const zonas = lista(zonaLectura.data);
  const coincidencias = zonas?.filter(x => x.name === name);
  if (!coincidencias || coincidencias.length !== 1 || typeof coincidencias[0].id !== 'string' || !/^[a-f0-9]{32}$/i.test(coincidencias[0].id)) {
    return { estado: 'zona_no_verificada' as const, zona: name };
  }
  const z = coincidencias[0];
  const id = z.id as string;
  const path = '/zones/' + id;
  const hosts = [name, 'www.' + name];
  const desde = new Date(hasta.getTime() - 3_600_000).toISOString();
  const fin = hasta.toISOString();
  const [a, www, ssl, eventos] = await Promise.all([
    ...hosts.map(hostname => leer(token, path + '/dns_records?' + new URLSearchParams({ name: hostname, per_page: String(LIMIT) }), fetcher)),
    leer(token, path + '/settings/ssl', fetcher),
    leer(token, '/graphql', fetcher, { query: QUERY, variables: { zoneTag: id, filter: { datetime_geq: desde, datetime_leq: fin } } }),
  ]);
  const dns = [resumenDns(a, hosts[0]), resumenDns(www, hosts[1])];
  const modo = ssl.estado === 'ok' && objeto(ssl.data) && ['off','flexible','full','strict','origin_pull'].includes(String(ssl.data.value)) ? String(ssl.data.value) : null;
  let seguridad: Record<string, unknown> = { estado: eventos.estado === 'ok' ? 'respuesta_invalida' : eventos.estado,
    desde, hasta: fin, cobertura: 'muestra_zona_no_verificada' };
  if (eventos.estado === 'ok' && objeto(eventos.data) && objeto(eventos.data.viewer)) {
    const vistas = lista(eventos.data.viewer.zones);
    const muestra = vistas?.length === 1 ? lista(vistas[0].firewallEventsAdaptive) : null;
    if (muestra && muestra.length <= LIMIT && muestra.every(e => typeof e.action === 'string' && typeof e.userAgent === 'string')) {
      const candidatos = muestra.filter(e => /\bGooglebot\b/i.test(e.userAgent as string));
      const bloqueos = candidatos.filter(e => e.action === 'block').length;
      const desafios = candidatos.filter(e => ['challenge','jschallenge','managedchallenge'].includes(String(e.action).toLowerCase())).length;
      seguridad = { estado: 'ok', desde, hasta: fin, cobertura: 'muestra_zona_no_verificada',
        eventosMuestra: muestra.length, limiteAlcanzado: muestra.length === LIMIT,
        googlebotDeclarado: candidatos.length, bloqueosMuestra: bloqueos, desafiosMuestra: desafios };
    }
  }
  return { estado: 'ok' as const, zona: name,
    estadoZona: ['active','pending','initializing','moved','deactivated'].includes(String(z.status)) ? String(z.status) : 'desconocido',
    dns, ssl: { estado: ssl.estado === 'ok' && !modo ? 'respuesta_invalida' : ssl.estado, modo }, seguridad,
    coberturaProxy: dns.every(d => d.estado === 'ok' && 'proxy' in d && d.proxy === 'proxied') ? 'ambos_nombres_proxy_configurado' : 'parcial_o_desconocida' };
}

/** La clase «nadie» no necesita ni nombres de zona ni hostnames. */
export function resumenDiagnosticoAgente(r: Awaited<ReturnType<typeof diagnosticoCloudflare>>) {
  if (!('zona' in r)) return r;
  const { zona: _zona, ...rest } = r;
  if (!('dns' in rest) || !rest.dns) return rest;
  return { ...rest, dns: rest.dns.map(({ hostname: _hostname, ...datos }, i) => ({ nombre: i === 0 ? 'apex' : 'www', ...datos })) };
}
