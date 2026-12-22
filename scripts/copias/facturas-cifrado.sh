#!/usr/bin/env bash
# facturas-cifrado.sh — cifra y descifra el paquete anual de facturas
# (docs/COPIAS.md §9.1). Lo usa copias.sh y funciona solo: con este fichero,
# bash y OpenSSL se recupera un paquete en cualquier equipo.
#
#   bash facturas-cifrado.sh descifrar facturas-2027.zip.enc facturas-2027.zip
#   bash facturas-cifrado.sh cifrar 2027 facturas-2027.zip facturas-2027.zip.enc
#
# La contraseña se pide por el terminal; con un argumento más, es la primera
# línea de ese fichero. «descifrar» imprime el año del paquete.
#
# Formato (cifrar y después autenticar):
#   cabecera  «SKYWAY-FACTURAS-1 AAAA» y salto de línea (23 bytes)
#   sal_mac   8 bytes al azar
#   cifrado   la salida de «openssl enc -salt»: AES-256-CBC, con su propia sal
#   mac       HMAC-SHA256 de todo lo anterior (32 bytes)
# Las dos claves salen de la contraseña con PBKDF2 (600.000 vueltas) y sales
# distintas, así que son independientes. «openssl enc» no admite GCM: de ahí el
# HMAC. Se comprueba antes de descifrar: si un solo byte ha cambiado, o la
# contraseña no es, no se escribe nada.
set -euo pipefail
umask 077

CIFRADO=(-aes-256-cbc -pbkdf2 -iter 600000 -md sha256)
CABECERA=23; SAL=8; MAC=32

fallo() { printf '✗ %s\n' "$*" >&2; exit 1; }

leer_contrasena() {
  CONTRASENA=''
  if [[ -n "${1:-}" ]]; then
    IFS= read -r CONTRASENA < "$1" || [[ -n "$CONTRASENA" ]] || fallo "No se puede leer la contraseña de $1."
  else
    printf 'Contraseña de las copias: ' >&2
    IFS= read -rs CONTRASENA || true
    printf '\n' >&2
  fi
  [[ -n "$CONTRASENA" ]] || fallo "Falta la contraseña."
}

# La contraseña va siempre por un descriptor y la clave del HMAC no sale de
# este proceso: en los argumentos de una orden las vería cualquiera con «ps».
clave_mac() {
  openssl enc "${CIFRADO[@]}" -S "$1" -pass fd:3 -P 3<<< "$CONTRASENA" < /dev/null | sed -n 's/^key=//p'
}

# hmac <clave en hexadecimal, 32 bytes> <fichero> → HMAC-SHA256 en binario (RFC 2104)
hmac() {
  local clave="$1" fichero="$2" ipad='' opad='' i b x
  for ((i = 0; i < 64; i++)); do
    b=0; if (( i < 32 )); then b=$((16#${clave:i*2:2})); fi
    printf -v x '\\x%02x' $((b ^ 0x36)); ipad+="$x"
    printf -v x '\\x%02x' $((b ^ 0x5c)); opad+="$x"
  done
  { printf '%b' "$opad"; { printf '%b' "$ipad"; cat -- "$fichero"; } | openssl dgst -sha256 -binary; } | openssl dgst -sha256 -binary
}

hexadecimal() { od -An -v -tx1 | tr -d ' \n'; }

cifrar() {
  local anio="$1" entrada="$2" salida="$3" sal clave
  [[ "$anio" =~ ^[0-9]{4}$ ]] || fallo "El año no es válido."
  [[ -f "$entrada" ]] || fallo "No existe $entrada."
  leer_contrasena "${4:-}"
  openssl rand -out "$TMP_FACTURAS/sal" "$SAL"
  sal="$(hexadecimal < "$TMP_FACTURAS/sal")"
  clave="$(clave_mac "$sal")"
  [[ "$clave" =~ ^[0-9A-Fa-f]{64}$ ]] || fallo "OpenSSL no ha podido derivar la clave."
  {
    printf 'SKYWAY-FACTURAS-1 %s\n' "$anio"
    cat "$TMP_FACTURAS/sal"
    openssl enc "${CIFRADO[@]}" -salt -pass fd:3 -in "$entrada" 3<<< "$CONTRASENA"
  } > "$TMP_FACTURAS/cuerpo"
  hmac "$clave" "$TMP_FACTURAS/cuerpo" > "$TMP_FACTURAS/mac"
  cat "$TMP_FACTURAS/cuerpo" "$TMP_FACTURAS/mac" > "$TMP_FACTURAS/salida"
  mv -f -- "$TMP_FACTURAS/salida" "$salida"
}

descifrar() {
  local entrada="$1" salida="$2" tamano cabecera sal clave
  [[ -f "$entrada" ]] || fallo "No existe $entrada."
  # Se trabaja sobre una copia propia: lo que se comprueba es lo que se descifra.
  cp -- "$entrada" "$TMP_FACTURAS/entrada"
  tamano="$(wc -c < "$TMP_FACTURAS/entrada")"
  (( tamano > CABECERA + SAL + MAC )) || fallo "No es un paquete de facturas o está incompleto."
  cabecera="$(head -c "$CABECERA" "$TMP_FACTURAS/entrada" | tr -d '\0')"
  [[ "$cabecera" =~ ^SKYWAY-FACTURAS-1\ ([0-9]{4})$ ]] || fallo "No es un paquete de facturas."
  local anio="${BASH_REMATCH[1]}"
  leer_contrasena "${3:-}"
  head -c $((tamano - MAC)) "$TMP_FACTURAS/entrada" > "$TMP_FACTURAS/cuerpo"
  tail -c "$MAC" "$TMP_FACTURAS/entrada" > "$TMP_FACTURAS/mac"
  # Primero head: al revés, head cierra la tubería antes de que tail acabe y,
  # con pipefail, el SIGPIPE de tail corta el script sin decir nada.
  sal="$(head -c $((CABECERA + SAL)) "$TMP_FACTURAS/cuerpo" | tail -c "$SAL" | hexadecimal)"
  clave="$(clave_mac "$sal")"
  [[ "$clave" =~ ^[0-9A-Fa-f]{64}$ ]] || fallo "OpenSSL no ha podido derivar la clave."
  [[ "$(hmac "$clave" "$TMP_FACTURAS/cuerpo" | hexadecimal)" == "$(hexadecimal < "$TMP_FACTURAS/mac")" ]] \
    || fallo "La contraseña no es la de este paquete o el fichero está alterado: no se ha recuperado nada."
  tail -c +$((CABECERA + SAL + 1)) "$TMP_FACTURAS/cuerpo" > "$TMP_FACTURAS/cifrado"
  openssl enc -d "${CIFRADO[@]}" -pass fd:3 -in "$TMP_FACTURAS/cifrado" -out "$TMP_FACTURAS/salida" 3<<< "$CONTRASENA" \
    || fallo "OpenSSL no ha podido descifrar el paquete."
  mv -f -- "$TMP_FACTURAS/salida" "$salida"
  printf '%s\n' "$anio"
}

command -v openssl >/dev/null 2>&1 || fallo "Hace falta OpenSSL."
TMP_FACTURAS="$(mktemp -d)"
trap 'rm -rf "$TMP_FACTURAS"' EXIT
case "${1:-}:$#" in
  cifrar:4 | cifrar:5) shift; cifrar "$@";;
  descifrar:3 | descifrar:4) shift; descifrar "$@";;
  *) fallo "Uso: facturas-cifrado.sh descifrar <fichero.zip.enc> <salida.zip> [fichero de la contraseña] | cifrar <año> <entrada.zip> <salida.zip.enc> [fichero de la contraseña]";;
esac
