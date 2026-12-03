#!/usr/bin/env bash
set -euo pipefail
root=$(cd -- "$(dirname -- "$0")/.." && pwd)
mkdir -p "$root/.tools"
jar="$root/.tools/tla2tools.jar"
checksum=936a262061c914694dfd669a543be24573c45d5aa0ff20a8b96b23d01e050e88
if [[ ! -f "$jar" ]] || ! printf '%s  %s\n' "$checksum" "$jar" | sha256sum --check --status; then
  partial=$(mktemp "$root/.tools/tla2tools.XXXXXXXX.jar")
  curl --fail --location --retry 2 'https://github.com/tlaplus/tlaplus/releases/download/v1.7.4/tla2tools.jar' --output "$partial"
  printf '%s  %s\n' "$checksum" "$partial" | sha256sum --check
  install -m 0644 "$partial" "$jar"
  unlink "$partial"
fi
java -version
printf 'TLC 2.19 (TLA+ tools v1.7.4) ready at %s\n' "$jar"
