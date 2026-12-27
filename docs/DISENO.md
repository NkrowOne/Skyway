# Diseño del panel de Skyway: la marca de Nubimio

Skyway sigue llamándose Skyway, pero es un producto de Nubimio y se tiene que
ver a la primera: su letra (Figtree), sus colores y el guion cian. Para no
confundirlo con el panel de Nubimio, lleva el menú azul y el icono cuadrado con
«s_» (decisión de Eduardo, 26-12-2026). El panel y «Skyway Web» (`/web`, el
sencillo que usan los clientes) tienen aspecto claro y oscuro: por defecto, el
del dispositivo.

Fuente de verdad de la marca: el repositorio de Nubimio (`Marca.astro`,
`global.css`, `DESIGN.md`, dirección v14 «Papel y cursor»). Lo que comparten todos los productos
(color, formas, estados, correos y PDF) está en `docs/DISENO.md` de ese repositorio y manda sobre
este documento.

## Dónde vive cada cosa

| Qué | Dónde |
|---|---|
| Aspecto (claro, oscuro o el del dispositivo) | `web/src/tema.ts` (`useAspecto`, clave `skyway-tema`): pone `data-tema` en `<html>` y el `theme-color`. Se cambia en el menú o en «Tu cuenta → Aspecto». |
| Tokens del panel | `web/src/index.css`: cada color se escribe una vez por aspecto (`--c-*`, componentes RGB) en `[data-tema='claro']`, `[data-tema='noche']` y `[data-tema='skyway']` (el menú). De ahí salen las clases de Tailwind, con opacidad (`bg-acc/10`), y las `--color-*` del CSS propio. |
| Tokens de «Skyway Web» | Bloque `.mw` de `web/src/hosting/hosting.css` (`--mw-*`). |
| Gráficas | `--color-chart-1..6` en `index.css`. `chart-1` (CPU) es el cian de marca. |
| Letra | `@fontsource-variable/figtree` 5.3.0 (versión exacta, OFL 1.1), importada en `web/src/main.tsx`. |
| Logotipo y avatar | `web/src/components/Marca.tsx` (`Marca`, `AvatarNubimio`). |
| Iconos | `web/public/`: `favicon.svg`, `favicon.ico`, `apple-touch-icon.png`, `icon-192.png`, `icon-512.png`. |
| Guarda de contraste | `web/scripts/check-contrast.mjs` (`npm run check:contrast -w web`; también al final de `npm run build -w web`). |

`check:contrast` mide con la fórmula de WCAG 2.1 cada par de texto y fondo que
usa la interfaz, en el panel claro, el oscuro, el menú en sus dos versiones y
«Skyway Web» en las suyas (172 pares). Sale con error si uno no llega: 4,5:1 el
texto, 3:1 los gráficos y los bordes de los campos. Si tocas un color, vuelve a
pasarlo.

## Tokens del panel

| Token | Claro | Oscuro | Uso |
|---|---|---|---|
| `bg` | `#f4f4f7` | `#131928` | fondo de página |
| `surface` | `#ffffff` | `#1b2234` | tarjetas y menús |
| `surface2` | `#eef0f4` | `#242c41` | cabecera de lista, al pasar por encima |
| `surface3` | `#e1e4ec` | `#2e3750` | pulsado, botón principal desactivado |
| `line` · `line2` | `#dfe2e9` · `#c9cdd7` | `#2d364b` · `#3f4a63` | raya y borde de botón secundario |
| `ficha` | `#7a8193` | `#717c9a` | borde de los campos (3:1) |
| `txt` · `sub` · `subtle` | `#131928` · `#4b5264` · `#5f6676` | `#f4f4f7` · `#a7aebe` · `#8b93a6` | texto principal, secundario y terciario |
| `acc` · `acc-encima` | `#131928` · `#2a3349` | `#f4f4f7` · `#ffffff` | botón principal, con `text-bg` encima |
| `acc-soft` | `#131928`, subrayado | `#8ad9ec` | enlaces |
| `ok` · `warn` · `err` · `info` | ver «Estados» | ver «Estados» | estados; `*-fondo` y `*-vivo` (el icono) |
| `cursor` | `#0bb5d8` | `#0bb5d8` | guion del logotipo y «aquí estás» |
| `foco` | `#131928` | `#0bb5d8` | anillo de foco |
| `term` | `#0d1220` | `#0d1220` | consola: de noche en los dos aspectos |

El menú y la barra del móvil llevan `data-tema="skyway"`: el azul `#2c4272` en
claro y `#21325a` en oscuro, con `txt`, `sub` y `subtle` propios que llegan a
AA sobre él. Las piezas de dentro usan las mismas clases que el resto. `chart-1..6`
son más hondas en claro que en oscuro, y cada magnitud conserva su color.

Un color escrito a mano en una pantalla no cambia con el aspecto: usa siempre un
token y mira la pantalla en los dos.

## Tokens de «Skyway Web»

Los del aspecto claro, con su contraste. Los del oscuro están en el mismo fichero,
en `[data-tema='noche'] .mw`, con los tonos de la tabla de arriba.

| Token | Valor | Uso | Contraste |
|---|---|---|---|
| `--mw-papel` | `#f4f4f7` | fondo de página | — |
| `--mw-blanco` | `#ffffff` | tarjetas y ventanas | — |
| `--mw-pozo` | `#e9eaf0` | hundido: pastillas, iconos, avisos | — |
| `--mw-raya` | `#dcdfe6` | líneas | — |
| `--mw-raya-2` | `#c9cdd7` | borde de tarjeta y de botón secundario (decorativo) | — |
| `--mw-tinta` | `#131928` | texto, botón principal, foco, enlaces | 15,98 (papel) · 17,54 (blanco) · 14,61 (pozo) |
| `--mw-tinta-2` | `#4b5264` | texto secundario, nombre del producto en la firma | 7,11 · 7,81 · 6,50 |
| `--mw-tinta-3` | `#5f6676` | texto terciario, marcadores de posición | 5,24 · 5,76 · 4,79 |
| `--mw-borde-campo` | `#7a8193` | borde de los campos | 3,90 (blanco) · 3,55 (papel) |
| `--mw-boton` / `--mw-boton-encima` | `#131928` / `#2a3349` | botón principal, con texto blanco | 17,54 / 12,59 |
| `--mw-hoja` sobre `--mw-hoja-bg` | `#1d6b3f` / `#e2f2e7` | en línea | 5,61 (6,51 sobre blanco) |
| `--mw-ambar` sobre `--mw-ambar-bg` | `#85530a` / `#faefd8` | en curso | 5,68 (6,48) |
| `--mw-coral` sobre `--mw-coral-bg` | `#b42318` / `#fdeceb` | problema (el error de Nubimio sobre claro) | 5,75 (6,57); blanco sobre coral 6,57 |
| `--mw-cursor` | `#0bb5d8` | solo el guion del logotipo | 7,20 sobre tinta; sobre papel 2,2: nunca texto |

## Reglas de la marca en el panel

1. **El azul es de Skyway y solo está en el menú**, en la barra del móvil, en el
   icono y en la pantalla de acceso. Nunca en botones, enlaces ni estados: el
   azul de un estado es otro y lleva icono y palabra. Es lo que distingue el
   panel del de Nubimio (menú de noche) y de Mailway (verde).
2. **El cian es el cursor.** `#0bb5d8` solo aparece como el guion del logotipo,
   la marca de «aquí estás» (el guion tras el nombre en el menú, la pestaña
   activa, la fila elegida) y el foco en oscuro. Nunca es relleno ni texto.
   Si en una pantalla hay más de tres o cuatro, sobran.
3. **Un botón principal por pantalla**: tinta con texto blanco en claro y papel
   con tinta en oscuro (`bg-acc text-bg`), peso 600. Desactivado pasa a
   `surface3` con texto `subtle`.
4. **Plano.** Sin degradados, cristal ni sombras de color. Se separa por tono y
   espacio.
5. **Lo elegido se marca con tinta y peso, no con color**: el filtro elegido
   lleva filo de tinta; una fila, un tono más y un filo de 2 px en `cursor`.
6. **Foco visible siempre**: anillo de 2 px en `foco` con 2 px de separación (en
   las pestañas, por dentro, porque su fila recorta).

### Letra

Figtree Variable, alojada en la app (nada de Google Fonts ni CDN; la CSP solo
permite `font-src 'self' data:`). `font-family: 'Figtree Variable', system-ui,
sans-serif`. Pesos: 700 titulares de página y de acceso, 600 botones, 500
etiquetas, enlaces y nombre del producto, 400 texto. Las cifras de tablas, con
`tnum` (`tabular-nums`). La escala de `tailwind.config.js` conserva sus siete
pasos; el tracking negativo fuerte que necesitaba Inter se quitó (Figtree ya
viene apretada): 0 hasta `base` y solo se cierra un poco en `lg`, `xl` y `2xl`.

El texto más pequeño es `micro` (11 px); lo secundario de una fila va en `xs`
(12 px). Las cifras se escriben siempre con `fmtNum`, `fmtPct`, `fmtBytes` o
`fmtCores` (`web/src/utils.ts`): coma decimal, sin ceros de relleno y «50 %» con
su espacio. Nunca `toFixed` en un texto.

### Estados

Una sola escala para todo (decisión de Eduardo, 25-12: «es necesario que todo tenga un
estado CLARO Y CONCISO»). Siempre una ficha de 6 px de radio con fondo suave, un icono vivo y una
palabra en peso 600: nunca un punto solo ni texto suelto, tampoco en las tablas ni en el móvil. Un
dato que no es un estado (rol, tipo) va con `Chip`: solo filo. Un recuento del menú o de una
pestaña, con `Contador`: solo la cifra, en ámbar si espera algo y en rojo si es urgente.

| Tono (`Tone`) | Cuándo | Claro: texto / fondo / icono | Oscuro: texto e icono / fondo | Dibujo |
|---|---|---|---|---|
| `warn` | Espera algo de quien lo lee | `#8a4f00` / `#fcf0dc` / `#c46a00` | `#ebb143` / `#383636` | triángulo |
| `err` | Vencido, suspendido, rechazado, con errores | `#b42318` / `#fdeceb` / `#d92d20` | `#ff7a6e` / `#3b2e3c` | octógono |
| `info` | Avanza o espera a otra persona | `#1f4fa3` / `#e4edfb` / `#2563eb` | `#8ad9ec` / `#2b3c4e` | reloj |
| `ok` | Terminado o funcionando | `#0a6e44` / `#e3f3ea` / `#0e8a52` | `#54c57a` / `#23393e` | círculo con marca |
| `neutral` | Solo inactivo, archivado, anulado o sin empezar | `#4b5264` / `#e9eaf0` / `#4b5264` | `#a7aebe` / `#2f3647` | círculo con guion |

El tono depende de quién lo lee: un presupuesto enviado es `info` para la administración
y «Por aprobar», `warn`, para el cliente. Una parada a propósito es `neutral` («Detenido»);
una que no debía ocurrir, `err` («Interrumpido»). «Sin configurar» es `neutral` solo si es
opcional; si hace falta, «Falta configurar», `warn`. Un estado nuevo necesita su tono:
`web/test/estados.test.ts` lo comprueba.

### Listas

Una lista es una tarjeta con su barra (`BarraLista`), su cabecera (`CabeceraLista`
con `ColumnaOrden`, desde `lg`) y sus filas. Las piezas están en
`web/src/components/listas.tsx`.

- **Primero el quién.** La fila empieza por el nombre (el cliente, el negocio, el
  correo) en `txt`; el número, la fecha y el plan van en gris.
- **El estado se ve siempre.** Con color, icono y palabra (`StatusBadge`),
  también en el móvil. Ver «Estados».
- **Filtros** con `FiltroUnico`: el elegido lleva filo de tinta, la cifra va en gris y la opción que no tiene nada
  no se ofrece.
- **Los datos seguidos** van con `EnLinea`: cada uno baja entero y ninguna línea
  acaba en «·».
- **La fila entera abre**, y lo que no es abrir va en «…» (`MenuFila`). Una acción a la vista
  por fila como mucho: la que toca hacer ahora.
- **Nada repetido.** Lo que es igual en todas las filas se dice una vez, arriba:
  las alertas del mismo tipo van en un bloque (`agruparAlertas`, `web/src/alertas.ts`)
  con su consejo una vez y, debajo, a quién afecta.
- Al dinero se le llama igual en todas partes: «Cobrada» para la administración y
  «Pagada» para el cliente.

### Medidas de casillas y botones

Los altos, la letra y el radio salen de `web/src/medidas.css`, con los mismos
valores que la web de Nubimio y el panel de Mailway (decisión de Eduardo,
26-12-2026: una sola escala). Si cambia uno, cambian los tres ficheros.

| Clase | Con el dedo | Con el ratón | Para qué |
|---|---|---|---|
| `h-campo` (ya en `.input` y `Button`) | 44 px | 40 px | casillas y botones |
| `text-campo` (ya en `.input`) | 16 px | 15 px | lo que se escribe |
| `h-mini` (ya en `Button size="sm"`) | 44 px | 32 px | filtros y acciones de una fila |
| `min-h-fila` | 48 px | 48 px | filas que se abren o se eligen |

Ninguna pantalla escribe un alto propio en una casilla o en un `Button`: lo
comprueba `web/test/medidas.test.ts`.

**La ficha.** Los datos de un formulario van juntos en una hoja, con el rótulo dentro de cada celda y rayas
finas entre ellas (`web/src/ficha.css`), igual que en la web de Nubimio y en Mailway. `Field` pone la clase
`celda`; una rejilla en la que todo son celdas se une sin hacer nada más. La raya es `--color-ficha` (3:1). Las casillas con un botón al lado y
los filtros conservan su borde.

**Ninguna caja masiva.** Ni casillas, ni opciones, ni filas de lista con aire de más (Eduardo, 26-12-2026).
Lo mide `scripts/pantallas/cajas.mjs` en cada pantalla, con el mismo fichero en los tres repositorios.

**El tamaño según la pantalla.** Hasta 1920 px, el de siempre; de ahí a 2560 crece sin saltos hasta el
115 %, como con un zoom. Sale de la letra de `html` (`medidas.css`), así que una medida nueva va en `rem`,
nunca en píxeles (salvo bordes, sombras y filetes de hasta 3 px): lo comprueba la misma prueba.

### Radios

| Pieza | Radio | Clase |
|---|---|---|
| Piezas pequeñas (kbd, iconos de copiar) | 8 px | `rounded-md` |
| Controles: campos, botones, segmentados, filas de menú | 10 px | `rounded-lg` |
| Tarjetas y menús | 16 px | `rounded-xl` |
| Diálogos, barra de guardar, tarjetas de acceso | 20 px | `rounded-2xl` |
| Estados, etiquetas y contadores | 6 px | `rounded-chip` |
| Interruptores y avatares | 999 px | `rounded-full` |

Los botones del panel son de 10 px, no pastilla: se probó la pastilla y en las
pantallas convivía con decenas de botones de icono y controles propios de las
páginas que son de 10 px, junto a los campos; la mezcla se leía como descuido.
En «Skyway Web», que tiene un solo juego de botones (`.mw-btn`), sí son
pastilla, como en la web de Nubimio: campos 10 px, filas 16 px, tarjetas y
ventanas 20 px.

## Cómo se firma

- **En el panel**: `MarcaSkyway` (`components/Marca.tsx`), la «s_», «Skyway» en
  grande y «de Nubimio» debajo. La letra y el guion tienen las medidas del logotipo «n_»
  de Nubimio (Eduardo, 26-12-2026). En el menú van sueltos, en blanco sobre el azul
  (`enMenu`); en el acceso, dentro del cuadrado azul. El guion es
  `<rect … fill="#0bb5d8"/>` sin radio. Nombre accesible «Skyway, de Nubimio» y
  `translate="no"`.
- **Las medidas del menú** son las mismas en Mailway y en el panel de Nubimio: `docs/DISENO.md` de Nubimio, «El menú
  lateral». Se cambian en los tres a la vez.
- **El logotipo de Nubimio** va en la cabecera del menú, tras el nombre: «Skyway / de nubimio_».
- **En lo que ve un cliente** («Skyway Web», la página de estado): la firma de
  Nubimio, `Marca`: «nubimio_» y el nombre del producto en peso 500.
- **«Skyway Web»**: «nubimio_ Skyway Web», letras en tinta y nombre en tinta 2.
- **Página pública de estado**: la ven los clientes de los clientes, así que no
  lleva marca salvo donde ya había firma: el pie dice «Servicio de nubimio_».
- **Título del navegador**: «Skyway · Nubimio»; «Skyway Web · Nubimio» en el
  panel sencillo. La página de estado conserva «Estado — <proyecto>».
- **Iconos**: `apple-touch-icon.png` e `icon-*.png`, el logotipo en su cuadrado azul;
  `favicon.svg` (y `.ico` de respaldo), la misma «s_» más gruesa, para leerse a 16 px; `theme-color` `#2c4272`, o `#21325a` en oscuro. Los sirve `@fastify/static` desde
  `web/dist` como el resto de ficheros raíz.
