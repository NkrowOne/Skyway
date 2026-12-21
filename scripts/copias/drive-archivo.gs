/**
 * Archivo de las copias de Skyway en Google Drive (docs/COPIAS.md §1.6).
 *
 * Por qué existe: el servidor sube las copias a Drive con un token de alcance
 * «drive.file», y ese token puede borrar lo que ha subido (Drive no tiene
 * bloqueo de objetos). Este script se ejecuta en la cuenta de Google de quien
 * guarda las copias, no en el servidor: copia cada fichero nuevo de la carpeta
 * de las copias a una carpeta de archivo. Las copias las crea este script, no
 * la aplicación del servidor, así que el token del servidor no las ve ni las
 * puede borrar. El archivo nunca borra nada.
 *
 * Los ficheros de restic no cambian nunca (su nombre es la huella de su
 * contenido), así que basta con copiar los que falten: la carpeta de archivo es
 * siempre un repositorio de restic completo, con todas las copias que han
 * existido. «locks» se omite: son cerrojos temporales.
 *
 * Instalación (una vez, desde la cuenta de Google de las copias):
 *   1. script.google.com → Nuevo proyecto → pega este fichero.
 *   2. Ajusta ORIGEN si en el panel pusiste otra carpeta en Drive, y pon en
 *      AVISAR_TAMBIEN el correo de Programación.
 *   3. Ejecuta «instalar» y acepta los permisos que pide Google.
 * Desde entonces se ejecuta cada hora. Si falla, Google avisa por correo, y
 * el propio script avisa si en 3 días no ha llegado ninguna copia nueva.
 */

// La carpeta de las copias en Drive. Por defecto el servidor usa
// skyway-copias/<servidor>; con 'skyway-copias' se archivan todos los
// servidores. Si en el panel pusiste otra carpeta, pon esa (admite '/').
const ORIGEN = 'skyway-copias';
// Dónde se guarda el archivo (se crea si no existe).
const ARCHIVO = 'skyway-copias-archivo';
// Una ejecución de Apps Script dura 6 minutos como mucho: se para antes y la
// siguiente sigue por donde se quedó.
const LIMITE_MS = 5 * 60 * 1000;
// Sin una instantánea nueva en este tiempo, se avisa por correo.
const AVISO_SIN_COPIAS_MS = 3 * 24 * 60 * 60 * 1000;
const OMITIR = ['locks'];
// Quién más recibe el aviso de «no llegan copias», además de la cuenta que
// ejecuta el script: el buzón de Programación (o de quien opere el servidor).
// Varias direcciones separadas por comas.
const AVISAR_TAMBIEN = '';

function instalar() {
  for (const t of ScriptApp.getProjectTriggers()) {
    if (t.getHandlerFunction() === 'archivarCopias') ScriptApp.deleteTrigger(t);
  }
  ScriptApp.newTrigger('archivarCopias').timeBased().everyHours(1).create();
  archivarCopias();
}

function archivarCopias() {
  const inicio = Date.now();
  const origen = buscarCarpeta(ORIGEN);
  if (!origen) throw new Error('No se encuentra la carpeta de las copias en Drive: ' + ORIGEN);
  const archivo = buscarCarpeta(ARCHIVO) || crearCarpeta(ARCHIVO);
  const cuenta = { copiados: 0, completo: true };
  copiarNuevos(origen, archivo, inicio, cuenta);
  console.log((cuenta.completo ? 'Archivo al día. ' : 'Se sigue en la próxima ejecución. ') + 'Ficheros nuevos: ' + cuenta.copiados);
  comprobarCopiasRecientes(origen);
}

function copiarNuevos(origen, destino, inicio, cuenta) {
  const existentes = {};
  const ficherosDestino = destino.getFiles();
  while (ficherosDestino.hasNext()) {
    const f = ficherosDestino.next();
    existentes[f.getName()] = f.getSize();
  }
  const ficheros = origen.getFiles();
  while (ficheros.hasNext()) {
    if (Date.now() - inicio > LIMITE_MS) { cuenta.completo = false; return; }
    const f = ficheros.next();
    if (existentes[f.getName()] === f.getSize()) continue;
    // Un nombre con otro tamaño sería una copia a medias de un intento anterior: se repite.
    f.makeCopy(f.getName(), destino);
    cuenta.copiados++;
  }
  const carpetas = origen.getFolders();
  while (carpetas.hasNext()) {
    const c = carpetas.next();
    if (OMITIR.indexOf(c.getName()) >= 0) continue;
    const hijas = destino.getFoldersByName(c.getName());
    const d = hijas.hasNext() ? hijas.next() : destino.createFolder(c.getName());
    copiarNuevos(c, d, inicio, cuenta);
    if (!cuenta.completo) return;
  }
}

// La instantánea más reciente de cualquier repositorio bajo ORIGEN (uno por
// servidor: skyway-copias/<servidor>/snapshots).
function ultimaInstantanea(carpeta, profundidad) {
  let ultima = 0;
  const hijas = carpeta.getFolders();
  while (hijas.hasNext()) {
    const c = hijas.next();
    if (c.getName() === 'snapshots') {
      const f = c.getFiles();
      while (f.hasNext()) ultima = Math.max(ultima, f.next().getDateCreated().getTime());
    } else if (profundidad > 0 && OMITIR.indexOf(c.getName()) < 0 && c.getName() !== 'data') {
      ultima = Math.max(ultima, ultimaInstantanea(c, profundidad - 1));
    }
  }
  return ultima;
}

function comprobarCopiasRecientes(origen) {
  const ultima = ultimaInstantanea(origen, 3);
  if (Date.now() - ultima < AVISO_SIN_COPIAS_MS) return;
  const props = PropertiesService.getScriptProperties();
  const hoy = new Date().toISOString().slice(0, 10);
  if (props.getProperty('avisado') === hoy) return;
  props.setProperty('avisado', hoy);
  const destinatarios = [Session.getEffectiveUser().getEmail()]
    .concat(AVISAR_TAMBIEN.split(',').map((d) => d.trim()).filter(String))
    .join(',');
  MailApp.sendEmail(
    destinatarios,
    'Copias de Skyway: no llegan copias nuevas',
    'En la carpeta «' + ORIGEN + '» de Google Drive no hay ninguna copia nueva desde ' +
      (ultima ? new Date(ultima).toLocaleString('es-ES', { timeZone: 'Europe/Madrid' }) : 'nunca') +
      '. Revisa Ajustes → Copias externas en el panel de Skyway.',
  );
}

function buscarCarpeta(ruta) {
  let actual = DriveApp.getRootFolder();
  for (const parte of ruta.split('/').filter(String)) {
    const hijas = actual.getFoldersByName(parte);
    if (!hijas.hasNext()) return null;
    actual = hijas.next();
  }
  return actual;
}

function crearCarpeta(ruta) {
  let actual = DriveApp.getRootFolder();
  for (const parte of ruta.split('/').filter(String)) {
    const hijas = actual.getFoldersByName(parte);
    actual = hijas.hasNext() ? hijas.next() : actual.createFolder(parte);
  }
  return actual;
}
