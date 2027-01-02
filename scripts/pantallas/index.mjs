#!/usr/bin/env node
// Las pantallas del panel en el móvil y en la tableta: arranca Skyway sin Docker, crea clientes con
// nombres e importes normales y extremos y abre cada pantalla como administración y como cliente. Falla si algo se superpone, se corta, se sale o desplaza la página en horizontal,
// y si las pestañas de los ajustes pierden lo escrito (pestanas.mjs).
//
//   npm run build -w web && npm run pantallas
//
// Con PANTALLAS_CAPTURAS=<carpeta>, deja ahí una captura de cada fallo. Chromium: el de Playwright
// (npx playwright-core install chromium) o el de CHROMIUM_PATH.
import { execFile, spawn } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { pestanasDeAjustes } from './pestanas.mjs';
import { recorrer } from './recorrer.mjs';

const RAIZ = resolve(import.meta.dirname, '../..');
if (!existsSync(join(RAIZ, 'web/dist/index.html'))) {
  console.error('Falta la web compilada: npm run build -w web.');
  process.exit(2);
}

const puerto = await new Promise((listo) => {
  const s = createServer().listen(0, '127.0.0.1', () => {
    const { port } = s.address();
    s.close(() => listo(port));
  });
});
const base = `http://127.0.0.1:${puerto}`;
const datos = await mkdtemp(join(tmpdir(), 'pantallas-'));
const registro = [];
const dondeCorre = {
  cwd: join(RAIZ, 'server'),
  // Sin Docker (un socket que no existe) ni nada de la máquina: no crea contenedores ni sale a internet.
  env: {
    PATH: process.env.PATH, HOME: datos, DATA_DIR: datos, HOST: '127.0.0.1', PORT: String(puerto),
    DOCKER_SOCK: join(datos, 'sin-docker.sock'), SKYWAY_AI_PRICES_SYNC: 'off',
  },
};
const servidor = spawn(process.execPath, ['--import', 'tsx', 'src/index.ts'], dondeCorre);
for (const salida of [servidor.stdout, servidor.stderr]) salida.on('data', (d) => registro.push(String(d)));

// Las pantallas sin datos en la dirección salen de las rutas de la web: una nueva se revisa sin apuntarla aquí.
// El menú está cerrado al entrar, así que siguiendo enlaces no se llegaría a todas.
const RUTAS = [...readFileSync(join(RAIZ, 'web/src/App.tsx'), 'utf8').matchAll(/<Route path="(\/[^":*]*)"/g)].map((m) => m[1]);
if (RUTAS.length < 15) throw new Error('No se han encontrado las rutas en web/src/App.tsx.');
const presupuestos = [];
const aprobaciones = [];

const CLAVE = 'prueba-de-pantallas-1';
const ADMIN = { email: 'administracion@pantallas.test' };
// Casi tan largos como se admiten y con palabras sin sitio por donde partir.
const CLIENTES = [
  { nombre: 'Panadería Luna', contacto: 'Ana García', correo: 'ana@panaderia-luna.test', web: 'panaderia-luna', unidad: 12000 },
  {
    nombre: 'ElectrodomesticosYSuministrosIndustriales.com, Sociedad Cooperativa Andaluza',
    contacto: 'Maximiliana Fernández de Córdoba y Bustamante-Etxeberria',
    correo: 'administracion.facturacion.proveedores@electrodomesticosysuministrosindustriales.test',
    web: 'electrodomesticosysuministrosindustriales',
    unidad: 9876543,
  },
];

/** Una sesión propia de la API. */
function sesion() {
  let cookie = '';
  return async (metodo, ruta, cuerpo) => {
    const r = await fetch(base + ruta, {
      method: metodo,
      headers: { ...(cuerpo ? { 'Content-Type': 'application/json' } : {}), Cookie: cookie },
      body: cuerpo ? JSON.stringify(cuerpo) : undefined,
    });
    const texto = await r.text();
    if (!r.ok) throw new Error(`${metodo} ${ruta} responde ${r.status}: ${texto.slice(0, 300)}`);
    const puesta = r.headers.getSetCookie()[0];
    if (puesta) cookie = puesta.split(';')[0];
    return texto ? JSON.parse(texto) : {};
  };
}

const entrarPor = (ruta, cuerpo) => async (pagina) => {
  await pagina.goto(`${base}/login`);
  const estado = await pagina.evaluate(async ([r, c]) => (await fetch(r, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(c) })).status, [ruta, cuerpo]);
  if (estado !== 200) throw new Error(`${ruta} responde ${estado} a ${cuerpo.email}.`);
};

let codigo = 0;
try {
  for (let i = 0; ; i++) {
    if (await fetch(`${base}/api/health`).then((r) => r.ok, () => false)) break;
    if (i > 150 || servidor.exitCode !== null) throw new Error('Skyway no arranca.');
    await new Promise((r) => setTimeout(r, 200));
  }
  const api = sesion();
  await api('POST', '/api/auth/setup', { email: ADMIN.email, password: CLAVE });
  await api('PUT', '/api/billing/profile', {
    companyName: 'Empresa de prueba', taxId: 'B12345674', address: 'Calle de Prueba 1, 28001 Madrid', email: 'facturas@pantallas.test',
    iban: 'ES9121000418450200051332', accountHolder: 'Empresa de prueba',
  });
  await api('POST', '/api/plans', { name: 'Plan de prueba', price_cents: 1000 });
  await api('POST', '/api/products', { name: 'Desarrollo a medida, hora', category: 'web', taxRate: 21, billingModel: 'flat_one_off', priceCents: 6000, changeMinutes: 60 });
  for (const c of CLIENTES) {
    const { product } = await api('POST', '/api/products', { name: `Mantenimiento de ${c.web}`, category: 'web', taxRate: 21, billingModel: 'subscription', interval: 'monthly', priceCents: c.unidad, changeMinutes: 15 });
    const { workspace } = await api('POST', '/api/clients/onboard', {
      account: { name: c.nombre, taxId: 'B12345674', address: 'Calle Mayor 1, 28001 Madrid', country: 'ES', contactName: c.contacto },
      owner: { email: c.correo, sendWelcome: false },
    });
    // El alta no pone contraseña: la crea el cliente con el enlace de un correo que aquí no sale.
    const { users } = await api('GET', '/api/users');
    await api('PATCH', `/api/users/${users.find((u) => u.email === c.correo).id}`, { password: CLAVE });
    await api('POST', `/api/workspaces/${workspace.id}/subscriptions`, { productId: product.id });
    await api('POST', `/api/workspaces/${workspace.id}/charges`, { label: `Trabajos en ${c.web}`, amountCents: c.unidad });
    // Una factura en cada estado: borrador, emitida y cobrada.
    for (const estado of [null, 'issued', 'paid']) {
      const { invoice } = await api('POST', `/api/workspaces/${workspace.id}/invoices`, { lines: [{ label: `Web de ${c.web}.test`, unitCents: c.unidad, taxRate: 21 }] });
      if (estado) await api('PATCH', `/api/invoices/${invoice.id}`, { status: 'issued' });
      if (estado === 'paid') await api('PATCH', `/api/invoices/${invoice.id}`, { status: 'paid', paymentMethod: 'bank_transfer' });
    }
    // Más de lo incluido: la ficha enseña los minutos, el exceso y su pago único.
    for (const [motivo, minutos] of [[null, 95], ['fallo', 20]]) {
      await api('POST', `/api/workspaces/${workspace.id}/minutos`, { concepto: 'cambio', minutos, motivo, detalle: `https://${c.web}.test/catalogo`, referencia: `pantallas-${minutos}` });
    }
    const { project } = await api('POST', '/api/projects', { name: c.web, workspaceId: workspace.id });
    await api('POST', `/api/projects/${project.id}/services`, { name: c.web.slice(0, 40), type: 'image', image: `registro.${c.web}.test/web:1.27-alpine` });
    await api('POST', `/api/projects/${project.id}/services`, { name: 'base-de-datos', type: 'database', template: 'postgres' });
    const linea = (period) => ({ label: `Web de ${c.web}.test`, description: `https://${c.web}.test/documentacion`, qty: 1, unitCents: c.unidad, taxRate: 21, period });
    const { quote } = await api('POST', '/api/quotes', {
      workspaceId: workspace.id, customerName: c.nombre, contactName: c.contacto, email: c.correo, title: `Web y mantenimiento de ${c.web}`,
      lines: [linea('once'), linea('monthly'), linea('yearly')],
    });
    await api('POST', `/api/quotes/${quote.id}/send`, { sendEmail: false });
    presupuestos.push(`/quotes/${quote.id}/edit`);
    const { id } = await api('POST', '/api/aprobaciones', { accion: 'documento_legal', datos: { documento: 'encargo', version: `1.${aprobaciones.length}`, url: `https://${c.web}.test/legal/encargo` }, nota: `Lo pide ${c.contacto}: https://${c.web}.test/documentacion` });
    aprobaciones.push(`/approvals?id=${id}`);
  }
  const sembrado = await promisify(execFile)(process.execPath, ['--import', 'tsx', '../scripts/pantallas/whatsapp.ts'], dondeCorre);
  const conversaciones = JSON.parse(sembrado.stdout.trim().split('\n').at(-1));

  const { fallos, vistas, menus } = await recorrer(base, [
    { nombre: 'administración', entrar: entrarPor('/api/auth/login', { email: ADMIN.email, password: CLAVE }), inicio: [...RUTAS, '/whatsapp?ver=ajustes', '/whatsapp?ver=ajustes&de=conexion', ...conversaciones, ...presupuestos, ...aprobaciones] },
    ...CLIENTES.map((c) => ({ nombre: c.web, entrar: entrarPor('/api/auth/login', { email: c.correo, password: CLAVE }), inicio: RUTAS })),
    { nombre: 'sin sesión', entrar: async () => undefined, inicio: ['/login', '/acceso', '/crear-contrasena'] },
  ], { omitir: /^\/(api|gw|webhooks)\// });
  fallos.push(...(await pestanasDeAjustes(base, entrarPor('/api/auth/login', { email: ADMIN.email, password: CLAVE }))));
  if (fallos.length > 0) {
    codigo = 1;
    console.error(`${fallos.length} fallos en ${vistas} pantallas:`);
    for (const f of fallos) console.error(`  - ${f}`);
  } else console.log(`${vistas} pantallas revisadas en el móvil y en la tableta, y ${menus} menús abiertos: ninguno se rompe.`);
} catch (e) {
  codigo = 1;
  console.error(e.message, `\n${registro.join('').split('\n').filter((l) => /"level":[56]0/.test(l)).slice(-20).join('\n')}`);
} finally {
  servidor.kill();
  await rm(datos, { recursive: true, force: true });
}
process.exit(codigo);
