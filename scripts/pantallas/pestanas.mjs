// Las pestañas de Área de clientes, que son las mismas de Ajustes (PaginaPestanas): lo escrito sin guardar
// sigue ahí al ir a otra y volver, y pulsar «Atrás» con una ventana abierta no la deja encima de otra pestaña.
// Y lo que se está usando no se mueve: ni la casilla que se marca ni el campo plegado que se vacía.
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

    await pagina.goto(`${base}/client-area#recomendaciones`, { waitUntil: 'networkidle' });
    const extras = pagina.locator('#recomendaciones details');
    await extras.locator('summary').click();
    const casillas = extras.getByRole('checkbox');
    await casillas.first().waitFor();
    const antes = await casillas.count();
    await casillas.first().click();
    if ((await casillas.count()) !== antes) fallos.push('/client-area: al marcar un servicio de web, su casilla cambia de sitio.');

    await pagina.goto(`${base}/settings#avisos`, { waitUntil: 'networkidle' });
    await pagina.getByText('Incidencias de GitHub').click();
    const repositorio = pagina.getByRole('textbox', { name: 'Repositorio privado' });
    await repositorio.fill('empresa/avisos');
    await repositorio.fill('');
    // Se cerraría con una animación: se le da tiempo antes de darlo por bueno.
    await repositorio.waitFor({ state: 'hidden', timeout: 500 }).then(() => fallos.push('/settings: al vaciar un campo plegado, su apartado se cierra.'), () => undefined);
  } finally {
    await navegador.close();
  }
  return fallos;
}
