# Diseño del panel de Skyway: la marca de Nubimio

Skyway sigue llamándose Skyway, pero es un producto de Nubimio y se tiene que
ver a la primera: el logotipo «nubimio_», su letra (Figtree) y sus colores. El
panel principal es oscuro («la noche de Nubimio», el oscuro de la banda del
software de su web); el panel sencillo «Skyway Web» (`/web`), que usan los
clientes, es claro (el papel de Nubimio).

Fuente de verdad de la marca: el repositorio de Nubimio (`Marca.astro`,
`global.css`, `DESIGN.md`, dirección v14 «Papel y cursor»). Lo que comparten todos los productos
(color, formas, estados, correos y PDF) está en `docs/DISENO.md` de ese repositorio y manda sobre
este documento.

## Dónde vive cada cosa

| Qué | Dónde |
|---|---|
| Tokens del panel (oscuro) | `web/tailwind.config.js` (`theme.extend.colors`) y `:root` de `web/src/index.css` (`--color-*`). Están duplicados a propósito: Tailwind los necesita para las clases con opacidad (`bg-acc/10`, `border-line/80`) y el CSS propio para `var()` y `color-mix()`. Valores en hexadecimal en los dos sitios. |
| Tokens de «Skyway Web» (claro) | Bloque `.mw` de `web/src/hosting/hosting.css` (`--mw-*`). |
| Gráficas | `--color-chart-1..6` en `index.css`. `chart-1` (CPU) es el cian de marca. |
| Letra | `@fontsource-variable/figtree` 5.3.0 (versión exacta, OFL 1.1), importada en `web/src/main.tsx`. |
| Logotipo y avatar | `web/src/components/Marca.tsx` (`Marca`, `AvatarNubimio`). |
| Iconos | `web/public/`: `favicon.svg`, `favicon.ico`, `apple-touch-icon.png`, `icon-192.png`, `icon-512.png`. |
| Guarda de contraste | `web/scripts/check-contrast.mjs` (`npm run check:contrast -w web`; también al final de `npm run build -w web`). |

`check:contrast` comprueba primero que Tailwind e `index.css` dicen lo mismo y
después mide con la fórmula de WCAG 2.1 cada par de la tabla de abajo. Sale con
error si algo no llega. Si tocas un color, cámbialo en los dos sitios y vuelve a
pasarlo.

## Tokens del panel (la noche)

Ratios medidos por `check:contrast`. «AA» es 4,5:1 para texto; los gráficos y
los bordes de componentes necesitan 3:1.

| Token | Valor | Uso | Contraste |
|---|---|---|---|
| `bg` | `#131928` | noche: fondo de página | — |
| `surface` | `#1b2234` | noche 2: tarjetas, barra, menús | — |
| `surface2` | `#242c41` | noche 3: superficie elevada, hover, fila activa del menú | — |
| `surface3` | `#2e3750` | pulsado, fila elegida, botón principal desactivado | — |
| `line` | `#2d364b` | raya de la noche | — |
| `line2` | `#3f4a63` | borde acentuado, carril del interruptor apagado | — |
| `txt` | `#f4f4f7` | texto principal | 15,98 (bg) · 14,44 (surface) · 12,66 (surface2) · 10,76 (surface3) |
| `sub` | `#a7aebe` | texto secundario | 7,88 · 7,13 · 6,25 · 5,31 |
| `subtle` | `#8b93a6` | terciario, marcadores de posición | 5,70 · 5,15 · 4,51 · 3,84 (surface3, ≥ 3) · 6,07 (term) |
| `acc` | `#f4f4f7` | superficie de acción: botón principal (tinta encima) | tinta sobre `acc`: 15,98 |
| `acc-soft` | `#8ad9ec` | enlaces e iconos de acento sobre la noche | 11,04 · 9,98 · 8,74 · 7,43 |
| `info` | `#8ad9ec` | informativo (la misma familia que `acc-soft`) | igual que `acc-soft` |
| `ok` | `#54c57a` | correcto | 8,05 · 7,28 · 6,38 · 5,42 |
| `warn` | `#ebb143` | aviso | 9,11 · 8,23 · 7,21 · 6,13 |
| `err` | `#ff7a6e` | error (el error de Nubimio sobre noche) | 6,90 · 6,23 · 5,46 · 4,64 |
| `term` | `#0d1220` | fondo de la consola, más hondo que la noche | `txt` 17,01 · `subtle` 6,07 · `err` 7,35 |
| `term2` | `#131928` | cromo de la consola | — |
| `cursor` | `#0bb5d8` | cian de marca: guion del logo, foco y «aquí estás» | 7,20 · 6,50 · 5,70 · 4,84 (gráfico, ≥ 3) |

Ajustes medidos respecto a los valores de partida:

- `subtle` se queda en el valor de partida, `#8b93a6`: sobre `surface2` da
  4,51:1, justo en AA. Es el par más ajustado de la tabla; si se aclara
  `surface2`, hay que aclarar `subtle` a la vez.
- `ok` y `warn` son los de antes pasados a hexadecimal (`oklch(74% 0.15 152)` y
  `oklch(79.5% 0.14 80)`): dan AA sobre todas las superficies nuevas.
- `err` pasa a `#ff7a6e` (el de Nubimio sobre noche): el anterior (`oklch(65.5% 0.195 25)`)
  daba 3,99:1 sobre `surface2`.
- En `surface3` (fila elegida o pulsada) el texto principal y el secundario
  siguen en AA; `subtle` y los semánticos se aceptan a 3:1 porque ahí
  acompañan a algo que ya se leyó antes de elegirlo.

## Tokens de «Skyway Web» (el papel)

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

1. **El cian es el cursor.** `#0bb5d8` solo aparece como el guion del logotipo,
   el anillo de foco y la marca de «aquí estás» (el guion tras el nombre en el menú, la
   pestaña activa, la línea abierta de la consola, la fila elegida de una
   lista). Nunca es relleno ni color de texto. Pocos a la vista: si en una
   pantalla hay más de tres o cuatro, sobran. Para enlaces e iconos de acento
   sobre la noche está `acc-soft`, el cian aclarado.
2. **La acción es clara.** El botón principal es papel con tinta encima
   (`bg-acc text-bg`), peso 600; al pasar, blanco. Nunca texto blanco sobre
   `acc`. Desactivado no se transparenta: pasa a `surface3` con texto `subtle`.
   En «Skyway Web» es al revés: tinta con texto blanco y, al pasar, `#2a3349`.
3. **Plano.** Sin degradados, sin cristal (`backdrop-blur`), sin grano y sin
   sombras teñidas. Se separa por tono y espacio. Las clases `.lit`,
   `.lit-alto` y `.lit-bajo` se conservan vacías para no tocar los sitios que
   las nombran. Las sombras que quedan son negras y solo en lo que flota.
4. **Lo elegido se marca con el cursor, no con color.** Interruptor encendido:
   carril claro con el botón en tinta; apagado: carril `line2` con el botón
   gris. Casillas con `accent-acc` (claro con la marca en tinta). Filas
   elegidas: un tono más claro y un filo de 2 px en `cursor`.
5. **Foco visible siempre**: anillo de 2 px en `cursor` con 2 px de separación
   (en las pestañas, por dentro, porque su fila recorta). Los campos enfocados
   cambian el borde a `cursor`. En «Skyway Web» el foco es tinta.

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
estado CLARO Y CONCISO»). Siempre una cápsula con fondo y texto del color, un icono y una
palabra: nunca un punto solo ni texto suelto, tampoco en las tablas ni en el móvil. Un
dato que no es un estado (rol, tipo, filtro, contador) va con `Chip`, sin color de estado.

| Tono (`Tone`) | Cuándo | Texto / fondo | Contraste | Icono |
|---|---|---|---|---|
| `warn` | Espera algo de quien lo lee | `#ebb143` / `#383636` | 6,23 | triángulo |
| `err` | Vencido, suspendido, rechazado, con errores | `#ff7a6e` / `#3b2e3c` | 5,03 | octógono |
| `info` | Avanza o espera a otra persona | `#8ad9ec` / `#2b3c4e` | 7,11 | reloj |
| `ok` | Terminado o funcionando | `#54c57a` / `#23393e` | 5,59 | círculo con marca |
| `neutral` | Solo inactivo, archivado, anulado o sin empezar | `#a7aebe` / `#2f3647` | 5,43 | círculo con guion |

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
- **El estado se ve siempre.** Cápsula con color, icono y palabra (`StatusBadge`),
  también en el móvil. Ver «Estados».
- **Filtros** con `FiltroUnico`: la cifra en gris, y la opción que no tiene nada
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
| Chips, pastillas de estado, interruptores | 999 px | `rounded-full` |

Los botones del panel son de 10 px, no pastilla: se probó la pastilla y en las
pantallas convivía con decenas de botones de icono y controles propios de las
páginas que son de 10 px, junto a los campos; la mezcla se leía como descuido.
En «Skyway Web», que tiene un solo juego de botones (`.mw-btn`), sí son
pastilla, como en la web de Nubimio: campos 10 px, filas 16 px, tarjetas y
ventanas 20 px.

## Cómo se firma

- **Firma**: logotipo «nubimio_» y, al lado, el nombre del producto en texto,
  peso 500, en `sub` (o tinta 2 en claro): «nubimio_ Skyway». Componente
  `Marca` (`components/Marca.tsx`): las letras van en línea con
  `fill="currentColor"` y el guion es `<rect … fill="#0bb5d8"/>` sin radio.
  El nombre se apoya en la línea base de las letras, no en el guion. Nombre
  accesible «Nubimio Skyway» y `translate="no"`.
- **Tamaños**: barra superior, 19 px de alto; acceso, instalación y `/acceso`,
  28–30 px, centrada sobre la tarjeta.
- **Móvil**: dentro de una página, en la barra solo cabe el avatar
  (`AvatarNubimio`: círculo noche con la «n» y el guion). En el inicio se ve
  la firma entera.
- **«Skyway Web»**: «nubimio_ Skyway Web», letras en tinta y nombre en tinta 2.
- **Página pública de estado**: la ven los clientes de los clientes, así que no
  lleva marca salvo donde ya había firma: el pie dice «Servicio de nubimio_».
- **Título del navegador**: «Skyway · Nubimio»; «Skyway Web · Nubimio» en el
  panel sencillo. La página de estado conserva «Estado — <proyecto>».
- **Iconos**: `favicon.svg` (y `.ico` de respaldo), `apple-touch-icon.png`,
  `icon-192.png`; `theme-color` `#131928`. Los sirve `@fastify/static` desde
  `web/dist` como el resto de ficheros raíz.
