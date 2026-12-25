#!/usr/bin/env bash
#
# ordenes.sh: actualizar y reiniciar Skyway y Mailway a petición del panel
# (POST /api/system/ordenes), sin entrar en el servidor. Se usa como
# «skyway ordenes <orden>» (scripts/skyway lo delega aquí):
#
#   sudo skyway ordenes estado   Si están activas y las últimas órdenes
#   sudo skyway ordenes on|off   Las activa o las desactiva. Se instalan
#                                desactivadas: dan poder de root a un token del
#                                panel, así que alguien lo decide en el servidor
#
# Internas: «preparar» (la llama cada «skyway update») y «atender» (la lanza
# la unidad .path de systemd cuando el panel deja una petición).
#
# El panel no ejecuta nada en el host: deja un fichero en
# <datos de Skyway>/ordenes/peticiones y este script, como root, decide. Solo
# conoce los pares acción y pieza de orden_de; nada de lo que trae la petición
# llega a una línea de órdenes (el motivo y quien la pide solo se guardan como
# texto). Cada pieza se actualiza y se comprueba con su propia orden: aquí no
# hay ninguna lógica de actualización.
#
# El estado de verdad vive en /var/lib/skyway-ordenes (solo root), así que
# sobrevive a un reinicio del propio panel; en el volumen del panel solo hay
# una copia para que lo lea.
#
# Lo poco que comparte con copias.sh (escribir en el volumen del panel sin
# seguir enlaces) está repetido a propósito: copias.sh viaja solo dentro de
# cada copia y no puede depender de otro fichero.
set -euo pipefail

SELF="$(readlink -f "${BASH_SOURCE[0]}")"
RAIZ="$(cd "$(dirname "$SELF")/../.." && pwd)"
FORMATO=1
UNIDAD=skyway-ordenes
# Las tareas programadas que también paran servicios: una orden no se cruza con ellas.
PROGRAMADAS=(skyway-auto-update.service mailway-auto-update.service skyway-copias.service skyway-copias-peticiones.service)

# Las variables ORDENES_* existen para las pruebas; en un servidor no se definen.
ESTADO_DIR="${ORDENES_ESTADO_DIR:-/var/lib/skyway-ordenes}"
SYSTEMD_DIR="${ORDENES_SYSTEMD_DIR:-/etc/systemd/system}"
CERROJO_COPIAS="${ORDENES_CERROJO_COPIAS:-/var/lib/skyway-copias/cerrojo}"
# Con este fichero, el correo está en otro servidor (scripts/copias/mudanza-correo.sh).
CORREO_FUERA="$(dirname "$CERROJO_COPIAS")/mudanza-correo.json"
SKYWAY="${ORDENES_SKYWAY:-$RAIZ/scripts/skyway}"
MAILWAY="${ORDENES_MAILWAY:-/usr/local/bin/mailway}"
MARCA_ON="$ESTADO_DIR/activadas"
API_GITHUB="${ORDENES_API_GITHUB:-https://api.github.com}"

# Una petición más antigua no se ejecuta: nadie espera un reinicio pedido hace horas.
CADUCIDAD_S=900
# Órdenes ejecutadas como mucho en una hora. El panel aplica el mismo tope
# (server/src/ordenes.ts), pero el que manda es este.
MAX_POR_HORA=6
# Pausa desde que termina una orden hasta la siguiente (también en el panel):
# un fallo no encadena reinicios.
PAUSA_S=120
HISTORIAL=20
MAX_PETICION=4096

info() { printf '%s\n' "$*" >&2; }
warn() { printf '! %s\n' "$*" >&2; }
die() { printf '✗ %s\n' "$*" >&2; exit 1; }
exigir_root() { [[ "$(id -u)" == 0 ]] || die "Ejecútalo con sudo («sudo skyway ordenes …»)."; }
ahora_iso() { date -u +%Y-%m-%dT%H:%M:%SZ; }

# La lista cerrada: deja en ORDEN la línea de órdenes de «acción:pieza», o
# devuelve 1. Es la misma lista que ORDENES en server/src/ordenes.ts
# (server/test/ordenes.test.ts comprueba que coinciden).
ORDEN=()
orden_de() {
  case "$1" in
    actualizar:skyway) ORDEN=(bash "$SKYWAY" update --auto);;
    actualizar:mailway) ORDEN=("$MAILWAY" update --auto);;
    reiniciar:skyway) ORDEN=(bash "$SKYWAY" reiniciar panel --auto);;
    reiniciar:traefik) ORDEN=(bash "$SKYWAY" reiniciar traefik --auto);;
    reiniciar:mailway) ORDEN=("$MAILWAY" reiniciar --auto);;
    # Solo activar: desactivar los parches se hace en el servidor.
    activar:parches) ORDEN=(bash "$SKYWAY" parches on);;
    # «status» detrás: el instalador de Mailway solo avisa si un contenedor no
    # queda sano o si el panel conserva el secreto, y la orden tiene que decirlo.
    activar:traslado) ORDEN=(bash -c '"$1" traslado on && "$1" traslado status' traslado "$MAILWAY");;
    desactivar:traslado) ORDEN=(bash -c '"$1" traslado off && "$1" traslado status' traslado "$MAILWAY");;
    *) return 1;;
  esac
}

# Aviso por los canales de Ajustes → Canal de avisos. Sin canales no envía nada, y un
# fallo al avisar no cambia el resultado.
avisar() {
  timeout 60 docker exec skyway node server/dist/tools/aviso.js --nivel error --titulo 'Órdenes del servidor' --mensaje "$1" >/dev/null 2>&1 \
    || warn "No se ha podido enviar el aviso."
}

# ---------- carpeta del panel ----------

DIR_PANEL=''
# <volumen de datos>/ordenes, creada carpeta a carpeta y sin seguir enlaces.
localizar_dir_panel() {
  local vol mp d
  DIR_PANEL=''
  vol="$(docker inspect -f '{{range .Mounts}}{{if eq .Destination "/data"}}{{.Name}}{{end}}{{end}}' skyway 2>/dev/null)" || return 0
  [[ -n "$vol" ]] || return 0
  mp="$(docker volume inspect -f '{{.Mountpoint}}' "$vol" 2>/dev/null)" || return 0
  [[ -n "$mp" ]] && mp="$(realpath -e "$mp" 2>/dev/null)" || return 0
  for d in "$mp/ordenes" "$mp/ordenes/peticiones"; do
    if [[ ! -e "$d" && ! -L "$d" ]]; then mkdir -m 700 "$d" 2>/dev/null || true; fi
  done
  DIR_PANEL="$mp/ordenes"
  dir_panel_seguro || { warn "La carpeta de órdenes del panel ($DIR_PANEL) no es una carpeta normal: no se usa."; DIR_PANEL=''; }
}

# El contenedor también puede escribir en el volumen: se comprueba antes de
# cada uso que ningún tramo se haya cambiado por un enlace.
dir_panel_seguro() {
  local d
  [[ -n "$DIR_PANEL" ]] || return 1
  for d in "$DIR_PANEL" "$DIR_PANEL/peticiones"; do
    [[ -d "$d" && ! -L "$d" && "$(realpath -e "$d" 2>/dev/null)" == "$d" ]] || return 1
  done
}

escribir_atomico() {
  local destino="${1:?}" modo="$2" tmp
  tmp="$(mktemp "$destino.XXXXXX")" || return 1
  # mv -T: un enlace en el destino se reemplaza, no se sigue.
  if ! { cat > "$tmp" && chmod "$modo" "$tmp" && mv -fT "$tmp" "$destino"; }; then rm -f "${tmp:?}"; return 1; fi
}

# ---------- estado ----------

crear_estado_dir() { mkdir -p "$ESTADO_DIR" && chmod 700 "$ESTADO_DIR"; }

# estado_set '<filtro jq>' [argumentos de jq…]
estado_set() {
  local filtro="$1" f="$ESTADO_DIR/estado.json" actual nuevo; shift
  crear_estado_dir
  actual="$(cat "$f" 2>/dev/null || true)"
  jq -e 'type == "object"' >/dev/null 2>&1 <<< "$actual" || actual='{}'
  nuevo="$(jq "$@" --arg ahora "$(ahora_iso)" --argjson formato "$FORMATO" \
    "($filtro) | .formato = \$formato | .actualizado = \$ahora" <<< "$actual")" || die "No se ha podido preparar el estado de las órdenes."
  escribir_atomico "$f" 600 <<< "$nuevo" || die "No se ha podido escribir $f."
  if dir_panel_seguro; then
    escribir_atomico "$DIR_PANEL/estado.json" 600 <<< "$nuevo" || warn "No se ha podido dejar el estado en la carpeta del panel."
  fi
}

segundos_desde_la_ultima() {
  jq --argjson ahora "$(date +%s)" \
    '[(.historial // [])[] | select(.resultado != "rechazada") | .fin | fromdateiso8601? // 0] | $ahora - (max // 0)' \
    "$ESTADO_DIR/estado.json" 2>/dev/null || echo "$PAUSA_S"
}

version_de() {
  local dir="$1" commit version
  commit="$(git -c safe.directory="$dir" -C "$dir" rev-parse HEAD 2>/dev/null || true)"
  version="$(jq -r '.version // empty' "$dir/package.json" 2>/dev/null || true)"
  jq -cn --arg c "$commit" --arg v "$version" '{version: (if $v == "" then null else $v end), commit: (if $c == "" then null else $c end)}'
}

raiz_mailway() {
  local script
  script="$(readlink -e "$MAILWAY" 2>/dev/null)" || return 1
  (cd "$(dirname "$script")/.." && pwd)
}

# Versión y commit del código de cada pieza en el servidor: /api/health no
# dice el commit, y un cambio sin subir la versión no se distinguiría.
anotar_versiones() {
  local mailway=null dir
  if dir="$(raiz_mailway)"; then mailway="$(version_de "$dir")"; fi
  estado_set '.versiones = {skyway: $s, mailway: $m, fecha: $ahora}' --argjson s "$(version_de "$RAIZ")" --argjson m "$mailway"
}

# anotar <id> <acción> <pieza> <motivo> <quién> <inicio> <resultado> <código o null> <detalle>
anotar() {
  estado_set '.enCurso = null | .historial = ([{id: $id, accion: $a, pieza: $p, motivo: $m, solicitadoPor: $q,
      inicio: $i, fin: $ahora, resultado: $r, codigo: $c, detalle: $d}] + (.historial // []))[:($max | tonumber)]' \
    --arg id "$1" --arg a "$2" --arg p "$3" --arg m "$4" --arg q "$5" --arg i "$6" --arg r "$7" --argjson c "$8" --arg d "$9" --arg max "$HISTORIAL"
}

ejecutadas_ultima_hora() {
  jq --argjson desde "$(( $(date +%s) - 3600 ))" \
    '[(.historial // [])[] | select(.resultado != "rechazada" and ((.inicio | fromdateiso8601? // 0) > $desde))] | length' \
    "$ESTADO_DIR/estado.json" 2>/dev/null || echo 0
}

# ---------- atender ----------

# Motivo por el que ahora no se puede ejecutar, o nada. Una orden no se cruza
# con una actualización programada ni con una copia o una restauración, que
# tienen contenedores parados a propósito. Al revés lo garantiza systemd: las
# programadas esperan a esta unidad (Before= en su .service).
#
# Un reinicio conserva el cerrojo de las copias (descriptor 8) hasta terminar,
# y también el traslado, que recrea contenedores del correo; una actualización
# lo suelta, porque hace su propia copia previa.
OCUPADO=''
comprobar_ocupado() {
  local u
  OCUPADO=''
  for u in "${PROGRAMADAS[@]}"; do
    # Un servicio «oneshot» en marcha figura como «activating».
    if [[ "$(systemctl is-active "$u" 2>/dev/null || true)" == activating ]]; then
      OCUPADO="Está en marcha una tarea programada (${u%.service}). Repite la orden cuando termine."
      return 0
    fi
  done
  [[ -f "$CERROJO_COPIAS" ]] || return 0
  exec 8>>"$CERROJO_COPIAS"
  if ! flock -n 8; then
    exec 8>&-
    OCUPADO="Hay una copia o una restauración en curso. Repite la orden cuando termine."
  elif [[ "$1" != reiniciar:* && "$1" != *:traslado ]]; then
    exec 8>&-
  fi
}

# Una actualización pedida por el panel solo aplica la punta de «main» del
# repositorio de la casa y con su CI entera en verde. Deja en COMMIT el commit
# comprobado o, en NO_APTO, por qué no se actualiza. Ante la duda, no.
COMMIT='' NO_APTO=''
comprobar_main() {
  local pieza="$1" dir repo url rama ci
  COMMIT='' NO_APTO=''
  case "$pieza" in
    skyway) dir="$RAIZ" repo=NkrowOne/Skyway;;
    mailway) repo=NkrowOne/Mailway; dir="$(raiz_mailway)" || { NO_APTO="Mailway no está instalado en este servidor."; return 0; };;
  esac
  local -a git=(git -c safe.directory="$dir" -C "$dir")
  url="$("${git[@]}" remote get-url origin 2>/dev/null || true)"
  rama="$("${git[@]}" rev-parse --abbrev-ref --symbolic-full-name '@{u}' 2>/dev/null || true)"
  url="${url%/}"; url="${url%.git}"
  # Con «https://usuario:clave@…» la clave no debe salir en ningún mensaje: la dirección no se enseña.
  if [[ ! "${url,,}" =~ ^(https://([^/@]+@)?github\.com/|(ssh://)?git@github\.com[:/])"${repo,,}"$ || "$rama" != origin/main ]]; then
    NO_APTO="La copia del servidor no sigue la rama «main» de $repo: no se actualiza."
    return 0
  fi
  COMMIT="$(timeout 60 "${git[@]}" ls-remote origin refs/heads/main 2>/dev/null | cut -f1 || true)"
  [[ "$COMMIT" =~ ^[0-9a-f]{40}$ ]] || { NO_APTO="No se ha podido consultar «main» en GitHub: no se actualiza."; return 0; }
  ci="$(curl -fsS --max-time 30 -H 'Accept: application/vnd.github+json' \
    "$API_GITHUB/repos/$repo/commits/$COMMIT/check-runs?per_page=100" 2>/dev/null \
    | jq -r 'if (.total_count > (.check_runs | length)) then "desconocida" else
        # La revisión de seguridad programada (seguridad.yml) informa en Security: si su escaneo
        # falla, no debe dejar sin actualizar el servidor.
        .check_runs |= map(select((.app.slug // "") != "github-advanced-security"
          and ((.name // "") | IN("Dependencias npm", "Imágenes de la plataforma", "Análisis estático JavaScript y TypeScript") | not)))
        | if any(.check_runs[]; .status != "completed") then "en curso"
        elif any(.check_runs[]; .conclusion | IN("success", "skipped", "neutral") | not) then "con fallos"
        elif any(.check_runs[]; .conclusion == "success") then "verde"
        else "desconocida" end end' 2>/dev/null || true)"
  case "$ci" in
    verde) ;;
    'en curso') NO_APTO="La CI de «main» (${COMMIT:0:7}) no ha terminado: repite la orden cuando esté en verde.";;
    'con fallos') NO_APTO="La CI de «main» (${COMMIT:0:7}) tiene fallos: no se actualiza.";;
    *) NO_APTO="No se ha podido comprobar la CI de «main» (${COMMIT:0:7}): no se actualiza.";;
  esac
}

DESCARTADAS=0
descartar() { warn "$1: descartada."; DESCARTADAS=$((DESCARTADAS + 1)); }

atender_una() {
  local f="${1:?}" id peticion='' COMMIT='' accion pieza motivo quien inicio fecha edad codigo=0 resultado detalle salida rechazo=''
  id="$(basename "$f")"
  if [[ "$id" =~ ^[0-9]{13}-[0-9a-f]{4}\.json$ && -f "$f" && ! -L "$f" && "$(stat -c %s "$f")" -le "$MAX_PETICION" ]]; then
    peticion="$(head -c "$MAX_PETICION" "$f" | tr -d '\0')"
  fi
  id="${id%.json}"
  # Se borra antes de ejecutarla: si algo se corta a medias, no se repite sola.
  rm -f "${f:?}"
  # Con un campo de más tampoco vale: el panel solo escribe estos.
  if ! jq -e '(keys == ["accion", "fecha", "formato", "motivo", "pieza", "solicitadoPor"]) and .formato == 1 and ([.accion, .pieza, .motivo, .solicitadoPor, .fecha] | all(type == "string"))' >/dev/null 2>&1 <<< "$peticion"; then
    descartar "Petición no válida"
    return 0
  fi
  accion="$(jq -r .accion <<< "$peticion")"; pieza="$(jq -r .pieza <<< "$peticion")"
  if ! orden_de "$accion:$pieza"; then descartar "Orden fuera de la lista"; return 0; fi
  motivo="$(jq -r '.motivo[:300]' <<< "$peticion")"; quien="$(jq -r '.solicitadoPor[:200]' <<< "$peticion")"
  inicio="$(ahora_iso)"

  fecha="$(jq -r '.fecha | fromdateiso8601? // 0' <<< "$peticion")"
  edad=$(( $(date +%s) - ${fecha%%.*} ))
  if (( edad > CADUCIDAD_S || edad < -300 )); then
    rechazo="La petición ha caducado: el servidor no la atendió en $((CADUCIDAD_S / 60)) minutos."
  elif (( $(ejecutadas_ultima_hora) >= MAX_POR_HORA )); then
    rechazo="Se ha alcanzado el máximo de $MAX_POR_HORA órdenes por hora."
  elif (( $(segundos_desde_la_ultima) < PAUSA_S )); then
    rechazo="Tienen que pasar $((PAUSA_S / 60)) minutos desde la orden anterior."
  elif [[ "$pieza" =~ ^(mailway|traslado)$ && -f "$CORREO_FUERA" ]]; then
    # Un reinicio arrancaría aquí los buzones de antes del traslado.
    rechazo="El correo está en otro servidor ($(jq -r '.ip // "sin dirección"' "$CORREO_FUERA" 2>/dev/null)): la orden se da en el panel de aquel."
  else
    comprobar_ocupado "$accion:$pieza"
    rechazo="$OCUPADO"
    if [[ -z "$rechazo" && "$accion" == actualizar ]]; then
      comprobar_main "$pieza"
      rechazo="$NO_APTO"
    fi
  fi
  if [[ -n "$rechazo" ]]; then
    warn "Orden $id ($accion $pieza) rechazada: $rechazo"
    anotar "$id" "$accion" "$pieza" "$motivo" "$quien" "$inicio" rechazada null "$rechazo"
    return 0
  fi

  info "Orden $id: $accion $pieza (la pide $quien)."
  estado_set '.enCurso = {id: $id, accion: $a, pieza: $p, motivo: $m, solicitadoPor: $q, inicio: $i}' \
    --arg id "$id" --arg a "$accion" --arg p "$pieza" --arg m "$motivo" --arg q "$quien" --arg i "$inicio"
  salida="$(mktemp)"
  # Todo queda en journalctl -u skyway-ordenes; el panel recibe el final.
  # Sin el cerrojo propio (7): nada que lance la orden puede retenerlo.
  # ACTUALIZAR_SOLO: si «main» avanza entre la comprobación y la descarga, la
  # actualización se niega a aplicar un commit que nadie ha comprobado.
  ACTUALIZAR_SOLO="$COMMIT" "${ORDEN[@]}" </dev/null 2>&1 7>&- | tee "$salida" >&2 || codigo="${PIPESTATUS[0]}"
  exec 8>&-
  if [[ "$codigo" == 0 ]]; then resultado=correcta; else resultado=fallida; fi
  detalle="$(sed 's/\x1b\[[0-9;]*m//g' "$salida" | { grep -v '^[[:space:]]*$' || true; } | tail -n 4 | tr '\n' ' ')"
  rm -f "${salida:?}"
  if (( ${#detalle} > 600 )); then detalle="${detalle: -600}"; fi
  # La orden ha podido recrear el contenedor del panel.
  localizar_dir_panel
  anotar "$id" "$accion" "$pieza" "$motivo" "$quien" "$inicio" "$resultado" "$codigo" "$detalle"
  anotar_versiones
  info "Orden $id: $resultado (código $codigo)."
}

cmd_atender() {
  exigir_root
  [[ -e "$MARCA_ON" ]] || die "Las órdenes del panel están desactivadas («sudo skyway ordenes on»)."
  crear_estado_dir
  exec 7>>"$ESTADO_DIR/cerrojo"
  flock -n 7 || { info "Ya se están atendiendo órdenes."; return 0; }
  localizar_dir_panel
  [[ -n "$DIR_PANEL" ]] || die "No se ha encontrado la carpeta de datos del panel."
  # Con el cerrojo tomado no hay ninguna en marcha: la que siga anotada se cortó.
  if jq -e '.enCurso' "$ESTADO_DIR/estado.json" >/dev/null 2>&1; then
    estado_set '.historial = ([.enCurso + {fin: $ahora, resultado: "interrumpida", codigo: null, detalle: "La orden se cortó antes de terminar."}]
      + (.historial // []))[:($max | tonumber)] | .enCurso = null' --arg max "$HISTORIAL"
  fi
  local f
  for f in "$DIR_PANEL"/peticiones/*; do
    if [[ -e "$f" || -L "$f" ]]; then atender_una "$f"; fi
  done
  if (( DESCARTADAS > 0 )); then
    avisar "El servidor ha descartado $DESCARTADAS peticiones que no son órdenes válidas. El panel no las genera así: revisa quién ha escrito en su carpeta de datos (sudo journalctl -u $UNIDAD)."
  fi
}

# ---------- instalar y quitar ----------

systemd_ruta() {
  [[ "$1" != *$'\n'* ]] || die "La ruta $1 contiene un salto de línea."
  printf '"%s"' "$(printf '%s' "$1" | sed -e 's/\\/\\\\/g' -e 's/"/\\"/g' -e 's/%/%%/g' -e 's/\$/$$/g')"
}

# Idempotente: la llama cada actualización de Skyway. Nunca las activa: solo
# pone al día las unidades si alguien ya las activó en este servidor.
cmd_preparar() {
  exigir_root
  local h
  for h in jq docker flock systemctl; do
    command -v "$h" >/dev/null 2>&1 || die "Falta «$h»: el panel no podrá dar órdenes al servidor."
  done
  localizar_dir_panel
  if [[ ! -e "$MARCA_ON" ]]; then
    estado_set '.activas = false'
    info "Órdenes del panel desactivadas. Para que el panel pueda actualizar y reiniciar Skyway y Mailway: «sudo skyway ordenes on»."
    return 0
  fi
  [[ -n "$DIR_PANEL" ]] || die "No se ha encontrado la carpeta de datos del panel."
  mkdir -p "$SYSTEMD_DIR"
  escribir_atomico "$SYSTEMD_DIR/$UNIDAD.service" 644 <<EOF || die "No se ha podido escribir la unidad de systemd."
# Generado por «skyway ordenes»: no lo edites a mano. Para quitarlo: sudo skyway ordenes off
[Unit]
Description=Órdenes del panel de Skyway: actualizar y reiniciar Skyway y Mailway
Documentation=https://github.com/NkrowOne/Skyway/blob/main/docs/CONTROL-REMOTO.md
Wants=network-online.target
After=network-online.target docker.service
# Una tarea programada que llegue con una orden en marcha espera a que termine.
Before=${PROGRAMADAS[*]}

[Service]
Type=oneshot
User=root
# Docker y git leen su configuración de HOME, que systemd no fija.
Environment=HOME=/root
ExecStart=/bin/bash $(systemd_ruta "$SELF") atender
TimeoutStartSec=3h

# También al arrancar: una orden cortada por un reinicio del servidor queda
# como interrumpida en vez de bloquear las siguientes.
[Install]
WantedBy=multi-user.target
EOF
  escribir_atomico "$SYSTEMD_DIR/$UNIDAD.path" 644 <<EOF || die "No se ha podido escribir la unidad de systemd."
# Generado por «skyway ordenes»: no lo edites a mano.
[Unit]
Description=Órdenes del panel de Skyway

[Path]
DirectoryNotEmpty=$DIR_PANEL/peticiones

[Install]
WantedBy=paths.target
EOF
  systemctl daemon-reload || die "No se ha podido recargar systemd."
  systemctl enable "$UNIDAD.service" >/dev/null 2>&1 || warn "No se ha podido activar $UNIDAD.service al arrancar."
  systemctl enable --now "$UNIDAD.path" >/dev/null 2>&1 || die "No se ha podido activar $UNIDAD.path."
  estado_set '.activas = true'
  anotar_versiones
  info "El panel ya puede pedir que se actualicen y se reinicien Skyway y Mailway."
}

cmd_off() {
  exigir_root
  rm -f "${MARCA_ON:?}"
  # Solo la recepción: una orden en marcha termina (cortarla dejaría a medias una actualización).
  systemctl disable --now "$UNIDAD.path" >/dev/null 2>&1 || true
  systemctl disable "$UNIDAD.service" >/dev/null 2>&1 || true
  rm -f "${SYSTEMD_DIR:?}/${UNIDAD:?}.path" "${SYSTEMD_DIR:?}/${UNIDAD:?}.service"
  systemctl daemon-reload >/dev/null 2>&1 || true
  localizar_dir_panel
  estado_set '.activas = false'
  info "Órdenes del panel desactivadas. Para volver a activarlas: «sudo skyway ordenes on»."
}

cmd_on() {
  exigir_root
  crear_estado_dir
  : > "$MARCA_ON"
  # cmd_preparar termina el script si algo falla: que no quede como activada.
  trap 'rm -f "${MARCA_ON:?}"' EXIT
  cmd_preparar
  trap - EXIT
}

cmd_estado() {
  exigir_root
  if [[ -e "$MARCA_ON" ]]; then echo "Órdenes del panel: activadas."
  else echo "Órdenes del panel: desactivadas («sudo skyway ordenes on»)."; fi
  [[ -f "$ESTADO_DIR/estado.json" ]] || return 0
  jq -r '(if .enCurso then "En curso: \(.enCurso.accion) \(.enCurso.pieza) desde \(.enCurso.inicio)" else empty end),
    ((.historial // [])[] | "\(.inicio)  \(.accion) \(.pieza)  \(.resultado)  \(.solicitadoPor): \(.motivo)")' "$ESTADO_DIR/estado.json"
}

main() {
  case "${1:-estado}" in
    on) cmd_on;;
    off) cmd_off;;
    estado|status) cmd_estado;;
    preparar) cmd_preparar;;
    atender) cmd_atender;;
    *) die "Uso: skyway ordenes on | off | estado";;
  esac
}

# En una sola línea con la salida: si «atender» actualiza este fichero, bash ya no lee nada más de él.
main "$@"; exit $?
