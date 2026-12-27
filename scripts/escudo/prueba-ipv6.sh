#!/usr/bin/env bash
# Prueba de la entrada por IPv6 (docs/ESCUDO.md, «IPv6») con Docker: un visitante
# en una red aparte entra por IPv6 al Traefik real. Comprueba que Traefik ve su
# dirección, que el escudo lo para como a cualquiera y que IPv4 sigue igual.
#
#   sudo bash scripts/escudo/prueba-ipv6.sh   (necesita IPv6 en el núcleo; un minuto)
set -euo pipefail
cd "$(dirname "$0")/../.."
[[ -e /proc/sys/net/ipv6 ]] || { echo '✗ Este sistema no tiene IPv6: la prueba no diría nada' >&2; exit 1; }

proyecto=prueba-ipv6
dc() { docker compose -p "$proyecto" -f docker-compose.yml -f docker-compose.ipv6.yml -f scripts/escudo/prueba-ipv6.yml "$@"; }
tmp="$(mktemp -d)"
terminar() {
  local codigo=$?
  if (( codigo != 0 )); then dc logs --tail 40 traefik crowdsec >&2 || true; fi
  dc down -v -t 2 >/dev/null 2>&1 || true
  ip netns del visitante 2>/dev/null || true
  ip link del visita0 2>/dev/null || true
  rm -rf "$tmp"
}
trap terminar EXIT

# El visitante, al otro lado de un cable, con direcciones de documentación
# (RFC 3849 y 5737). Las privadas no valen: el escudo no las mira.
SERVIDOR6='https://[2001:db8:1::1]:18443'
SERVIDOR4='https://192.0.2.1:18443'
ip netns add visitante
ip link add visita0 type veth peer name eth0 netns visitante
ip addr add 2001:db8:1::1/64 dev visita0 nodad
ip addr add 192.0.2.1/24 dev visita0
ip link set visita0 up
ip netns exec visitante ip link set lo up
for a in 2001:db8:1::2/64 2001:db8:1::3/64 2001:db8:2::2/64 2001:db8:3::2/64; do ip netns exec visitante ip addr add "$a" dev eth0 nodad; done
ip netns exec visitante ip addr add 192.0.2.2/24 dev eth0
ip netns exec visitante ip link set eth0 up
ip route add 2001:db8:2::/64 dev visita0
ip route add 2001:db8:3::/64 dev visita0

fallos=0
bien() { echo "  ✓ $1"; }
mal() { echo "  ✗ $1" >&2; fallos=$((fallos + 1)); }
# codigo <dirección del visitante> <URL>
codigo() { ip netns exec visitante curl -gsk --noproxy '*' -m 10 --interface "$1" -o "$tmp/cuerpo" -w '%{http_code}' "$2" || true; }
espera() { if [[ "$3" == "$2" ]]; then bien "$1 ($3)"; else mal "$1: se esperaba $2 y ha dado $3"; fi; }
hasta() { local fin=$((SECONDS + $1)); until [[ "$(codigo "$3" "$4")" == "$2" ]]; do (( SECONDS < fin )) || return 1; sleep 1; done; }
ve() { if grep -qi "^X-Real-Ip: $2\$" <(tr -d '\r' < "$tmp/cuerpo"); then bien "$1"; else mal "$1: $(grep -i '^X-Real-Ip' "$tmp/cuerpo" || echo 'no llega ninguna')"; fi; }

unset SKYWAY_ESCUDO
dc up -d traefik crowdsec web >/dev/null
hasta 40 200 2001:db8:1::2 "$SERVIDOR6/" || { echo '✗ La web no carga por IPv6' >&2; exit 1; }

echo 'La dirección del visitante'
espera 'la web carga por IPv6' 200 "$(codigo 2001:db8:1::2 "$SERVIDOR6/")"
ve 'llega la IPv6 real' 2001:db8:1::2
espera 'la web carga por IPv4' 200 "$(codigo 192.0.2.2 "$SERVIDOR4/")"
ve 'llega la IPv4 real' 192.0.2.2

echo 'El escudo'
hasta 90 403 2001:db8:3::2 "$SERVIDOR6/.env" || { echo '✗ CrowdSec no protege por IPv6' >&2; exit 1; }
bien 'un ataque por IPv6 se corta (403)'
codigo 2001:db8:3::2 "$SERVIDOR6/.git/config" >/dev/null
if hasta 40 403 2001:db8:3::2 "$SERVIDOR6/"; then bien 'quien insiste queda bloqueado'; else mal 'quien insiste no queda bloqueado'; fi
espera 'los demás siguen entrando' 200 "$(codigo 2001:db8:1::2 "$SERVIDOR6/")"

echo 'El tope de visitas, por /64'
seq 1500 | sed "s#.*#url = \"$SERVIDOR6/\"\noutput = /dev/null#" > "$tmp/rafaga"
# La ráfaga se repite mientras consultan los otros dos: en una máquina rápida, una sola dura décimas de
# segundo y el vecino podía llegar cuando el cupo ya se había repuesto.
( while [[ ! -e "$tmp/basta" ]]; do
    ip netns exec visitante curl -gsk --noproxy '*' -m 30 --interface 2001:db8:1::2 --parallel --parallel-max 50 -K "$tmp/rafaga" -w '%{http_code}\n' 2>/dev/null || true
  done ) > "$tmp/codigos" &
rafaga=$!
vecino=''; otro=''; consultas=0; fin=$((SECONDS + 20))
until (( SECONDS >= fin )) || { [[ -n "$vecino" ]] && (( consultas >= 5 )); }; do
  if [[ "$(codigo 2001:db8:1::3 "$SERVIDOR6/")" == 429 ]]; then vecino=si; fi
  if [[ "$(codigo 2001:db8:2::2 "$SERVIDOR6/")" == 429 ]]; then otro=si; fi
  consultas=$((consultas + 1))
done
touch "$tmp/basta"
wait "$rafaga"
if grep -q 429 "$tmp/codigos"; then bien "una inundación se frena ($(sort "$tmp/codigos" | uniq -c | xargs))"; else mal 'el tope no actúa'; fi
if [[ -n "$vecino" ]]; then bien 'cambiar de dirección dentro de la misma conexión no lo evita'; else mal 'otra dirección del mismo /64 se salta el tope'; fi
if [[ -z "$otro" ]]; then bien 'a otro visitante no le afecta'; else mal 'el tope alcanza a otro visitante'; fi

if (( fallos > 0 )); then echo "✗ $fallos comprobaciones han fallado" >&2; exit 1; fi
echo '✓ La entrada por IPv6 funciona'
