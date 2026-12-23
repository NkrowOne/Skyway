# shellcheck shell=bash
# Restaurar en otro servidor solo una parte: todo menos el correo
# («restaurar todo --sin-correo») o solo el correo («restaurar correo», donde
# todavía no hay Mailway). Sirve para repartir en dos servidores lo que estaba en
# uno, o para volver antes con lo más urgente.
#
# En los dos casos el servidor de antes puede seguir en marcha con la otra parte.
# Por eso aquí no se cambia ningún registro DNS (cambiar la IP en todos
# movería también lo que se queda) ni se activan las copias: dos servidores en la
# misma carpeta de copias se mezclarían.
#
# Lo carga copias.sh con «source»: usa sus funciones y variables.

# El manifiesto sin el correo: ni sus volúmenes, ni su código, ni la imagen de su
# panel. Ese panel es un servicio más de Skyway: queda detenido (ver
# retirar_panel_de_correo), porque sin sus datos arrancaría como uno nuevo.
# shellcheck disable=SC2034 # la usa cmd_restaurar (copias.sh)
SIN_CORREO=0
PANEL_DE_CORREO=''
quitar_correo() {
  local filtrado
  jq -e '.mailway != null' "$MANIFIESTO" >/dev/null || return 0
  [[ -n "$TRABAJO" && -d "$TRABAJO" ]] || nuevo_trabajo
  filtrado="$TRABAJO/manifiesto-sin-correo.json"
  PANEL_DE_CORREO="$(jq -r '(.mailway.panel.contenedor // "") as $p
    | [.skyway.inventario.proyectos[]?.servicios[] | select((.contenedores // []) | index($p)) | .id] | first // empty' "$MANIFIESTO")"
  jq --arg s "$PANEL_DE_CORREO" '
    .mailway = null
    | .elementos |= map(select(.origen != "mailway" and (.servicio // "-") != $s))
    | .skyway.inventario.proyectos |= map(.servicios |= map(if .id == $s then .detenido = true else . end))
    | if .posteriores then .posteriores |= del(.correo) else . end' "$MANIFIESTO" > "$filtrado" \
    || die "No se ha podido separar el correo de la copia."
  MANIFIESTO="$filtrado"
}

# Con el panel de Skyway ya en marcha y un token creado: el panel de Mailway
# figura como detenido y no se vuelve a desplegar con cada cambio de su código.
retirar_panel_de_correo() {
  [[ -n "$PANEL_DE_CORREO" ]] || return 0
  if api_ PATCH "/services/$PANEL_DE_CORREO" '{"config":{"autoDeploy":false}}' >/dev/null 2>&1 \
    && api_ POST "/services/$PANEL_DE_CORREO/stop" >/dev/null 2>&1; then
    info "  El panel de Mailway queda detenido aquí: su correo sigue en el otro servidor."
  else
    warn "  No se ha podido detener el servicio del panel de Mailway: detenlo en Skyway y quítale el despliegue automático. Aquí no tiene sus datos."
  fi
}

# Solo la IP de Ajustes, sin DNS. La IPv6 de la copia, si no es de esta máquina,
# se vacía: con ella, el DNS de un dominio nuevo apuntaría al servidor de antes.
poner_ip_en_ajustes() {
  local ip="$1" ipv6 cuerpo
  crear_token || { warn "  No se ha podido poner la IP de este servidor: cámbiala en Skyway → Ajustes."; return 0; }
  ipv6="$(jq -r '.skyway.inventario.ajustes.serverIpv6 // empty' "$MANIFIESTO")"
  if [[ -n "$ipv6" ]] && ip -6 -o addr show scope global 2>/dev/null | grep -qF " $ipv6/"; then ipv6=''; fi
  cuerpo="$(jq -cn --arg ip "$ip" --arg v6 "$ipv6" '(if $ip != "" then {serverIp: $ip} else {} end) + (if $v6 != "" then {serverIpv6: ""} else {} end)')"
  if api_ PUT /settings "$cuerpo" >/dev/null 2>&1; then
    ok "  IP de este servidor en Ajustes: ${ip:-sin cambios}. El DNS no se ha tocado."
  else
    warn "  No se ha podido poner la IP de este servidor: cámbiala en Skyway → Ajustes."
  fi
  revocar_token
}

despedida_por_partes() {
  titulo "Pendiente"
  info "  · DNS: no se ha cambiado. Apunta a este servidor${2:+ ($2)} solo los nombres de lo que se ha traído${1:+: $1}."
  info "  · Copias: este servidor no tiene todavía. Configúralas en Skyway → Ajustes → Copias externas, en otra carpeta: el otro servidor sigue usando la suya."
}

# ---------- solo el correo, donde todavía no hay Mailway ----------

# Restaurar el correo aquí mientras el otro servidor sigue en marcha es solo una
# preparación: comprueba que todo funciona y lo deja parado. Si se quedara en
# marcha, los mensajes que la copia lleve en la cola de salida se enviarían otra
# vez. El día del cambio se repite la orden con «--arrancar», ya con la última
# copia. La copia final de una mudanza se hace con el correo parado: arranca sin
# pedirlo.
# Con COPIAS_CORREO_PREPARAR (mudanza-correo.sh) es siempre una preparación: tras un
# traslado cortado, la última copia es la final de aquel intento, y el correo ha
# vuelto a su servidor.
# shellcheck disable=SC2034 # la cambia cmd_restaurar (copias.sh)
ARRANCAR_CORREO=0
correo_en_marcha_al_acabar() {
  [[ -z "${COPIAS_CORREO_PREPARAR:-}" ]] || return 1
  [[ "$ARRANCAR_CORREO" == 1 ]] || jq -e '.motivo == "mudanza"' "$MANIFIESTO" >/dev/null
}

# Durante la preparación, ningún contenedor puede entregar correo fuera (puerto
# 25). Lo que entra o se queda dentro del servidor pasa por un puerto publicado
# (DNAT) y no se toca.
REGLA_SIN_SALIDA=(DOCKER-USER -p tcp --dport 25 -m conntrack '!' --ctstate DNAT -m comment --comment skyway-copias-preparacion -j REJECT)
SALIDA_CERRADA=0
cerrar_salida_de_correo() {
  abrir_salida_de_correo
  iptables -w 10 -I "${REGLA_SIN_SALIDA[@]}" 2>/dev/null \
    || die "No se ha podido cerrar la salida de correo (iptables): sin eso, la preparación podría enviar otra vez mensajes pendientes. Con el correo del otro servidor ya parado, añade «--arrancar»."
  SALIDA_CERRADA=1
  # Docker no siempre tiene IPv6: sin su cadena, no hay salida que cerrar.
  ip6tables -w 10 -I "${REGLA_SIN_SALIDA[@]}" 2>/dev/null || true
}
abrir_salida_de_correo() {
  local t
  for t in iptables ip6tables; do
    while "$t" -w 10 -D "${REGLA_SIN_SALIDA[@]}" 2>/dev/null; do :; done
  done
  SALIDA_CERRADA=0
}

# La preparación se ha cortado: el motor se detiene antes de volver a abrir la salida.
cortar_preparacion() {
  docker stop -t 60 mailway-mail >/dev/null 2>&1 || true
  if [[ "$(docker inspect -f '{{.State.Running}}' mailway-mail 2>/dev/null || true)" == true ]]; then
    warn "La salida de correo de este servidor sigue cerrada: el motor no se ha detenido."
    return 0
  fi
  abrir_salida_de_correo
}

# Para el correo recién instalado: su panel (un servicio de Skyway) y el motor.
dejar_correo_parado() {
  local servicio
  servicio="$(inventario_skyway | jq -r --arg v "$1" '[.proyectos[]?.servicios[] | select((.volumenes // []) | index($v)) | .id] | first // empty')"
  if [[ -n "$servicio" ]] && crear_token; then
    api_ POST "/services/$servicio/stop" >/dev/null 2>&1 || warn "No se ha podido detener el panel de Mailway: detenlo en Skyway."
    revocar_token
  else
    warn "No se ha podido detener el panel de Mailway: detenlo en Skyway."
  fi
  bash "$MAILWAY_DIR/deploy/copias.sh" parar || die "No se ha podido parar el correo de este servidor. Páralo con «sudo bash $MAILWAY_DIR/deploy/copias.sh parar»: podría enviar otra vez mensajes pendientes."
}

# Mientras existe, el correo de aquí no está en servicio (la instalación se
# cortó, o es una preparación): la orden siguiente lo repite entero.
marca_correo() { printf '%s/correo-sin-terminar' "$ESTADO_DIR"; }

hay_correo_instalado() {
  [[ ! -e "$(marca_correo)" && -n "$MAILWAY_DIR" && -f "$MAILWAY_DIR/deploy/copias.sh" ]]
}

nombres_del_correo() { sed -nE "s/^(MAIL|WEBMAIL|PANEL)_HOSTNAME=[\"']?([^\"']+)[\"']?$/\2/p" "$MAILWAY_DIR/deploy/.env" 2>/dev/null || true; }

# El Skyway que lleva los clientes gobierna este correo con su propio token, que
# va en la base restaurada. El de este servidor necesita otro: sin un nombre
# propio, al conectarse le quitaría a aquel el token y la cuenta Nubimio. Va en
# deploy/.env antes de la primera instalación, para que ninguna orden posterior
# (una actualización, por ejemplo) se conecte sin él.
nombre_propio_del_emparejado() {
  local forzar="$1" env="$MAILWAY_DIR/deploy/.env" antiguos=''
  # El correo vuelve al servidor de los clientes (mudanza-correo.sh): la copia trae
  # el nombre del otro, y aquí el token es el de siempre.
  if [[ -n "${COPIAS_CORREO_DE_VUELTA:-}" ]]; then sed -i '/^MAILWAY_EMPAREJADO_NOMBRE=/d' "$env"; return 0; fi
  grep -q MAILWAY_EMPAREJADO_NOMBRE "$MAILWAY_DIR/deploy/instalar.sh" || antiguos='Mailway en la copia'
  docker exec skyway grep -q -- '--cuenta' server/dist/tools/mailway.js 2>/dev/null || antiguos+="${antiguos:+ y }Skyway en este servidor"
  if [[ -n "$antiguos" && "$forzar" != 1 ]]; then
    die "Falta una versión posterior: $antiguos. Con la de ahora, el Skyway que lleva los clientes perdería la conexión con el correo. Actualiza (Mailway, en el otro servidor, y haz otra copia) y repite la orden. Si el otro servidor ya no existe, añade «--forzar»."
  fi
  # Con «--forzar», este Skyway ocupa el lugar del que ya no existe.
  [[ -z "$antiguos" ]] || return 0
  if ! grep -qE '^MAILWAY_EMPAREJADO_NOMBRE=.*[A-Za-z]' "$env"; then
    printf "MAILWAY_EMPAREJADO_NOMBRE='Skyway (correo)'\n" >> "$env" || die "No se ha podido escribir $env."
  fi
}

# Este servidor ya tiene su propio Skyway (el instalador de Mailway da de alta en
# él su panel). El del servidor de antes no se toca ni hace falta que responda.
restaurar_correo_aqui() {
  local forzar="$1" ip="$2" vol_panel proyecto v
  local -a vols=()
  [[ "$SKYWAY_EN_MARCHA" == 1 ]] && esperar_panel 10 \
    || die "El correo se restaura sobre un Skyway en marcha: instálalo antes en este servidor y repite la orden. Para volver con todo, usa «restaurar todo»."
  vol_panel="$(jq -r '[.elementos[] | select(.tipo == "volumen" and .origen == "mailway" and .rol == "panel" and .snapshot != null) | .nombre] | first // empty' "$MANIFIESTO")"
  # Los nombres que da el instalador. Con ellos, el panel que crea aquí encuentra
  # sus datos desde el primer arranque.
  [[ "$vol_panel" =~ ^skyway-([a-z0-9-]+)-panel-data$ ]] \
    || die "El panel de Mailway de la copia no lleva los nombres de su instalador (volumen «${vol_panel:-ninguno}»): esta copia solo se puede restaurar entera, con «restaurar todo»."
  proyecto="${BASH_REMATCH[1]}"
  titulo "Restaurar solo el correo en este servidor"
  info "$(resumen_copia)"
  info "Vuelven los buzones y su correo, los alias, los dominios con sus claves DKIM, el webmail y el panel de Mailway. Los proyectos y las webs de la copia no se tocan."
  if correo_en_marcha_al_acabar; then
    warn "El correo del otro servidor tiene que estar parado: con los dos en marcha, cada mensaje llega solo a uno."
  else
    info "Es una preparación: se comprueba que arranca y se deja parado. El otro servidor sigue atendiendo el correo."
  fi
  exigir_espacio '.origen == "mailway"'
  confirmar "¿Continuar?" || { info "Cancelado."; return 0; }
  en_curso restauracion "Solo el correo"
  [[ -n "$TRABAJO" && -d "$TRABAJO" ]] || nuevo_trabajo
  : > "$(marca_correo)"

  paso "1/3 Código y configuración de Mailway"
  local snap fresco=0
  snap="$(instantanea_de '.tipo == "codigo"')"
  [[ -n "$snap" ]] || die "La copia $EJECUCION no tiene el código."
  mkdir -p "$TRABAJO/codigo"
  restic_ -v "$TRABAJO/codigo:/salida" -- restore "$snap:/elementos/codigo" --target /salida >/dev/null || die "No se ha podido leer el código de la copia."
  MAILWAY_DIR="${COPIAS_DIR_MAILWAY:-$(jq -r '.mailway.ruta // empty' "$MANIFIESTO")}"
  [[ -n "$MAILWAY_DIR" ]] || MAILWAY_DIR=/root/Mailway
  [[ -d "$MAILWAY_DIR/.git" ]] || fresco=1
  reponer_repo Mailway "$MAILWAY_DIR" "$(jq -r '.mailway.git.commit // empty' "$MANIFIESTO")" "$(jq -r '.mailway.git.rama // empty' "$MANIFIESTO")" \
    "$(jq -r '.mailway.git.origen // empty' "$MANIFIESTO")" "$TRABAJO/codigo/mailway.bundle"
  restaurar_config_mailway
  if [[ "$fresco" == 1 ]]; then aplicar_parche_local "$CONFIG_RESTAURADA/mailway/cambios-locales.patch" "$MAILWAY_DIR"; fi
  nombre_propio_del_emparejado "$forzar"

  paso "2/3 Buzones y sus datos"
  while IFS= read -r v; do [[ -n "$v" ]] && vols+=("$v"); done \
    < <(jq -r '.elementos[] | select(.tipo == "volumen" and .origen == "mailway" and .snapshot != null) | .nombre' "$MANIFIESTO")
  for v in "${vols[@]}"; do
    # Solo hay contenedores si una restauración anterior se cortó.
    docker ps -q --filter "volume=$v" | xargs -r docker stop -t 60 >/dev/null 2>&1 || true
    restaurar_volumen_de_manifiesto "$v"
  done

  # Los nombres del servidor de correo y, si la copia los dice, los webmail de cada cliente.
  local -a nombres_tls=()
  mapfile -t nombres_tls < <({ nombres_del_correo; jq -r '.mailway.nombres[]? // empty' "$MANIFIESTO"; } | sort -u)
  traer_certificados ${nombres_tls[@]+"${nombres_tls[@]}"}

  paso "3/3 Instalar y arrancar"
  local -a con_ip=()
  if [[ -z "$ip" ]]; then ip="$(ip_publica || true)"; fi
  if [[ -n "$ip" ]]; then con_ip=(--ip "$ip"); fi
  # Abrirla también al arrancar: una preparación cortada de golpe pudo dejarla cerrada.
  # En una mudanza la abre después mudanza-correo.sh, con las direcciones ya cambiadas.
  if correo_en_marcha_al_acabar && [[ "${COPIAS_CORREO_SALIDA:-}" != cerrada ]]; then abrir_salida_de_correo; else cerrar_salida_de_correo; fi
  if MAILWAY_PROYECTO="$proyecto" bash "$MAILWAY_DIR/deploy/copias.sh" reaplicar ${con_ip[@]+"${con_ip[@]}"}; then
    # El instalador deja el despliegue del panel en manos de Skyway: si falla, acaba bien.
    [[ -n "$(docker ps -q --filter "volume=$vol_panel")" ]] \
      || die "El panel de Mailway no ha arrancado: revisa su despliegue en Skyway y repite la misma orden. Los datos ya están."
    if ! correo_en_marcha_al_acabar; then
      dejar_correo_parado "$vol_panel"
      abrir_salida_de_correo
    else
      rm -f "$(marca_correo)"
      SALIDA_CERRADA=0
    fi
  else
    die "Mailway no ha terminado de instalarse (el motivo está arriba). Los datos ya están: repite la misma orden."
  fi
  fin_en_curso
  if [[ -e "$(marca_correo)" ]]; then
    ok "Correo de la copia $EJECUCION preparado en este servidor: ha arrancado bien y queda parado."
  else
    ok "Correo de la copia $EJECUCION restaurado en este servidor."
  fi
  local nombres
  nombres="$(nombres_del_correo | paste -sd ' ')"
  despedida_por_partes "${nombres:-los del servidor de correo} y los de webmail de cada cliente" "$ip"
  info "  · DNS inverso (PTR) de ${ip:-la IP de este servidor} con el nombre del servidor de correo, y puerto 25 de salida abierto («mailway comprobar»)."
  if [[ -e "$(marca_correo)" ]]; then
    info "  · El día del cambio: para el correo en el otro servidor, haz allí su última copia («sudo skyway copias copia --alcance correo --motivo mudanza») y repite aquí esta orden con «--arrancar»."
  fi
}
