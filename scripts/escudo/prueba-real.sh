#!/usr/bin/env bash
# Prueba del escudo de las webs (docs/ESCUDO.md) con Docker: arranca el Traefik y
# el CrowdSec del docker-compose.yml, con su configuración real, delante de una
# web de prueba. Comprueba lo que importa: que el uso normal pasa, que un ataque
# se corta y que sin CrowdSec las webs siguen funcionando. Tarda un par de minutos.
#
#   bash scripts/escudo/prueba-real.sh
#
# PRUEBA_COMPOSE_EXTRA: otro fichero de compose que añadir (p. ej. un proxy de salida).
set -euo pipefail
cd "$(dirname "$0")/../.."

proyecto=prueba-escudo
ficheros=(-f docker-compose.yml -f scripts/escudo/prueba.yml)
if [[ -n "${PRUEBA_COMPOSE_EXTRA:-}" ]]; then ficheros+=(-f "$PRUEBA_COMPOSE_EXTRA"); fi
dc() { docker compose -p "$proyecto" "${ficheros[@]}" "$@"; }

tmp="$(mktemp -d)"
terminar() {
  local codigo=$?
  if (( codigo != 0 )); then dc logs --tail 40 traefik crowdsec >&2 || true; fi
  dc down -v -t 2 >/dev/null 2>&1 || true
  rm -rf "$tmp"
}
trap terminar EXIT

DIRECTO=https://198.51.100.10
POR_CLOUDFLARE=https://104.16.250.10
fallos=0

codigo() { curl -sk --noproxy '*' --path-as-is -m 10 -o "$tmp/cuerpo" -w '%{http_code}' "$@" || true; }
# Un visitante concreto, que llega a través de Cloudflare: codigo_de <ip> <argumentos de curl>
codigo_de() { local ip="$1"; shift; codigo -H "X-Forwarded-For: $ip" "$@"; }
espera_codigo() { # <qué> <esperado> <obtenido>
  if [[ "$3" == "$2" ]]; then echo "  ✓ $1 ($3)"; else echo "  ✗ $1: se esperaba $2 y ha dado $3" >&2; fallos=$((fallos + 1)); fi
}
# Lo que ejecuta el panel cada minuto (server/src/vigiaescudo.ts).
sonda() { local c=0; dc exec -T traefik sh /escudo/sonda.sh >/dev/null 2>&1 || c=$?; echo "$c"; }
hasta() { # <segundos> <código> <argumentos de codigo_de>: reintenta hasta obtenerlo
  local fin=$((SECONDS + $1)) quiero="$2"; shift 2
  until [[ "$(codigo_de "$@")" == "$quiero" ]]; do (( SECONDS < fin )) || return 1; sleep 1; done
}

# Con otro modo, esta prueba no diría nada del que se usa por defecto.
unset SKYWAY_ESCUDO

echo 'Sin CrowdSec (falla abierto)'
dc up -d --no-deps traefik web >/dev/null
hasta 30 200 203.0.113.1 "$POR_CLOUDFLARE/" || { echo '✗ Traefik no sirve la web con el escudo puesto' >&2; exit 1; }
espera_codigo 'la web carga' 200 "$(codigo_de 203.0.113.1 "$POR_CLOUDFLARE/")"

echo 'Con CrowdSec'
dc up -d --no-deps crowdsec >/dev/null
hasta 90 403 203.0.113.2 "$POR_CLOUDFLARE/.env" || { echo '✗ CrowdSec no ha llegado a proteger' >&2; exit 1; }

espera_codigo 'la sonda del panel dice que protege' 0 "$(sonda)"

echo 'Uso normal'
json=(-H 'content-type: application/json')
espera_codigo 'portada' 200 "$(codigo_de 203.0.113.10 "$DIRECTO/")"
espera_codigo 'abrir un .env en el gestor de archivos' 200 "$(codigo_de 203.0.113.10 "$POR_CLOUDFLARE/api/services/x/files?path=/app/.env")"
espera_codigo 'consulta SQL en la consola' 200 "$(codigo_de 203.0.113.11 "${json[@]}" -d '{"sql":"SELECT * FROM a UNION SELECT 1 -- "}' "$POR_CLOUDFLARE/api/x")"
espera_codigo 'correo con código dentro' 200 "$(codigo_de 203.0.113.12 --data-urlencode 'body=<script>alert(1)</script> <?php echo 1; ?> ../../etc/passwd' "$POR_CLOUDFLARE/?_task=mail")"
espera_codigo 'aviso de GitHub que nombra .env' 200 "$(codigo_de 203.0.113.13 "${json[@]}" -d '{"commits":[{"modified":[".env",".git/config"]}]}' "$POR_CLOUDFLARE/api/webhooks/x")"
espera_codigo 'método DELETE' 200 "$(codigo_de 203.0.113.14 -X DELETE "$POR_CLOUDFLARE/api/x")"
head -c 31457280 /dev/zero > "$tmp/grande"
espera_codigo 'subida de 30 MB' 200 "$(codigo_de 203.0.113.15 -F "f=@$tmp/grande" "$POR_CLOUDFLARE/")"
if command -v node >/dev/null; then
  eco="$(NODE_NO_WARNINGS=1 NODE_TLS_REJECT_UNAUTHORIZED=0 timeout 15 node -e '
    const w = new WebSocket("wss://198.51.100.10/echo");
    w.onopen = () => w.send("hola");
    w.onmessage = (m) => { console.log(m.data); process.exit(0); };
    w.onerror = () => process.exit(1);' || true)"
  espera_codigo 'WebSocket' hola "$eco"
fi

# El escudo no mira las redes privadas (el servidor y sus contenedores). Nadie de
# fuera puede hacerse pasar por una: ni conectando directo, donde Traefik no cree
# ninguna cabecera, ni a través de Cloudflare, que añade la IP real al final.
echo 'Una IP pública no puede saltarse el escudo'
for falsa in 127.0.0.1 10.0.0.1 172.17.0.1 192.168.1.1 ::1 104.16.0.1; do
  espera_codigo "directo, diciendo ser $falsa" 403 "$(codigo -H "X-Forwarded-For: $falsa" -H "X-Real-Ip: $falsa" \
    -H "CF-Connecting-IP: $falsa" -H "True-Client-IP: $falsa" -H "Forwarded: for=$falsa" "$DIRECTO/.env")"
  espera_codigo "por Cloudflare, diciendo ser $falsa" 403 "$(codigo -H "X-Forwarded-For: $falsa, 203.0.113.80" -H "X-Real-Ip: $falsa" "$POR_CLOUDFLARE/.env")"
done

echo 'Ataque'
espera_codigo '/.env' 403 "$(codigo_de 203.0.113.66 "$POR_CLOUDFLARE/.env")"
if grep -q 'No se puede mostrar la página' "$tmp/cuerpo"; then echo '  ✓ con la página en español'; else echo '  ✗ no sale la página de bloqueo' >&2; fallos=$((fallos + 1)); fi
espera_codigo '/.git/config' 403 "$(codigo_de 203.0.113.66 "$POR_CLOUDFLARE/.git/config")"
if hasta 40 403 203.0.113.66 "$POR_CLOUDFLARE/"; then echo '  ✓ quien insiste queda bloqueado en toda la web'; else echo '  ✗ quien insiste no queda bloqueado' >&2; fallos=$((fallos + 1)); fi
espera_codigo 'los demás visitantes siguen entrando' 200 "$(codigo_de 203.0.113.67 "$POR_CLOUDFLARE/")"

echo 'Tope de visitas'
rafaga() { # <URL>: los códigos de 1500 peticiones seguidas por las mismas conexiones
  seq 1500 | sed "s#.*#url = \"$1/\"\noutput = /dev/null#" > "$tmp/rafaga"
  curl -sk --noproxy '*' -m 30 --parallel --parallel-max 50 -K "$tmp/rafaga" -w '%{http_code}\n' 2>/dev/null | sort | uniq -c | xargs || true
}
vistos="$(rafaga "$DIRECTO")"
if [[ "$vistos" == *' 200'* && "$vistos" == *' 429'* ]]; then echo "  ✓ una inundación se frena ($vistos)"; else echo "  ✗ el tope no actúa: $vistos" >&2; fallos=$((fallos + 1)); fi
# El tope es por visitante: si contara a todos juntos, uno solo tumbaría las webs.
otro="$(docker run --rm --network "${proyecto}_visitantes" --entrypoint sh crowdsecurity/crowdsec:v1.8.3 -c 'wget -q --no-check-certificate -O /dev/null https://198.51.100.10/ && echo 200' 2>/dev/null || true)"
espera_codigo 'y a otro visitante no le afecta' 200 "${otro:-error}"

echo 'CrowdSec se para'
dc stop -t 2 crowdsec >/dev/null
espera_codigo 'las webs siguen' 200 "$(codigo_de 203.0.113.20 "$POR_CLOUDFLARE/")"
espera_codigo 'la sonda del panel lo detecta' 4 "$(sonda)"

echo 'Los otros modos'
for modo in escudo-tope escudo-apagado; do
  SKYWAY_ESCUDO="$modo" dc up -d --no-deps traefik >/dev/null 2>&1
  if hasta 30 200 203.0.113.21 "$POR_CLOUDFLARE/"; then echo "  ✓ $modo"; else echo "  ✗ con SKYWAY_ESCUDO=$modo la web no carga" >&2; fallos=$((fallos + 1)); fi
  espera_codigo 'la sonda del panel lo detecta' 3 "$(sonda)"
done

echo 'Un complemento manipulado'
cp -r escudo/bouncer "$tmp/bouncer"
version="$(ls "$tmp/bouncer")"
echo '// cambiado' >> "$(find "$tmp/bouncer" -name bouncer.go)"
salida="$(docker run --rm -v "$PWD/escudo/arranque-traefik.sh:/escudo/arranque-traefik.sh:ro" -v "$tmp/bouncer/$version:/plugins-local/src:ro" \
  --entrypoint /bin/sh "$(dc config --images traefik)" /escudo/arranque-traefik.sh version 2>&1)" && arranca=sí || arranca=no
if [[ "$arranca" == no && "$salida" == *'no coinciden con SHA256SUMS'* ]]; then echo '  ✓ Traefik no arranca con él'; else echo "  ✗ Traefik ha arrancado: $salida" >&2; fallos=$((fallos + 1)); fi

if (( fallos > 0 )); then echo "✗ $fallos comprobaciones han fallado" >&2; exit 1; fi
echo '✓ El escudo funciona'
