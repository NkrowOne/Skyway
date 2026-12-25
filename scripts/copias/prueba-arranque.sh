#!/usr/bin/env bash
# El servidor se apaga mientras una copia tiene parado el correo. Docker no lo
# vuelve a arrancar, porque lo detuvo una orden: lo hace la unidad que instala
# «skyway copias activar» (reanudar.sh). Con systemd y un reinicio de Docker de
# verdad; la CI la ejecuta en copias.yml.
#
#   sudo bash scripts/copias/prueba-arranque.sh     # código 1 si algo falla
#
# Reinicia Docker: solo en una máquina de pruebas, sin nada más en marcha.
set -euo pipefail

DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
[[ "$(id -u)" == 0 && -d /run/systemd/system ]] || { echo "Ejecútala como root en un sistema con systemd." >&2; exit 2; }
if [[ -n "$(docker ps -aq --filter 'name=^skyway')" || -f /etc/systemd/system/skyway-copias-arranque.service ]]; then
  echo "Aquí hay un Skyway: esta prueba reinicia Docker." >&2; exit 2
fi
IMG=alpine:3.22.2
TMP="$(mktemp -d)"
NORMAL=copias-prueba-arranque-normal
CORREO=copias-prueba-arranque-correo
FALLOS=0
bien() { printf '  ✓ %s\n' "$*"; }
mal() { printf '  ✗ %s\n' "$*"; FALLOS=$((FALLOS + 1)); }
comprobar() { local t="$1"; shift; if "$@" >/dev/null; then bien "$t"; else mal "$t"; fi; }

# Lo que reanudar.sh toma de copias.sh, y la orden que ejecuta la unidad.
mkdir "$TMP/estado"
cat > "$TMP/copias.sh" <<ORDEN
set -euo pipefail
ESTADO_DIR='$TMP/estado'
SYSTEMD_DIR=/etc/systemd/system
warn() { echo "! \$*" >&2; }
notificar() { echo "\$2" >> '$TMP/avisos'; }
mantenimiento_mailway() { echo "\$1" >> '$TMP/mantenimiento'; }
escribir_atomico() { cat > "\$1.nuevo"; chmod "\$2" "\$1.nuevo"; mv "\$1.nuevo" "\$1"; }
source '$DIR/reanudar.sh'
if [[ "\${1:-}" == reanudar ]]; then reanudar_olvidados; fi
ORDEN
# shellcheck disable=SC1091
source "$TMP/copias.sh"

limpiar() { quitar_unidad_arranque; systemctl daemon-reload; docker rm -f "$NORMAL" "$CORREO" >/dev/null 2>&1 || true; rm -rf "$TMP"; }
trap limpiar EXIT
en_marcha() { [[ "$(docker inspect -f '{{.State.Running}}' "$1")" == true ]]; }
# Lo que hace el servidor al arrancar: todo lo que cuelga de este objetivo.
arrancar_servidor() { systemctl start multi-user.target; }
condicion() { systemctl show -p ConditionResult --value skyway-copias-arranque.service; }

for c in "$NORMAL" "$CORREO"; do docker run -d --init --name "$c" --restart unless-stopped "$IMG" sleep infinity >/dev/null; done
instalar_unidad_arranque "/bin/bash $TMP/copias.sh"
comprobar "La unidad es válida" systemd-analyze verify skyway-copias-arranque.service
comprobar "y se ejecuta al arrancar el servidor" systemctl is-enabled skyway-copias-arranque.service

# La copia detiene el correo y, a mitad, el servidor se apaga.
apuntar_suspendidos parado "$CORREO"
docker stop "$CORREO" >/dev/null
systemctl restart docker
comprobar "Docker arranca lo que estaba en marcha" en_marcha "$NORMAL"
if en_marcha "$CORREO"; then mal "Docker ya arranca lo que detuvo la copia: la unidad sobra"; else bien "pero no lo que detuvo la copia"; fi

arrancar_servidor
comprobar "La unidad lo arranca" en_marcha "$CORREO"
comprobar "quita el mantenimiento de Mailway" grep -qx quitar "$TMP/mantenimiento"
comprobar "avisa" grep -q 'Ya funcionan otra vez' "$TMP/avisos"
comprobar "y no deja nada apuntado" test ! -e "$TMP/estado/suspendidos"

docker stop "$CORREO" >/dev/null
arrancar_servidor
if en_marcha "$CORREO"; then mal "Ha arrancado algo que no había detenido una copia"; else bien "Lo que paró una persona sigue parado"; fi
comprobar "sin llegar a ejecutarse" test "$(condicion)" = no

quitar_unidad_arranque
comprobar "«desactivar» la retira" test -z "$(find /etc/systemd/system -name 'skyway-copias-arranque*')"

[[ "$FALLOS" == 0 ]] || { echo "$FALLOS comprobaciones han fallado." >&2; exit 1; }
echo "Todo correcto."
