# shellcheck shell=bash
# Ensayo de restauración («skyway copias ensayo»): carga de verdad las bases de
# un proyecto y abre de verdad un buzón, a partir de una copia del destino. La
# restauración de prueba mensual (copias.sh) solo comprueba que se leen.
#
# Nada de lo que está en marcha se toca: todo corre en contenedores propios y
# temporales, con memoria limitada y SIN red. Lo de la red no es opcional: la
# copia del correo lleva su cola de envío, y un motor con red volvería a
# mandar esos mensajes. Al terminar, también si falla, no queda nada en disco.
#
# El almacén del correo es uno para todos los clientes y se restaura entero,
# pero solo se abre el buzón indicado, y del contenido solo salen recuentos y
# tamaños: ni asuntos, ni direcciones de terceros, ni filas de una tabla.
#
# Lo carga copias.sh con «source»: usa sus funciones y variables.

ETIQUETA_ENSAYO='skyway.ensayo=1'
ENSAYO_DIR=''
ENSAYO_DETALLE=()

# Contenedores y ficheros de un ensayo, de este o de uno que se cortó con el
# servidor: ahí hay correo y bases en claro. Se llama siempre con el cerrojo.
limpiar_ensayo() {
  local c
  for c in $(docker ps -aq --filter "label=$ETIQUETA_ENSAYO" 2>/dev/null || true); do
    docker rm -fv "$c" >/dev/null 2>&1 || warn "No se ha podido eliminar el contenedor de ensayo $c."
  done
  rm -rf "$ESTADO_DIR"/trabajo/ensayo.*
  ENSAYO_DIR=''
}

# contenedor_ensayo <nombre> <memoria> <opciones de docker run, imagen…>
# Sin registro (--log-driver none): el del motor lleva direcciones de correo.
contenedor_ensayo() {
  local nombre="$1" memoria="$2"; shift 2
  docker run -d --name "$nombre" --label "$ETIQUETA_ENSAYO" --network none --restart no \
    --memory "$memoria" --memory-swap "$memoria" --cpus 1 --pids-limit 512 \
    --security-opt no-new-privileges --log-driver none "$@" >/dev/null 2>&1
}

clave_ensayo() { head -c 24 /dev/urandom | od -An -tx1 | tr -d ' \n'; }

# ---------- bases ----------

# Tablas y filas de una base, contadas una a una (no la estimación del catálogo).
SQL_RECUENTO_ENSAYO="select count(*) || ' ' || coalesce(sum((xpath('/row/n/text()',
  query_to_xml(format('select count(*) as n from %I.%I', schemaname, tablename), false, true, '')))[1]::text::bigint), 0)
  from pg_tables where schemaname not in ('pg_catalog', 'information_schema')"

# La imagen con la que corre la base; en otro servidor, la oficial de su versión.
imagen_base_ensayo() {
  local fila="$1" imagen
  imagen="$(docker inspect -f '{{.Image}}' "$(jq -r '.contenedores[0] // "-"' <<< "$fila")" 2>/dev/null || true)"
  [[ -n "$imagen" ]] || imagen="postgres:$(jq -r '.versionPlantilla // "16"' <<< "$fila")"
  printf '%s' "$imagen"
}

# ensayar_base <elemento del volcado> <nombre para el detalle>
ensayar_base() {
  local fila="$1" nombre="$2" ctr='skyway-ensayo-base' plantilla errores recuento tablas filas
  plantilla="$(jq -r '.plantilla' <<< "$fila")"
  if [[ "$plantilla" != postgres ]]; then
    ENSAYO_DETALLE+=("Base $nombre: el ensayo solo carga PostgreSQL, y esta es $plantilla."); return 1
  fi
  if ! POSTGRES_PASSWORD="$(clave_ensayo)" contenedor_ensayo "$ctr" 1g \
      -e POSTGRES_PASSWORD -e POSTGRES_USER=skyway -e POSTGRES_DB=skyway "$(imagen_base_ensayo "$fila")" \
      || ! esperar_base "$ctr" postgres; then
    ENSAYO_DETALLE+=("Base $nombre: no ha arrancado la base temporal."); return 1
  fi
  local -a st=()
  { restic_ -- dump "$(jq -r '.snapshot' <<< "$fila")" "$(jq -r '.ruta' <<< "$fila")" 2>/dev/null | gunzip -c 2>/dev/null \
      | docker exec -i "$ctr" sh -c "$(jq -r '.restaurar' <<< "$fila")" >/dev/null 2>"$ENSAYO_DIR/base.err"; st=("${PIPESTATUS[@]}"); } || true
  # La orden de restaurar sigue tras un error, así que se cuentan. El texto no
  # se enseña: puede citar datos de una fila.
  errores="$(grep -cE '(ERROR|FATAL|PANIC):' "$ENSAYO_DIR/base.err" || true)"
  if [[ "${st[*]}" != "0 0 0" || "$errores" != 0 ]]; then
    ENSAYO_DETALLE+=("Base $nombre: la carga ha fallado (códigos ${st[*]}, errores de SQL: $errores)."); return 1
  fi
  recuento="$(docker exec "$ctr" psql -U skyway -d skyway -tAq -c "$SQL_RECUENTO_ENSAYO" 2>/dev/null || true)"
  read -r tablas filas <<< "$recuento" || true
  if [[ ! "$recuento" =~ ^[0-9]+\ [0-9]+$ || "$tablas" == 0 ]]; then
    ENSAYO_DETALLE+=("Base $nombre: se ha cargado, pero no tiene tablas."); return 1
  fi
  ENSAYO_DETALLE+=("Base $nombre cargada sin errores (tablas: $tablas; filas: $filas).")
  docker rm -fv "$ctr" >/dev/null 2>&1 || true
}

ensayar_proyecto() {
  local proyecto="$1" fila bien=0
  local -a filas=()
  mapfile -t filas < <(jq -c --arg p "$proyecto" '.elementos[] | select(.tipo == "volcado" and .proyecto == $p and .estado == "ok")' "$MANIFIESTO")
  if (( ${#filas[@]} == 0 )); then
    ENSAYO_DETALLE+=("La copia no tiene el volcado de ninguna base del proyecto $proyecto."); return 1
  fi
  for fila in "${filas[@]}"; do
    paso "Ensayo: cargar una base de datos"
    ensayar_base "$fila" "$(jq -r '.servicio' <<< "$fila")" || bien=1
    docker rm -fv skyway-ensayo-base >/dev/null 2>&1 || true
  done
  return "$bien"
}

# ---------- correo ----------

CTR_CORREO_ENSAYO='skyway-ensayo-correo'
CLAVE_CORREO_ENSAYO=''

curl_correo_ensayo() {
  docker exec -i "$CTR_CORREO_ENSAYO" curl -sS -m 60 -u "admin:$CLAVE_CORREO_ENSAYO" "$@" 2>/dev/null
}

# jmap_ensayo <llamadas JSON> → methodResponses. Falla si alguna da error.
jmap_ensayo() {
  local respuesta
  respuesta="$(jq -cn --argjson m "$1" '{using: ["urn:ietf:params:jmap:core", "urn:ietf:params:jmap:mail", "urn:stalwart:jmap"], methodCalls: $m}' \
    | curl_correo_ensayo -H 'Content-Type: application/json' -d @- http://127.0.0.1:8080/jmap)" || return 1
  jq -ce '.methodResponses | select(type == "array" and all(.[]; .[0] != "error"))' 2>/dev/null <<< "$respuesta"
}

# Restaura en una carpeta temporal el volumen del motor con ese rol.
bajar_volumen_ensayo() {
  local rol="$1" destino="$2" fila vol snap
  fila="$(jq -c --arg r "$rol" '[.elementos[] | select(.tipo == "volumen" and .origen == "mailway" and .rol == $r and .snapshot != null)] | first // empty' "$MANIFIESTO")"
  [[ -n "$fila" ]] || return 1
  vol="$(jq -r '.nombre' <<< "$fila")"; snap="$(jq -r '.snapshot' <<< "$fila")"
  mkdir -p "$destino"
  restic_ -v "$destino:/destino" -- restore "$snap:/volumenes/$vol" --target /destino >/dev/null 2>&1 \
    && aplicar_raiz_volumen "$destino" "$snap" "$vol"
}

arrancar_correo_ensayo() {
  local imagen="$1" i
  CLAVE_CORREO_ENSAYO="$(clave_ensayo)"
  # La contraseña de administración de la copia no hace falta: el motor toma
  # la de esta variable en cada arranque.
  STALWART_RECOVERY_ADMIN="admin:$CLAVE_CORREO_ENSAYO" contenedor_ensayo "$CTR_CORREO_ENSAYO" 2g \
    -e STALWART_RECOVERY_ADMIN -v "$ENSAYO_DIR/etc:/etc/stalwart" -v "$ENSAYO_DIR/datos:/var/lib/stalwart" "$imagen" || return 1
  for ((i = 0; i < 60; i++)); do
    if curl_correo_ensayo -f -o /dev/null http://127.0.0.1:8080/healthz/ready; then return 0; fi
    [[ "$(docker inspect -f '{{.State.Running}}' "$CTR_CORREO_ENSAYO" 2>/dev/null)" == true ]] || return 1
    sleep 2
  done
  return 1
}

ensayar_buzon() {
  local buzon="$1" serie imagen bytes libres r dominio cuenta total carpetas id blob tamano leidos
  serie="$(jq -r '.mailway.motor.serie // empty' "$MANIFIESTO")"; imagen="$(jq -r '.mailway.motor.imagen // empty' "$MANIFIESTO")"
  if [[ -z "$imagen" ]]; then ENSAYO_DETALLE+=("La copia no tiene el correo."); return 1; fi
  if [[ "$serie" == 0.15 ]]; then ENSAYO_DETALLE+=("El ensayo del correo necesita Stalwart 0.16 o 1.x; la copia es de la 0.15."); return 1; fi

  # Sin sitio de sobra no se empieza: llenar el disco sí afectaría a lo que está en marcha.
  bytes="$(jq '[.elementos[] | select(.origen == "mailway" and (.rol == "motor-datos" or .rol == "motor-config")) | .bytes // 0] | add // 0' "$MANIFIESTO")"
  libres="$(df -B1 --output=avail "$ESTADO_DIR" | tail -n 1 | tr -d ' ')"
  if (( libres < bytes * 2 + 5368709120 )); then
    ENSAYO_DETALLE+=("No hay espacio libre suficiente para restaurar el correo ($(bytes_legibles "$bytes")) en una carpeta temporal."); return 1
  fi

  paso "Ensayo: restaurar el correo en una carpeta temporal"
  if ! bajar_volumen_ensayo motor-config "$ENSAYO_DIR/etc" || ! bajar_volumen_ensayo motor-datos "$ENSAYO_DIR/datos"; then
    ENSAYO_DETALLE+=("No se ha podido restaurar el correo de la copia."); return 1
  fi
  paso "Ensayo: abrir un buzón"
  if ! arrancar_correo_ensayo "$imagen"; then
    # El código de salida orienta sin enseñar el registro, que lleva direcciones.
    ENSAYO_DETALLE+=("El motor de correo (${imagen##*:}) no ha arrancado con los datos de la copia: $(docker inspect -f '{{.State.Status}}, código {{.State.ExitCode}}' "$CTR_CORREO_ENSAYO" 2>/dev/null || echo 'no se ha creado el contenedor')."); return 1
  fi

  r="$(jmap_ensayo "$(jq -cn --arg d "${buzon#*@}" '[["x:Domain/query", {filter: {name: $d}}, "d"]]')")" || r='[]'
  dominio="$(jq -r '.[0][1].ids[0] // empty' <<< "$r")"
  if [[ -n "$dominio" ]]; then
    r="$(jmap_ensayo "$(jq -cn --arg n "${buzon%%@*}" --arg d "$dominio" '[["x:Account/query", {filter: {name: $n, domainId: $d}}, "c"]]')")" || r='[]'
    cuenta="$(jq -r '.[0][1].ids[0] // empty' <<< "$r")"
  fi
  if [[ -z "${cuenta:-}" ]]; then ENSAYO_DETALLE+=("El motor arranca, pero el buzón $buzon no está en la copia."); return 1; fi

  r="$(jmap_ensayo "$(jq -cn --arg c "$cuenta" '[
      ["Mailbox/get", {accountId: $c, ids: null, properties: ["totalEmails"]}, "m"],
      ["Email/query", {accountId: $c, sort: [{property: "receivedAt", isAscending: false}], limit: 1, calculateTotal: true}, "q"],
      ["Email/get", {accountId: $c, "#ids": {resultOf: "q", name: "Email/query", path: "/ids"}, properties: ["blobId", "size"]}, "g"]]')")" || r='[]'
  carpetas="$(jq -r '.[0][1].list // [] | length' <<< "$r")"; total="$(jq -r '.[1][1].total // 0' <<< "$r")"
  IFS=$'\t' read -r id blob tamano < <(jq -r '.[2][1].list[0] // empty | [.id, .blobId, .size] | @tsv' <<< "$r") || true
  if [[ -z "${id:-}" ]]; then ENSAYO_DETALLE+=("El buzón $buzon se abre, pero no tiene ningún mensaje que leer."); return 1; fi
  # El mensaje entero se cuenta y se descarta: no se escribe en ningún sitio.
  leidos="$(curl_correo_ensayo -f "http://127.0.0.1:8080/jmap/download/$cuenta/$blob/mensaje" | wc -c)" || leidos=0
  if [[ "$leidos" != "$tamano" ]]; then
    ENSAYO_DETALLE+=("El buzón $buzon se abre, pero su último mensaje no se lee entero ($leidos de $tamano bytes)."); return 1
  fi
  ENSAYO_DETALLE+=("Buzón $buzon abierto (carpetas: $carpetas; mensajes: $total). El último mensaje se lee entero: $(bytes_legibles "$tamano").")
}

# ---------- orden ----------

cmd_ensayo() {
  local proyecto='' buzon='' ejecucion='' resultado=correcta
  while [[ $# -gt 0 ]]; do
    case "$1" in
      --proyecto) proyecto="${2:-}"; shift;;
      --buzon) buzon="${2:-}"; shift;;
      --ejecucion) ejecucion="${2:-}"; shift;;
      *) die "Opción desconocida para «ensayo»: $1";;
    esac
    shift || true
  done
  [[ -n "$proyecto$buzon" ]] || die "Indica qué ensayar: --proyecto prj_… (carga sus bases) y --buzon dirección@dominio (lo abre)."
  [[ -z "$proyecto" || "$proyecto" =~ ^prj_[a-z0-9]{1,64}$ ]] || die "El proyecto no es válido: indica su identificador (prj_…)."
  [[ -z "$buzon" || "$buzon" =~ ^[a-z0-9][a-z0-9._+-]{0,63}@[a-z0-9][a-z0-9.-]{1,189}$ ]] || die "La dirección del buzón no es válida (en minúsculas)."
  [[ -z "$ejecucion" || "$ejecucion" =~ ^[0-9]{8}-[0-9]{6}$ ]] || die "La copia no es válida (AAAAMMDD-HHMMSS)."
  exigir_root; need jq; docker_disponible
  cargar_config
  exigir_conexion
  tomar_cerrojo
  localizar_skyway
  limpiar_ensayo
  leer_instantaneas
  [[ -n "$ejecucion" ]] || ejecucion="$(jq -r "$JQ_EJECUCIONES | [.[] | select(.alcance == \"todo\" and .resultado != \"incompleta\")] | first | .id // empty" <<< "$INSTANTANEAS")"
  [[ -n "$ejecucion" ]] || die "Todavía no hay ninguna copia completa con la que ensayar."
  cargar_manifiesto "$ejecucion"
  en_curso ensayo "Ensayo de restauración"
  ENSAYO_DIR="$(mktemp -d "$ESTADO_DIR/trabajo/ensayo.XXXXXX")"
  ENSAYO_DETALLE=()
  if [[ -n "$proyecto" ]]; then ensayar_proyecto "$proyecto" || resultado=fallida; fi
  if [[ -n "$buzon" ]]; then ensayar_buzon "$buzon" || resultado=fallida; fi
  limpiar_ensayo
  local detalle="Copia $ejecucion. ${ENSAYO_DETALLE[*]}"
  estado_set '.ultimoEnsayo = {fecha: $f, ejecucion: $id, resultado: $r, detalle: $d}' \
    --arg f "$(ahora_iso)" --arg id "$ejecucion" --arg r "$resultado" --arg d "$detalle"
  fin_en_curso
  if [[ "$resultado" == correcta ]]; then ok "$detalle"; return 0; fi
  fallo "$detalle"
  return 1
}
