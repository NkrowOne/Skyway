#!/usr/bin/env bash
#
# Traslado del correo entre dos servidores, con los programas de verdad
# (docs/MUDANZA.md). Los servidores los monta prueba-dos-servidores.sh.
#
# El primero tiene Mailway con un buzón, mensajes recibidos y uno en la cola de
# salida, para un servidor de fuera que aún no responde. La prueba traslada el
# correo, lo corta a mitad, vuelve atrás y lo trae de vuelta con lo recibido allí:
# no puede faltar ni cambiar un mensaje, ni salir dos veces el que estaba en la cola.
# Al final pasa el servidor entero a uno vacío, y también vuelve.
#
#   sudo bash scripts/copias/prueba-mudanza-correo.sh --mailway <carpeta del repositorio de Mailway> [cortes|correo|servidor]
#
# Con el nombre de una parte hace solo esa: «cortes» (traslados interrumpidos),
# «correo» (ida, regreso y vuelta atrás) o «servidor» (el servidor entero). Las
# tres a la vez en una máquina, con ENSAYO y SUBRED distintos.
# Nada sale de la máquina, salvo las imágenes que haya que descargar.
# COPIAS_PRUEBA_CONSERVAR=1 deja los dos servidores en marcha al terminar.
set -euo pipefail

[[ "${1:-}" == --mailway && -f "${2:-}/deploy/instalar.sh" ]] || { echo 'Indica la carpeta de Mailway con --mailway.' >&2; exit 2; }
PARTES="${3:-cortes correo servidor}"
[[ "$PARTES" =~ ^(cortes|correo|servidor|cortes\ correo\ servidor)$ ]] || { echo 'La parte es «cortes», «correo» o «servidor».' >&2; exit 2; }
REPO_MAILWAY="$(cd "$2" && pwd)"
ENSAYO="${ENSAYO:-mudanza-correo}" SUBRED="${SUBRED:-10.89.0}"
export DOCKER_CLI_HINTS=false
IMG_PANEL="${MUDANZA_IMAGEN_MAILWAY:-mailway-panel:prueba}"
# «servicio imagen», con la versión y la huella que pide Mailway. A los servidores
# llegan sin la huella, que se pierde al pasarlas de un Docker a otro.
SERVICIOS_CORREO="$(cat "$REPO_MAILWAY/deploy/docker-compose.mail.yml" "$REPO_MAILWAY/deploy/motor/stalwart-1/compose.yml" \
  | awk '/^  [a-z-]+:$/ { s = $1; sub(":", "", s) } /^    image: / { print s, $2 }' | grep -vE 'imapsync|traslado|stalwart-migrate')"
IMAGENES=()
while read -r _ i; do
  docker image inspect "$i" >/dev/null 2>&1 || docker pull -q "$i" >/dev/null
  if [[ "$i" == *@* ]]; then docker tag "$i" "${i%@*}"; fi
  IMAGENES+=("${i%@*}")
done <<< "$SERVICIOS_CORREO"
IMAGENES+=("$(sed -nE 's/^IMAGEN_CURL="([^"]+)"$/\1/p' "$REPO_MAILWAY/deploy/instalar.sh")")
if [[ -z "${MUDANZA_IMAGEN_MAILWAY:-}" ]]; then docker build -q -t "$IMG_PANEL" "$REPO_MAILWAY" >/dev/null || { echo 'No se ha construido la imagen de Mailway.' >&2; exit 1; }; fi
IMAGENES+=("$IMG_PANEL")
# Las variables que tendría cada servidor para instalar Mailway desde otro repositorio.
# shellcheck disable=SC2034 # la usa «servidor»
OPCIONES_SERVIDOR=(-e "MAILWAY_REPO=git://$SUBRED.7/mailway.git" -e MAILWAY_ESPERA_DNS=0 -e MAILWAY_COMPOSE_EXTRA=/root/correo-prueba.yml)
# shellcheck disable=SC2034 # la usa «limpiar»
FUERA=("$ENSAYO-fuera")
# shellcheck source=scripts/copias/prueba-dos-servidores.sh
source "$(dirname "$0")/prueba-dos-servidores.sh"

NOMBRES=("mail.$ZONA" "webmail.$ZONA" "mailway.$ZONA")
# El servidor con el Skyway que lleva los clientes.
CLIENTES="$A"
BUZON="ana.nandu_pruebas@$ZONA"
CLAVE_BUZON='clave del buzón: ñ€"1'
# El servidor de fuera al que se escribe: su contenedor solo está en marcha cuando «responde».
IP_FUERA=$SUBRED.8
# shellcheck disable=SC2034 # la pieza que mueve «trasladar»
QUE=correo

# ---------- ayudas ----------

por_nombre() { printf '%s:443:%s' "$1" "$(dns_de "$1")"; }
# mailway_api <método> <ruta> [cuerpo JSON]: su panel, por su nombre y con un certificado de confianza.
mailway_api() {
  curl -sS --noproxy '*' -m 60 --cacert "$TMP/cf/ca.crt" --resolve "$(por_nombre "mailway.$ZONA")" -b "$TMP/galletas" -c "$TMP/galletas" -X "$1" \
    -H "Origin: https://mailway.$ZONA" ${3:+-H 'Content-Type: application/json' -d "$3"} "https://mailway.$ZONA/api$2"
}
mailway_en_marcha() { [[ "$(mailway_api GET /health | jq -r '.ok')" == true ]]; }
entrar_en_mailway() {
  rm -f "$TMP/galletas"
  mailway_api POST /auth/login "$(jq -cn --arg c "$CLAVE_MAILWAY" --arg e "admin@$ZONA" '{email: $e, password: $c}')" | jq -e '.user'
}
# El buzón, por IMAP con su dirección y su contraseña, en el servidor que diga el DNS.
imap() { curl -sS --noproxy '*' -m 60 --cacert "$TMP/cf/ca.crt" --resolve "mail.$ZONA:993:$(dns_de "mail.$ZONA")" -u "$BUZON:$CLAVE_BUZON" "$@"; }
cuantos_mensajes() { imap "imaps://mail.$ZONA/" -X 'STATUS INBOX (MESSAGES)' 2>/dev/null | grep -oE 'MESSAGES [0-9]+' | cut -d' ' -f2; }
hay_mensajes() { [[ "$(cuantos_mensajes)" == "$1" ]]; }
huella_buzon() { local i; for ((i = 1; i <= $1; i++)); do imap "imaps://mail.$ZONA/INBOX;MAILINDEX=$i" | sha256sum; done; }
huella_mensajes() { local i; for ((i = 1; i <= $1; i++)); do sha256sum < "$TMP/m$i.eml"; done; }
cabecera() { printf 'From: PRUEBA <%s>\r\nTo: <%s>\r\nSubject: %s\r\nDate: Tue, 22 Dec 2026 20:00:00 +0000\r\nMessage-ID: <%s@%s>\r\nMIME-Version: 1.0\r\n' "$BUZON" "$BUZON" "$1" "$2" "$ZONA"; }
# recibir_mensaje <número>: uno más en el buzón, donde esté ahora.
recibir_mensaje() {
  [[ -f "$TMP/m$1.eml" ]] || { cabecera "PRUEBA $1" "m$1"; printf '\r\nMensaje de prueba %s.\r\n' "$1"; } > "$TMP/m$1.eml"
  imap -T "$TMP/m$1.eml" "imaps://mail.$ZONA/INBOX" || mal "El mensaje $1 no se guarda en el buzón"
}
# enviar_fuera <asunto>: con su programa de correo, a alguien de otro servidor.
enviar_fuera() {
  cabecera "$1" "$1" > "$TMP/fuera.eml"; printf '\r\nHola.\r\n' >> "$TMP/fuera.eml"
  curl -sS --noproxy '*' -m 60 --cacert "$TMP/cf/ca.crt" --resolve "mail.$ZONA:465:$(dns_de "mail.$ZONA")" -u "$BUZON:$CLAVE_BUZON" \
    --mail-from "$BUZON" --mail-rcpt amigo@fuera.test -T "$TMP/fuera.eml" "smtps://mail.$ZONA:465"
}
# Desde qué servidor ha llegado fuera un mensaje, una línea por entrega.
llegadas() { grep -l "^Subject: $1" "$TMP"/fuera/* 2>/dev/null | sed -E 's/.*-([0-9.]+)$/\1/' || true; }
ha_llegado() { [[ -n "$(llegadas "$1")" ]]; }
correo_en_marcha() { en "$1" docker ps --format '{{.Names}}' | grep -E '^(mailway-|skyway-mailway)' | sort | paste -sd ' '; }
salida_cerrada() { en "$1" iptables -S DOCKER-USER 2>/dev/null | grep -q skyway-copias-preparacion; }

# correo_de_prueba <servidor>: con las imágenes que ya tiene, y el DNS de la prueba para entregar fuera.
correo_de_prueba() {
  { echo 'services:'
    while read -r servicio imagen; do printf '  %s:\n    image: %s\n    pull_policy: missing\n' "$servicio" "${imagen%@*}"; done <<< "$SERVICIOS_CORREO"
  } | sed "s/^  mailway-mail:\$/&\n    dns: !override [$IP_CF]/" | en "$1" tee /root/correo-prueba.yml >/dev/null
}

# ---------- los dos servidores ----------

cf PUT /registros "$(jq -cn --arg t "$TOKEN_CF" --arg z "$ZONA" --arg a "$IP_ANTES" --arg f "$IP_FUERA" '{token: $t, zonas: [
  {nombre: $z, registros: ([("mail", "webmail", "mailway") | {type: "A", name: (. + "." + $z), content: $a}]
    + [{type: "A", name: ("web." + $z), content: $a}, {type: "A", name: ("panel-antes." + $z), content: $a}, {type: "MX", name: $z, content: ("mail." + $z)}])},
  {nombre: "fuera.test", registros: [{type: "MX", name: "fuera.test", content: "mx.fuera.test"}, {type: "A", name: "mx.fuera.test", content: $f}]}]}')" >/dev/null

mkdir -p "$TMP/fuera"
cat > "$TMP/fuera.js" <<'JS'
// Un servidor de correo mínimo: guarda cada mensaje en un fichero con la dirección de quien lo entrega.
const fs = require('node:fs');
require('node:net').createServer((s) => {
  let resto = '';
  let mensaje = null;
  const di = (x) => s.write(`${x}\r\n`);
  di('220 mx.fuera.test ESMTP');
  s.on('error', () => {});
  s.on('data', (d) => {
    resto += d.toString('latin1');
    for (let i; (i = resto.indexOf('\r\n')) >= 0; ) {
      const linea = resto.slice(0, i);
      resto = resto.slice(i + 2);
      if (mensaje !== null) {
        if (linea !== '.') { mensaje += `${linea}\n`; continue; }
        fs.writeFileSync(`/fuera/${Date.now()}-${s.remoteAddress.replace('::ffff:', '')}`, mensaje, 'latin1');
        mensaje = null;
        di('250 ok');
      } else if (/^DATA/i.test(linea)) { mensaje = ''; di('354 adelante'); }
      else if (/^QUIT/i.test(linea)) { di('221 adios'); s.end(); }
      else di('250 ok');
    }
  });
}).listen(25);
JS
docker create --name "$ENSAYO-fuera" --network "$RED" --ip "$IP_FUERA" -v "$TMP/fuera:/fuera" -v "$TMP/fuera.js:/fuera.js:ro" "$IMG_NODE" node /fuera.js >/dev/null

# El panel de Mailway lo despliega Skyway desde su repositorio: aquí, con su imagen ya construida.
copiar_repo "$REPO_MAILWAY" "$TMP/mailway"
printf 'FROM %s\n' "$IMG_PANEL" > "$TMP/mailway/Dockerfile"
publicar_repo "$TMP/mailway" mailway.git

seccion "Dos servidores con su Skyway"
servidor "$A" "$IP_ANTES" "panel-antes.$ZONA" > "$TMP/antes.log" 2>&1 & P1=$!
servidor "$D" "$IP_DESPUES" "panel-despues.$ZONA" > "$TMP/despues.log" 2>&1 & P2=$!
wait "$P1" || { cat "$TMP/antes.log" >&2; abortar "El primer servidor no arranca."; }
wait "$P2" || { cat "$TMP/despues.log" >&2; abortar "El segundo servidor no arranca."; }
correo_de_prueba "$A"; correo_de_prueba "$D"
for s in "$A" "$D"; do api "$s" PUT /settings "{\"letsencryptEmail\":\"avisos@$ZONA\"}" >/dev/null; done
configurar_copias "$A" copias
api "$A" PUT /cloudflare/config "{\"token\":\"$TOKEN_CF\"}" | jq -e '.error == null' >/dev/null || abortar "El primer Skyway no llega al doble de Cloudflare."
certificar "$A" "${NOMBRES[@]}" "web.$ZONA" "panel-antes.$ZONA"
PRJ="$(api "$A" POST /projects '{"name":"PRUEBA Web"}' | jq -r '.project.id')"
R="$(api "$A" POST "/projects/$PRJ/services" '{"type":"database","template":"postgres","version":"16.10-alpine3.22","name":"Base"}')"
SVC_BASE="$(jq -r '.service.id' <<< "$R")"
esperar_despliegue "$A" "$(jq -r '.deployment.id' <<< "$R")" 180 || abortar "La base no se ha desplegado: $R"
api "$A" POST "/projects/$PRJ/services" "$(jq -cn --arg h "web.$ZONA" --arg i "$IMG_WEB" '{type: "image", name: "Web", image: $i, port: 80, domains: [$h]}')" >/dev/null
sql() { en "$1" docker exec -i "$(servicio "$1" "$SVC_BASE")" psql -U skyway -d skyway -tAq -c "$2"; }
sql "$A" 'create table pedidos (id serial primary key, nota text); insert into pedidos (nota) select $$PRUEBA ñ $$ || g from generate_series(1, 1000) g' >/dev/null
bien "Dos servidores en marcha"

seccion "Mailway en el primero"
en "$A" git clone -q "git://$IP_GIT/mailway.git" /root/Mailway
if ! en "$A" env MAILWAY_DOMINIO="$ZONA" MAILWAY_PANEL_HOST="mailway.$ZONA" LETSENCRYPT_EMAIL="admin@$ZONA" MAILWAY_IP="$IP_ANTES" \
  bash /root/Mailway/deploy/instalar.sh --sin-cloudflare > "$TMP/mailway.log" 2>&1 < /dev/null; then tail -n 40 "$TMP/mailway.log" >&2; abortar "Mailway no se ha instalado."; fi
CLAVE_MAILWAY="$(sed -n 's/^ *Contraseña: *//p' "$TMP/mailway.log")"
if [[ -z "$CLAVE_MAILWAY" ]] || ! esperar 60 mailway_en_marcha || ! entrar_en_mailway >/dev/null; then tail -n 60 "$TMP/mailway.log" >&2; abortar "No se entra en el panel de Mailway."; fi
CLIENTE="$(mailway_api POST /clients "{\"name\":\"PRUEBA\",\"planId\":\"$(mailway_api GET /plans | jq -r '.plans[0].id')\"}" | jq -r '.client.id')"
DOM="$(mailway_api POST /domains "{\"domain\":\"$ZONA\",\"clientId\":\"$CLIENTE\"}" | jq -r '.domain.id')"
# La propiedad se comprueba en el DNS público, y este dominio no existe: se da por comprobada.
en "$A" docker exec skyway-mailway-panel node -e 'const B = require("better-sqlite3"); new B("/data/mailway.db").prepare("update domains set owner_verified_at = ? where id = ?").run(Date.now(), process.argv[1])' "$DOM"
R="$(mailway_api POST /mailboxes "$(jq -cn --arg d "$DOM" --arg l "${BUZON%@*}" --arg p "$CLAVE_BUZON" '{domainId: $d, localPart: $l, displayName: "Ana Ñandú PRUEBA", password: $p}')")"
igual "Buzón creado" "$BUZON" "$(jq -r '.mailbox.email // .error' <<< "$R")"
{ cabecera "PRUEBA ñ € 😀 $(printf 'x%.0s' $(seq 1 700))" m2; printf 'Content-Type: text/plain; charset=utf-8\r\nContent-Transfer-Encoding: 8bit\r\n\r\nPiñón, 1 €\r\n'; } > "$TMP/m2.eml"
{ cabecera 'PRUEBA 3' m3; printf 'Content-Type: application/octet-stream; name="adjunto.bin"\r\nContent-Transfer-Encoding: base64\r\n\r\n'
  head -c 15728640 /dev/urandom | base64 -w 76 | sed 's/$/\r/'; } > "$TMP/m3.eml"
for i in 1 2 3; do recibir_mensaje "$i"; done
MENSAJES=3

# correo_en <servidor> <IP>: todo el correo está ahí, igual, y en el otro no hay nada en marcha.
correo_en() {
  local otro="$A"; [[ "$1" != "$A" ]] || otro="$D"
  igual "  Direcciones del correo" "$2 $2 $2" "$(dns_de "${NOMBRES[0]}") $(dns_de "${NOMBRES[1]}") $(dns_de "${NOMBRES[2]}")"
  comprobar "  Con sus certificados" esperar 60 con_certificado "$2" "webmail.$ZONA"
  comprobar "  El buzón tiene sus $MENSAJES mensajes" esperar 60 hay_mensajes "$MENSAJES"
  igual "  Y son idénticos" "$(huella_mensajes "$MENSAJES")" "$(huella_buzon "$MENSAJES")"
  comprobar "  El panel de Mailway responde por su nombre" esperar 60 mailway_en_marcha
  comprobar "  Con la misma contraseña" entrar_en_mailway
  igual "  Nada del correo en marcha en el otro servidor" '' "$(correo_en_marcha "$otro")"
  comprobar "  El correo puede salir" no salida_cerrada "$1"
  comprobar "  El Skyway de los clientes sigue conectado con Mailway" esperar 90 conectado_con_mailway
}
conectado_con_mailway() { api "$CLIENTES" POST /mailway/test '{}' | jq -e '.ok'; }
tokens() { mailway_api GET /tokens | jq -r '[.tokens[] | select(.revokedAt == null) | .name] | sort | join(",")'; }
las_dos_bien() {
  if termina pasar 1200 && termina recibir; then bien "  Las dos órdenes terminan bien"; else tail -n 40 "$TMP/pasar.log" "$TMP/recibir.log" >&2; mal "  Las dos órdenes terminan bien"; fi
}
# corte <desde>: cuántos segundos no ha respondido el buzón.
# Por las horas y no por el número de visitas: cada vuelta de la sonda dura más de un segundo.
corte() { awk -v d="$1" '$1 < d { next } $2 == "no" && !ini { ini = $1 } $2 == "si" && ini { n += $1 - ini; ini = 0 } { u = $1 } END { print n + (ini ? u - ini : 0) }' "$TMP/sonda.txt"; }

echo '- Antes de empezar'
correo_en "$A" "$IP_ANTES"
igual "  Un token de Skyway" Skyway "$(tokens)"

# Desde ahora y hasta el final, cada segundo: si el buzón responde y si el correo
# está en marcha en los dos servidores con la salida abierta en el que no toca.
correo_arrancado() { [[ "$(en "$1" docker inspect -f '{{.State.Running}}' mailway-mail 2>/dev/null)" == true ]]; }
# puede_enviar_sin_direcciones <el que las tiene> <el otro>. En la vuelta atrás, el que
# las tiene se ha detenido antes a mano: entonces solo está mal si sigue en marcha.
puede_enviar_sin_direcciones() {
  correo_arrancado "$2" && ! salida_cerrada "$2" && { [[ ! -e "$TMP/vuelta-atras" ]] || correo_arrancado "$1"; }
}
sondear() {
  set +e
  local ip dentro fuera
  while :; do
    ip="$(dns_de "mail.$ZONA")"
    if timeout 2 bash -c "exec 3<>/dev/tcp/$ip/993" 2>/dev/null; then echo "$(date +%s) si"; else echo "$(date +%s) no"; fi >> "$TMP/sonda.txt"
    dentro="$A" fuera="$D"; [[ "$ip" == "$IP_ANTES" ]] || dentro="$D" fuera="$A"
    # Con el de las direcciones apagado (vuelta atrás del servidor entero) solo queda uno.
    if [[ "$(docker inspect -f '{{.State.Running}}' "$dentro")" == true ]] && puede_enviar_sin_direcciones "$dentro" "$fuera"; then
      # Entre las dos preguntas ha podido parar, abrirse la salida o cambiar el DNS.
      sleep 1
      if [[ "$(dns_de "mail.$ZONA")" == "$ip" ]] && puede_enviar_sin_direcciones "$dentro" "$fuera"; then
        echo "$(date +%T) $fuera" >> "$TMP/dos-sitios"
      fi
    fi
    sleep 1
  done
}
sondear & PID_SONDA=$!

# ninguno_dos_veces: cada mensaje enviado ha llegado una sola vez, y desde donde tocaba.
declare -A SALIDAS=()
ninguno_dos_veces() {
  local m
  sleep 20
  for m in "${!SALIDAS[@]}"; do igual "El mensaje $m ha salido una sola vez" "${SALIDAS[$m]}" "$(llegadas "$m")"; done
}

preparar_segundo() {
  [[ -z "${PREPARADO:-}" ]] || return 0
  PREPARADO=1
  seccion "Preparar el segundo servidor"
  if ! copia "$A" > "$TMP/copia.log" 2>&1; then tail -n 30 "$TMP/copia.log" >&2; abortar "La copia externa del primer servidor ha fallado."; fi
  datos_de_recuperacion "$A" copias | en "$D" tee /root/datos.txt >/dev/null
  comprobar "Conectar con las copias del primero" mudanza "$D" conectar --datos /root/datos.txt
  desde=$(date +%s)
  if mudanza "$D" preparar correo --ip "$IP_DESPUES" > "$TMP/preparar.log" 2>&1; then bien "Preparar el correo"; else tail -n 50 "$TMP/preparar.log" >&2; mal "Preparar el correo"; fi
  printf '  · Ha tardado %s s\n' "$(($(date +%s) - desde))"
  comprobar "Avisa de que falta el DNS inverso" grep -q 'El DNS inverso' "$TMP/preparar.log"
  comprobar "de que ese servidor no tiene copias" grep -q 'no tiene copias externas' "$TMP/preparar.log"
  comprobar "y de que nadie recibiría sus avisos" grep -q 'ningún canal de avisos' "$TMP/preparar.log"
  igual "Nada del correo en marcha en el segundo" '' "$(correo_en_marcha "$D")"
  igual "El primero no ha dejado de responder" 0 "$(corte "$desde")"
  recibir_mensaje 4; MENSAJES=4
}

parte_cortes() {
  preparar_segundo
  seccion "Traslados cortados"
  comprobar "Un mensaje para fuera se queda en la cola" enviar_fuera COLA
  echo '- Ctrl-C en el segundo, con el correo arrancando y el servidor de fuera ya disponible'
  trasladar "$A" "$D" "$IP_DESPUES"
  llega_a recibir 'Copia final recibida' 600 && docker start "$ENSAYO-fuera" >/dev/null
  esperar 180 en "$D" docker exec mailway-mail true || mal "  El motor no llega a arrancar en el segundo"
  comprobar "  Con la salida cerrada" salida_cerrada "$D"
  sleep 20
  cortar "$D" INT recibir
  comprobar "  El primero lo recupera" llega_a pasar 'Sigue en este, con sus datos' 600
  correo_en "$A" "$IP_ANTES"
  comprobar "  El mensaje de la cola llega" esperar 900 ha_llegado COLA
  igual "  Una sola vez y desde el primero" "$IP_ANTES" "$(llegadas COLA)"
  SALIDAS[COLA]="$IP_ANTES"

  echo '- Corte de corriente en el primero, durante la copia final'
  trasladar "$A" "$D" "$IP_DESPUES"
  llega_a pasar 'Copia final' 600 && sleep 2 && apagon "$A"
  igual "  Sigue detenido al volver la luz" '' "$(correo_en_marcha "$A")"
  comprobar "  Volver en el primero" mudanza "$A" volver correo
  cortar "$D" INT recibir
  correo_en "$A" "$IP_ANTES"
  ninguno_dos_veces
}

parte_correo() {
  preparar_segundo
  seccion "Traslado"
  docker stop -t 1 "$ENSAYO-fuera" >/dev/null 2>&1 || true
  comprobar "Un mensaje para fuera se queda en la cola" enviar_fuera VIAJA
  desde=$(date +%s)
  trasladar "$A" "$D" "$IP_DESPUES"
  las_dos_bien
  correo_en "$D" "$IP_DESPUES"
  printf '  · El correo ha dejado de responder %s s\n' "$(corte "$desde")"
  igual "  Un token para cada Skyway" 'Skyway,Skyway (correo)' "$(tokens)"
  igual "  Las demás direcciones no se tocan" "$IP_ANTES" "$(dns_de "web.$ZONA")"
  docker start "$ENSAYO-fuera" >/dev/null
  if copia "$A" > "$TMP/copia.log" 2>&1; then bien "  El primero sigue haciendo sus copias"; else tail -n 30 "$TMP/copia.log" >&2; mal "  El primero sigue haciendo sus copias"; fi
  comprobar "  sin el correo, y lo dice" grep -q "El correo está en $IP_DESPUES" "$TMP/copia.log"
  comprobar "  El mensaje de la cola sale desde el segundo" esperar 900 ha_llegado VIAJA
  igual "  Una sola vez" "$IP_DESPUES" "$(llegadas VIAJA)"
  SALIDAS[VIAJA]="$IP_DESPUES"

  seccion "De vuelta con lo recibido en el segundo"
  recibir_mensaje 5; MENSAJES=5
  configurar_copias "$D" copias-despues
  if ! copia "$D" > "$TMP/copia.log" 2>&1; then tail -n 30 "$TMP/copia.log" >&2; mal "Copia externa del segundo servidor"; fi
  datos_de_recuperacion "$D" copias-despues | en "$A" tee /root/datos.txt >/dev/null
  comprobar "El primero lee las copias del segundo" mudanza "$A" conectar --datos /root/datos.txt
  comprobar "Sin Cloudflare en el Skyway del correo, no empieza" no mudanza "$D" pasar correo --a "$IP_ANTES"
  api "$D" PUT /cloudflare/config "{\"token\":\"$TOKEN_CF\"}" | jq -e '.error == null' >/dev/null || mal "El segundo Skyway no llega al doble de Cloudflare"
  trasladar "$D" "$A" "$IP_ANTES"
  las_dos_bien
  correo_en "$A" "$IP_ANTES"

  seccion "Traslado repetido y vuelta atrás"
  trasladar "$A" "$D" "$IP_DESPUES"
  las_dos_bien
  correo_en "$D" "$IP_DESPUES"
  desde=$(date +%s)
  comprobar "Detener en el segundo" mudanza "$D" parar correo
  touch "$TMP/vuelta-atras"
  comprobar "Volver en el primero" mudanza "$A" volver correo
  correo_en "$A" "$IP_ANTES"
  printf '  · El correo ha dejado de responder %s s\n' "$(corte "$desde")"
  ninguno_dos_veces
}

parte_servidor() {
  seccion "El servidor entero, a uno vacío"
  docker rm -fv "$D" >/dev/null
  servidor_vacio "$D" "$IP_DESPUES"
  correo_de_prueba "$D"
  en "$D" tee /root/restaurar.sh < "$RAIZ/scripts/copias/restaurar.sh" >/dev/null
  datos_de_recuperacion "$A" copias | en "$D" tee /root/datos.txt >/dev/null
  restaurar_en_vacio() { en "$D" env NO_COLOR=1 COPIAS_SIN_SYSTEMD=1 bash /root/restaurar.sh --datos /root/datos.txt --ip "$IP_DESPUES" -y "$@"; }
  # El botón del panel, con la sesión de una persona. Con la autoridad de la prueba,
  # Skyway no puede comprobar por HTTPS quién atiende su nombre, y lo dice: se confirma.
  activar() { api "$1" POST /espera/activar '{"sinComprobar": true}' | jq -e '.ok'; }
  # Con qué política vuelve la entrada de visitas al encender el servidor.
  arranque_de_traefik() { en "$A" docker inspect -f '{{.HostConfig.RestartPolicy.Name}}' skyway-traefik; }
  local arranque; arranque="$(arranque_de_traefik)"
  # servidor_en <servidor> <IP>: las webs, las bases, el panel y el correo.
  servidor_en() {
    comprobar "  La web responde con su certificado" esperar 60 con_certificado "$2" "web.$ZONA"
    igual "  La dirección del panel" "$2" "$(dns_de "panel-antes.$ZONA")"
    comprobar "  El panel responde por su nombre" esperar 60 con_certificado "$2" "panel-antes.$ZONA"
    igual "  La base, con lo último que se escribió" "$PEDIDOS" "$(sql "$1" 'select count(*) from pedidos')"
    correo_en "$1" "$2"
    igual "  Skyway trabaja en este servidor" false "$(en "$1" docker exec skyway node server/dist/tools/espera.js estado | jq -r '.enEspera')"
  }
  if ! copia "$A" > "$TMP/copia.log" 2>&1; then tail -n 30 "$TMP/copia.log" >&2; mal "Copia externa completa"; fi
  desde=$(date +%s)
  if restaurar_en_vacio --preparar > "$TMP/preparar.log" 2>&1; then bien "Preparar el servidor vacío"; else tail -n 40 "$TMP/preparar.log" >&2; mal "Preparar el servidor vacío"; fi
  printf '  · Ha tardado %s s\n' "$(($(date +%s) - desde))"
  igual "Sin nada en marcha en él" '' "$(en "$D" docker ps --format '{{.Names}}')"
  MENSAJES=$((MENSAJES + 1)); recibir_mensaje "$MENSAJES"
  sql "$A" 'insert into pedidos (nota) values ($$el último$$)' >/dev/null; PEDIDOS=1001

  echo '- Ctrl-C durante la copia final'
  ( set +e; mudanza "$A" cerrar-servidor > "$TMP/cerrar.log" 2>&1; echo "código $?" >> "$TMP/cerrar.log" ) &
  llega_a cerrar 'Solo quedan en marcha las bases' && sleep 3 && cortar "$A" INT cerrar-servidor
  comprobar "  Vuelve a abrirse" termina cerrar 600 130
  comprobar "  Una persona lo activa" esperar 60 activar "$A"
  servidor_en "$A" "$IP_ANTES"
  igual "  La entrada de visitas arranca con el servidor igual que antes" "$arranque" "$(arranque_de_traefik)"

  echo '- El cambio'
  desde=$(date +%s)
  if mudanza "$A" cerrar-servidor > "$TMP/cerrar.log" 2>&1; then bien "  Cerrar el primero"; else tail -n 40 "$TMP/cerrar.log" >&2; mal "  Cerrar el primero"; fi
  igual "  Sin nada en marcha en él" '' "$(en "$A" docker ps --format '{{.Names}}')"
  if restaurar_en_vacio > "$TMP/restaurar.log" 2>&1; then bien "  Restaurar en el segundo"; else tail -n 60 "$TMP/restaurar.log" >&2; mal "  Restaurar en el segundo"; fi
  comprobar "  y revisar los servicios conectados" grep -q 'Cloudflare' <(sed -n '/Servicios conectados/,$p' "$TMP/restaurar.log")
  docker stop "$A" >/dev/null
  CLIENTES="$D"; en_galletas="$(docker cp "$A:/root/galletas" - | tar -xOf -)"; en "$D" tee /root/galletas <<< "$en_galletas" >/dev/null
  igual "  Skyway arranca en espera" true "$(en "$D" docker exec skyway node server/dist/tools/espera.js estado | jq -r '.enEspera')"
  comprobar "  Una persona lo activa" esperar 60 activar "$D"
  servidor_en "$D" "$IP_DESPUES"
  printf '  · El correo ha dejado de responder %s s\n' "$(corte "$desde")"

  echo '- Vuelta atrás'
  docker stop "$D" >/dev/null; docker start "$A" >/dev/null
  esperar 60 en "$A" docker info
  igual "  El primero no arranca nada al encenderse" '' "$(en "$A" docker ps --format '{{.Names}}')"
  CLIENTES="$A"
  if mudanza "$A" reabrir-servidor --desde "$IP_DESPUES" --ip "$IP_ANTES" > "$TMP/reabrir.log" 2>&1; then bien "  Abrir otra vez el primero"; else tail -n 40 "$TMP/reabrir.log" >&2; mal "  Abrir otra vez el primero"; fi
  comprobar "  Una persona lo activa" esperar 60 activar "$A"
  servidor_en "$A" "$IP_ANTES"
  igual "  La entrada de visitas arranca con el servidor igual que antes" "$arranque" "$(arranque_de_traefik)"
}

for parte in $PARTES; do "parte_$parte"; done

# Si la sonda se hubiera parado, lo anterior no diría nada.
comprobar "El correo se ha vigilado durante todo el ensayo" kill -0 "$PID_SONDA"
comprobar "En ningún momento ha podido enviar desde los dos servidores" test ! -e "$TMP/dos-sitios"

printf '\n%d comprobaciones, %d fallos\n' "$((PASOS + FALLOS))" "$FALLOS"
(( FALLOS == 0 ))
