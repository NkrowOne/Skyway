// Recorre un panel de React en Chromium siguiendo sus enlaces y sus pestañas, y mira cada pantalla en cada
// ancho con defectos.mjs y cajas.mjs. No sabe nada del panel: las direcciones y los datos los pone index.mjs.
import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { chromium } from 'playwright-core';
import { MASIVAS, MASIVAS_ESPERADAS, cajasGrandes } from './cajas.mjs';
import { ANCHOS, ESPERADOS, ROTA, comoIphone, defectos } from './defectos.mjs';

const MAX_PANTALLAS = 150;
/** El ancho en el que se abren los menús: el de un iPhone, donde más se aprietan. */
const ANCHO_MENUS = 390;

export const abrirNavegador = () => chromium.launch({
  executablePath: process.env.CHROMIUM_PATH || undefined,
  args: process.getuid?.() === 0 ? ['--no-sandbox'] : [],
});

/**
 * `sesiones`: `{ nombre, entrar(pagina), inicio: [rutas] }`. Devuelve `{ fallos, vistas, menus }`.
 * Una dirección que no se quiere abrir se dice en `omitir`.
 */
export async function recorrer(base, sesiones, { omitir = /$^/, capturas = process.env.PANTALLAS_CAPTURAS } = {}) {
  const navegador = await abrirNavegador();
  /** Cada defecto, con las pantallas donde sale: una cabecera rota se repite en todas y tapa lo demás. */
  const fallos = new Map();
  let vistas = 0;
  let menus = 0;
  if (capturas) await mkdir(capturas, { recursive: true });
  try {
    for (const { nombre, entrar, inicio } of sesiones) {
      const contexto = await navegador.newContext({ locale: 'es-ES', reducedMotion: 'reduce', isMobile: true, hasTouch: true, viewport: { width: ANCHOS[0], height: 900 } });
      const pagina = await contexto.newPage();
      await pagina.setContent(ROTA);
      await pagina.evaluate(comoIphone);
      const deLaRota = await pagina.evaluate(defectos);
      await pagina.setContent(MASIVAS);
      deLaRota.push(...(await pagina.evaluate(cajasGrandes)));
      const ciegos = [...ESPERADOS, ...MASIVAS_ESPERADAS].filter((e) => !deLaRota.some((v) => e.test(v)));
      if (ciegos.length > 0) throw new Error(`La comprobación no ve un fallo puesto a propósito: ${ciegos.join(', ')}.`);

      // React vuelve a pintar al cambiar de ancho.
      const pintada = () => pagina.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
      const mirar = async (donde) => {
        await pagina.evaluate(comoIphone);
        for (const ancho of ANCHOS) {
          await pagina.setViewportSize({ width: ancho, height: 900 });
          await pintada();
          // Donde se desplaza `main`, el documento mide lo que la pantalla. Un texto oculto colocado fuera lo alarga.
          const seVa = await pagina.evaluate(() => {
            const principal = document.querySelector('main');
            return Boolean(principal) && /auto|scroll/.test(getComputedStyle(principal).overflowY) && document.documentElement.scrollHeight > innerHeight + 1;
          });
          // El panel se desplaza dentro de `main` y de los cajones, no en la página: lo que queda por debajo
          // no se ve y no se revisaría. Se abre la ventana hasta que cabe todo.
          const oculto = await pagina.evaluate(() => Math.max(0, ...[...document.querySelectorAll('body *')].filter((el) => /auto|scroll/.test(getComputedStyle(el).overflowY)).map((el) => el.scrollHeight - el.clientHeight)));
          if (oculto > 0) {
            await pagina.setViewportSize({ width: ancho, height: Math.min(900 + oculto, 12_000) });
            await pintada();
          }
          const revisar = async () => [...(await pagina.evaluate(defectos)), ...(await pagina.evaluate(cajasGrandes))];
          let vistos = await revisar();
          // Un fallo cuenta si sigue ahí: justo al cambiar de ancho, lo que React mide (qué pestañas caben) aún
          // está recolocándose, y en un equipo cargado ese instante se tomaba por una pantalla rota.
          if (vistos.length > 0) {
            await pagina.waitForTimeout(250);
            vistos = await revisar();
          }
          if (seVa) vistos.push('el documento es más alto que la pantalla: al llegar al final, el panel entero se desplaza');
          for (const d of vistos) {
            const sitios = fallos.get(d) ?? new Map();
            sitios.set(donde, [...(sitios.get(donde) ?? []), ancho]);
            fallos.set(d, sitios);
          }
          if (capturas && vistos.length > 0) {
            await pagina.screenshot({ path: join(capturas, `${`${nombre} ${donde}`.replace(/[^a-z0-9]+/gi, '-').slice(0, 90)}-${ancho}.png`), fullPage: true });
          }
        }
        await abrirMenus(donde);
        vistas += 1;
      };

      // Los menús «…», abiertos en el móvil: cerrados no se ven, y uno que se abre hacia el lado que no es deja
      // sus iconos fuera de la pantalla. Se abre uno por columna, que las filas de una lista lo repiten.
      const abrirMenus = async (donde) => {
        await pagina.setViewportSize({ width: ANCHO_MENUS, height: 900 });
        await pintada();
        // Con el elemento y no con su posición: una lista que se actualiza cambia cuántos hay.
        const botones = await pagina.locator('button[aria-haspopup="menu"]:visible').elementHandles();
        const columnas = new Set();
        for (const boton of botones) {
          const caja = await boton.boundingBox();
          if (!caja || columnas.has(Math.round(caja.x))) continue;
          columnas.add(Math.round(caja.x));
          await boton.evaluate((el) => el.click());
          await pintada();
          const fuera = await boton.evaluate((el) => {
            const suyo = document.getElementById(el.getAttribute('aria-controls')) ?? el.closest('div:has([role="menu"])')?.querySelector('[role="menu"]');
            const menu = suyo?.getBoundingClientRect();
            return menu ? Math.round(Math.max(-menu.left, menu.right - document.documentElement.clientWidth)) : null;
          });
          if (fuera === null) continue;
          menus += 1;
          if (fuera > 1) {
            const d = `el menú «${await boton.getAttribute('aria-label')}» se sale ${fuera} px de la pantalla`;
            fallos.set(d, (fallos.get(d) ?? new Map()).set(donde, [ANCHO_MENUS]));
          }
          // Con su botón y no con Esc, que cerraría también el cajón donde está el menú y dejaría sus pestañas sin mirar.
          await boton.evaluate((el) => el.click());
          await pintada();
        }
        // Al ancho mayor otra vez: los enlaces y las pestañas que siguen se leen de lo que hay a la vista.
        await pagina.setViewportSize({ width: ANCHOS.at(-1), height: 900 });
        await pintada();
      };

      const listo = async () => {
        await pagina.waitForLoadState('networkidle').catch(() => undefined);
        await pagina.evaluate(() => document.fonts.ready);
      };

      await entrar(pagina);
      const pendientes = [...inicio];
      const conocidas = new Set(pendientes);
      while (pendientes.length > 0) {
        if (vistas > MAX_PANTALLAS * sesiones.length) throw new Error('El recorrido no termina: hay demasiadas pantallas o los enlaces no se acotan bien.');
        const ruta = pendientes.shift();
        const errores = [];
        const anotar = (e) => errores.push(e.message);
        // El panel atrapa el error de una pantalla y pinta un aviso en su lugar: solo queda en la consola.
        const anotarConsola = (m) => m.type() === 'error' && /^Error de render/.test(m.text()) && errores.push(m.text().split('\n')[0]);
        pagina.on('pageerror', anotar);
        pagina.on('console', anotarConsola);
        await pagina.goto(base + ruta, { waitUntil: 'load' });
        await listo();
        await mirar(ruta);
        const destinos = await pagina.evaluate(() => [...document.querySelectorAll('a[href]')].filter((a) => a.origin === location.origin && a.target !== '_blank').map((a) => a.pathname + a.search));
        for (const d of destinos) {
          if (conocidas.has(d) || omitir.test(d)) continue;
          conocidas.add(d);
          pendientes.push(d);
        }
        const pestanas = await pagina.getByRole('tab', { selected: false }).allInnerTexts();
        for (const texto of pestanas) {
          await pagina.getByRole('tab', { name: texto, exact: true }).first().click();
          await listo();
          await mirar(`${ruta}, pestaña «${texto}»`);
        }
        pagina.off('pageerror', anotar);
        pagina.off('console', anotarConsola);
        for (const e of new Set(errores)) fallos.set(`error de JavaScript: ${e}`, new Map([[ruta, []]]));
      }
      await contexto.close();
    }
  } finally {
    await navegador.close();
  }
  const lineas = [...fallos].map(([d, sitios]) => {
    const [[donde, anchos]] = sitios;
    return `${donde}${anchos.length > 0 ? ` a ${anchos.join(', ')} px` : ''}${sitios.size > 1 ? ` y en ${sitios.size - 1} más` : ''}: ${d}.`;
  });
  return { fallos: lineas, vistas, menus };
}
