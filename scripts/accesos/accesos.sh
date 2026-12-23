#!/usr/bin/env bash
#
# accesos.sh: qué accesos al servidor no pasan por el escudo de las webs: SSH y los
# puertos abiertos. Solo lee; nunca cambia la configuración de SSH ni un cortafuegos.
#
#   (sin nada)  Lo lanza cada día skyway-accesos.timer: lee y se lo pasa al panel, que
#               decide si avisa (server/src/vigiaaccesos.ts).
#   leer        Enseña la lectura sin enviarla: sudo bash scripts/accesos/accesos.sh leer
#   preparar    Instala la tarea diaria y hace la primera lectura. Lo llama cada
#               «skyway update» (cmd_preparar de copias.sh).
#
# Al panel llega lo justo: puertos y cuatro respuestas de sí o no. Nunca usuarios,
# claves ni direcciones IP.
set -euo pipefail

SELF="$(readlink -f "${BASH_SOURCE[0]}")"
UNIDAD=skyway-accesos
# Las variables ACCESOS_* existen para las pruebas; en un servidor no se definen.
SYSTEMD_DIR="${ACCESOS_SYSTEMD_DIR:-/etc/systemd/system}"
PAUSA="${ACCESOS_PAUSA:-5}"

die() { printf '✗ %s\n' "$*" >&2; exit 1; }

# Puertos que se alcanzan desde fuera, como «443/tcp». No cuentan los que solo escuchan en
# la propia máquina o en una red privada, como las de Docker.
puertos_ahora() {
  ss -Hltnu | awk '{
    n = split($5, trozo, ":"); puerto = trozo[n]
    ip = substr($5, 1, length($5) - length(puerto) - 1)
    if (ip ~ /^127\./ || ip ~ /^\[::1\]/ || ip ~ /^\[::ffff:127\./) next
    if (ip ~ /^10\./ || ip ~ /^192\.168\./ || ip ~ /^172\.(1[6-9]|2[0-9]|3[01])\./) next
    if (puerto ~ /^[0-9]+$/) print puerto "/" $1
  }' | sort -u
}

# Dos lecturas separadas: un programa que abre un puerto un instante no cuenta.
puertos() {
  local antes despues
  antes="$(puertos_ahora)" || return 1
  sleep "$PAUSA"
  despues="$(puertos_ahora)" || return 1
  comm -12 <(printf '%s\n' "$antes") <(printf '%s\n' "$despues") | { grep . || true; } | jq -Rn '[inputs]'
}

# Lo que se aplica a quien llega de fuera: -C resuelve también los bloques «Match».
ssh_vigente() {
  local sshd salida
  sshd="$(PATH="$PATH:/usr/sbin:/usr/local/sbin" command -v sshd)" || { echo null; return 0; }
  salida="$("$sshd" -T -C user=root,host=x,addr=203.0.113.1 2>/dev/null)" || { echo null; return 0; }
  jq -Rn '[inputs | split(" ") | {(.[0]): .[1]}] as $l | ($l | add // {}) as $o |
    {puertos: [$l[] | .port // empty | tonumber],
     contrasena: ($o.passwordauthentication == "yes"),
     interactivo: ($o.kbdinteractiveauthentication == "yes"),
     root: $o.permitrootlogin}' <<< "$salida"
}

fail2ban_vigila_ssh() {
  if command -v fail2ban-client >/dev/null 2>&1 && fail2ban-client status sshd >/dev/null 2>&1; then echo true; else echo false; fi
}

leer() {
  local h p s
  for h in ss jq awk; do command -v "$h" >/dev/null 2>&1 || die "Falta «$h»: no se han podido leer los accesos del servidor."; done
  p="$(puertos)" || die "No se han podido leer los puertos abiertos."
  s="$(ssh_vigente)" || die "No se ha podido leer la configuración de SSH."
  jq -cn --argjson p "$p" --argjson s "$s" --argjson f "$(fail2ban_vigila_ssh)" '{formato: 1, puertos: $p, ssh: $s, fail2ban: $f}'
}

enviar() {
  local lectura
  lectura="$(leer)"
  timeout 60 docker exec -i skyway node server/dist/tools/accesos.js <<< "$lectura"
}

systemd_ruta() {
  [[ "$1" != *$'\n'* ]] || die "La ruta $1 contiene un salto de línea."
  printf '"%s"' "$(printf '%s' "$1" | sed -e 's/\\/\\\\/g' -e 's/"/\\"/g' -e 's/%/%%/g' -e 's/\$/$$/g')"
}

preparar() {
  mkdir -p "$SYSTEMD_DIR"
  cat > "$SYSTEMD_DIR/$UNIDAD.service" <<EOF
# Generado por «skyway update»: no lo edites a mano.
[Unit]
Description=Comprobación de los accesos al servidor (SSH y puertos), solo de lectura
Documentation=https://github.com/NkrowOne/Skyway/blob/main/docs/ESCUDO.md
After=docker.service

[Service]
Type=oneshot
User=root
Environment=HOME=/root
ExecStart=/bin/bash $(systemd_ruta "$SELF")
TimeoutStartSec=5min
EOF
  cat > "$SYSTEMD_DIR/$UNIDAD.timer" <<EOF
# Generado por «skyway update»: no lo edites a mano.
[Unit]
Description=Comprobación diaria de los accesos al servidor

[Timer]
OnCalendar=*-*-* 08:10:00
RandomizedDelaySec=10min
Persistent=true

[Install]
WantedBy=timers.target
EOF
  systemctl daemon-reload || die "No se ha podido recargar systemd."
  systemctl enable --now "$UNIDAD.timer" >/dev/null 2>&1 || die "No se ha podido activar $UNIDAD.timer."
  # La primera, ahora y sin esperarla.
  systemctl start --no-block "$UNIDAD.service" || die "No se ha podido lanzar la primera comprobación."
}

[[ "$(id -u)" == 0 ]] || die "Ejecútalo con sudo."
case "${1:-}" in
  '') enviar;;
  leer) leer;;
  preparar) preparar;;
  *) die "Uso: accesos.sh [leer | preparar]";;
esac
