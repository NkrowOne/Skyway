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
  docker rm -f "$proyecto-nueva" >/dev/null 2>&1 || true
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

# Una web que se despliega con todo en marcha, con las etiquetas que le pone
# Skyway (applyTraefikLabels): tiene que nacer protegida, sin tocar nada.
echo 'Una web nueva'
docker run -d --rm --name "$proyecto-nueva" --network prueba-escudo-edge \
  -l traefik.enable=true -l traefik.docker.network=prueba-escudo-edge \
  -l 'traefik.http.routers.svc-nueva-secure.rule=Host(`nueva.example`)' \
  -l traefik.http.routers.svc-nueva-secure.entrypoints=websecure \
  -l traefik.http.routers.svc-nueva-secure.tls=true \
  -l traefik.http.services.svc-nueva.loadbalancer.server.port=80 \
  "$(dc config --images web)" -name nueva >/dev/null
nueva=(-H 'Host: nueva.example')
for _ in $(seq 30); do codigo_de 203.0.113.30 "${nueva[@]}" "$POR_CLOUDFLARE/" >/dev/null; if grep -q '^Name: nueva$' "$tmp/cuerpo"; then break; fi; sleep 1; done
espera_codigo 'carga' 200 "$(codigo_de 203.0.113.30 "${nueva[@]}" "$POR_CLOUDFLARE/")"
if grep -q '^Name: nueva$' "$tmp/cuerpo"; then echo '  ✓ y es ella la que contesta'; else echo '  ✗ ha contestado otra web' >&2; fallos=$((fallos + 1)); fi
espera_codigo 'un ataque se corta sin configurar nada' 403 "$(codigo_de 203.0.113.31 "${nueva[@]}" "$POR_CLOUDFLARE/.env")"

# Los que no son una persona con un navegador y tienen que pasar siempre.
echo 'Buscadores, avisos de otros servicios y correo'
n=100
pasa() { n=$((n + 1)); local que="$1"; shift; espera_codigo "$que" 200 "$(codigo_de "203.0.113.$n" "$@")"; }
pasa 'Google' -A 'Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)' "$POR_CLOUDFLARE/robots.txt"
pasa 'Bing' -A 'Mozilla/5.0 (compatible; bingbot/2.0; +http://www.bing.com/bingbot.htm)' "$POR_CLOUDFLARE/sitemap.xml"
pasa 'vista previa de WhatsApp y Facebook' -A 'facebookexternalhit/1.1 (+http://www.facebook.com/externalhit_uatext.php)' "$POR_CLOUDFLARE/"
pasa 'una herramienta sin navegador' -A 'curl/8.5.0' "$POR_CLOUDFLARE/api/health"
pasa 'un cliente sin identificar' -A '' "$POR_CLOUDFLARE/api/health"
pasa 'Stripe' "${json[@]}" -A 'Stripe/1.0 (+https://stripe.com/docs/webhooks)' -H 'Stripe-Signature: t=1,v1=abc' \
  -d '{"id":"evt_1","type":"invoice.paid","data":{"object":{"id":"in_1","hosted_invoice_url":"https://invoice.stripe.com/i/acct_1/test?s=ap","description":"Web & correo <Pack> (50 %)"}}}' "$POR_CLOUDFLARE/api/stripe/webhook"
pasa 'Qonto' "${json[@]}" -H 'X-Qonto-Signature: t=1,v1=abc' \
  -d '{"event":"v1/transactions","data":{"id":"a-b","label":"JOSE O'\''BRIEN; S.L. -- FACTURA 1","amount":121.0,"side":"credit"}}' "$POR_CLOUDFLARE/api/qonto/webhook"
pasa 'WhatsApp' "${json[@]}" -A 'facebookplatform/1.0 (+http://developers.facebook.com)' -H 'X-Hub-Signature-256: sha256=abc' \
  -d '{"object":"whatsapp_business_account","entry":[{"changes":[{"value":{"messages":[{"text":{"body":"Hola, ¿precio? <3 ${x} {{y}}"}}]}}]}]}' "$POR_CLOUDFLARE/webhook"
pasa 'Telegram' "${json[@]}" -H 'X-Telegram-Bot-Api-Secret-Token: abc' -d '{"update_id":1,"message":{"text":"/start"}}' "$POR_CLOUDFLARE/telegram/webhook"
pasa 'configuración automática de Outlook' -H 'content-type: text/xml' -A 'Microsoft Office/16.0 (Windows NT 10.0; Microsoft Outlook 16.0; Pro)' \
  -d '<?xml version="1.0" encoding="utf-8"?><Autodiscover xmlns="http://schemas.microsoft.com/exchange/autodiscover/outlook/requestschema/2006"><Request><EMailAddress>a@example.com</EMailAddress></Request></Autodiscover>' "$POR_CLOUDFLARE/autodiscover/autodiscover.xml"
pasa 'configuración automática de Thunderbird' "$POR_CLOUDFLARE/.well-known/autoconfig/mail/config-v1.1.xml?emailaddress=a%40example.com"
pasa 'perfil de iPhone' "$POR_CLOUDFLARE/mail/perfil.mobileconfig?email=a%40example.com"
pasa 'entrada en Roundcube' -d '_task=login&_action=login&_url=_task%3Dmail&_user=a%40example.com&_pass=C%27l4ve%22%3C%3E%26--%3B' "$POR_CLOUDFLARE/?_task=login"
pasa 'abrir un correo en Roundcube' "$POR_CLOUDFLARE/?_task=mail&_mbox=INBOX&_uid=12&_part=2&_action=get&_framed=1"
pasa 'Bulwark (JMAP)' "${json[@]}" -d '{"using":["urn:ietf:params:jmap:mail"],"methodCalls":[["Email/query",{"filter":{"text":"select * from"}},"0"]]}' "$POR_CLOUDFLARE/jmap/"
pasa 'sincronizar el calendario' -X PROPFIND -H 'Depth: 1' -H 'content-type: application/xml' -d '<?xml version="1.0"?><d:propfind xmlns:d="DAV:"><d:prop><d:getetag/></d:prop></d:propfind>' "$POR_CLOUDFLARE/dav/cal/a%40example.com/"
pasa 'envío de un correo por la API' "${json[@]}" -d '{"to":"a@example.com","subject":"Hola","html":"<html><script src=\"x\"></script><img src=x onerror=alert(1)></html>"}' "$POR_CLOUDFLARE/v1/send"
pasa 'formulario con una clave larga en el enlace' "$POR_CLOUDFLARE/acceso?token=eyJhbGciOiJIUzI1NiJ9.eyJhIjoiLi4vLi4vIn0.abc-_%3D&volver=https%3A%2F%2Fexample.com%2F%3Fa%3D1"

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

echo 'Sin IP de visitantes en los registros'
dc logs --no-log-prefix traefik crowdsec > "$tmp/registros" 2>&1
if grep -q '203\.0\.113\.' "$tmp/registros"; then echo '  ✗ hay IP de visitantes en los registros' >&2; fallos=$((fallos + 1)); else echo '  ✓ ninguna'; fi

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

# Un fichero dañado no puede dejar las webs sin entrada: Traefik arranca sin el
# complemento, con el tope de visitas, y la sonda del panel avisa.
degradado() { # <qué> <texto del registro>: la web carga, sin CrowdSec y con el tope
  if hasta 30 200 203.0.113.22 "$POR_CLOUDFLARE/"; then echo '  ✓ la web carga'; else echo '  ✗ la web no carga' >&2; fallos=$((fallos + 1)); fi
  dc logs --no-log-prefix traefik > "$tmp/registros" 2>&1
  if grep -q "$2" "$tmp/registros"; then echo '  ✓ el registro dice por qué'; else echo '  ✗ el registro no dice por qué' >&2; fallos=$((fallos + 1)); fi
  espera_codigo 'la sonda del panel lo detecta' 3 "$(sonda)"
  orden="$(dc exec -T traefik sh -c "tr '\0' ' ' < /proc/1/cmdline")"
  if [[ -z "$orden" || "$orden" == *localPlugins* ]]; then echo '  ✗ se ha cargado el complemento' >&2; fallos=$((fallos + 1)); else echo '  ✓ el complemento no se carga'; fi
  vistos="$(rafaga "$DIRECTO")"
  if [[ "$vistos" == *' 429'* ]]; then echo "  ✓ $1: el tope sigue puesto"; else echo "  ✗ $1: sin tope de visitas: $vistos" >&2; fallos=$((fallos + 1)); fi
}

echo 'Un complemento manipulado'
cp -R escudo/bouncer "$tmp/bouncer"
version="$(ls "$tmp/bouncer")"
echo '// cambiado' >> "$(find "$tmp/bouncer" -name bouncer.go)"
printf 'services:\n  traefik:\n    volumes:\n      - "%s:/plugins-local/src:ro"\n' "$tmp/bouncer/$version" > "$tmp/manipulado.yml"
docker compose -p "$proyecto" "${ficheros[@]}" -f "$tmp/manipulado.yml" up -d --no-deps traefik >/dev/null 2>&1
degradado 'complemento manipulado' 'no coinciden con SHA256SUMS'

echo 'Un modo que no existe'
SKYWAY_ESCUDO=escudo-mal-escrito dc up -d --no-deps traefik >/dev/null 2>&1
degradado 'modo mal escrito' 'escudo-mal-escrito no existe'

if (( fallos > 0 )); then echo "✗ $fallos comprobaciones han fallado" >&2; exit 1; fi
echo '✓ El escudo funciona'
