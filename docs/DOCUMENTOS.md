# Documentos y contratos

Dónde se guardan los contratos de los clientes, cómo se firman y cuánto duran. Código:
`server/src/documentos.ts` (lógica), `documentosesquema.ts` (tablas), `plantillasdocumentos.ts`
(textos), `contratopdf.ts` (diseño del PDF; lo común con facturas y presupuestos, en `pdfbase.ts`) y `routes/documentos.ts` (API). Se usa desde el panel de
Nubimio («Documentos») y desde el Área de clientes. Las aceptaciones por casilla siguen en `legal.ts`:
el archivo las enseña en la misma lista, sin copiarlas.

## Estados

| Estado | Qué es | Pasa a |
|---|---|---|
| `borrador` | Creado. El cliente no lo ve y se puede eliminar | `pendiente`, `archivado`, `firmado` (papel) |
| `pendiente` | Firmado por Nubimio, falta el cliente | `firmado`, `por_revisar`, `rechazado`, `anulado` |
| `por_revisar` | El cliente ha subido el PDF firmado fuera | `firmado`, `anulado` |
| `firmado` | Firmado por las dos partes. Ya no cambia | |
| `rechazado`, `anulado` | Sin efecto. Se conserva | |
| `archivado` | No se firma (evaluación de impacto, contrato con un proveedor) | `anulado` |

Corregir un documento es anularlo y crear otro. Uno firmado no se anula: se firma otro que lo sustituya.

## Formas de firmar

- **En línea.** Sesión del Área de clientes, código de 6 cifras a su correo y casilla en la que declara
  que puede firmar. Es una **firma electrónica simple** (Reglamento eIDAS, art. 25.1), suficiente para el
  contrato del art. 28.9 del RGPD. El código vale 10 minutos y 5 intentos, para ese documento, esa huella
  y esa persona. Se guarda su HMAC, nunca el código.
- **Con certificado o en papel.** El cliente dice cómo lo ha firmado, acepta la declaración de esa vía, sube el
  PDF y una persona lo revisa. Skyway solo
  comprueba que el PDF lleva una firma: su validez se mira en VALIDe (valide.redsara.es).
- **Nubimio** firma al enviarlo, con la sesión de una persona administradora y una casilla expresa.

**Firma manuscrita del titular.** `POST /api/documentos/firma-titular` guarda su imagen (PNG transparente), cifrada
como los contratos y a nombre de la cuenta que la sube. Ninguna ruta la devuelve. Se añade al PDF, sin
lugar, en un solo caso: cuando esa misma persona firma por Nubimio con su sesión (`firmapdf.ts`). Un borrador nunca la
lleva, y si envía otra persona administradora, tampoco. El cliente firma la huella del PDF ya completo; la del borrador
queda en el historial (`firma_estampada`). La imagen no aporta validez: la dan los hechos del justificante.
La fecha de la firma de Nubimio es la del documento: sale en la cabecera y bajo su firma al generarlo. Por eso un borrador solo se firma el día en que
se crea: al día siguiente responde `409 date_outdated` y hay que crear otro. La hora exacta está en el justificante.

La administración nunca firma por el cliente. Puede archivar un papel que él firmó, y así consta.

## Prueba

De cada firma se guardan nombre, NIF, calidad, correo, IP, navegador, declaración, huella SHA-256 del PDF
y las horas de envío y validación del código. Las tablas `documento_firmas` y `documento_eventos` rechazan
los cambios, y cada hecho lleva la huella del anterior: borrar o cambiar uno deja el registro sin cuadrar
(`registroIntegro`). Es una detección, no un candado: quien controla el servidor podría rehacerlo entero. Por
eso el cliente recibe su copia y el justificante por correo en cuanto firma (LSSI, art. 28: 24 horas). Si
el correo falla, se reintenta y a las 12 horas se avisa a la administración.

## Ficheros

`DATA_DIR/documentos/<id>-<clase>.enc`, con AES-256-GCM y la clave `DATA_DIR/documentos.key`. Protege una
carpeta que se copie sin la clave; no protege de quien ya ha entrado en el servidor. La clave y la carpeta
están en `/data` y van en las copias externas ([COPIAS.md](COPIAS.md)). **Sin la clave, los documentos no se
pueden leer**: si falta y hay documentos, Skyway no crea otra.

Solo se admite un PDF de hasta 10 MB, comprobado por su contenido, sin contraseña, programas ni ficheros
incrustados. No se guardan copias del DNI: basta el NIF (criterio de Legal).

## Documentación interna

Los documentos de Nubimio que no son de ningún cliente: contratos con proveedores (`proveedor`), sus acuerdos
de protección de datos (`proveedor_datos`), trámites (`tramite`) y otros documentos propios (`empresa`). No tienen
cuenta (`workspace_id` nulo), así que ninguna ruta del Área de clientes los devuelve, y no se borran a los cinco
años. Llevan además `tercero` (la otra parte), `fecha_documento` (la del propio documento, no la del día en que se
guarda) y `vence`. Esos datos se corrigen con `PATCH /api/documentos/:id` (`interno`), y el cambio queda en el historial.

- `GET /api/documentos?internos=1` los lista; `internos=0`, todo menos ellos; `vencen=1`, los que vencen en 30 días
  o ya han vencido. La administración recibe un aviso 30 días antes de cada vencimiento (`documentosTick`).
- Qué documentos tiene que haber lo decide Legal y lo enseña el panel de Nubimio. La lista no está aquí.
- Un token de API de administración puede guardarlos, archivarlos y eliminar un borrador. Con los de un
  cliente solo puede preparar el borrador de una plantilla, retirarlo y marcar los casos de la cuenta: el
  historial lo apunta como «(token de API)». Subir un PDF, firmar, enviar, avisar, anular o dar por buena una
  firma exige la sesión de una persona: `403 session_required`.
- Al avisar a una cuenta sin nadie con acceso, se le da con el correo de su ficha (`acceso_creado` en el historial).
  La ficha del documento lo dice en `destinatario`, quien envía lo devuelve en `correo` y, si ya no es el mismo,
  no se firma ni se envía: `409 recipient_changed`. Sin `correo` no se da acceso.
- `pdfFirmado` guarda, junto al original sin cambios, una copia completada con la firma.
- El fichero puede llevar datos personales de quien firma: nunca va a un repositorio.

`/api/registros-proteccion` lleva los registros de brechas de datos (RGPD, art. 33.5) y de solicitudes de derechos.
Una entrada se completa, pero ninguna ruta la borra. No lleva nombres: basta la referencia.

## Qué necesita cada cuenta

Los casos de la cuenta (`cuenta_casos`) deciden qué documentos hacen falta:

| Caso | Documentos |
|---|---|
| Todas | Contrato de protección de datos (vale la casilla) |
| Actividad jurídica | El mismo, firmado y con la cláusula 4 ampliada |
| Web o aplicación a medida | Condiciones del servicio a medida |
| Datos de salud | Anexo a medida y evaluación de impacto |
| Asistente con IA | Anexo a medida. Si usa la cuenta de Google de Nubimio y guarda las conversaciones más de 30 días, el anexo del asistente (`anexo_asistente`), que se elige a mano |

Un contrato de protección de datos firmado cuenta como aceptado en `cuentaConContrato`: pone en marcha el
correo que estuviera esperando. La web y el dominio piden además las condiciones de dominios.

## Conservación

Cinco años desde el fin del contrato (`contratos_fin`, [FUNCIONALIDAD.md](FUNCIONALIDAD.md) §3.1); después se
borran la ficha, las firmas y los PDF. Las facturas y justificantes archivados (tipo `pago`), seis años desde
que se guardaron. «Reclamación abierta» (`conservar`) lo impide, también en un borrador. Los documentos propios de
Nubimio no se borran solos.

La autorización para mostrar la web (`plazoDesdeUso`), cinco años desde que el cliente la retira o deja de
usarse, no desde el fin del contrato (Legal, 22-12-2026). Se anota con `PATCH /api/documentos/:id`
`{ finUso: true }`, y la supresión lo anota sin intervención manual. Sin firmar no se conserva.

Al suprimir los datos de un cliente se queda lo firmado, lo que tiene una reclamación abierta y, de los
archivados, solo los tipos con `prueba` (`contrato` o `pago`) en `TIPOS_DOCUMENTO`. Un tipo nuevo que pruebe algo
tiene que llevarla; sin ella, el documento archivado se borra (Legal, 22-12-2026).

## Cambiar un texto o añadir un tipo

Los textos los escribe Legal. Se cambian en `plantillasdocumentos.ts` subiendo `version`; lo ya generado no
cambia.

El contrato de protección de datos se publica también en la web, y manda ella. Al crearlo y al enviarlo se lee
la versión vigente (`legalweb.ts`) y se comprueba que las cláusulas de la plantilla son las publicadas, palabra
por palabra:

- Si la versión nueva solo cambia los subencargados, el contrato sale con ella sin tocar nada.
- Si cambia alguna cláusula, no se crea ni se envía ninguno hasta actualizar la plantilla (`template_outdated`).
- Un borrador de una versión anterior no se envía: se elimina y se crea otro (`version_outdated`).
- Si los subencargados no son los del anexo II publicado, se crea igual, pero queda en el historial
  (`subencargados_distintos`) y en la actividad, y el panel avisa antes de firmar. Para enviarlo hay que
  indicar el motivo (`subencargados_motivo`; sin él, `400 reason_required`). Ninguno de los dos sale en el
  justificante, que lo dice y ofrece el historial completo.
- Al enviar se puede añadir un mensaje para el cliente (`mensaje`): va en el correo de aviso y queda en el
  historial (`mensaje_cliente`).

Un tipo nuevo es una línea en `TIPOS_DOCUMENTO`; sin plantilla, solo admite subir el PDF.
