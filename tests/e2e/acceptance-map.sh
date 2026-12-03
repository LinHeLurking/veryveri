#!/usr/bin/env bash
# The acceptance map must point at checks that exist.
#
# Every CTest name the map cites has to be registered and every script it cites
# has to exist and be executable, so a renamed or deleted check breaks this
# instead of leaving the documentation quietly wrong.
set -euo pipefail

root=$(cd -- "$(dirname -- "$0")/../.." && pwd)
map="$root/docs/acceptance.md"
[[ -f $map ]] || { echo "acceptance map is missing" >&2; exit 1; }

registered=$(ctest --test-dir "$root/build" -N 2>/dev/null | sed -n 's/.*Test *#[0-9]*: //p')

status=0
cited=$(grep -o '`vv-[a-z0-9-]*`' "$map" | tr -d '`' | sort -u)
for name in $cited; do
  if ! grep -qx "$name" <<< "$registered"; then
    echo "acceptance map cites $name, which is not a registered test" >&2
    status=1
  fi
done

for script in $(grep -o 'tests/e2e/[a-z-]*\.sh' "$map" | sort -u); do
  if [[ ! -x $root/$script ]]; then
    echo "acceptance map cites $script, which is missing or not executable" >&2
    status=1
  fi
done

# Every §12 row must appear: a row silently dropped from the map is the failure
# this check exists to catch.
rows=$(grep -c '^| [^-]' "$map")
if (( rows < 13 )); then
  echo "the map documents $rows rows, fewer than the design's acceptance table" >&2
  status=1
fi

count=$(grep -c . <<< "$cited" || true)
(( status == 0 )) && echo "acceptance map is consistent ($rows documented rows, $count cited checks)"
exit "$status"
