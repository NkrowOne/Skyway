/**
 * Archivo de las copias de Skyway en Google Drive (docs/COPIAS.md §1.6).
 *
 * Por qué existe: el servidor sube las copias a Drive con un token de alcance
 * «drive.file», y ese token puede borrar lo que ha subido (Drive no tiene
 * bloqueo de objetos). Este script se ejecuta en la cuenta de Google de quien
 * guarda las copias, no en el servidor: copia el repositorio de copias a una
 * carpeta de archivo. Esas copias las crea este script, no la aplicación del
 * servidor, así que el token del servidor no las ve ni las puede borrar.
 *
 * Los ficheros de restic no cambian nunca (su nombre es la huella de su
 * contenido), así que basta con copiar los que falten. «locks» se omite: son
 * cerrojos temporales.
 *
 * Rotación (protección de datos, plazo máximo de 7 meses: RGPD art. 5.1.e).
 * El archivo se guarda en «rotaciones». Cada ROTAR_CADA_DIAS empieza una
 * carpeta nueva, que se llena con el repositorio entero tal como está en ese
 * momento. Cuando está completa, se borra de forma definitiva (sin papelera) la
 * anterior. Siempre queda al menos una rotación completa. Un dato que el
 * servidor ya ha retirado de sus copias (como mucho a los ~6 meses, con la
 * retención por defecto) desaparece del archivo en la rotación siguiente:
 * unos 7 meses en total con 30 días.
 *
 * Reglas del borrado (Ciberseguridad, 21-12-2026):
 * - Solo se borran carpetas que creó este script, por su ID guardado en el
 *   manifiesto (propiedades del script). Nunca por nombre ni por búsqueda, y
 *   solo si siguen dentro de la carpeta de archivo.
 * - Nunca sin que la rotación nueva esté completa (mismos ficheros y tamaños
 *   que el origen) y sea creíble: si tiene menos de la mitad de los datos de
 *   la anterior o ninguna instantánea, se avisa y no se borra (alguien puede
 *   haber vaciado las copias del servidor).
 * - El primer borrado lo autoriza a mano quien guarda las copias: mientras
 *   BORRADO_AUTORIZADO sea false, el script avisa por correo y no borra nada.
 * - Cada rotación y cada borrado quedan en el registro (fecha, IDs y número de
 *   ficheros; ningún nombre ni dato personal). Se ve con «verRegistro».
 *
 * Permisos mínimos (drive-archivo.appsscript.json, junto a este fichero):
 * Drive solo en lectura (drive.readonly) para leer las copias, y escritura
 * solo en lo que crea el propio script (drive.file). No puede cambiar ni
 * borrar nada más de la unidad.
 *
 * Instalación (una vez, desde la cuenta de Google de las copias):
 *   1. script.google.com → Nuevo proyecto → pega este fichero en Código.gs.
 *   2. Configuración del proyecto → «Mostrar el archivo de manifiesto
 *      appsscript.json» y pega en él drive-archivo.appsscript.json.
 *   3. Ajusta ORIGEN si en el panel pusiste otra carpeta, y pon en
 *      AVISAR_TAMBIEN el correo de Programación.
 *   4. Pruébalo antes con carpetas de prueba (docs/COPIAS.md §1.6).
 *   5. Ejecuta «instalar» y acepta los permisos que pide Google.
 * Desde entonces se ejecuta cada hora. Si falla, Google avisa por correo, y
 * el propio script avisa si en 3 días no ha llegado ninguna copia nueva.
 */

// La carpeta de las copias en Drive. Por defecto el servidor usa
// skyway-copias/<servidor>; con 'skyway-copias' se archivan todos los
// servidores. Si en el panel pusiste otra carpeta, pon esa (admite '/').
const ORIGEN = 'skyway-copias';
// Nombre de la carpeta de archivo (la crea el script la primera vez y desde
// entonces la reconoce por su ID, no por el nombre).
const ARCHIVO = 'skyway-copias-archivo';
// Cada cuántos días empieza una rotación nueva. Con 30 y la retención por
// defecto del servidor, un dato borrado no pasa de unos 7 meses.
const ROTAR_CADA_DIAS = 30;
// false: cuando toque borrar la rotación anterior, avisa y no borra. Ponlo a
// true para autorizar el borrado automático (una sola vez).
const BORRADO_AUTORIZADO = false;
// Quién más recibe los avisos, además de la cuenta que ejecuta el script: el
// buzón de Programación. Varias direcciones separadas por comas.
const AVISAR_TAMBIEN = '';
// Una ejecución de Apps Script dura 6 minutos como mucho: se para antes y la
// siguiente sigue por donde se quedó.
const LIMITE_MS = 5 * 60 * 1000;
// Sin una instantánea nueva en este tiempo, se avisa por correo.
const AVISO_SIN_COPIAS_MS = 3 * 24 * 60 * 60 * 1000;
// Por debajo de esta fracción de los datos de la rotación anterior, la nueva
// no se da por buena para borrar la anterior.
const MINIMO_RESPECTO_ANTERIOR = 0.5;
const OMITIR = ['locks'];
const CARPETA = 'application/vnd.google-apps.folder';
const DIA_MS = 24 * 60 * 60 * 1000;

function instalar() {
  for (const t of ScriptApp.getProjectTriggers()) {
    if (t.getHandlerFunction() === 'archivarCopias') ScriptApp.deleteTrigger(t);
  }
  ScriptApp.newTrigger('archivarCopias').timeBased().everyHours(1).create();
  archivarCopias();
}

function archivarCopias() {
  const inicio = Date.now();
  const origen = buscarCarpetaPorRuta(ORIGEN);
  if (!origen) throw new Error('No se encuentra la carpeta de las copias en Drive: ' + ORIGEN);
  const m = leerManifiesto();
  if (!m.archivo) {
    m.archivo = crearCarpeta(ARCHIVO, 'root');
    anotar(m, 'archivo-creado', [m.archivo], 0);
  }
  let actual = m.rotaciones[m.rotaciones.length - 1];
  if (!actual || (actual.completa && inicio - Date.parse(actual.creada) >= ROTAR_CADA_DIAS * DIA_MS)) {
    const nombre = new Date(inicio).toISOString().slice(0, 10) + '-' + (m.rotaciones.length + 1);
    actual = { id: crearCarpeta(nombre, m.archivo), creada: new Date(inicio).toISOString(), completa: false, ficheros: 0, bytes: 0, instantaneas: 0 };
    m.rotaciones.push(actual);
    anotar(m, 'rotacion-creada', [actual.id], 0);
  }
  guardarManifiesto(m);

  const cuenta = { copiados: 0, completo: true, iguales: true, ficheros: 0, bytes: 0, instantaneas: 0 };
  copiarNuevos(origen, actual.id, inicio, cuenta);
  console.log((cuenta.completo ? 'Archivo al día. ' : 'Se sigue en la próxima ejecución. ') + 'Ficheros nuevos: ' + cuenta.copiados);
  if (cuenta.completo && cuenta.iguales) {
    // Completa = todo el origen está en la rotación con el mismo tamaño.
    if (!actual.completa) anotar(m, 'rotacion-completa', [actual.id], cuenta.ficheros);
    actual.completa = true;
    actual.ficheros = cuenta.ficheros;
    actual.bytes = cuenta.bytes;
    actual.instantaneas = cuenta.instantaneas;
    guardarManifiesto(m);
    borrarRotacionesAnteriores(m);
  }
  comprobarCopiasRecientes(origen);
}

// Copia a «destino» lo que falte del árbol de «origen». Cuenta los ficheros,
// los bytes y las instantáneas del origen, y si todo está ya en el destino con
// el mismo tamaño.
function copiarNuevos(origen, destino, inicio, cuenta, enSnapshots) {
  const existentes = {};
  for (const f of listar(destino, false)) existentes[f.name] = Number(f.size || 0);
  for (const f of listar(origen, false)) {
    cuenta.ficheros++;
    cuenta.bytes += Number(f.size || 0);
    if (enSnapshots) cuenta.instantaneas++;
    if (existentes[f.name] === Number(f.size || 0)) continue;
    if (Date.now() - inicio > LIMITE_MS) { cuenta.completo = false; cuenta.iguales = false; return; }
    // Un nombre con otro tamaño sería una copia a medias de un intento anterior: se repite.
    Drive.Files.copy({ name: f.name, parents: [destino] }, f.id, { fields: 'id' });
    cuenta.copiados++;
  }
  const hijasDestino = {};
  for (const c of listar(destino, true)) hijasDestino[c.name] = c.id;
  for (const c of listar(origen, true)) {
    if (OMITIR.indexOf(c.name) >= 0) continue;
    const d = hijasDestino[c.name] || crearCarpeta(c.name, destino);
    copiarNuevos(c.id, d, inicio, cuenta, c.name === 'snapshots');
    if (!cuenta.completo) return;
  }
}

// Borra, de forma definitiva, las rotaciones anteriores a la última. Solo con
// la última completa y creíble, solo IDs del manifiesto y solo si siguen
// dentro de la carpeta de archivo.
function borrarRotacionesAnteriores(m) {
  if (m.rotaciones.length < 2) return;
  const ultima = m.rotaciones[m.rotaciones.length - 1];
  const anterior = m.rotaciones[m.rotaciones.length - 2];
  if (!ultima.completa) return;
  if (ultima.instantaneas === 0 || ultima.bytes < anterior.bytes * MINIMO_RESPECTO_ANTERIOR) {
    avisarUnaVezAlDia(
      'avisoSospecha',
      'Copias de Skyway: la copia nueva del archivo es mucho más pequeña',
      'La rotación nueva del archivo en Google Drive tiene ' + ultima.instantaneas + ' instantáneas y ' + ultima.bytes +
        ' bytes, frente a ' + anterior.bytes + ' bytes de la anterior. No se ha borrado nada. ' +
        'Revisa las copias en el panel de Skyway (Ajustes → Copias externas) antes de seguir.',
    );
    anotar(m, 'borrado-retenido', [ultima.id], ultima.ficheros);
    guardarManifiesto(m);
    return;
  }
  const sobran = m.rotaciones.slice(0, m.rotaciones.length - 1);
  if (!BORRADO_AUTORIZADO) {
    avisarUnaVezAlDia(
      'avisoBorrado',
      'Copias de Skyway: hay una rotación antigua para borrar',
      'El archivo de copias en Google Drive tiene ' + sobran.length + ' rotación(es) anteriores a la última completa. ' +
        'No se ha borrado nada. Para autorizar el borrado automático, pon BORRADO_AUTORIZADO = true en el script.',
    );
    return;
  }
  for (const r of sobran) {
    const info = Drive.Files.get(r.id, { fields: 'id,parents' });
    if (!info.parents || info.parents.indexOf(m.archivo) < 0) {
      anotar(m, 'borrado-rechazado', [r.id], 0);
      guardarManifiesto(m);
      throw new Error('La rotación ' + r.id + ' ya no está en la carpeta de archivo: no se borra.');
    }
    // files.delete borra de forma definitiva (sin papelera) la carpeta y lo que contiene.
    Drive.Files.remove(r.id);
    anotar(m, 'rotacion-borrada', [r.id], r.ficheros);
  }
  m.rotaciones = m.rotaciones.slice(sobran.length);
  guardarManifiesto(m);
}

// La instantánea más reciente de cualquier repositorio bajo ORIGEN (uno por
// servidor: skyway-copias/<servidor>/snapshots).
function ultimaInstantanea(carpeta, profundidad) {
  let ultima = 0;
  for (const c of listar(carpeta, true)) {
    if (c.name === 'snapshots') {
      for (const f of listar(c.id, false)) ultima = Math.max(ultima, Date.parse(f.createdTime));
    } else if (profundidad > 0 && OMITIR.indexOf(c.name) < 0 && c.name !== 'data') {
      ultima = Math.max(ultima, ultimaInstantanea(c.id, profundidad - 1));
    }
  }
  return ultima;
}

function comprobarCopiasRecientes(origen) {
  const ultima = ultimaInstantanea(origen, 3);
  if (Date.now() - ultima < AVISO_SIN_COPIAS_MS) return;
  avisarUnaVezAlDia(
    'avisado',
    'Copias de Skyway: no llegan copias nuevas',
    'En la carpeta «' + ORIGEN + '» de Google Drive no hay ninguna copia nueva desde ' +
      (ultima ? new Date(ultima).toLocaleString('es-ES', { timeZone: 'Europe/Madrid' }) : 'nunca') +
      '. Revisa Ajustes → Copias externas en el panel de Skyway.',
  );
}

function avisarUnaVezAlDia(clave, asunto, texto) {
  const props = PropertiesService.getScriptProperties();
  const hoy = new Date().toISOString().slice(0, 10);
  if (props.getProperty(clave) === hoy) return;
  props.setProperty(clave, hoy);
  const destinatarios = [Session.getEffectiveUser().getEmail()]
    .concat(AVISAR_TAMBIEN.split(',').map((d) => d.trim()).filter(String))
    .join(',');
  MailApp.sendEmail(destinatarios, asunto, texto);
}

/** Muestra el registro de rotaciones y borrados (Ejecutar → verRegistro). */
function verRegistro() {
  const m = leerManifiesto();
  console.log(JSON.stringify({ archivo: m.archivo, rotaciones: m.rotaciones, registro: m.registro }, null, 2));
}

// ---------- manifiesto (propiedades del script) ----------

function leerManifiesto() {
  const crudo = PropertiesService.getScriptProperties().getProperty('manifiesto');
  const m = crudo ? JSON.parse(crudo) : {};
  return { archivo: m.archivo || null, rotaciones: m.rotaciones || [], registro: m.registro || [] };
}

function guardarManifiesto(m) {
  PropertiesService.getScriptProperties().setProperty('manifiesto', JSON.stringify(m));
}

// Sin nombres de ficheros ni datos personales: fecha, acción, IDs de carpeta y número de ficheros.
function anotar(m, accion, ids, ficheros) {
  m.registro.push({ fecha: new Date().toISOString(), accion: accion, ids: ids, ficheros: ficheros });
  if (m.registro.length > 100) m.registro = m.registro.slice(-100);
  console.log(accion + ' ' + ids.join(',') + ' (' + ficheros + ' ficheros)');
}

// ---------- Drive (API v3, servicio avanzado) ----------

function listar(padre, carpetas) {
  const q = "'" + padre + "' in parents and trashed = false and mimeType " + (carpetas ? '=' : '!=') + " '" + CARPETA + "'";
  const res = [];
  let pagina;
  do {
    const r = Drive.Files.list({ q: q, fields: 'nextPageToken, files(id, name, size, createdTime)', pageSize: 1000, pageToken: pagina });
    for (const f of r.files || []) res.push(f);
    pagina = r.nextPageToken;
  } while (pagina);
  return res;
}

function crearCarpeta(nombre, padre) {
  return Drive.Files.create({ name: nombre, mimeType: CARPETA, parents: [padre] }, null, { fields: 'id' }).id;
}

// Solo para encontrar el ORIGEN (lectura). Las carpetas del archivo se
// reconocen siempre por su ID guardado.
function buscarCarpetaPorRuta(ruta) {
  let actual = 'root';
  for (const parte of ruta.split('/').filter(String)) {
    const hija = listar(actual, true).filter((c) => c.name === parte)[0];
    if (!hija) return null;
    actual = hija.id;
  }
  return actual;
}
