#!/usr/bin/env bash
# Deja fijas la dirección y la ruta IPv6 que el servidor recibe de su router
# (docs/ESCUDO.md, «IPv6»). La dirección no cambia; lo que cambia es que ya no
# depende de los anuncios del router, que el núcleo deja de escuchar en cuanto
# Docker crea una red IPv6.
#
#   sudo skyway ipv6 fijar        (o: sudo bash scripts/red/ipv6-fija.sh)
#   sudo skyway ipv6 soltar
#
# Solo añade un fichero propio a /etc/netplan. Compara la red antes y después y,
# si algo que funcionaba deja de funcionar, lo quita y vuelve a lo anterior.
set -euo pipefail
export LC_ALL=C.UTF-8

FICHERO="${SKYWAY_NETPLAN_DIR:-/etc/netplan}/90-skyway-ipv6.yaml"
INTENTOS="${SKYWAY_RED_INTENTOS:-10}"
PAUSA="${SKYWAY_RED_PAUSA:-3}"

decir() { printf '%s\n' "$*"; }
die() { printf '✗ %s\n' "$*" >&2; exit 1; }

ipv4() { ip -4 -o addr show dev "$IF" scope global | awk '{ print $4 }' | sort; ip -4 route show default | awk '{ print $1, $2, $3, $4, $5 }' | sort; }
# Las direcciones de la interfaz: «fijas» o «automaticas» (las que lleva el router).
direccion() {
  ip -6 -o addr show dev "$IF" scope global | awk -v modo="$1" '
    / temporary| deprecated| tentative| dadfailed/ { next }
    { split($4, a, "/"); if (a[1] ~ /^f[cd]/) next }
    (/ dynamic/ ? "automaticas" : "fijas") == modo { print $4; exit }'
}
ruta() { # fija | automatica: la puerta de enlace
  ip -6 route show default dev "$IF" | awk -v modo="$1" '(/ proto ra/ ? "automatica" : "fija") == modo { for (i = 1; i < NF; i++) if ($i == "via") { print $(i + 1); exit } }'
}
sale() { curl "-$1" -s -m 5 -o /dev/null "https://www.cloudflare.com/cdn-cgi/trace"; }
panel() { curl -s -m 5 -o /dev/null http://localhost:4000/api/health; }

# Lo que funcionaba antes tiene que funcionar después.
comprobar() {
  local i
  for ((i = 1; i <= INTENTOS; i++)); do
    sleep "$PAUSA"
    if [[ "$(ipv4)" != "$ANTES_IPV4" ]]; then FALLO='la red IPv4 no es la misma'; continue; fi
    if (( ANTES_SALE4 )) && ! sale 4; then FALLO='el servidor no sale a internet por IPv4'; continue; fi
    if (( ANTES_PANEL )) && ! panel; then FALLO='el panel no responde'; continue; fi
    if [[ "$1" == con-ipv6 ]]; then
      if [[ "$(direccion fijas)" != "$DIR" ]]; then FALLO='la dirección IPv6 no ha quedado fija'; continue; fi
      if [[ "$(ruta fija)" != "$VIA" ]]; then FALLO='la ruta IPv6 no ha quedado fija'; continue; fi
      if ! ping -6 -c 1 -W 3 "$VIA%$IF" >/dev/null 2>&1; then FALLO='el router no responde por IPv6'; continue; fi
      if (( ANTES_SALE6 )) && ! sale 6; then FALLO='el servidor no sale a internet por IPv6'; continue; fi
    fi
    return 0
  done
  return 1
}
funciona() { if "$@"; then echo 1; else echo 0; fi; }

PUESTO=0
deshacer() {
  local codigo=$?
  trap - EXIT
  trap '' INT TERM HUP # tampoco otro Ctrl+C: lo heredan netplan y lo demás
  set +e # nada puede cortar la vuelta atrás
  if (( PUESTO )); then
    decir "✗ ${FALLO:-Interrumpido}: se vuelve a la configuración anterior."
    rm -f "$FICHERO" "$FICHERO.nuevo"
    netplan apply || true
    if comprobar sin-ipv6; then decir 'La red ha vuelto a quedar como estaba.'
    else decir "✗ $FALLO tras volver atrás. Reinicia el servidor: el fichero ya no está y arrancará con la configuración de siempre."; fi
    codigo=1
  fi
  exit "$codigo"
}

[[ "$(id -u)" == 0 ]] || die 'Ejecútalo con sudo: «sudo skyway ipv6 fijar».'
for h in ip netplan networkctl curl ping; do command -v "$h" >/dev/null || die "Falta «$h» en el servidor. No se ha cambiado nada."; done
IF="${SKYWAY_RED_INTERFAZ:-$(ip -4 route show default | awk '{ for (i = 1; i < NF; i++) if ($i == "dev") { print $(i + 1); exit } }')}"
[[ "$IF" =~ ^[A-Za-z0-9._-]+$ ]] || die 'No se ha encontrado la tarjeta de red. No se ha cambiado nada.'
FALLO=''
ANTES_IPV4="$(ipv4)"
ANTES_SALE4="$(funciona sale 4)"; ANTES_SALE6="$(funciona sale 6)"; ANTES_PANEL="$(funciona panel)"

if [[ "${1:-}" == soltar ]]; then
  [[ -f "$FICHERO" ]] || { decir 'No hay ninguna configuración que quitar.'; exit 0; }
  if grep -qs 'skyway-ipv6' "$(dirname "$0")/../../docker-compose.override.yml"; then
    die 'La entrada por IPv6 está activada y se quedaría sin dirección. Quita antes los registros AAAA y usa «sudo skyway ipv6 off».'
  fi
  rm -f "$FICHERO"
  netplan apply
  comprobar sin-ipv6 || die "$FALLO. Reinicia el servidor."
  decir '✓ La IPv6 vuelve a ser automática.'
  exit 0
fi
[[ "${1:-fijar}" == fijar ]] || die 'Uso: skyway ipv6 fijar | soltar'

DIR="$(direccion fijas)"; VIA="$(ruta fija)"
if [[ -n "$DIR" && -n "$VIA" ]]; then decir "✓ La IPv6 ya es fija: $DIR, por $VIA."; exit 0; fi
[[ ! -e "$FICHERO" ]] || die "Ya existe $FICHERO, pero la IPv6 no es fija. No se ha cambiado nada."
DIR="${DIR:-$(direccion automaticas)}"; VIA="${VIA:-$(ruta automatica)}"
[[ -n "$DIR" ]] || die "$IF no tiene ninguna dirección IPv6 pública. No se ha cambiado nada."
[[ "$VIA" == fe80:* ]] || die "No se ha encontrado la puerta de enlace IPv6 de $IF (${VIA:-ninguna}). No se ha cambiado nada."
[[ "$(networkctl --no-legend list "$IF" | awk '{ print $5 }')" == configured && "$(netplan get "ethernets.$IF" 2>/dev/null || echo null)" != null ]] \
  || die "La red de $IF no la gestiona netplan con systemd-networkd. No se ha cambiado nada."

trap deshacer EXIT
trap 'exit 1' INT TERM
trap '' HUP # si se corta la sesión, termina igual: o queda bien, o vuelve atrás
# Un fichero a medias dejaría sin red el siguiente arranque: se escribe con otro
# nombre, que netplan no lee, y si algo se corta se deshace.
PUESTO=1
FALLO='no se ha podido escribir la configuración'
( umask 077; cat > "$FICHERO.nuevo" <<YAML
# De Skyway («sudo skyway ipv6 fijar»). Para quitarlo: «sudo skyway ipv6 soltar».
network:
  version: 2
  ethernets:
    $IF:
      dhcp6: false
      accept-ra: false
      addresses: ["$DIR"]
      routes:
        - to: "::/0"
          via: "$VIA"
          on-link: true
YAML
)
mv "$FICHERO.nuevo" "$FICHERO"
FALLO='netplan no admite la configuración'
netplan generate
FALLO='netplan no ha podido aplicar la configuración'
netplan apply
comprobar con-ipv6
PUESTO=0
decir "✓ La IPv6 del servidor es fija: $DIR, por $VIA. La red IPv4 sigue igual."
