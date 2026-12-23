# shellcheck shell=bash
# La pieza «correo» de «skyway mudanza» (docs/MUDANZA.md): Mailway entero, con sus
# buzones, sus claves y sus webmail, a un servidor con su propio Skyway. El de los
# clientes se queda donde está y lo sigue gobernando por la URL pública de Mailway.
#
# El protocolo es el de mudanza.sh. Aquí va lo que cambia respecto de un proyecto:
#
#  - Restaurar es «copias.sh restaurar correo» (por-partes.sh), con las copias del
#    servidor actual. La primera vez es una preparación: arranca, se comprueba y
#    queda parado. Con la copia final, arranca y se queda en marcha.
#  - Hasta que cambian las direcciones, el correo del servidor nuevo no puede
#    entregar nada fuera (puerto 25). La copia final lleva la cola de salida: si el
#    actual vuelve, sus mensajes no habrán salido ya desde el otro.
#  - Mientras el correo está parado no se pierde ningún mensaje: quien envía lo
#    vuelve a intentar.
#
# Lo carga copias.sh con «source»: usa sus funciones y variables.

en_marcha_contenedor() { [[ "$(docker inspect -f '{{.State.Running}}' "$1" 2>/dev/null || true)" == true ]]; }

# Lo escribe el servidor del que sale el correo y se retira cuando vuelve. Lo lee
# también scripts/ordenes/ordenes.sh.
fichero_salida_correo() { printf '%s/mudanza-correo.json' "$PROPIO_ESTADO_DIR"; }
correo_en_otro_servidor() { jq -e '.terminado' "$(fichero_salida_correo)" >/dev/null 2>&1; }

# Con qué nombre está conectado este Skyway con el correo. Se anota al entregarlo:
# solo lo tiene el de un servidor de correo aparte (nombre_propio_del_emparejado, en
# por-partes.sh); el que lleva los clientes, ninguno.
nombre_del_emparejado() {
  [[ "$PIEZA" != correo ]] || sed -nE "s/^MAILWAY_EMPAREJADO_NOMBRE=[\"']?([^\"']*)[\"']?$/\1/p" "$MAILWAY_DIR/deploy/.env" | tail -n 1
}
# El correo vuelve al Skyway que lleva los clientes: salió de aquí, y sin nombre propio.
correo_de_vuelta() { jq -e '(.emparejado // "") == ""' "$(fichero_salida_correo)" >/dev/null 2>&1; }

# Aquí queda parado el correo de antes: copiarlo lo pondría por delante del que está en uso.
apartar_correo_trasladado() {
  [[ -n "$MAILWAY_DIR" ]] && correo_en_otro_servidor || return 0
  # shellcheck disable=SC2034 # es la de copias.sh
  MAILWAY_DIR=''
  # La última de aquí ya no se repite: en el panel parecería atrasada.
  estado_set 'del(.ultimaHorariaCorreo)'
  info "El correo está en $(jq -r '.ip' "$(fichero_salida_correo)"): sus copias se hacen en ese servidor."
}

exigir_mailway() {
  [[ -n "$MAILWAY_DIR" && -f "$MAILWAY_DIR/deploy/copias.sh" ]] || localizar_mailway
  [[ -n "$MAILWAY_DIR" && -f "$MAILWAY_DIR/deploy/copias.sh" ]] || die "No se encuentra Mailway en este servidor."
}

# ---------- respuestas ----------

# Una línea por puerto («puerto:993 * OK · certificado…»), como respuestas_en con
# cada nombre. Sin IP, los de este servidor.
respuestas_del_correo() {
  local nombre
  nombre="$(sed -nE "s/^MAIL_HOSTNAME=[\"']?([^\"']+)[\"']?$/\1/p" "$MAILWAY_DIR/deploy/.env" | tail -n 1)"
  herramienta_mudanza puertos --nombre "$nombre" ${1:+--ip "$1"} | jq -r 'to_entries[] | "puerto:\(.key) \(.value)"'
}

# ---------- parar y arrancar ----------

# Con el panel y lo demás de su proyecto ya detenido (detener_servicios).
parar_pila_de_correo() {
  exigir_mailway
  bash "$MAILWAY_DIR/deploy/copias.sh" parar >&2 || true
  ! en_marcha_contenedor mailway-mail || die "El correo no se ha detenido. Páralo con «sudo bash $MAILWAY_DIR/deploy/copias.sh parar»."
}

arrancar_pila_de_correo() {
  exigir_mailway
  local codigo=0
  bash "$MAILWAY_DIR/deploy/copias.sh" arrancar >&2 || codigo=$?
  if [[ "$codigo" == 3 ]]; then codigo=0; bash "$MAILWAY_DIR/deploy/copias.sh" reaplicar >&2 || codigo=1; fi
  [[ "$codigo" == 0 ]] && en_marcha_contenedor mailway-mail
}

# La actualización nocturna de Mailway y su aviso no tienen sentido con el correo fuera.
actualizaciones_de_correo() {
  local temporizador=mailway-auto-update.timer
  hay_systemd && command -v mailway >/dev/null 2>&1 || return 0
  if [[ "$1" == off ]]; then
    systemctl is-enabled "$temporizador" >/dev/null 2>&1 || return 0
    mailway auto-update off >/dev/null 2>&1 && guardar_mudanza '.actualizaciones = true' || true
  elif [[ "$(leer_mudanza '.actualizaciones')" == true ]]; then
    mailway auto-update on >/dev/null 2>&1 || warn "Las actualizaciones automáticas de Mailway han quedado desactivadas: sudo mailway auto-update on"
  fi
}

# ---------- servidor nuevo ----------

# Lo que no depende de esta orden y deja un correo que no llega.
comprobar_servidor_de_correo() {
  local ip="$1" nombre inverso falta=0
  nombre="$(nombres_del_correo | head -n 1)"
  inverso="$(timeout 10 getent hosts "$ip" 2>/dev/null | awk '{ print $2; exit }' || true)"
  if [[ -n "$nombre" && "$inverso" != "$nombre" ]]; then
    falta=1; warn "El DNS inverso de $ip es ${inverso:-ninguno} y tiene que ser $nombre. Se cambia en el panel del proveedor; sin él, muchos servidores rechazan el correo."
  fi
  if ! timeout 10 bash -c 'exec 3<>/dev/tcp/gmail-smtp-in.l.google.com/25' 2>/dev/null; then
    falta=1; warn "Desde este servidor no se puede enviar correo (puerto 25 de salida cerrado). Pide al proveedor que lo abra."
  fi
  if [[ ! -s "$PROPIO_CONFIG_DIR/config" ]]; then
    falta=1; warn "Este servidor no tiene copias externas: configúralas en su panel (Ajustes → Copias externas), en otra carpeta que las del actual."
  fi
  if [[ "$(herramienta_mudanza canales)" == '[]' ]]; then
    falta=1; warn "El panel de este servidor no tiene ningún canal de avisos: una copia o una actualización fallida del correo pasaría inadvertida. Configúralo en Ajustes → Alertas."
  fi
  [[ "$falta" == 0 ]] || confirmar "¿Seguir de todos modos?" || { info "Cancelado."; return 1; }
}

# restaurar_correo_de_origen <ejecución o vacío> <IP> [preparar]. En un proceso aparte,
# con las copias del servidor actual: son las mismas órdenes que usaría una persona.
restaurar_correo_de_origen() {
  local -a que=()
  [[ -z "$1" ]] || que=(--ejecucion "$1")
  # Si ya está instalado, está parado: se repite entero, como la primera vez. Skyway
  # no conoce su proyecto hasta que se instala, y entonces no hay nada que abrir.
  : > "$(marca_correo)"
  herramienta_mudanza abrir --pieza correo >/dev/null 2>&1 || true
  COPIAS_CERROJO_HEREDADO=1 COPIAS_CONFIG_DIR="$CONFIG_DIR" COPIAS_ESTADO_DIR="$ESTADO_DIR" COPIAS_SIN_PANEL=1 \
    COPIAS_CORREO_SALIDA=cerrada COPIAS_CORREO_PREPARAR="${3:-}" COPIAS_CORREO_DE_VUELTA="$(correo_de_vuelta && echo 1 || true)" \
    bash "$SELF" restaurar correo ${que[@]+"${que[@]}"} --ip "$2" -y
}

preparar_correo() {
  ! en_marcha_contenedor mailway-mail || die "En este servidor ya hay un correo en marcha: no se puede traer otro."
  if [[ -f "$(fichero_salida_correo)" ]]; then
    info "El correo salió de este servidor y sus datos siguen aquí: la copia final trae los cambios."
    return 0
  fi
  restaurar_correo_de_origen '' "$1" preparar || die "No se ha podido preparar el correo en este servidor."
  ! en_marcha_contenedor mailway-mail || { detener_correo_recibido; die "La preparación ha dejado el correo en marcha. Se ha detenido aquí; el servidor actual sigue atendiéndolo."; }
  # Parado, y sin que un cambio en el código de Mailway vuelva a arrancar su panel.
  herramienta_mudanza cerrar --pieza correo >/dev/null || die "Skyway no ha podido cerrar el proyecto del correo."
  localizar_mailway
  comprobar_servidor_de_correo "$1"
}

detener_correo_recibido() {
  local cierre
  # Si la instalación se cortó, Skyway puede no conocer todavía su proyecto.
  if cierre="$(herramienta_mudanza cerrar --pieza correo 2>/dev/null)"; then detener_servicios "$(jq -c '.servicios' <<< "$cierre")"; fi
  parar_pila_de_correo
  abrir_salida_de_correo
}

# El servidor actual ha confirmado las direcciones: desde ahora, el correo es de este.
correo_recibido() {
  abrir_salida_de_correo
  ok "El correo ya puede salir desde este servidor."
  [[ ! -s "$PROPIO_CONFIG_DIR/config" ]] || return 0
  warn "Este correo no tiene copias: configúralas hoy en el panel de este servidor (Ajustes → Copias externas), en otra carpeta que las del anterior."
}
