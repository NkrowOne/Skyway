---
name: anti-muletillas
description: |
  Quita las muletillas de IA de los textos en español de Skyway (interfaz, mensajes
  del servidor, avisos, registro de despliegue, FAQ, asistente y documentación) sin
  cambiar lo que dicen. Úsala al escribir o revisar cualquier texto que vaya a leer
  una persona: títulos «X y por qué», contrastes «no es X, es Y», rayas, triadas,
  dos puntos escenificados, cierres efectistas, palabras de venta y muletillas
  coloquiales.
license: MIT
metadata:
  version: "1.0.0"
  basada-en: "humanizer 4.0.0 (Siqi Chen, MIT), adaptada al español y a Skyway"
---

# Anti-muletillas: textos de Skyway sin tics de IA

Un modelo de lenguaje escribe la opción que vale para cualquier lector y cualquier
tema; una persona escribe para uno. Las muletillas de abajo son esa opción por
defecto: anuncian la importancia de algo en vez de dar el dato, meten ritmo de
plantilla (tres de todo, rayas por todas partes) o venden en vez de describir.

Esta skill complementa `docs/ESTILO-TEXTOS.md` (registro, tuteo, terminología),
que sigue mandando. Cada frase que se queda tiene que añadir algo que el lector
no tenía.

## Alcance

Se aplica a todo texto que lee una persona: etiquetas, botones, títulos,
descripciones, placeholders, avisos, errores del servidor, líneas de registro,
alertas, correos, FAQ, respuestas del asistente, textos de diagnóstico y la
documentación de `docs/`. **No** se aplica a identificadores, claves, rutas,
valores de configuración ni a comentarios del código (estos explican el porqué
para quien programa: se limpian solo si se tocan por otro motivo).

## Cómo trabajar

1. **Localiza.** `node .claude/skills/anti-muletillas/muletillas.mjs <archivos o carpetas>`
   lista las sospechas claras. Es un filtro grueso: lee además el texto entero,
   porque las triadas, los cierres y las frases que no añaden nada no se detectan
   con expresiones regulares.
2. **Reescribe.** Conserva todos los datos: nombres, números, rutas, comandos,
   pasos y advertencias. Di cada cosa de forma directa. Si una frase sigue rara,
   reescribe la idea entera en vez de parchear la expresión marcada.
3. **Comprueba.** Que no se ha perdido ni cambiado ningún dato. Que se respeta la
   terminología fija de `CLAUDE.md` y de `docs/ESTILO-TEXTOS.md` (en el cambio de
   dominio, por ejemplo, «prepublicación», «redirección», «dar de baja»). Que las
   pruebas que comparan el texto exacto se actualizan con el texto nuevo.
4. **No cambies** la lógica, las claves de traducción, los nombres de rutas ni de
   pestañas existentes.

## Patrones

Los de la sección A bastan con una aparición. Los marcados *débil* necesitan
otras señales cerca antes de tocarlos.

### A. Escenificar en vez de decir

**1. «X y por qué», «qué pasa y cómo arreglarlo».** Un título que anuncia que va
a explicar. Nombra lo que hay.
- ✗ «Lo que llevas este mes y por qué» → ✓ «Consumo de este mes»
- ✗ «Qué ha fallado y cómo solucionarlo» → ✓ «Causa del fallo»

**2. «No es X, es Y», «no solo X, sino Y», «sin X» como cola.** La mitad negativa
niega algo que nadie ha dicho para que la positiva parezca más grande. Afirma Y.
Mantén el contraste solo si corrige una idea que el lector sí tiene o si las dos
mitades informan.
- ✗ «No es un error del servidor, es la configuración del dominio.» → ✓ «El dominio está mal configurado.»
- ✗ «Despliega en segundos, sin complicaciones.» → ✓ «El despliegue tarda unos segundos.»

**3. Cierres efectistas y frases sueltas.** «Así de fácil.», «Y listo.», «Eso es
todo.», una frase final que repite lo anterior o una fila de fragmentos. Termina
en el último dato.

**4. Frases que suenan profundas.** «La clave está en…», «Lo importante es…», «En
el fondo…», «En definitiva…», «En esencia…». Sustitúyelas por la afirmación
concreta.

**5. Arranques escenificados.** «Vamos a ver…», «Veamos», «Aquí tienes…», «Te
cuento:», «Esto es lo que necesitas saber», «La buena noticia es que…», «Dicho
esto…». Empieza por el dato.

**6. Dos puntos escenificados.** «El motivo: …», «El resultado: …», «En corto:
…», «La diferencia: …». Escribe la frase entera: «Falla porque…».

**7. Responder a nadie.** «No se trata de…», «Esto no quiere decir que…», «Podría
pensarse que…» ante una objeción que no aparece en ningún sitio. Quítalo; si
contiene una afirmación real, dila.

### B. Ritmo de plantilla

**8. Triadas forzadas.** Tres adjetivos, tres ejemplos o tres frases paralelas
porque tres suena completo. Deja los que aportan algo distinto. Tres elementos
reales se quedan.
- ✗ «Rápido, seguro y fiable.» → ✓ «Las copias se cifran y se guardan cada noche.»

**9. Rayas (—, –) como conector.** Sustituye cada raya por coma, dos puntos,
punto o paréntesis. Se quedan los guiones de rangos numéricos («1–28») y los de
código, rutas y URL. Una raya vacía como «sin dato» en una tabla es un símbolo,
no prosa, y también puede quedarse.

**10. Puntos medios ( · ) entre datos.** Separa con espacio, salto de línea,
comas o columnas. Un único punto en una firma o en un pie se tolera.

**11. Calificativos apilados** *(débil).* «Podría posiblemente…», «en algunos
casos quizá…». Deja uno solo si la duda es real.

### C. Inflar y vender

**12. Palabras de IA** *(débil, pero en grupo son claras).* crucial,
fundamental, potente, robusto (en sentido figurado), fluido, intuitivo, sin
fisuras, de un vistazo, en un clic, al instante, ecosistema, panorama,
aprovechar, potenciar, garantizar (cuando no es una garantía), brindar,
holístico, desbloquear, todo en uno, poderoso, impecable, meticuloso,
transparente (en sentido figurado), honesto (aplicado a un dato o a un aviso).
Usa la palabra normal o el dato.
- ✗ «Un panel intuitivo para gestionar tus servicios de un vistazo.» → ✓ «El panel muestra el estado de todos tus servicios.»

**13. Importancia inflada.** «Marca un antes y un después», «da un paso más»,
«juega un papel clave». Deja el hecho y quita la importancia.

**14. Evitar «es», «tiene», «hay».** «Actúa como», «funciona como», «se presenta
como», «cuenta con», «ofrece». Usa el verbo simple.
- ✗ «Este servicio actúa como proxy y cuenta con caché.» → ✓ «Este servicio es un proxy con caché.»

### D. Restos del borrador y del chat

**15. Residuos de chat.** «¡Claro!», «Espero que te sirva», «¿Quieres que…?»,
«Buena pregunta». Fuera.

**16. Hablar del texto en vez del tema.** «Antes había…, ahora…», «Esta sección
explica…», «La tabla de abajo compara…». En la interfaz se describe lo que hay,
no lo que cambió (eso va en las notas de versión).

**17. Muletillas coloquiales** (ya prohibidas en `docs/ESTILO-TEXTOS.md`): «de
verdad», «a secas», «sin más», «y ya», «de golpe», «a pelo», «a ojo», «total»,
«ojo», «vaya», «justo lo que», «justo cuando». Y las exclamaciones.

**18. Negrita decorativa** en documentación: una etiqueta en negrita con dos
puntos en cada punto de una lista, o negrita repartida sin motivo. Quítala o
convierte la lista en frases si las etiquetas no informan.

## Cuándo no actuar

- Citas, nombres propios, títulos de terceros y textos legales o fiscales
  (menciones obligatorias de factura, declaración responsable): se copian tal
  cual.
- Un contraste que corrige una creencia real del lector («El dominio no se
  borra: queda en Cloudflare») informa y se queda.
- Mensajes de error que reproducen un texto de otro sistema (Docker, Let's
  Encrypt, la AEAT) entre comillas.
- Una enumeración de tres elementos que de verdad son tres.

## Detector

`muletillas.mjs` devuelve código de salida 1 si queda alguna sospecha fuerte.
`--volcar` lista todos los textos visibles con su archivo y línea, para leerlos de uno en uno.
`--solo-fuertes` filtra; `--json` da la lista para procesarla.

## Fuente

Adaptación al español de [humanizer](https://github.com/blader/humanizer) de
Siqi Chen (licencia MIT, en `LICENSE-humanizer.txt`), que a su vez parte de la
guía «Signs of AI writing» de WikiProject AI Cleanup en Wikipedia.
