#!/usr/bin/env bash
#
# Traslado de un proyecto entre dos servidores, con los programas de verdad
# (docs/MUDANZA.md). Los servidores los monta prueba-dos-servidores.sh.
#
# El primero tiene un proyecto con una base PostgreSQL y una web que la lee, una
# web subida a Skyway y otro proyecto que no se toca. La prueba lo traslada, mide
# cuánto tiempo deja de responder, vuelve atrás, lo trae de vuelta con lo escrito
# allí y corta el traslado en cada paso: en ninguno puede quedar en marcha en los
# dos sitios ni perder un dato.
#
#   sudo bash scripts/copias/prueba-mudanza.sh [cortes|fallos|traslado]
#
# Con una parte hace solo esa. Varias a la vez en una máquina, con ENSAYO y SUBRED
# distintos.
# Nada sale de la máquina, salvo las imágenes que haya que descargar.
# COPIAS_PRUEBA_CONSERVAR=1 deja los dos servidores en marcha al terminar.
set -euo pipefail

PARTES="${1:-cortes fallos traslado}"
[[ "$PARTES" =~ ^(cortes|fallos|traslado|cortes\ fallos\ traslado)$ ]] || { echo 'La parte es «cortes», «fallos» o «traslado».' >&2; exit 2; }
# shellcheck source=scripts/copias/prueba-dos-servidores.sh
source "$(dirname "$0")/prueba-dos-servidores.sh"
FILAS=5000

sql() { local c; c="$(servicio "$1" "$SVC_BASE")"; en "$1" docker exec -i "$c" psql -U skyway -d skyway -tAq -c "$2"; }
huella_ficheros() {
  en "$1" docker run --rm -v "$VOL_WEB:/v:ro" "$IMG_HTTP" sh -c 'cd /v && find . -type f -print0 | sort -z | xargs -0 sha256sum; find . -exec stat -c "%n %a %u:%g %F" {} + | sort' | sha256sum
}
# Las bases del proyecto en marcha en los dos servidores a la vez: nunca puede pasar.
en_dos_sitios() { en_marcha "$A" "$SVC_BASE" && en_marcha "$D" "$SVC_BASE"; }

cf PUT /registros "$(jq -cn --arg t "$TOKEN_CF" --arg z "$ZONA" --arg a "$IP_ANTES" '{token: $t, zonas: [{nombre: $z, registros: [
  {type: "A", name: ("web." + $z), content: $a}, {type: "A", name: ("fija." + $z), content: $a}, {type: "A", name: ("otro." + $z), content: $a},
  {type: "A", name: ("ajeno." + $z), content: "192.0.2.9"}, {type: "MX", name: $z, content: ("mail." + $z)}]}]}')" >/dev/null
mkdir -p "$TMP/web"
# La web de prueba: enseña lo que lee de su base, de su volumen y de una variable, y apunta cada visita a /apuntar.
cat > "$TMP/web/web.js" <<'JS'
const http = require('node:http');
const fs = require('node:fs');
const { execFile } = require('node:child_process');
const sql = (q, fin) => execFile('psql', [process.env.DATABASE_URL, '-tAc', q], fin);
http.createServer((req, res) => {
  if (req.url === '/salud') return res.end('ok');
  if (req.url === '/apuntar') {
    return sql("insert into clientes (nombre, alta) values ('visita', now()) returning id", (err, salida) => {
      res.statusCode = err ? 500 : 200;
      res.end(err ? 'error' : salida.split('\n')[0]);
    });
  }
  if (req.url !== '/') {
    res.statusCode = 404;
    return res.end('no existe');
  }
  sql('select count(*) from clientes', (err, salida) => {
    const nota = fs.existsSync('/datos/nota.txt') ? fs.readFileSync('/datos/nota.txt', 'utf8').trim() : 'sin nota';
    res.statusCode = err ? 500 : 200;
    res.end(`PRUEBA clientes=${err ? 'error' : salida.trim()} nota=${nota} secreto=${process.env.SECRETO}`);
  });
}).listen(process.env.PORT || 3000);
JS
cat > "$TMP/web/Dockerfile" <<DOCKERFILE
FROM $IMG_NODE AS node
FROM $IMG_PG
COPY --from=node /usr/local/bin/node /usr/local/bin/node
COPY web.js /web.js
ENTRYPOINT []
CMD ["node", "/web.js"]
DOCKERFILE
publicar_repo "$TMP/web" web.git

seccion "Dos servidores con su Skyway"
servidor "$A" "$IP_ANTES" "panel-antes.$ZONA" > "$TMP/antes.log" 2>&1 & P1=$!
servidor "$D" "$IP_DESPUES" "panel-despues.$ZONA" > "$TMP/despues.log" 2>&1 & P2=$!
wait "$P1" || { cat "$TMP/antes.log" >&2; abortar "El primer servidor no arranca."; }
wait "$P2" || { cat "$TMP/despues.log" >&2; abortar "El segundo servidor no arranca."; }
configurar_copias "$A" copias
api "$A" PUT /cloudflare/config "{\"token\":\"$TOKEN_CF\"}" | jq -e '.error == null' >/dev/null || abortar "El primer Skyway no llega al doble de Cloudflare."
api "$A" PUT /settings "{\"letsencryptEmail\":\"avisos@$ZONA\"}" >/dev/null

PRJ="$(api "$A" POST /projects '{"name":"PRUEBA Peluquería Ñandú & Hijos"}' | jq -r '.project.id')"
SLUG="$(api "$A" GET "/projects/$PRJ" | jq -r '.project.slug')"
# shellcheck disable=SC2034 # la pieza que mueve «trasladar»
QUE="$SLUG"
R="$(api "$A" POST "/projects/$PRJ/services" '{"type":"database","template":"postgres","version":"16.10-alpine3.22","name":"Base de datos"}')"
SVC_BASE="$(jq -r '.service.id' <<< "$R")"
esperar_despliegue "$A" "$(jq -r '.deployment.id' <<< "$R")" 180 || abortar "La base no se ha desplegado: $R"
# shellcheck disable=SC2016 # la referencia la resuelve Skyway al desplegar
R="$(api "$A" POST "/projects/$PRJ/services" "$(jq -cn --arg h "web.$ZONA" --arg c '${{Base de datos.DATABASE_URL}}' --arg r "git://$IP_GIT/web.git" \
  '{type: "git", name: "Web", repoUrl: $r, branch: "main", port: 3000, domains: [$h], autoDeploy: false, env: {DATABASE_URL: $c, SECRETO: "ñ €\"$x", RAILWAY_HEALTHCHECK_TIMEOUT_SEC: "45"}}')")"
SVC_WEB="$(jq -r '.service.id' <<< "$R")"
api "$A" PATCH "/services/$SVC_WEB" '{"config":{"volumes":[{"containerPath":"/datos"}],"healthcheckPath":"/salud"}}' >/dev/null
esperar_despliegue "$A" "$(api "$A" POST "/services/$SVC_WEB/deploy" '{}' | jq -r '.deployment.id')" 300 || abortar "La web no se ha desplegado."
VOL_WEB="$(en "$A" docker inspect -f '{{range .Mounts}}{{if eq .Destination "/datos"}}{{.Name}}{{end}}{{end}}' "$(servicio "$A" "$SVC_WEB")")"
SVC_FIJA="$(api "$A" POST "/projects/$PRJ/services" "{\"type\":\"static\",\"name\":\"Folleto\",\"domains\":[\"fija.$ZONA\"],\"deploy\":false}" | jq -r '.service.id')"
en "$A" curl -sS -b /root/galletas -X PUT -H 'Content-Type: application/octet-stream' --data-binary 'Folleto ñ' "http://127.0.0.1:4000/api/services/$SVC_FIJA/site/files?path=index.html" >/dev/null
esperar_despliegue "$A" "$(api "$A" POST "/services/$SVC_FIJA/site/publish" '{}' | jq -r '.deployment.id')" 180 || abortar "La web subida no se ha publicado."
OTRO="$(api "$A" POST /projects '{"name":"PRUEBA Otro"}' | jq -r '.project.id')"
R="$(api "$A" POST "/projects/$OTRO/services" "$(jq -cn --arg h "otro.$ZONA" --arg i "$IMG_WEB" \
  '{type: "image", name: "Otro", image: $i, port: 80, domains: [$h]}')")"
SVC_OTRO="$(jq -r '.service.id' <<< "$R")"
sql "$A" "create table clientes (id serial primary key, nombre text, alta timestamptz);
  insert into clientes (nombre, alta) select 'PRUEBA ' || g || ' ñ € 😀 '' \" \\ ' || repeat('x', g % 90), now() from generate_series(1, $FILAS) g" >/dev/null
en "$A" docker run --rm -v "$VOL_WEB:/v" "$IMG_HTTP" sh -c 'cd /v && echo original > nota.txt && mkdir -p "carpeta con espacios/ñandú" \
  && printf raro > "carpeta con espacios/ñandú/$(printf "salto\nde línea")" && : > vacio && ln -s nota.txt enlace \
  && head -c 33554432 /dev/urandom > grande.bin && chown 1234:4321 grande.bin && chmod 600 grande.bin'
web_bien() { [[ "$(visita "web.$ZONA")" == "PRUEBA clientes="*" nota=original secreto=ñ €\"\$x" ]]; }
esperar 60 web_bien || abortar "La web no responde por su nombre: $(visita "web.$ZONA" || true)"
bien "El proyecto responde en el primer servidor"

certificar "$A" "web.$ZONA" "fija.$ZONA" "otro.$ZONA"
comprobar "Con su certificado" esperar 30 con_certificado "$IP_ANTES" "web.$ZONA"

for s in "$A copias" "$D copias-despues"; do
  # shellcheck disable=SC2086 # servidor y bucket
  configurar_copias $s
done
if ! copia "$A" > "$TMP/copia.log" 2>&1; then tail -n 30 "$TMP/copia.log" >&2; abortar "La copia ha fallado."; fi
bien "Copia externa del primer servidor"
CONTENEDOR_OTRO="$(servicio "$A" "$SVC_OTRO")"

# ---------- ensayo ----------

# Una visita que escribe en la base, varias veces por segundo, por la dirección
# que dice el DNS: hora, dirección, código y fila escrita.
sondear() {
  # Que la web no conteste es parte de lo que se mide.
  set +e
  local ip r
  while :; do
    ip="$(dns_de "web.$ZONA")"
    r="$(visita_en "$ip" "web.$ZONA" /apuntar -w ' %{http_code}' | tr -d '\n')"
    printf '%s %s %s %s\n' "$(date +%s.%N | cut -c1-14)" "$ip" "${r##* }" "${r%% *}"
    # Cada visita, también, comprueba que la base no está en marcha en los dos sitios.
    if en_dos_sitios; then echo dos > "$TMP/dos-sitios"; fi
    sleep 0.3
  done
}
corte() {
  awk -v d="$1" '$1 > d && $3 == 200 { if (u && $1 - u > m) m = $1 - u; u = $1 } END { printf "%.0f", m }' "$TMP/sonda.log"
}
# Filas que la web dio por escritas y no están en la base de un servidor. Con
# una dirección, solo las que escribió ese servidor.
perdidas() {
  comm -23 <(awk -v d="$2" -v ip="${3:-}" '$1 > d && $3 == 200 && (ip == "" || $2 == ip) { print $4 }' "$TMP/sonda.log" | sort -u) \
    <(sql "$1" "select id from clientes where nombre = 'visita'" | sort -u) | wc -l
}
sigue_aqui() {
  comprobar "  El proyecto sigue en el primer servidor" esperar 60 web_bien
  igual "  Con sus direcciones" "$IP_ANTES $IP_ANTES" "$(dns_de "web.$ZONA") $(dns_de "fija.$ZONA")"
  igual "  Y nada suyo en marcha en el segundo" '' "$(servicio "$D" "$SVC_BASE")$(servicio "$D" "$SVC_WEB")$(servicio "$D" "$SVC_FIJA")"
}

seccion "Preparar el segundo servidor"
datos_de_recuperacion "$A" copias | en "$D" tee /root/datos.txt >/dev/null
comprobar "Lee las copias del primero" mudanza "$D" conectar --datos /root/datos.txt
if mudanza "$D" preparar "$SLUG" > "$TMP/preparar.log" 2>&1; then bien "Trae la última copia"; else tail -n 30 "$TMP/preparar.log" >&2; mal "Trae la última copia"; fi
sigue_aqui
sondear > "$TMP/sonda.log" & PID_SONDA=$!

parte_cortes() {
  seccion "Traslados cortados"
  desde=$(date +%s)
  echo '- Ctrl-C en el primero, durante la copia final'
  trasladar "$A" "$D" "$IP_DESPUES"
  llega_a pasar 'Copia final' && sleep 2 && cortar "$A" INT pasar
  comprobar "  Termina y avisa" termina pasar 120 130
  comprobar "  El segundo se entera" llega_a recibir 'ha cancelado el traslado' 60
  sigue_aqui

  echo '- Ctrl-C en el segundo, mientras arranca'
  trasladar "$A" "$D" "$IP_DESPUES"
  llega_a recibir 'Copia final recibida' && sleep 6 && cortar "$D" INT recibir
  comprobar "  El primero lo recupera" llega_a pasar 'Sigue en este, con sus datos' 240
  sigue_aqui

  echo '- Corte de corriente en el segundo, mientras arranca'
  trasladar "$A" "$D" "$IP_DESPUES"
  llega_a recibir 'Copia final recibida' && sleep 6 && apagon "$D"
  igual "  El primero no arranca sin saber cómo está el otro" '' "$(servicio "$A" "$SVC_BASE")"
  cortar "$A" INT pasar
  comprobar "  Y dice cómo volver" llega_a pasar 'Para volver a este servidor' 60
  comprobar "  Detener en el segundo" mudanza "$D" parar "$SLUG"
  comprobar "  Volver en el primero" mudanza "$A" volver "$SLUG"
  sigue_aqui

  echo '- Corte de corriente en el primero, durante la copia final'
  trasladar "$A" "$D" "$IP_DESPUES"
  llega_a pasar 'Copia final' && sleep 2 && apagon "$A"
  igual "  Sigue detenido al volver la luz" '' "$(servicio "$A" "$SVC_BASE")"
  comprobar "  Volver en el primero" mudanza "$A" volver "$SLUG"
  cortar "$D" INT recibir
  sigue_aqui

  echo '- El almacén de las copias deja de responder durante la copia final'
  trasladar "$A" "$D" "$IP_DESPUES"
  llega_a pasar 'Copia final' && docker stop -t 1 "$S3" >/dev/null
  comprobar "  El primero lo recupera sin él" termina pasar 1000 1
  sigue_aqui
  docker start "$S3" >/dev/null
  cortar "$D" INT recibir

  igual "Ninguna fila perdida en los intentos cortados" 0 "$(perdidas "$A" "$desde")"

  echo '- El primero pierde el terminal con la copia ya entregada'
  trasladar "$A" "$D" "$IP_DESPUES"
  llega_a pasar 'trae la copia final y arranca' && sleep 2 && cortar "$A" HUP pasar
  comprobar "  Termina igual" termina recibir
  igual "  Con las direcciones cambiadas" "$IP_DESPUES $IP_DESPUES" "$(dns_de "web.$ZONA") $(dns_de "fija.$ZONA")"
  comprobar "  Detener en el segundo" mudanza "$D" parar "$SLUG"
  comprobar "  Volver en el primero" mudanza "$A" volver "$SLUG"
  sigue_aqui
  # Este sí ha terminado: lo escrito en el segundo no vuelve, y «volver» lo avisa.
  igual "  Con todo lo que se escribió en el primero" 0 "$(perdidas "$A" "$desde" "$IP_ANTES")"
}

parte_fallos() {
  seccion "Traslados que no salen bien"
  desde=$(date +%s)
  echo '- El segundo servidor no consigue arrancar la web'
  api "$A" PATCH "/services/$SVC_WEB" '{"config":{"healthcheckPath":"/no-existe"}}' >/dev/null
  trasladar "$A" "$D" "$IP_DESPUES"
  comprobar "  El primero lo recupera" llega_a pasar 'Sigue en este, con sus datos' 600
  api "$A" PATCH "/services/$SVC_WEB" '{"config":{"healthcheckPath":"/salud"}}' >/dev/null
  sigue_aqui

  echo '- La web no responde igual en el segundo'
  api "$A" PATCH "/services/$SVC_WEB" "{\"config\":{\"domains\":[\"web.$ZONA\",\"sin-publicar.$ZONA\"]}}" >/dev/null
  trasladar "$A" "$D" "$IP_DESPUES"
  comprobar "  El primero lo recupera" llega_a pasar 'no responde igual en el servidor nuevo' 600
  api "$A" PATCH "/services/$SVC_WEB" "{\"config\":{\"domains\":[\"web.$ZONA\"]}}" >/dev/null
  sigue_aqui
  igual "Ninguna fila perdida en todos los intentos" 0 "$(perdidas "$A" "$desde")"
}

compilando() { api "$A" GET "/deployments/$LENTA" | jq -e '.deployment | .status == "building" and (.logs | contains("sleep 900"))' >/dev/null; }

# La última: termina retirando el acceso a las copias del otro servidor.
parte_traslado() {
  seccion "Traslado, con una publicación a medio compilar"
  echo 'RUN sleep 900' >> "$TMP/web/Dockerfile"
  git -C "$TMP/web" -c user.email=prueba@prueba.test -c user.name=PRUEBA commit -qam 'PRUEBA: compilación larga'
  git -C "$TMP/web" push -q "$TMP/repos/web.git" main
  LENTA="$(api "$A" POST "/services/$SVC_WEB/deploy" '{}' | jq -r '.deployment.id')"
  comprobar "El primero está compilando" esperar 90 compilando
  comprobar "y así no se puede cerrar el servidor entero" no mudanza "$A" cerrar-servidor
  desde=$(date +%s)
  trasladar "$A" "$D" "$IP_DESPUES"
  if termina pasar && termina recibir; then bien "Las dos órdenes terminan bien"; else tail -n 30 "$TMP/pasar.log" "$TMP/recibir.log" >&2; mal "Las dos órdenes terminan bien"; fi
  sleep 3
  igual "Direcciones del proyecto en el segundo servidor" "$IP_DESPUES $IP_DESPUES" "$(dns_de "web.$ZONA") $(dns_de "fija.$ZONA")"
  igual "Las demás no se tocan" "$IP_ANTES 192.0.2.9" "$(dns_de "otro.$ZONA") $(dns_de "ajeno.$ZONA")"
  comprobar "La web lee su base, su volumen y sus variables" web_bien
  igual "La web subida a Skyway" 'Folleto ñ' "$(visita "fija.$ZONA")"
  comprobar "Con su certificado, sin pedir otro" con_certificado "$IP_DESPUES" "web.$ZONA"
  igual "Ninguna fila perdida de las que la web dio por escritas" 0 "$(perdidas "$D" "$desde")"
  igual "Ficheros idénticos (nombres, dueños y permisos)" "$(huella_ficheros "$A")" "$(huella_ficheros "$D")"
  igual "Nada del proyecto en marcha en el primero" '' "$(servicio "$A" "$SVC_BASE")$(servicio "$A" "$SVC_WEB")$(servicio "$A" "$SVC_FIJA")"
  igual "La publicación a medias se ha cancelado" canceled "$(api "$A" GET "/deployments/$LENTA" | jq -r '.deployment.status')"
  comprobar "y lo dice" grep -q 'Se cancela el despliegue en curso de «Web»' "$TMP/pasar.log"
  igual "Y allí no se puede arrancar" canceled "$(api "$A" POST "/services/$SVC_WEB/deploy" '{}' | jq -r '.deployment.status')"
  comprobar "El otro proyecto sigue funcionando" con_certificado "$IP_ANTES" "otro.$ZONA"
  printf '  · La web ha dejado de responder %s s\n' "$(corte "$desde")"

  seccion "Vuelta atrás"
  desde=$(date +%s)
  comprobar "Detener en el segundo" mudanza "$D" parar "$SLUG"
  comprobar "Volver en el primero" mudanza "$A" volver "$SLUG"
  sigue_aqui
  printf '  · La web ha dejado de responder %s s\n' "$(corte "$desde")"

  seccion "Traslado con una dirección rechazada"
  echo '- Cloudflare rechaza una dirección'
  cf POST /rechazar "{\"name\":\"fija.$ZONA\"}" >/dev/null
  trasladar "$A" "$D" "$IP_DESPUES"
  comprobar "  Lo dice y no lo da por terminado" termina pasar 400 1
  cf POST /rechazar '{"name":"ninguno"}' >/dev/null
  comprobar "  Repetir solo las direcciones" mudanza "$A" dns "$SLUG"
  comprobar "  El segundo lo da por terminado" termina recibir 60
  igual "  Las dos apuntan al segundo" "$IP_DESPUES $IP_DESPUES" "$(dns_de "web.$ZONA") $(dns_de "fija.$ZONA")"
  comprobar "  La web funciona allí" esperar 30 web_bien

  seccion "De vuelta con lo escrito en el segundo servidor"
  if ! copia "$D" > "$TMP/copia.log" 2>&1; then tail -n 30 "$TMP/copia.log" >&2; mal "Copia externa del segundo servidor"; fi
  datos_de_recuperacion "$D" copias-despues | en "$A" tee /root/datos.txt >/dev/null
  datos_de_recuperacion "$D" copias-despues | en "$D" tee /root/datos-suyos.txt >/dev/null
  comprobar "El primero lee las copias del segundo" mudanza "$A" conectar --datos /root/datos.txt
  comprobar "El segundo no acepta las suyas como si fueran de otro" no mudanza "$D" conectar --datos /root/datos-suyos.txt
  filas="$(sql "$D" 'select count(*) from clientes')"
  trasladar "$D" "$A" "$IP_ANTES"
  if termina pasar && termina recibir; then bien "Las dos órdenes terminan bien"; else tail -n 30 "$TMP/pasar.log" "$TMP/recibir.log" >&2; mal "Las dos órdenes terminan bien"; fi
  sigue_aqui
  comprobar "Con lo escrito en el segundo" test "$(sql "$A" 'select count(*) from clientes')" -ge "$filas"
  for s in "$A" "$D"; do mudanza "$s" desconectar >/dev/null 2>&1 || mal "Retirar el acceso en $s"; done
  igual "No queda ningún acceso a las copias del otro" '' "$(en "$A" ls -d /etc/skyway-copias-origen 2>/dev/null)$(en "$D" ls -d /etc/skyway-copias-origen 2>/dev/null)"
}

for parte in $PARTES; do "parte_$parte"; done

igual "El otro proyecto no se ha reiniciado en todo el ensayo" "$CONTENEDOR_OTRO" "$(servicio "$A" "$SVC_OTRO")"
# Si la sonda se hubiera parado, lo anterior no diría nada.
comprobar "La web se ha visitado durante todo el ensayo" kill -0 "$PID_SONDA"
comprobar "En ningún momento ha funcionado en los dos a la vez" test ! -e "$TMP/dos-sitios"

printf '\n%d comprobaciones, %d fallos\n' "$((PASOS + FALLOS))" "$FALLOS"
(( FALLOS == 0 ))
