// Las pestañas de Área de clientes, que son las mismas de Ajustes (PaginaPestanas): lo escrito sin guardar
// sigue ahí al ir a otra y volver, y pulsar «Atrás» con una ventana abierta no la deja encima de otra pestaña.
import { abrirNavegador } from './recorrer.mjs';

/** `entrar(pagina)` abre la sesión de la administración. Devuelve los fallos, uno por línea. */
export async function pestanasDeAjustes(base, entrar) {
  const navegador = await abrirNavegador();
  const fallos = [];
  try {
    const pagina = await navegador.newPage({ locale: 'es-ES', reducedMotion: 'reduce', viewport: { width: 1280, height: 900 } });
    pagina.setDefaultTimeout(5_000);
    await entrar(pagina);
    await pagina.goto(`${base}/client-area`, { waitUntil: 'networkidle' });
    const abrir = (nombre) => pagina.getByRole('tab', { name: nombre }).click();
    const marca = pagina.getByRole('textbox', { name: 'Nombre de la marca' });
    const nueva = 'Marca sin guardar';

    await marca.fill(nueva);
    await abrir('Claves');
    await marca.waitFor({ state: 'hidden' });
    await abrir('General');
    if ((await marca.inputValue()) !== nueva) fallos.push('/client-area: al cambiar de pestaña se pierde lo escrito sin guardar.');

    await abrir('Claves');
    await pagina.getByRole('button', { name: 'Crear clave' }).first().click();
    const ventana = pagina.getByRole('dialog');
    await ventana.waitFor();
    await pagina.goBack();
    await ventana.waitFor({ state: 'hidden' }).catch(() => fallos.push('/client-area: con una ventana abierta, «Atrás» la deja encima de otra pestaña.'));
  } finally {
    await navegador.close();
  }
  return fallos;
}
