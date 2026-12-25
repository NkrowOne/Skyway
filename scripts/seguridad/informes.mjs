/*
 * Normaliza los informes de los escáneres sin imprimir sus hallazgos.
 * Las cifras pueden salir en Actions; el SARIF se envía al área Security.
 */
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync, appendFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';

const SEVERIDADES = ['UNKNOWN', 'INFO', 'LOW', 'MEDIUM', 'HIGH', 'CRITICAL'];
const ORDEN = new Map(SEVERIDADES.map((s, i) => [s, i]));
const hash = (s) => createHash('sha256').update(s).digest('hex');
const esObjeto = (v) => !!v && typeof v === 'object' && !Array.isArray(v);
const texto = (v) => typeof v === 'string' && v.trim().length > 0;
const fallo = () => { throw new Error('informe incompleto o no reconocido'); };

function severidad(v) {
  const s = typeof v === 'string' ? v.toUpperCase() : '';
  return s === 'MODERATE' ? 'MEDIUM' : ORDEN.has(s) ? s : 'UNKNOWN';
}

function merge(a, b) {
  const sev = ORDEN.get(a.severity) >= ORDEN.get(b.severity) ? a.severity : b.severity;
  return { ...a, severity: sev,
    scope: a.scope === 'runtime' || b.scope === 'runtime' ? 'runtime' : a.scope,
    versions: [...new Set([...a.versions, ...b.versions])].sort(),
    fixes: [...new Set([...a.fixes, ...b.fixes])].sort(),
    paths: [...new Set([...a.paths, ...b.paths])].sort(),
    fixAvailable: a.fixAvailable || b.fixAvailable,
    majorFix: a.majorFix || b.majorFix,
  };
}

function deduplicar(items) {
  const m = new Map();
  for (const f of items) {
    // Mismo aviso y paquete en varias rutas/instalaciones: una sola alerta.
    // Una imagen distinta es una superficie que se corrige por separado.
    const k = JSON.stringify([f.component, f.package, f.advisory]);
    m.set(k, m.has(k) ? merge(m.get(k), f) : f);
  }
  return [...m.values()].sort((a, b) => JSON.stringify([a.component, a.package, a.advisory]).localeCompare(JSON.stringify([b.component, b.package, b.advisory])));
}

export function leerNpm(json, estado, scope) {
  if (!esObjeto(json) || json.error || json.auditReportVersion !== 2 ||
      !esObjeto(json.vulnerabilities) || !esObjeto(json.metadata?.vulnerabilities) ||
      !Number.isInteger(json.metadata.vulnerabilities.total) ||
      ![0, 1].includes(estado)) fallo();

  const hallazgos = [];
  const entradas = Object.entries(json.vulnerabilities);
  if ((json.metadata.vulnerabilities.total === 0) !== (entradas.length === 0) ||
      (estado === 1 && entradas.length === 0)) fallo();

  for (const [pkg, v] of entradas) {
    if (!texto(pkg) || !esObjeto(v) || !Array.isArray(v.via) ||
        !Array.isArray(v.nodes) || !v.nodes.every(texto)) fallo();
    const fix = v.fixAvailable;
    for (const via of v.via) {
      // npm cuenta las metavulnerabilidades de las dependencias ascendentes.
      // El aviso causal se recoge en el paquete afectado, no de nuevo en sus padres.
      if (typeof via === 'string') {
        if (!Object.hasOwn(json.vulnerabilities, via)) fallo();
        continue;
      }
      if (!esObjeto(via)) fallo();
      const aviso = via.source == null ? via.url : String(via.source);
      if (!texto(aviso)) fallo();
      hallazgos.push({
        component: 'npm', package: pkg, advisory: aviso, scope,
        severity: severidad(via.severity ?? v.severity),
        versions: texto(v.range) ? [v.range] : [],
        fixes: esObjeto(fix) && texto(fix.version) ? [fix.version] : [],
        fixAvailable: fix === true || esObjeto(fix),
        majorFix: esObjeto(fix) && fix.isSemVerMajor === true,
        paths: v.nodes, location: 'package-lock.json',
      });
    }
  }
  if (entradas.length && hallazgos.length === 0) fallo();
  return deduplicar(hallazgos);
}

export function combinarNpm(completo, estadoCompleto, runtime, estadoRuntime) {
  return deduplicar([
    ...leerNpm(completo, estadoCompleto, 'toolchain'),
    ...leerNpm(runtime, estadoRuntime, 'runtime'),
  ]);
}

export function leerImagen(json, component, location) {
  if (!/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,80}$/.test(component) ||
      !['Dockerfile', 'docker-compose.yml', 'docker-compose.ipv6.yml'].includes(location) ||
      !esObjeto(json) || json.SchemaVersion !== 2 || !Array.isArray(json.Results) ||
      json.Results.length === 0) fallo();
  const hallazgos = [];
  for (const r of json.Results) {
    if (!esObjeto(r) || !texto(r.Target) ||
        (r.Vulnerabilities != null && !Array.isArray(r.Vulnerabilities))) fallo();
    for (const v of r.Vulnerabilities ?? []) {
      if (!esObjeto(v) || !texto(v.VulnerabilityID) || !texto(v.PkgName) ||
          !texto(v.InstalledVersion)) fallo();
      hallazgos.push({
        component, package: v.PkgName, advisory: v.VulnerabilityID, scope: 'image',
        severity: severidad(v.Severity), versions: [v.InstalledVersion],
        fixes: texto(v.FixedVersion) ? [v.FixedVersion] : [],
        fixAvailable: texto(v.FixedVersion), majorFix: false,
        paths: [r.Target], location,
      });
    }
  }
  return deduplicar(hallazgos);
}

/** Una única descarga/análisis por referencia de imagen, incluso si varios
 * servicios comparten una imagen o la variante IPv6 no la cambia. */
export function imagenesCompose(base, ipv6) {
  const salida = new Map();
  for (const [config, location, prefijo] of [[base, 'docker-compose.yml', ''], [ipv6, 'docker-compose.ipv6.yml', 'ipv6-']]) {
    if (!esObjeto(config?.services) || !Object.keys(config.services).length) fallo();
    for (const [servicio, datos] of Object.entries(config.services).sort(([a], [b]) => a.localeCompare(b))) {
      if (!/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,80}$/.test(servicio) || !esObjeto(datos)) fallo();
      if (datos.build != null) continue; // el Dockerfile propio se construye aparte
      const image = datos.image;
      if (!texto(image) || !/^[a-zA-Z0-9][a-zA-Z0-9._:/@-]{0,350}$/.test(image)) fallo();
      if (!salida.has(image)) salida.set(image, { component: prefijo + servicio, location, image });
    }
  }
  return [...salida.values()];
}

export function resumen(items) {
  const counts = Object.fromEntries(SEVERIDADES.map((s) => [s, 0]));
  const scopes = { runtime: 0, toolchain: 0, image: 0 };
  let conCorreccion = 0;
  let revision = 0;
  for (const f of items) {
    counts[f.severity]++;
    scopes[f.scope]++;
    if (f.fixAvailable) conCorreccion++;
    // Alto/critico en producción o crítico en cualquier ámbito no se ignora
    // por el hecho de no tener parche. UNKNOWN exige revisar la clasificación.
    if (f.severity === 'CRITICAL' || f.severity === 'UNKNOWN' ||
        (f.severity === 'HIGH' && f.scope !== 'toolchain')) revision++;
  }
  return { total: items.length, counts, scopes, conCorreccion, revision };
}

function lineaLock(lock, paths) {
  const lineas = lock.split('\n');
  for (const p of paths) {
    const n = lineas.findIndex((l) => l.trimStart().startsWith(`${JSON.stringify(p)}:`));
    if (n >= 0) return n + 1;
  }
  return 1;
}

export function sarif(items, tool, lock = '') {
  if (!['npm-audit', 'trivy-imagenes'].includes(tool)) fallo();
  const rules = [];
  const results = [];
  for (const f of items) {
    const huella = hash(JSON.stringify([f.component, f.package, f.advisory]));
    const ruleId = `${tool}/${huella}`;
    const severidadNumerica = ({ UNKNOWN: '5.0', INFO: '0.1', LOW: '2.0', MEDIUM: '5.0', HIGH: '8.0', CRITICAL: '9.5' })[f.severity];
    const level = ['CRITICAL', 'HIGH'].includes(f.severity) ? 'error' : ['MEDIUM', 'UNKNOWN'].includes(f.severity) ? 'warning' : 'note';
    rules.push({
      id: ruleId,
      shortDescription: { text: `Aviso de dependencia: ${f.package}` },
      defaultConfiguration: { level },
      // Banda de clasificación, no puntuación CVSS calculada.
      properties: { tags: ['security'], 'security-severity': severidadNumerica },
    });
    const text = [
      `Componente: ${f.component} · Paquete: ${f.package} · Aviso: ${f.advisory} · Ámbito: ${f.scope}`,
      `Severidad del escáner: ${f.severity}. Versión/rango afectado: ${f.versions.join(', ') || 'no indicado'}.`,
      f.fixAvailable ? `El escáner indica corrección disponible${f.fixes.length ? ': ' + f.fixes.join(', ') : ''}.${f.majorFix ? ' Requiere evaluar una versión mayor.' : ''}` : 'Sin corrección disponible indicada por el escáner.',
      'Comprobar aplicabilidad al componente, exposición y actualización antes de decidir.',
    ].join('\n');
    results.push({
      ruleId, level, message: { text },
      locations: [{ physicalLocation: { artifactLocation: { uri: f.location }, region: { startLine: f.location === 'package-lock.json' ? lineaLock(lock, f.paths) : 1 } } }],
      partialFingerprints: { primaryLocationLineHash: huella },
    });
  }
  return { version: '2.1.0', $schema: 'https://json.schemastore.org/sarif-2.1.0.json', runs: [{ tool: { driver: { name: tool, rules } }, results }] };
}

function ejecutarNpm(omitDev) {
  const r = spawnSync('npm', ['audit', '--json', '--ignore-scripts', '--package-lock-only', '--audit-level=low', ...(omitDev ? ['--omit=dev'] : [])], {
    encoding: 'utf8', timeout: 120_000, maxBuffer: 32 * 1024 * 1024,
  });
  if (r.error || r.signal || r.status == null) fallo();
  // npm devuelve 1 al detectar avisos; no se imprime stdout ni stderr.
  return [JSON.parse(r.stdout), r.status];
}

function publicarCifras(n) {
  const filas = SEVERIDADES.map((s) => `| ${s} | ${n.counts[s]} |`).join('\n');
  const msg = `## Revisión automática de dependencias\n\n| Nivel | Avisos únicos |\n| --- | ---: |\n${filas}\n\nTotal: ${n.total}. Con corrección indicada: ${n.conCorreccion}. Revisión prioritaria: ${n.revision}.\n\nEl detalle solo se envía al área Security, no al registro público.\n`;
  process.stdout.write(msg);
  if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, msg);
}

function main() {
  const [modo, entrada, salida] = process.argv.slice(2);
  let items, tool, lock = '', destino;
  if (modo === 'lista-imagenes' && entrada && salida) {
    const imagenes = imagenesCompose(JSON.parse(readFileSync(entrada, 'utf8')), JSON.parse(readFileSync(salida, 'utf8')));
    for (const f of imagenes) process.stdout.write(`${f.component}\t${f.location}\t${f.image}\n`);
    return;
  }
  if (modo === 'npm' && entrada && !salida) {
    const [full, statusFull] = ejecutarNpm(false);
    const [runtime, statusRuntime] = ejecutarNpm(true);
    items = combinarNpm(full, statusFull, runtime, statusRuntime);
    lock = readFileSync('package-lock.json', 'utf8');
    tool = 'npm-audit';
    destino = entrada;
  } else if (modo === 'imagenes' && entrada && salida) {
    const filas = readFileSync(entrada, 'utf8').trim().split('\n').map((l) => l.split('\t'));
    if (!filas.length || filas.some((f) => f.length !== 3 || !texto(f[2]))) fallo();
    const componentes = new Set(filas.map((f) => f[0]));
    if (componentes.size !== filas.length || !componentes.has('panel')) fallo();
    items = deduplicar(filas.flatMap(([componente, localizacion, fichero]) =>
      leerImagen(JSON.parse(readFileSync(fichero, 'utf8')), componente, localizacion)));
    tool = 'trivy-imagenes';
    destino = salida;
  } else fallo();
  const n = resumen(items);
  writeFileSync(destino, JSON.stringify(sarif(items, tool, lock)), { mode: 0o600 });
  publicarCifras(n);
  // 0 informe válido, sin prioridad; 2 válido, requiere revisión; 1 incompleto.
  process.exitCode = n.revision ? 2 : 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    main();
  } catch {
    // Un error de red, formato o escritura no se confunde con un informe limpio.
    console.error('Revisión incompleta: no se pudo generar un informe válido. Repetir y revisar el escáner.');
    if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, 'Revisión incompleta: no se generó un informe válido.\n');
    process.exitCode = 1;
  }
}
