/**
 * Pinta todos los tipos de correo de marca con datos de ejemplo, para que
 * Diseño los revise antes de que lleguen a nadie (`docs/CORREOS.md`). No envía
 * nada ni abre la base de datos: usa `renderBrandMail` con un contexto de marca
 * fijo y las muestras de `scripts/correos/`.
 *
 *   npm run capturas-correos -w server -- <carpeta> [--capturas]
 *
 * (con Playwright global: `NODE_PATH=$(npm root -g)` delante)
 *
 * Por cada correo escribe `<id>.html` (el logotipo como `data:`, solo aquí:
 * el correo real lo lleva incrustado por `cid:`) y `<id>.txt` con el asunto y
 * el texto plano. Con `--capturas` y Playwright instalado, además
 * `<id>-600-claro.png`, `-600-oscuro`, `-600-gmail` (su modo oscuro, que
 * invierte los colores pero no las imágenes), `-600-android` (solo cambia lo
 * claro) y lo mismo a 390 y a 320. Termina
 * con error si algún correo es más ancho que la pantalla.
 */
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { ContextoMarca, renderBrandMail } from '../src/brandmail';
import { LOGO_POR_DEFECTO_PNG } from '../src/logomarca';
import { MUESTRAS as A } from './correos/muestras-a';
import { MUESTRAS as B } from './correos/muestras-b';
import { ANDROID_OSCURO, GMAIL_OSCURO } from './gmail-oscuro';

/** Datos de ejemplo del pie: en un envío real salen de los ajustes y del perfil fiscal. */
const CONTEXTO: ContextoMarca = {
  brand: 'Nubimio',
  logo: LOGO_POR_DEFECTO_PNG,
  activity: 'Webs, correo profesional y agentes de IA',
  address: '[Dirección de la oficina, del perfil fiscal]',
  publicUrl: 'https://nubimio.com',
  supportEmail: 'hola@nubimio.com',
  whatsapp: '[Número público de Ajustes → WhatsApp]',
};

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const carpeta = args.find((a) => !a.startsWith('--'));
  if (!carpeta) {
    console.error('Uso: npm run capturas-correos -w server -- <carpeta> [--capturas]');
    process.exit(1);
  }
  fs.mkdirSync(carpeta, { recursive: true });
  const ficheros: { id: string; html: string }[] = [];
  for (const m of [...A, ...B]) {
    const { subject, ...msg } = m.msg;
    const { html, text, imagenes } = renderBrandMail(msg, CONTEXTO);
    const visible = imagenes.reduce((h, i) => h.replaceAll(`cid:${i.cid}`, `data:image/png;base64,${i.content.toString('base64')}`), html);
    const ruta = path.join(carpeta, `${m.id}.html`);
    fs.writeFileSync(ruta, visible);
    fs.writeFileSync(path.join(carpeta, `${m.id}.txt`), `Asunto: ${subject}\n\n${text}\n`);
    ficheros.push({ id: m.id, html: path.resolve(ruta) });
  }
  console.log(`${ficheros.length} correos en ${carpeta}`);
  if (!args.includes('--capturas')) return;

  let chromium: { launch: () => Promise<any> };
  try {
    // Opcional: no es una dependencia de Skyway. Solo donde ya está instalado
    // (`require` respeta NODE_PATH, por si está instalado de forma global).
    chromium = createRequire(path.resolve('package.json'))('playwright').chromium;
  } catch {
    console.error('Playwright no está instalado: solo se han escrito el HTML y el texto.');
    return;
  }
  const navegador = await chromium.launch();
  const anchos: string[] = [];
  try {
    const pintar = async (ancho: number, modo: 'claro' | 'oscuro' | 'gmail' | 'android'): Promise<void> => {
      const pagina = await navegador.newPage({ viewport: { width: ancho, height: 800 }, colorScheme: modo === 'oscuro' ? 'dark' : 'light', deviceScaleFactor: 1 });
      for (const f of ficheros) {
        await pagina.goto(`file://${f.html}`);
        const real = Number(await pagina.evaluate('document.documentElement.scrollWidth'));
        if (modo === 'claro' && real > ancho) anchos.push(`${f.id}: ${real} px en una pantalla de ${ancho}`);
        if (modo === 'gmail') await pagina.evaluate(GMAIL_OSCURO);
        if (modo === 'android') await pagina.evaluate(ANDROID_OSCURO);
        await pagina.screenshot({ path: path.join(carpeta, `${f.id}-${ancho}-${modo}.png`), fullPage: true });
      }
      await pagina.close();
    };
    for (const modo of ['claro', 'oscuro', 'gmail', 'android'] as const) await Promise.all([600, 390, 320].map((ancho) => pintar(ancho, modo)));
  } finally {
    await navegador.close();
  }
  console.log('Capturas hechas.');
  if (anchos.length > 0) {
    console.error(`Correos más anchos que la pantalla:\n${anchos.join('\n')}`);
    process.exitCode = 1;
  }
}

void main();
