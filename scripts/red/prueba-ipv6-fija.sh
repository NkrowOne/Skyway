#!/usr/bin/env bash
# Prueba de ipv6-fija.sh con netplan, systemd-networkd y un router que reparte
# IPv6 (radvd) al otro lado de un cable. Usa el netplan de esta máquina: solo en
# la CI o en una desechable.
#
#   sudo apt-get install radvd
#   sudo env PRUEBA_RED=si bash scripts/red/prueba-ipv6-fija.sh
set -euo pipefail
cd "$(dirname "$0")/../.."
[[ "${PRUEBA_RED:-}" == si ]] || { echo '✗ Cambia la red de esta máquina: indica PRUEBA_RED=si' >&2; exit 1; }

[[ ! -e docker-compose.override.yml ]] || { echo '✗ Ya hay un docker-compose.override.yml' >&2; exit 1; }
IF=prueba6
BASE=/etc/netplan/80-prueba6.yaml
NUESTRO=/etc/netplan/90-skyway-ipv6.yaml
tmp="$(mktemp -d)"
terminar() {
  local codigo=$?
  if (( codigo != 0 )); then
    networkctl status "$IF" --no-pager >&2 || true
    ip -6 addr show dev "$IF" >&2 || true; ip -6 route show dev "$IF" >&2 || true
    journalctl -u systemd-networkd -n 30 --no-pager >&2 || true
  fi
  if [[ -s "$tmp/radvd.pid" ]]; then kill "$(cat "$tmp/radvd.pid")" 2>/dev/null || true; fi
  rm -f "$BASE" "$NUESTRO"
  umount "$tmp/lleno" 2>/dev/null || true
  rm -f docker-compose.override.yml
  ip link del "$IF" 2>/dev/null || true
  ip netns del router6 2>/dev/null || true
  netplan apply 2>/dev/null || true
  rm -rf "$tmp"
}
trap terminar EXIT

fallos=0
bien() { echo "  ✓ $1"; }
mal() { echo "  ✗ $1"; fallos=$((fallos + 1)); }
comprobar() { local que="$1"; shift; if "$@"; then bien "$que"; else mal "$que"; fi; }
hasta() { local i; for ((i = 0; i < 20; i++)); do if "$@"; then return 0; fi; sleep 1; done; return 1; }
# Lista: ya recibida del router y comprobada por el núcleo (deja de ser provisional).
automatica() { ip -6 -o addr show dev "$IF" scope global | grep '2001:db8:5:' | grep ' dynamic' | grep -qv ' tentative' && ip -6 route show default dev "$IF" | grep -q 'proto ra'; }
fija() { ip -6 -o addr show dev "$IF" scope global | grep '2001:db8:5:' | grep -qv ' dynamic' && ip -6 route show default dev "$IF" | grep -q 'via fe80::1 '; }
orden() { env SKYWAY_RED_INTERFAZ="$IF" SKYWAY_RED_PAUSA=1 bash scripts/red/ipv6-fija.sh "$@"; }

# El router: anuncia una red que caduca a los 20 segundos si deja de hacerlo.
ip netns add router6
ip link add "$IF" type veth peer name lan netns router6
ip netns exec router6 sysctl -qw net.ipv6.conf.all.forwarding=1
# Sin su dirección automática, anuncia la ruta con fe80::1, como un proveedor.
ip netns exec router6 ip link set lan addrgenmode none
ip netns exec router6 ip addr add fe80::1/64 dev lan nodad
ip netns exec router6 ip addr add 198.51.100.254/24 dev lan
ip netns exec router6 ip link set lan up
cat > "$tmp/radvd.conf" <<'CONF'
interface lan {
  AdvSendAdvert on; MinRtrAdvInterval 3; MaxRtrAdvInterval 5; AdvDefaultLifetime 20;
  prefix 2001:db8:5::/64 { AdvValidLifetime 20; AdvPreferredLifetime 15; };
};
CONF
cat > "$BASE" <<YAML
network:
  version: 2
  ethernets:
    $IF:
      addresses: ["198.51.100.1/24"]
      accept-ra: true
YAML
chmod 600 "$BASE"
netplan apply
ip netns exec router6 radvd -C "$tmp/radvd.conf" -p "$tmp/radvd.pid" -m stderr 2> "$tmp/radvd.log"
hasta automatica || { echo '✗ El servidor de prueba no recibe IPv6 del router' >&2; cat "$tmp/radvd.log" >&2; exit 1; }
antes="$(ip -6 -o addr show dev "$IF" scope global | awk '/2001:db8:5:/ { print $4 }')"

echo 'Si algo deja de funcionar'
# Un netplan que, con nuestro fichero puesto, se lleva la IPv4 por delante.
mkdir "$tmp/bin"
cat > "$tmp/bin/netplan" <<YAML
#!/usr/bin/env bash
$(command -v netplan) "\$@" || exit
if [[ "\$1" == apply && -e "$NUESTRO" ]]; then sleep 2; ip -4 addr flush dev "$IF"; fi
YAML
chmod +x "$tmp/bin/netplan"
if PATH="$tmp/bin:$PATH" orden > "$tmp/salida" 2>&1; then mal 'lo da por bueno'; else bien 'no lo da por bueno'; fi
comprobar 'lo dice' grep -q 'la red IPv4 no es la misma' "$tmp/salida"
comprobar 'quita su fichero' test ! -e "$NUESTRO"
comprobar 'la IPv4 vuelve' grep -q 'ha vuelto a quedar como estaba' "$tmp/salida"
comprobar 'y la IPv6 automática también' hasta automatica
(( fallos == 0 )) || cat "$tmp/salida"

echo 'Con el disco lleno'
mkdir "$tmp/lleno"
mount -t tmpfs -o size=8k tmpfs "$tmp/lleno"
cat /dev/zero > "$tmp/lleno/relleno" 2>/dev/null || true
if SKYWAY_NETPLAN_DIR="$tmp/lleno" orden > "$tmp/salida" 2>&1; then mal 'lo da por bueno'; else bien 'no lo da por bueno'; fi
comprobar 'no deja un fichero a medias' test "$(ls -A "$tmp/lleno")" == relleno
comprobar 'vuelve atrás' grep -q 'ha vuelto a quedar como estaba' "$tmp/salida"
hasta automatica || mal 'no vuelve la IPv6 automática'

echo 'Interrumpida dos veces'
cat > "$tmp/bin/netplan" <<YAML
#!/usr/bin/env bash
if [[ "\$1" == apply && ! -e "$NUESTRO" ]]; then touch "$tmp/volviendo"; sleep 3; fi
$(command -v netplan) "\$@" || exit
if [[ "\$1" == apply ]]; then if [[ -e "$NUESTRO" ]]; then touch "$tmp/puesto"; sleep 20; else touch "$tmp/vuelto"; fi; fi
YAML
PATH="$tmp/bin:$PATH" SKYWAY_RED_INTERFAZ="$IF" SKYWAY_RED_PAUSA=1 setsid bash scripts/red/ipv6-fija.sh > "$tmp/salida" 2>&1 &
pid=$!
comprobar 'llega a aplicarla' hasta test -e "$tmp/puesto"
kill -TERM -- "-$pid"
comprobar 'empieza a volver atrás' hasta test -e "$tmp/volviendo"
kill -TERM -- "-$pid"
wait "$pid" || true
comprobar 'la segunda no corta la vuelta atrás' test -e "$tmp/vuelto"
comprobar 'termina con la red de antes' grep -q 'ha vuelto a quedar como estaba' "$tmp/salida"
comprobar 'y sin su fichero' test ! -e "$NUESTRO"
hasta automatica || mal 'no vuelve la IPv6 automática'
(( fallos == 0 )) || cat "$tmp/salida"

echo 'Fijarla'
if orden > "$tmp/salida" 2>&1; then bien 'termina bien'; else mal 'falla'; cat "$tmp/salida"; fi
comprobar 'dirección y ruta fijas' fija
comprobar 'la dirección es la misma' test "$antes" == "$(ip -6 -o addr show dev "$IF" scope global | awk '/2001:db8:5:/ { print $4 }')"
comprobar 'solo root lee el fichero' test "$(stat -c %a "$NUESTRO")" == 600
comprobar 'repetirla no cambia nada' grep -q 'ya es fija' <(orden)

echo 'Sin anuncios del router y con una red IPv6 de Docker'
kill "$(cat "$tmp/radvd.pid")"
docker network create --ipv6 --subnet fd4e:7562:696d:f::/64 prueba-ipv6-fija > /dev/null
sleep 25
comprobar 'siguen la dirección y la ruta' fija
comprobar 'el router responde' ping -6 -c 1 -W 3 "fe80::1%$IF" -q
docker network rm prueba-ipv6-fija > /dev/null

echo 'Volver a la automática'
ip netns exec router6 radvd -C "$tmp/radvd.conf" -p "$tmp/radvd.pid" -m stderr 2> "$tmp/radvd.log"
cp docker-compose.ipv6.yml docker-compose.override.yml
if orden soltar > "$tmp/salida" 2>&1; then mal 'la quita con la entrada activada'; else bien 'no la quita con la entrada activada'; fi
comprobar 'y sigue fija' fija
rm docker-compose.override.yml
if orden soltar > "$tmp/salida" 2>&1; then bien 'termina bien'; else mal 'falla'; cat "$tmp/salida"; fi
comprobar 'vuelve a ser automática' hasta automatica

(( fallos == 0 )) || { echo "✗ $fallos fallos" >&2; exit 1; }
echo '✓ Fijar la IPv6 funciona'
