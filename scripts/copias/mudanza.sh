# shellcheck shell=bash
# Trasladar una pieza a otro servidor («skyway mudanza», docs/MUDANZA.md): un
# proyecto con sus bases, sus variables y sus archivos, o el correo entero, y su
# DNS. Lo propio del correo está en mudanza-correo.sh; pasar el servidor entero, en
# mudanza-servidor.sh.
#
# Los dos servidores no se conectan entre sí. Se entienden por el bucket de las
# copias, que ya es de los dos mientras dura el traslado:
#
#   servidor nuevo                          servidor actual
#   conectar    (una vez)
#   preparar    trae la última copia, sin arrancar nada
#   recibir     avisa «espera» ───────────▶ pasar: comprueba y pide confirmación
#               ◀──────────── «pedido» ────
#               «preparado» ──────────────▶ solo entonces cierra y detiene
#               ◀──────────── «copia» ───── ha hecho la copia final
#               la trae y arranca
#               avisa «listo» ────────────▶ compara las respuestas y cambia el DNS
#               ◀──────────── «hecho» ─────
#
# - Un solo lado en marcha: el actual se detiene antes de la copia final y el
#   nuevo no arranca hasta tenerla. Si algo falla antes de esa copia, el actual
#   vuelve a arrancar automáticamente; si falla el nuevo o no responde igual, se
#   detiene él antes de avisar y el actual también vuelve.
# - Nada se borra en el servidor actual: volver son dos órdenes.
# - Los avisos son instantáneas vacías de restic con su propia etiqueta. No
#   llevan datos ni aparecen entre las copias, y se retiran al terminar.
#
# Lo carga copias.sh con «source»: usa sus funciones y variables.

# Acceso del servidor nuevo a las copias del actual. Aparte de las suyas: con la
# misma carpeta, la limpieza de un servidor borraría las copias del otro.
MUDANZA_CONFIG_DIR="${COPIAS_ORIGEN_CONFIG_DIR:-/etc/skyway-copias-origen}"
MUDANZA_ESTADO_DIR="${COPIAS_ORIGEN_ESTADO_DIR:-/var/lib/skyway-copias-origen}"
MUDANZA_ETIQUETA='skyway-mudanza'
# Segundos entre consultas al bucket mientras un servidor espera al otro.
MUDANZA_PAUSA="${COPIAS_MUDANZA_PAUSA:-8}"
# Con la pieza detenida, cada segundo cuenta.
MUDANZA_PAUSA_CORTE="${COPIAS_MUDANZA_PAUSA:-2}"

# La pieza («proyecto:<slug>» o «correo»); en los avisos, el identificador del
# proyecto (o «correo»); como se escribe en una orden, y como se dice en una frase.
PIEZA=''
PIEZA_ID=''
QUIEN=''
LA_PIEZA=''
INTENTO=''
# Qué hay que hacer si la orden se corta. En el servidor actual: «cancelar» si aún
# no ha detenido nada, «reabrir» o, con la copia final ya entregada, «avisar». En el nuevo: «retirar» o, si ya ha podido
# arrancar algo, «detener».
MUDANZA_SI_FALLA=''

herramienta_mudanza() { docker exec -i skyway node server/dist/tools/mudanza.js "$@"; }

# Al otro servidor, que no espere más. Sin almacenamiento no hay a quién avisar, y
# restic insistiría un cuarto de hora: el otro deja de esperar por sí mismo.
avisar_al_salir() { s3_responde && ( mensaje_enviar "$1" ) >/dev/null 2>&1; }

mudanza_al_salir() {
  local codigo=$?
  set +e
  case "$MUDANZA_SI_FALLA" in
    cancelar)
      avisar_al_salir cancelado
      info "$LA_PIEZA sigue funcionando aquí: no ha cambiado nada.";;
    reabrir)
      warn "El traslado se ha interrumpido antes de la copia final. $LA_PIEZA sigue en este servidor."
      # Primero arrancar: el otro no tiene la copia final y no puede ponerlo en marcha.
      if ( reabrir_pieza ); then rm -f "$(fichero_mudanza)"; else fallo "$LA_PIEZA no ha vuelto a arrancar. Repite: sudo skyway mudanza volver $QUIEN"; fi
      avisar_al_salir cancelado;;
    avisar)
      warn "El traslado se ha interrumpido después de la copia final. $LA_PIEZA sigue detenido aquí y el servidor nuevo puede tenerlo en marcha."
      como_volver;;
    retirar) avisar_al_salir retirado;;
    reabrir-servidor)
      warn "El cierre se ha interrumpido: este servidor se vuelve a abrir."
      if ( reabrir_servidor ); then decir_que_sigue_en_espera; else fallo "Repite: sudo skyway mudanza reabrir-servidor"; fi;;
    detener) detener_y_avisar fallo "El traslado se ha interrumpido.";;
  esac
  MUDANZA_SI_FALLA=''
  ( exit "$codigo" )
  al_salir
}

# ---------- avisos entre los dos servidores ----------

# mensaje_enviar <fase> [clave:valor…]
mensaje_enviar() {
  local fase="$1" etiquetas x; shift
  etiquetas="$MUDANZA_ETIQUETA,pieza:$PIEZA_ID,intento:$INTENTO,fase:$fase"
  for x in "$@"; do etiquetas+=",$x"; done
  printf '{}\n' | restic_ -- backup --stdin --stdin-filename mudanza.json --json --tag "$etiquetas" --host "$MUDANZA_ETIQUETA" >/dev/null 2>&1 \
    || die "No se ha podido avisar al otro servidor: el almacenamiento de las copias no responde."
}

# Los avisos de la pieza: [{fase, intento, …}]. Con su --host: sin él, restic solo
# devuelve los del nombre de las copias (RESTIC_HOST, en restic_).
mensajes() {
  restic_ -- snapshots --json --host "$MUDANZA_ETIQUETA" --tag "$MUDANZA_ETIQUETA,pieza:$PIEZA_ID" 2>/dev/null \
    | jq -c '(. // []) | map({id, fecha: .time} + ([.tags[] | select(contains(":")) | capture("^(?<key>[^:]+):(?<value>.*)$")] | from_entries))'
}

# esperar_mensaje <minutos> <intento o vacío> <fase…>: deja en MENSAJE el aviso
# más avanzado del intento si su fase es una de las indicadas. El orden es el de
# las fases y no el de las horas: los relojes de los dos servidores pueden diferir.
# Sin intento, el último que ha empezado el servidor nuevo.
MENSAJE=''
esperar_mensaje() {
  local minutos="$1" intento="$2"; shift 2
  local fin=$((SECONDS + minutos * 60)) ultimo fase x
  while :; do
    ultimo="$(mensajes | jq -c --arg i "$intento" '
      ({espera: 0, pedido: 1, preparado: 2, copia: 3, listo: 4, hecho: 5, rechazo: 5, fallo: 6, cancelado: 6, retirado: 6}) as $orden
      | (if $i != "" then $i else (map(select(.fase == "espera")) | sort_by(.fecha) | last | .intento) end) as $este
      | map(select(.intento == $este and $orden[.fase] != null)) | sort_by($orden[.fase]) | last // empty' 2>/dev/null || true)"
    fase="$(jq -r '.fase // empty' <<< "${ultimo:-null}")"
    for x in "$@"; do
      if [[ "$fase" == "$x" ]]; then MENSAJE="$ultimo"; return 0; fi
    done
    (( SECONDS < fin )) || return 1
    sleep "$MUDANZA_PAUSA"
  done
}
del_mensaje() { jq -r --arg c "$1" '.[$c] // empty' <<< "$MENSAJE"; }

retirar_mensajes() {
  local -a ids=()
  mapfile -t ids < <(mensajes | jq -r '.[].id')
  if (( ${#ids[@]} > 0 )); then restic_ -- forget "${ids[@]}" >/dev/null 2>&1 || true; fi
}

# ---------- lo común de los dos lados ----------

leer_pieza() {
  if [[ "$1" == correo ]]; then PIEZA=correo PIEZA_ID=correo QUIEN=correo LA_PIEZA='El correo'; return 0; fi
  local p="${1#proyecto:}"
  [[ "$p" =~ ^[a-z0-9][a-z0-9-]{0,99}$ ]] || die "Indica «correo» o un proyecto por su identificador (el que sale en su dirección del panel, p. ej. «mi-web»)."
  PIEZA="proyecto:$p" QUIEN="$p" LA_PIEZA="El proyecto $p"
  # Un proyecto que se llame así se escribe entero.
  if [[ "$p" == correo ]]; then QUIEN="$PIEZA"; fi
}

# Preparativos de cualquier orden: root, Docker, el cerrojo de este servidor y su Skyway en marcha.
abrir_mudanza() {
  exigir_root; need jq; need curl; docker_disponible
  tomar_cerrojo
  trap mudanza_al_salir EXIT
  # Con el cerrojo nadie más trabaja aquí: lo que quede es de una orden que un
  # corte de corriente dejó a medias, y puede llevar la copia del panel.
  rm -rf "${PROPIO_ESTADO_DIR:?}"/trabajo/* "${MUDANZA_ESTADO_DIR:?}"/trabajo/*
  localizar_skyway
  [[ "$SKYWAY_EN_MARCHA" == 1 && -n "$VOL_DATOS" ]] || die "Skyway no está en marcha en este servidor."
  docker exec skyway test -f server/dist/tools/mudanza.js 2>/dev/null || die "El Skyway de este servidor es anterior a los traslados: actualízalo («sudo skyway update»)."
}

# contenedores_en_marcha "<id de servicio> …"
contenedores_en_marcha() {
  local servicios="$1" id
  for id in $servicios; do docker ps -q --filter "label=skyway.service=$id" 2>/dev/null; done
}

# parar_servicios <id>…: imprime los que Skyway no ha querido parar todavía (22 =
# respuesta de error), porque un despliegue suyo aún no ha terminado. Una petición
# que vence no es un rechazo: la parada sigue, y lo que cuenta es Docker.
parar_servicios() {
  local id codigo
  for id in "$@"; do
    codigo=0; api_ POST "/services/$id/stop" >/dev/null 2>&1 || codigo=$?
    [[ "$codigo" != 22 ]] || printf '%s ' "$id"
  done
}

# detener_servicios <JSON con [{id, nombre, tipo, desplegando}]>: primero las
# aplicaciones y después las bases, para que ninguna se quede escribiendo en una
# base parada. Solo termina bien si no queda nada que pueda crear un contenedor.
detener_servicios() {
  local servicios="$1" grupo ids quedan fin nombre
  while IFS= read -r nombre; do
    [[ -z "$nombre" ]] || warn "Se cancela el despliegue en curso de «$nombre»: hazlo después donde quede en marcha."
  done < <(jq -r '.[] | select(.desplegando) | .nombre' <<< "$servicios")
  crear_token || die "No se ha podido crear un token temporal en Skyway."
  for grupo in '.tipo != "database"' '.tipo == "database"'; do
    ids="$(jq -r ".[] | select($grupo) | .id" <<< "$servicios")"
    quedan="$ids"; fin=$((SECONDS + 180))
    while :; do
      # shellcheck disable=SC2086 # una lista de identificadores
      quedan="$(parar_servicios $quedan)"
      [[ -n "$quedan$(contenedores_en_marcha "$ids")" ]] || break
      (( SECONDS < fin )) || { revocar_token; die "$LA_PIEZA tiene servicios que no se han detenido en tres minutos."; }
      sleep 2
    done
  done
  revocar_token
}

# pedir <ruta>: el identificador del despliegue que crea un POST, o nada.
pedir() { api_ POST "$1" 2>/dev/null | jq -r '.deployment.id // empty' 2>/dev/null || true; }

# Respuesta de cada nombre servido por una dirección: «nombre código». Se
# comparan los de antes con los del servidor nuevo; sin mirar el certificado,
# que en el nuevo puede no estar todavía.
respuestas_en() {
  local ip="$1" n; shift
  for n in "$@"; do
    [[ "$n" != \** ]] || continue
    printf '%s %s\n' "$n" "$(curl -ksS --noproxy '*' -o /dev/null -m 15 --resolve "$n:443:$ip" -w '%{http_code}' "https://$n/" 2>/dev/null || true)"
  done
}

fichero_mudanza() { printf '%s/mudanza-%s.json' "$PROPIO_ESTADO_DIR" "${QUIEN//:/-}"; }
guardar_mudanza() {
  local filtro="$1" f actual; shift
  f="$(fichero_mudanza)"
  actual="$(cat "$f" 2>/dev/null || printf '{}')"
  jq "$@" "$filtro" <<< "$actual" | escribir_atomico "$f" 600
}
leer_mudanza() { jq -r "$1 // empty" "$(fichero_mudanza)" 2>/dev/null || true; }

# ---------- servidor nuevo ----------

cmd_mudanza_conectar() {
  local datos=''
  while [[ $# -gt 0 ]]; do
    case "$1" in --datos) datos="${2:-}"; shift;; *) die "Opción desconocida para «conectar»: $1";; esac
    shift
  done
  abrir_mudanza
  local linea origen=/dev/tty re='^(S3_ENDPOINT|S3_REGION|S3_BUCKET|S3_PREFIJO|S3_ACCESS_KEY|S3_SECRET_KEY|CONTRASENA)=(.*)$'
  local -A d=()
  if [[ -n "$datos" ]]; then
    [[ -f "$datos" ]] || die "No existe el fichero $datos."
    origen="$datos"
  else
    info "En el servidor actual, ejecuta «sudo skyway copias datos-recuperacion» y pega aquí las líneas que muestra (no se verán en pantalla)."
  fi
  exec 7< "$origen"
  while IFS= read -rs linea <&7 || [[ -n "$linea" ]]; do
    [[ "$linea" =~ $re ]] || continue
    d[${BASH_REMATCH[1]}]="${BASH_REMATCH[2]%$'\r'}"
    # Es la última línea que imprime «datos-recuperacion».
    [[ "${BASH_REMATCH[1]}" != CONTRASENA ]] || break
  done
  exec 7<&-
  local k
  for k in S3_ENDPOINT S3_REGION S3_BUCKET S3_PREFIJO S3_ACCESS_KEY S3_SECRET_KEY CONTRASENA; do
    [[ -n "${d[$k]:-}" ]] || die "Falta $k en los datos de recuperación."
  done
  if leer_config && [[ "$CFG_S3_ENDPOINT/$CFG_S3_BUCKET/$CFG_S3_PREFIJO" == "${d[S3_ENDPOINT]}/${d[S3_BUCKET]}/${d[S3_PREFIJO]}" ]]; then
    die "Esos son los datos de las copias de este mismo servidor. Aquí hacen falta los del servidor actual."
  fi
  mkdir -p "$MUDANZA_CONFIG_DIR" && chmod 700 "$MUDANZA_CONFIG_DIR"
  printf 'DESTINO=s3\nS3_ENDPOINT=%s\nS3_REGION=%s\nS3_BUCKET=%s\nS3_PREFIJO=%s\nS3_ESTILO=auto\n' \
    "${d[S3_ENDPOINT]}" "${d[S3_REGION]}" "${d[S3_BUCKET]}" "${d[S3_PREFIJO]}" | escribir_atomico "$MUDANZA_CONFIG_DIR/config" 600
  printf 'AWS_ACCESS_KEY_ID=%s\nAWS_SECRET_ACCESS_KEY=%s\n' "${d[S3_ACCESS_KEY]}" "${d[S3_SECRET_KEY]}" | escribir_atomico "$MUDANZA_CONFIG_DIR/s3.env" 600
  printf '%s\n' "${d[CONTRASENA]}" | escribir_atomico "$MUDANZA_CONFIG_DIR/contrasena" 600
  usar_copias_de_origen
  leer_instantaneas
  local ultima
  ultima="$(jq -r "$JQ_EJECUCIONES"' | map(select(.alcance == "todo" and .resultado != "incompleta")) | first | .id // empty' <<< "$INSTANTANEAS")"
  [[ -n "$ultima" ]] || die "Se llega a las copias del otro servidor, pero todavía no hay ninguna completa."
  ok "Conectado con las copias del servidor actual. La última completa es la $ultima."
  [[ -z "$datos" ]] || warn "Elimina ya $datos: abre todas las copias del otro servidor."
  info "Cuando termines todos los traslados, retira este acceso: sudo skyway mudanza desconectar"
}

# Desde aquí, las funciones de copias leen las del servidor actual. El panel de
# este no tiene que mostrarlas como suyas.
usar_copias_de_origen() {
  [[ -s "$MUDANZA_CONFIG_DIR/contrasena" ]] || die "Este servidor aún no puede leer las copias del actual: sudo skyway mudanza conectar"
  # shellcheck disable=SC2034 # las leen las funciones de copias.sh
  CONFIG_DIR="$MUDANZA_CONFIG_DIR" DIR_PANEL=''
  ESTADO_DIR="$MUDANZA_ESTADO_DIR"
  mkdir_estado
  cargar_config
  exigir_conexion
}

cmd_mudanza_desconectar() {
  abrir_mudanza
  rm -rf "$MUDANZA_CONFIG_DIR" "$MUDANZA_ESTADO_DIR"
  ok "Retirado el acceso a las copias del otro servidor. Los proyectos trasladados siguen en marcha aquí."
}

# importar_pieza <ejecución o vacío>: la configuración, las variables y las
# claves del proyecto, de la copia del panel. Deja en IMPORTADO lo que ha
# guardado Skyway. Las claves van de un proceso al otro sin pasar por un fichero;
# la base de la copia, en una carpeta temporal que solo lee root.
IMPORTADO=''
VOL_ORIGEN=''
SNAP_PANEL=''
importar_pieza() {
  local fila dominio version aqui
  elegir_ejecucion skyway "$1" ''
  info "Configuración: $(resumen_copia)"
  version="$(jq -r '.skyway.version // empty' "$MANIFIESTO")"
  aqui="$(docker exec skyway node -p "require('./package.json').version" 2>/dev/null || true)"
  if version_posterior "$version" "$aqui"; then
    die "El servidor actual tiene Skyway $version y este, $aqui: actualiza este antes («sudo skyway update»)."
  fi
  fila="$(jq -c '[.elementos[] | select(.tipo == "volumen" and .rol == "datos-skyway" and .snapshot != null)] | first // empty' "$MANIFIESTO")"
  [[ -n "$fila" ]] || die "La copia $EJECUCION no lleva los datos del panel."
  VOL_ORIGEN="$(jq -r '.nombre' <<< "$fila")"; SNAP_PANEL="$(jq -r '.snapshot' <<< "$fila")"
  rm -rf "$TRABAJO/panel"; mkdir -p "$TRABAJO/panel"
  restic_ -v "$TRABAJO/panel:/salida" -- restore "$SNAP_PANEL:/volumenes/$VOL_ORIGEN" --target /salida --include '/skyway.db*' --include '/*.key' >/dev/null \
    || die "No se ha podido leer el panel de la copia."
  # La dirección del panel de origen: un proyecto con IA la lleva en sus variables.
  dominio="$(restic_ -- dump "$(instantanea_de '.tipo == "config"')" /elementos/config/skyway/.env 2>/dev/null | sed -n 's/^SKYWAY_DOMAIN=//p' | tail -n 1 | tr -d "\"'" || true)"
  local -a st=()
  # Sin registro: Docker guardaría esta salida, con las claves, en un fichero suyo.
  IMPORTADO="$( set +e; docker run --rm --log-driver none --network none --entrypoint node -e DATA_DIR=/data -e "SKYWAY_DOMAIN=$dominio" -v "$TRABAJO/panel:/data" "$IMAGEN_SKYWAY" \
      server/dist/tools/mudanza.js exportar --pieza "$PIEZA" | herramienta_mudanza importar; st=("${PIPESTATUS[@]}"); [[ "${st[*]}" == "0 0" ]] )" \
    || { rm -rf "$TRABAJO/panel"; die "No se ha podido traer la configuración de $PIEZA."; }
  rm -rf "$TRABAJO/panel"
  PIEZA_ID="$(jq -r '.proyecto.id' <<< "$IMPORTADO")"
  local a
  while IFS= read -r a; do [[ -z "$a" ]] || warn "$a"; done < <(jq -r '.avisos[]' <<< "$IMPORTADO")
  ok "$(jq -r '"Configuración de «\(.proyecto.nombre)»: \(.servicios | length) servicio(s) con sus variables" + (if (.ajustes | length) > 0 then ", y este servidor recibe: \(.ajustes | join(", "))." else "." end)' <<< "$IMPORTADO")"
}

# traer_datos <ejecución o vacío>: volúmenes, imágenes y contenido de las webs.
traer_datos() {
  local servicios v id snap ruta imagen web listado
  # El contenido de una web subida a Skyway va con los datos del panel.
  while IFS= read -r id; do
    [[ -n "$id" ]] || continue
    web="$(jq -r --arg id "$id" '.servicios[] | select(.id == $id) | .nombre' <<< "$IMPORTADO")"
    # Entero en una variable: «grep -q» al final de la tubería la cortaría y parecería que no está.
    listado="$(restic_ -- ls "$SNAP_PANEL" "/volumenes/$VOL_ORIGEN/sites/$id" 2>/dev/null)" || die "No se ha podido leer de la copia el contenido de la web $web."
    if grep -q "/sites/$id\$" <<< "$listado"; then
      docker exec skyway mkdir -p "/data/sites/$id"
      restic_ -v "$VOL_DATOS:/destino" -- restore "$SNAP_PANEL:/volumenes/$VOL_ORIGEN/sites/$id" --target "/destino/sites/$id" --delete >/dev/null \
        || die "No se ha podido traer el contenido de la web $web."
      ok "  Contenido de la web $web."
    else
      warn "La web $web no tiene contenido en la copia."
    fi
  done < <(jq -r '.servicios[] | select(.estatica) | .id' <<< "$IMPORTADO")

  elegir_ejecucion "proyecto:$PIEZA_ID" "$1" ''
  info "Datos: $(resumen_copia)"
  servicios="$(jq -c --arg p "$PIEZA_ID" '([.elementos[] | select(.tipo == "volumen" and .snapshot != null) | .nombre]) as $copiados
    | [(.skyway.inventario.proyectos // [])[] | select(.id == $p) | .servicios[]
        | .sinCopia = ((.volumenes // []) - $copiados) | .volumenes = ((.volumenes // []) - .sinCopia)]' "$MANIFIESTO")"
  [[ "$(jq 'length' <<< "$servicios")" != 0 ]] || die "La copia $EJECUCION no incluye $PIEZA."
  # Un servicio que nunca se desplegó declara un volumen que no existe; con versión en marcha, falta de verdad.
  v="$(jq -r '[.[] | select(.detenido | not) | select((.sinCopia | length) > 0) | .nombre] | join(", ")' <<< "$servicios")"
  [[ -z "$v" ]] || warn "Sin datos en la copia: $v. Compruébalo antes de seguir."
  restaurar_servicios "$servicios" 0
  while IFS=$'\t' read -r snap ruta imagen; do
    [[ -n "$snap" ]] || continue
    docker image inspect "$imagen" >/dev/null 2>&1 && continue
    local -a st=()
    { restic_ -- dump "$snap" "$ruta" | docker load -q >/dev/null; st=("${PIPESTATUS[@]}"); } || true
    if [[ "${st[*]}" == "0 0" ]]; then ok "  Versión en marcha $imagen."; else warn "  La imagen $imagen no se ha podido traer: se compilará desde su repositorio."; fi
  done < <(jq -r --arg p "$PIEZA_ID" '.elementos[] | select(.tipo == "imagen" and .proyecto == $p and .snapshot != null) | [.snapshot, .ruta, .imagen] | @tsv' "$MANIFIESTO")
}

# Los certificados que la pieza ya tiene en el servidor actual (certificados.sh).
traer_certificados_de_la_pieza() {
  local -a nombres=()
  mapfile -t nombres < <(herramienta_mudanza nombres --pieza "$PIEZA" | jq -r '.nombres[]')
  traer_certificados ${nombres[@]+"${nombres[@]}"}
}

# desplegar_pieza: primero las bases y, cuando responden, lo demás. Un servicio
# de repositorio vuelve con la versión que tenía en marcha, sin compilar.
desplegar_pieza() {
  local s id dep r mal=''
  local -a deps=()
  crear_token || return 1
  while IFS= read -r id; do
    [[ -n "$id" ]] || continue
    r="$(pedir "/services/$id/deploy")"
    if [[ -n "$r" ]]; then deps+=("$r"); else mal+="$id "; fi
  done < <(jq -r '.servicios[] | select(.tipo == "database" and (.detenido | not)) | .id' <<< "$IMPORTADO")
  mal+="$(esperar_despliegues 900 ${deps[@]+"${deps[@]}"})"
  deps=()
  if [[ -z "${mal// /}" ]]; then
    while IFS= read -r s; do
      [[ -n "$s" ]] || continue
      id="$(jq -r '.id' <<< "$s")"; dep="$(jq -r '.despliegue.id // empty' <<< "$s")"; r=''
      if [[ -n "$dep" ]] && docker image inspect "$(jq -r '.despliegue.imagen' <<< "$s")" >/dev/null 2>&1; then r="$(pedir "/deployments/$dep/rollback")"; fi
      [[ -n "$r" ]] || r="$(pedir "/services/$id/deploy")"
      if [[ -n "$r" ]]; then deps+=("$r"); else mal+="$id "; fi
    done < <(jq -c '.servicios[] | select(.tipo != "database" and (.detenido | not))' <<< "$IMPORTADO")
    mal+="$(esperar_despliegues 1800 ${deps[@]+"${deps[@]}"})"
  fi
  revocar_token
  [[ -z "${mal//[[:space:]]/}" ]] || { fallo "Servicios que no han arrancado: $(tr '\n' ' ' <<< "$mal")"; return 1; }
}

# preparar_pieza <IP>: con lo de la última copia ya aquí, la final solo trae lo que ha cambiado.
preparar_pieza() {
  if [[ "$PIEZA" == correo ]]; then preparar_correo "$1"; return; fi
  importar_pieza ''
  traer_certificados_de_la_pieza
  traer_datos ''
}

# La dirección de este servidor. $1 = la de --ip, si se ha indicado.
direccion_de_aqui() {
  local ip="$1"
  [[ -n "$ip" ]] || ip="$(ip_publica)" || die "No se ha podido averiguar la dirección pública de este servidor: indícala con --ip."
  [[ "$ip" =~ ^[0-9]{1,3}(\.[0-9]{1,3}){3}$ ]] || die "--ip es una dirección IPv4."
  printf '%s' "$ip"
}

cmd_mudanza_preparar() {
  local ip=''
  leer_pieza "${1:-}"
  if [[ "${2:-}" == --ip ]]; then ip="${3:-}"; elif [[ $# -gt 1 ]]; then die "Opción desconocida para «preparar»: $2"; fi
  abrir_mudanza
  # Un proyecto no la lleva en su configuración; el correo, sí.
  if [[ "$PIEZA" == correo ]]; then ip="$(direccion_de_aqui "$ip")"; fi
  usar_copias_de_origen
  nuevo_trabajo
  titulo "Preparar en este servidor: $QUIEN"
  leer_instantaneas
  preparar_pieza "$ip"
  ok "Preparado. No hay nada en marcha aquí: todo sigue funcionando en el servidor actual."
  info "Cuando quieras hacer el cambio, aquí: sudo skyway mudanza recibir $QUIEN"
}

cmd_mudanza_recibir() {
  local minutos=120 ip='' quien="${1:-}"
  [[ $# -eq 0 ]] || shift
  while [[ $# -gt 0 ]]; do
    case "$1" in
      --ip) ip="${2:-}"; shift;;
      --espera) minutos="${2:-}"; shift;;
      *) die "Opción desconocida para «recibir»: $1";;
    esac
    shift
  done
  leer_pieza "$quien"
  [[ "$minutos" =~ ^[0-9]{1,4}$ ]] || die "--espera son minutos."
  abrir_mudanza
  ip="$(direccion_de_aqui "$ip")"
  usar_copias_de_origen
  nuevo_trabajo
  titulo "Recibir: $QUIEN"
  leer_instantaneas
  preparar_pieza "$ip"
  retirar_mensajes
  INTENTO="$(od -An -N4 -tx1 /dev/urandom | tr -d ' \n')"
  mensaje_enviar espera "ip:$ip"
  MUDANZA_SI_FALLA=retirar
  ok "Este servidor está preparado."
  info "Ahora, en el servidor actual: sudo skyway mudanza pasar $QUIEN --a $ip"
  while :; do
    esperar_mensaje "$minutos" "$INTENTO" pedido copia cancelado || die "El servidor actual no ha empezado el traslado en $minutos minutos. Repite la orden cuando lo vayas a hacer."
    [[ "$(del_mensaje fase)" == pedido ]] || break
    # El actual pregunta antes de detener nada: un «espera» de una orden ya cortada no basta.
    MUDANZA_PAUSA="$MUDANZA_PAUSA_CORTE"
    mensaje_enviar preparado
    info "El servidor actual ha empezado: lo detiene todo y hace la copia final."
  done
  [[ "$(del_mensaje fase)" == copia ]] || { MUDANZA_SI_FALLA=''; die "El servidor actual ha cancelado el traslado. Aquí no hay nada en marcha."; }
  local panel datos
  panel="$(del_mensaje panel)"; datos="$(del_mensaje datos)"
  info "Copia final recibida ($datos)."
  INSTANTANEAS=''
  # Desde aquí, este lado se detiene antes de decir que algo ha fallado: el actual vuelve a arrancar.
  MUDANZA_SI_FALLA=detener
  if ! ( poner_en_marcha "$panel" "$datos" "$ip" ); then
    MUDANZA_SI_FALLA=''
    detener_y_avisar fallo "$LA_PIEZA no ha arrancado bien aquí. Revisa el motivo en el historial de despliegues de este panel."
    die "Traslado sin terminar."
  fi
  mensaje_enviar listo
  ok "$LA_PIEZA está en marcha en este servidor. El actual comprueba que responde igual y cambia las direcciones."
  MUDANZA_SI_FALLA=''
  if ! esperar_mensaje 60 "$INTENTO" hecho rechazo; then
    warn "El servidor actual no ha confirmado el cambio de direcciones. $LA_PIEZA sigue en marcha aquí: mira allí cómo ha terminado la orden."
    [[ "$PIEZA" != correo ]] || warn "Hasta que cambien no sale ningún mensaje de este servidor. Cuando apunten aquí: sudo skyway mudanza confirmar correo"
    return 1
  fi
  if [[ "$(del_mensaje fase)" == rechazo ]]; then
    detener_y_avisar fallo "El servidor actual ha descartado el traslado porque las respuestas no son iguales."
    die "Traslado sin terminar."
  fi
  retirar_mensajes
  pieza_recibida
  ok "Traslado terminado: las direcciones ya apuntan a este servidor."
}

# Desde ahora es de este servidor. Si antes salió de él, aquel traslado queda deshecho.
pieza_recibida() {
  if [[ "$PIEZA" == correo ]]; then correo_recibido; actualizaciones_de_correo on; fi
  rm -f "$(fichero_mudanza)"
}

# Para cuando el aviso de «hecho» no llega: con las direcciones ya cambiadas.
cmd_mudanza_confirmar() {
  leer_pieza "${1:-}"
  abrir_mudanza
  confirmar "¿Apuntan ya a este servidor sus direcciones?" || { info "Cancelado."; return 0; }
  pieza_recibida
  ok "$LA_PIEZA queda en este servidor."
}

# detener_y_avisar <fase> <motivo>: el servidor actual arranca en cuanto lee el
# aviso, así que solo se envía con todo detenido aquí.
detener_y_avisar() {
  if ( detener_pieza ); then
    ( mensaje_enviar "$1" ) || true
    fallo "$2 Aquí se ha detenido y el servidor actual lo vuelve a arrancar."
  else
    fallo "$2 No se ha podido detener lo que ha arrancado aquí: el servidor actual no volverá a arrancar sin que lo confirmes allí."
  fi
}

# En un subshell, que no hereda las señales de copias.sh: sin estas, un Ctrl-C se
# lo queda el programa en curso y se arrancaría todo antes de atenderlo.
poner_en_marcha() {
  trap 'exit 130' INT
  trap 'exit 143' TERM HUP
  if [[ "$PIEZA" == correo ]]; then restaurar_correo_de_origen "$2" "$3" || die "El correo no ha arrancado."; return; fi
  importar_pieza "$1"
  traer_certificados_de_la_pieza
  traer_datos "$2"
  herramienta_mudanza abrir --pieza "$PIEZA" >/dev/null || die "Skyway no ha podido abrir el proyecto."
  desplegar_pieza || die "Hay servicios que no han arrancado."
}

# Cierra la pieza en este servidor y detiene lo que tenga en marcha.
detener_pieza() {
  local cierre
  if [[ "$PIEZA" == correo ]]; then detener_correo_recibido; return; fi
  cierre="$(herramienta_mudanza cerrar --pieza "$PIEZA")" || die "Skyway no ha podido cerrar $PIEZA."
  detener_servicios "$(jq -c '.servicios' <<< "$cierre")"
}

cmd_mudanza_parar() {
  leer_pieza "${1:-}"
  abrir_mudanza
  confirmar "$LA_PIEZA dejará de funcionar en este servidor. ¿Continuar?" || { info "Cancelado."; return 0; }
  detener_pieza
  ok "$LA_PIEZA está detenido en este servidor. Sus datos se conservan."
}

# ---------- servidor actual ----------

# Vuelve a arrancar en este servidor lo que estaba en marcha.
reabrir_pieza() {
  local abiertos id tipo i ids
  if [[ "$PIEZA" == correo ]]; then arrancar_pila_de_correo || return 1; fi
  abiertos="$(herramienta_mudanza abrir --pieza "$PIEZA")" || return 1
  crear_token || return 1
  for tipo in '.tipo == "database"' '.tipo != "database"'; do
    ids="$(jq -r ".servicios[] | select($tipo) | .id" <<< "$abiertos")"
    for id in $ids; do
      api_ POST "/services/$id/start" >/dev/null 2>&1 || true
      # Sin su contenedor (se ha limpiado), se despliega otra vez.
      [[ -n "$(contenedores_en_marcha "$id")" ]] || pedir "/services/$id/deploy" >/dev/null
    done
    for ((i = 0; i < 60; i++)); do
      local falta=0
      for id in $ids; do [[ -n "$(contenedores_en_marcha "$id")" ]] || falta=1; done
      (( falta )) || break
      sleep 2
    done
    (( ${falta:-0} == 0 )) || { revocar_token; return 1; }
  done
  revocar_token
  if [[ "$PIEZA" == correo ]]; then actualizaciones_de_correo on; fi
  ok "$LA_PIEZA vuelve a estar en marcha en este servidor."
}

copia_final() {
  local alcance="$1" id
  COPIAS_CERROJO_HEREDADO=1 COPIAS_LIMITE_ACCESO=60 bash "$SELF" copia --alcance "$alcance" --motivo mudanza >&2 || return 1
  id="$(jq -r 'select(.ultima.resultado != "fallida") | .ultima.id // empty' "$ESTADO_DIR/estado.json")"
  [[ -n "$id" ]] && printf '%s' "$id"
}

# cambiar_dns <IP nueva> <IPv6 nueva o vacía>: cambia los registros y guarda la
# referencia con la que se deshace. Repetirlo solo cambia los que falten.
cambiar_dns() {
  local salida cambio codigo=0
  local -a v6=()
  [[ -z "$2" ]] || v6=(--ipv6-nueva "$2")
  salida="$(herramienta_mudanza dns --pieza "$PIEZA" --ip-nueva "$1" ${v6[@]+"${v6[@]}"} --aplicar si)" || codigo=1
  cambio="$(jq -r '.cambio // empty' <<< "${salida:-null}" 2>/dev/null || true)"
  if [[ -n "$cambio" ]]; then guardar_mudanza '.cambios += [$c]' --arg c "$cambio"; fi
  mostrar_dns "${salida:-null}"
  return "$codigo"
}

mostrar_dns() {
  jq -r '(.cambios // [])[] | "  \(if .estado == "error" then "✗" else "·" end) \(.tipo) \(.nombre): \(.antes // "nada") → \(.despues // "se retira")"' <<< "$1" >&2 || true
  local a
  while IFS= read -r a; do [[ -z "$a" ]] || warn "Fuera de nuestra cuenta de Cloudflare, hay que cambiarlo en su proveedor: $a"; done < <(jq -r '(.aMano // [])[] | if type == "object" then (.nombre // tostring) else tostring end' <<< "$1")
  while IFS= read -r a; do [[ -z "$a" ]] || warn "$a"; done < <(jq -r '(.avisos // [])[]' <<< "$1")
}

cmd_mudanza_pasar() {
  local quien="${1:-}" ip='' ipv6=''
  [[ $# -eq 0 ]] || shift
  while [[ $# -gt 0 ]]; do
    case "$1" in
      --a) ip="${2:-}"; shift;;
      --ipv6) ipv6="${2:-}"; shift;;
      *) die "Opción desconocida para «pasar»: $1";;
    esac
    shift
  done
  leer_pieza "$quien"
  [[ "$ip" =~ ^[0-9]{1,3}(\.[0-9]{1,3}){3}$ ]] || die "Indica la dirección IPv4 del servidor nuevo con --a."
  need git
  abrir_mudanza
  cargar_config
  exigir_conexion

  # 1. Comprobaciones. Hasta que el servidor nuevo avisa y se confirma, aquí no cambia nada.
  titulo "Trasladar a $ip: $QUIEN"
  local avisos nombres plan a
  avisos="$(herramienta_mudanza avisos --pieza "$PIEZA")" || die "No se puede trasladar «$QUIEN»."
  if [[ "$PIEZA" == correo ]]; then exigir_mailway; else PIEZA_ID="$(jq -r '.proyecto.id' <<< "$avisos")"; fi
  while IFS= read -r a; do [[ -z "$a" ]] || warn "$a"; done < <(jq -r '.avisos[]' <<< "$avisos")
  if [[ "$PIEZA" != correo ]] && proyecto_excluido "$PIEZA_ID"; then die "Este proyecto está excluido de las copias externas, y el traslado se hace con una copia. Inclúyelo antes: sudo skyway copias proyectos-excluidos incluir $PIEZA_ID"; fi
  nombres="$(herramienta_mudanza nombres --pieza "$PIEZA" | jq -r '.nombres[]')"
  local -a lista=() v6=()
  mapfile -t lista < <(printf '%s' "$nombres" | grep . || true)
  [[ -z "$ipv6" ]] || v6=(--ipv6-nueva "$ipv6")
  if (( ${#lista[@]} > 0 )); then
    plan="$(herramienta_mudanza dns --pieza "$PIEZA" --ip-nueva "$ip" ${v6[@]+"${v6[@]}"})" || die "No se puede preparar el cambio de DNS."
    info "Direcciones que van a cambiar:"
    mostrar_dns "$plan"
    [[ "$(curl -ksS --noproxy '*' -o /dev/null -m 15 -w '%{http_code}' "https://$ip/" 2>/dev/null || true)" != 000 ]] \
      || die "El servidor nuevo ($ip) no responde en el puerto 443. Abre los puertos 80 y 443 en su cortafuegos."
  fi
  info "Esperando al servidor nuevo. Allí tiene que estar en marcha: sudo skyway mudanza recibir $QUIEN"
  esperar_mensaje 60 '' espera || die "El servidor nuevo no ha avisado en una hora. Aquí no ha cambiado nada."
  [[ "$(del_mensaje ip)" == "$ip" ]] || die "El servidor que espera es $(del_mensaje ip), no $ip. Aquí no ha cambiado nada."
  INTENTO="$(del_mensaje intento)"
  ok "El servidor nuevo está preparado."
  MUDANZA_SI_FALLA=cancelar
  confirmar "$LA_PIEZA se detendrá aquí unos minutos, hasta que arranque en $ip. ¿Empezar?" || { info "Cancelado."; return 0; }
  MUDANZA_PAUSA="$MUDANZA_PAUSA_CORTE"
  mensaje_enviar pedido
  esperar_mensaje 3 "$INTENTO" preparado || die "El servidor nuevo ya no está esperando. Vuelve a ejecutar allí «recibir»."

  # 2. Cierre y copia final. Un fallo hasta la copia vuelve a arrancar aquí la pieza.
  local antes t0=$SECONDS panel='' datos
  antes="$(respuestas_de_referencia ${lista[@]+"${lista[@]}"})"
  guardar_mudanza '{pieza: $p, id: $id, intento: $i, ip: $ip, ipv6: $v6, desde: $d, cambios: [], emparejado: $n}' --arg n "$(nombre_del_emparejado)" --arg p "$PIEZA" --arg id "$PIEZA_ID" --arg i "$INTENTO" --arg ip "$ip" --arg v6 "$ipv6" --arg d "$(ahora_iso)"
  MUDANZA_SI_FALLA=reabrir
  titulo "Detener en este servidor"
  detener_pieza_hacia "$ip"
  titulo "Copia final"
  if [[ "$PIEZA" == correo ]]; then
    datos="$(copia_final correo)" || die "La copia final del correo no ha terminado bien."
  else
    datos="$(copia_final "proyecto:$PIEZA_ID")" || die "La copia final de los datos no ha terminado bien."
    panel="$(copia_final skyway)" || die "La copia final del panel no ha terminado bien."
  fi
  # Antes de enviarla: si la respuesta se pierde, el servidor nuevo puede haberla leído.
  MUDANZA_SI_FALLA=avisar
  # Y si se pierde la conexión con este terminal, se termina igual: parar a mitad
  # la dejaría detenida. Hasta aquí, en cambio, vuelve a arrancar.
  trap 'exec >> "$ESTADO_DIR/mudanza.log" 2>&1' HUP
  mensaje_enviar copia "panel:$panel" "datos:$datos"

  # 3. El servidor nuevo arranca. Desde aquí, este solo vuelve si el nuevo ha dicho que se ha detenido.
  titulo "El servidor nuevo trae la copia final y arranca"
  if ! esperar_mensaje 60 "$INTENTO" listo fallo retirado; then
    fallo "El servidor nuevo no ha contestado en una hora. Mira allí el resultado de «recibir»."
    die "Traslado sin terminar: las direcciones no han cambiado."
  fi
  [[ "$(del_mensaje fase)" == listo ]] || volver_por_fallo "$LA_PIEZA no ha arrancado en el servidor nuevo."
  comparar_respuestas "$ip" "$antes" ${lista[@]+"${lista[@]}"} || {
    # Sin nadie delante no se da por bueno lo que no responde igual.
    if [[ "$ASUMIR_SI" == 1 ]] || ! confirmar "¿Cambiar las direcciones de todos modos? Con «no», todo vuelve a este servidor."; then
      mensaje_enviar rechazo
      esperar_mensaje 15 "$INTENTO" fallo || die "El servidor nuevo no ha confirmado que lo ha detenido: aquí no se arranca hasta comprobarlo."
      volver_por_fallo "$LA_PIEZA no responde igual en el servidor nuevo."
    fi
  }

  # 4. DNS.
  if (( ${#lista[@]} > 0 )); then
    titulo "Cambio de direcciones"
    cambiar_dns "$ip" "$ipv6" || { fallo "Alguna dirección no se ha cambiado. Repite solo ese paso: sudo skyway mudanza dns $QUIEN"; exit 1; }
  fi
  guardar_mudanza '.terminado = $d' --arg d "$(ahora_iso)"
  MUDANZA_SI_FALLA=''
  ( mensaje_enviar hecho ) || true
  ok "$LA_PIEZA funciona en $ip. Ha estado detenido $(duracion_legible $((SECONDS - t0)))."
  como_volver
  if [[ "$PIEZA" == correo ]]; then
    info "Aquí queda detenido, con sus buzones. Los clientes no tienen que cambiar nada: el nombre del servidor de correo es el mismo."
  else
    info "Aquí queda detenido, con sus datos. A partir de una semana puedes eliminarlo desde este panel: eliminarlo no toca sus direcciones nuevas."
  fi
}

# El servidor nuevo ha dicho que lo ha detenido: aquí vuelve a arrancar con sus datos.
volver_por_fallo() {
  MUDANZA_SI_FALLA=''
  ( reabrir_pieza ) || die "$1 Aquí tampoco se ha podido arrancar. Repite: sudo skyway mudanza volver $QUIEN"
  rm -f "$(fichero_mudanza)"
  retirar_mensajes
  die "$1 Sigue en este, con sus datos y sus direcciones."
}

# Lo que responde cada servidor: una línea por nombre y, en el correo, por puerto.
respuestas_de_aqui() {
  respuestas_en 127.0.0.1 "$@"
  [[ "$PIEZA" != correo ]] || respuestas_del_correo
}
# respuestas_de_referencia <nombre…>: las de aquí justo antes de detener la pieza.
# Una copia o un despliegue recién terminados dejan alguna dirección con un error
# unos segundos: tomado como referencia, el servidor nuevo quedaría descartado por
# responder bien. Se espera hasta un minuto, con todo en marcha todavía.
respuestas_de_referencia() {
  local i r='' con_error=''
  for ((i = 0; i <= 12; i++)); do
    if (( i == 1 )); then info "Aquí no responde bien ahora mismo: $con_error. Se espera hasta un minuto, sin detener nada."; fi
    (( i == 0 )) || sleep 5
    r="$(respuestas_de_aqui "$@")"
    con_error="$(awk '/ (000|404|50[234]|cerrado)$/ { printf "%s%s (%s)", sep, $1, $2; sep = ", " }' <<< "$r")"
    [[ -n "$con_error" ]] || break
  done
  printf '%s\n' "$r"
}
respuestas_de_alli() {
  respuestas_en "$@"
  [[ "$PIEZA" != correo ]] || respuestas_del_correo "$1"
}

# comparar_respuestas <IP> <respuestas de aquí> <nombre…>: hasta un minuto y medio
# para que el servidor nuevo responda lo mismo que este.
comparar_respuestas() {
  local ip="$1" antes="$2" i ahora n codigo previo distintos; shift 2
  [[ $# -gt 0 ]] || return 0
  for ((i = 0; i < 18; i++)); do
    (( i == 0 )) || sleep 5
    ahora="$(respuestas_de_alli "$ip" "$@")"; distintos=''
    while read -r n codigo; do
      previo="$(awk -v n="$n" '$1 == n { sub(/^[^ ]+ /, ""); print }' <<< "$antes")"
      [[ -z "$n" || "$previo" == "$codigo" ]] || distintos+="$n (aquí $previo, allí $codigo) "
    done <<< "$ahora"
    if [[ -z "$distintos" ]]; then ok "Responde igual que aquí: $(tr '\n' ' ' <<< "$ahora")"; return 0; fi
  done
  warn "No responden igual: $distintos"
  return 1
}

detener_pieza_hacia() {
  local cierre
  cierre="$(herramienta_mudanza cerrar --pieza "$PIEZA" --servidor "$1")" || die "Skyway no ha podido cerrar $PIEZA."
  detener_servicios "$(jq -c '.servicios' <<< "$cierre")"
  if [[ "$PIEZA" == correo ]]; then parar_pila_de_correo; actualizaciones_de_correo off; fi
}

como_volver() {
  info "Para volver a este servidor: allí, «sudo skyway mudanza parar $QUIEN»; después aquí, «sudo skyway mudanza volver $QUIEN»."
}

cmd_mudanza_dns() {
  leer_pieza "${1:-}"
  need git
  abrir_mudanza
  cargar_config
  local ip; ip="$(leer_mudanza '.ip')"
  [[ -n "$ip" ]] || die "No hay ningún traslado de «$QUIEN» empezado en este servidor."
  confirmar "¿Está ya en marcha en $ip?" || { info "Cancelado."; return 0; }
  cambiar_dns "$ip" "$(leer_mudanza '.ipv6')" || die "Alguna dirección sigue sin cambiarse."
  guardar_mudanza '.terminado = $d' --arg d "$(ahora_iso)"
  ok "Las direcciones apuntan a $ip."
  # Allí, «recibir» espera este aviso para dar la pieza por suya (y dejar salir el correo).
  PIEZA_ID="$(leer_mudanza '.id')" INTENTO="$(leer_mudanza '.intento')"
  ( mensaje_enviar hecho ) || true
  info "Si en el servidor nuevo la orden «recibir» ya había terminado, allí: sudo skyway mudanza confirmar $QUIEN"
}

cmd_mudanza_volver() {
  leer_pieza "${1:-}"
  abrir_mudanza
  [[ -f "$(fichero_mudanza)" ]] || die "No hay ningún traslado de «$QUIEN» que deshacer en este servidor."
  local terminado c
  terminado="$(leer_mudanza '.terminado')"
  if [[ -n "$terminado" ]]; then
    warn "$LA_PIEZA funciona en $(leer_mudanza '.ip') desde $terminado (UTC). Lo que se haya guardado allí desde entonces no está en este servidor."
    info "Para conservarlo, haz el traslado en sentido contrario: aquí «recibir» y allí «pasar»."
  fi
  confirmar "¿Está ya detenido en el otro servidor («sudo skyway mudanza parar $QUIEN») y quieres volver con los datos de aquí?" || { info "Cancelado."; return 0; }
  # Primero arrancar y después las direcciones: nadie llega a un servidor parado.
  local cambios; cambios="$(leer_mudanza '.cambios | reverse | .[]')"
  reabrir_pieza || die "$LA_PIEZA no ha arrancado aquí: las direcciones no se han tocado. Revisa sus servicios en el panel."
  for c in $cambios; do
    herramienta_mudanza deshacer --cambio "$c" >/dev/null || die "$LA_PIEZA está en marcha aquí, pero alguna dirección sigue en el otro servidor. Repite: docker exec skyway node server/dist/tools/mudanza.js deshacer --cambio $c"
  done
  rm -f "$(fichero_mudanza)"
  ok "$LA_PIEZA vuelve a funcionar aquí, con sus direcciones de antes."
}

cmd_mudanza_estado() {
  exigir_root; need jq
  local f hay=0
  if [[ -f "$(fichero_cierre)" ]]; then hay=1; warn "Este servidor está cerrado desde $(jq -r '.desde' "$(fichero_cierre)") (UTC). Para abrirlo: sudo skyway mudanza reabrir-servidor"; fi
  for f in "$ESTADO_DIR"/mudanza-*.json; do
    [[ -f "$f" ]] || continue
    hay=1
    jq -r '"  \(.pieza) → \(.ip) · \(if .terminado then "terminado el \(.terminado)" else "sin terminar, desde \(.desde)" end)"' "$f"
  done
  if [[ -s "$MUDANZA_CONFIG_DIR/contrasena" ]]; then hay=1; info "Este servidor puede leer las copias de otro. Cuando no haga falta: sudo skyway mudanza desconectar"; fi
  [[ "$hay" == 1 ]] || info "No hay ningún traslado."
}

ayuda_mudanza() {
  cat >&2 <<EOF
${C_BOLD}skyway mudanza${C_RESET} — pasar un proyecto, el correo o el servidor entero a otra máquina, con vuelta atrás (docs/MUDANZA.md)

En el servidor nuevo, con Skyway instalado:
  ${C_ACC}conectar${C_RESET} [--datos F]         Acceso a las copias del servidor actual (sus datos de recuperación)
  ${C_ACC}preparar${C_RESET} <proyecto> [--ip IP] Trae la última copia sin arrancar nada. Se puede hacer días antes
  ${C_ACC}recibir${C_RESET} <proyecto> [--ip IP] Espera la copia final y lo pone en marcha
  ${C_ACC}confirmar${C_RESET} <proyecto>         Lo da por recibido si el servidor actual no ha podido avisar
  ${C_ACC}parar${C_RESET} <proyecto>             Lo detiene aquí, para volver al servidor anterior
  ${C_ACC}desconectar${C_RESET}                  Retira el acceso a las copias del otro servidor

En el servidor actual, mientras el nuevo espera en «recibir»:
  ${C_ACC}pasar${C_RESET} <proyecto> --a IP      Detiene, copia, espera al servidor nuevo y cambia las direcciones
      --ipv6 IP | ninguna       dirección IPv6 del servidor nuevo
  ${C_ACC}dns${C_RESET} <proyecto>               Repite solo el cambio de direcciones
  ${C_ACC}volver${C_RESET} <proyecto>            Lo arranca otra vez aquí y devuelve las direcciones

Donde pone <proyecto> vale también «correo»: Mailway entero, con sus buzones.

Para pasar el servidor entero a uno vacío (allí, «sudo bash restaurar.sh»):
  ${C_ACC}cerrar-servidor${C_RESET}              Lo detiene todo y hace la copia final
  ${C_ACC}reabrir-servidor${C_RESET} [--desde IP] Lo arranca otra vez aquí y devuelve las direcciones

En cualquiera: ${C_ACC}estado${C_RESET}, y ${C_ACC}conexiones${C_RESET}, que pregunta desde este servidor a Stripe, Dondominio,
Cloudflare, GitHub y los demás servicios conectados. Con ${C_DIM}-y${C_RESET}, ninguna orden pregunta.
EOF
}

cmd_mudanza() {
  local orden="${1:-}" a
  [[ $# -eq 0 ]] || shift
  local -a resto=()
  for a in "$@"; do
    case "$a" in -y|--yes) ASUMIR_SI=1;; *) resto+=("$a");; esac
  done
  set -- ${resto[@]+"${resto[@]}"}
  case "$orden" in
    conectar) cmd_mudanza_conectar "$@";;
    desconectar) cmd_mudanza_desconectar;;
    preparar) cmd_mudanza_preparar "$@";;
    recibir) cmd_mudanza_recibir "$@";;
    confirmar) cmd_mudanza_confirmar "$@";;
    parar) cmd_mudanza_parar "$@";;
    pasar) cmd_mudanza_pasar "$@";;
    dns) cmd_mudanza_dns "$@";;
    volver) cmd_mudanza_volver "$@";;
    cerrar-servidor) cmd_mudanza_cerrar_servidor "$@";;
    reabrir-servidor) cmd_mudanza_reabrir_servidor "$@";;
    conexiones) cmd_mudanza_conexiones "$@";;
    estado) cmd_mudanza_estado;;
    ''|-h|--help|ayuda) ayuda_mudanza;;
    *) die "Orden desconocida: «$orden» (prueba «skyway mudanza ayuda»).";;
  esac
}
