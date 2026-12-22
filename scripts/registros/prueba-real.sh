#!/usr/bin/env bash
# Prueba el recorte de los registros (server/src/tools/recortar-registros.ts)
# con Docker de verdad: después de borrar lo vencido, `docker logs --tail`, el
# registro completo y un `-f` ya abierto tienen que seguir funcionando, también
# con ficheros rotados. Si el fichero encoge, Docker se queda bloqueado y solo
# se nota así. Necesita Docker y las dependencias instaladas (npm ci).
#
#   bash scripts/registros/prueba-real.sh
set -euo pipefail
cd "$(dirname "$0")/../.."
IMAGEN="${IMAGEN:-node:22.24.0-alpine}"
T="$(mktemp -d)"
CREADOS=()
limpiar() {
  for c in "${CREADOS[@]}"; do docker rm -f "$c" >/dev/null 2>&1 || true; done
  rm -rf "$T"
}
trap limpiar EXIT
fallo() { echo "FALLO: $*" >&2; exit 1; }

npx tsc -p server --outDir "$T/dist" >/dev/null
RAIZ="$(docker info --format '{{.DockerRootDir}}')"

# $1: nombre del caso; $2: líneas viejas; el resto, opciones del registro.
caso() {
  local nombre="$1" viejas="$2" id corte sigue r
  shift 2
  # Escribe las viejas, espera y sigue escribiendo una nueva cada 0,2 s.
  id="$(docker run -d --log-driver json-file "$@" "$IMAGEN" node -e "
    let s='';for(let i=0;i<$viejas;i++)s+='vieja 203.0.113.7 '+i+' '+'x'.repeat(300)+'\n';
    process.stdout.write(s,()=>setTimeout(()=>{let n=0;setInterval(()=>console.log('nueva '+n++),200)},4000))")"
  CREADOS+=("$id")
  sleep 3
  docker logs --tail 1 "$id" | grep -q "^vieja" || fallo "$nombre: el contenedor no ha escrito las líneas viejas a tiempo"
  corte="$(($(date +%s) * 1000))"
  docker logs -f --tail 1 "$id" >"$T/sigue" 2>&1 &
  sigue=$!
  sleep 3
  local antes
  antes="$(grep -c "^nueva" "$T/sigue" || true)"
  r="$(docker run --rm --network none --cap-drop ALL --read-only -v "$RAIZ/containers:/registros" -v "$T/dist:/dist:ro" "$IMAGEN" \
    node /dist/tools/recortar-registros.js recortar /registros "$corte" "$id")"
  echo "$nombre: $r"
  [[ "$r" == *'"errores":0'* && "$r" == *'"ilegibles":0'* && "$r" != *'"bytes":0'* ]] || fallo "$nombre: el recorte no ha ido bien"
  sleep 2
  timeout 10 docker logs --tail 3 "$id" >"$T/tail" || fallo "$nombre: «docker logs --tail» se ha bloqueado"
  [[ "$(grep -c "^nueva" "$T/tail")" == 3 ]] || fallo "$nombre: «--tail 3» no da las tres últimas líneas"
  timeout 10 docker logs "$id" >"$T/todo" || fallo "$nombre: el registro completo se ha bloqueado"
  ! grep -q "vieja" "$T/todo" || fallo "$nombre: quedan líneas vencidas"
  [[ "$(head -1 "$T/todo")" == "nueva 0" ]] || fallo "$nombre: se ha perdido alguna línea vigente"
  (timeout 3 docker logs -f --tail 0 "$id" || true) >"$T/otro"
  grep -q "^nueva" "$T/otro" || fallo "$nombre: un «-f» abierto después no recibe líneas"
  (($(grep -c "^nueva" "$T/sigue") > antes + 10)) || fallo "$nombre: el «-f» que ya estaba abierto ha dejado de recibir líneas"
  kill "$sigue" 2>/dev/null || true
  # En disco tampoco, ni en los rotados.
  docker run --rm --network none -v "$RAIZ/containers/$id:/r:ro" "$IMAGEN" sh -c 'cat /r/*-json.log*' >"$T/disco"
  grep -q "nueva" "$T/disco" || fallo "$nombre: no se han podido leer los ficheros del disco"
  ! grep -q "203.0.113.7" "$T/disco" || fallo "$nombre: quedan IP en el disco"
}

caso "un solo fichero" 20000
caso "con rotación" 9000 --log-opt max-size=1m --log-opt max-file=3
echo "Todo bien."
