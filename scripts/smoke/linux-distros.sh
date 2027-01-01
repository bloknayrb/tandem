#!/bin/bash
# Runs linux-package-smoke.sh on every distribution in linux-distros.txt.
#
#   linux-distros.sh <dir-with-one-.deb-and-one-.rpm> <results-file> [list-file]
#
# The results file gets one line for each distribution, made here and never copied
# from a container:
#
#   ok|failed|unchecked <deb|rpm> <image> <fixed|moving> [missing libraries...]
#
# `unchecked` is a fault of the network or of docker. Exits 0 whatever was found:
# what counts as an error is the caller's to say.
set -euo pipefail

ART=$(realpath "${1:?usage: linux-distros.sh <artifact-dir> <results-file> [list-file]}")
RESULTS="${2:?results file}"
SMOKE=$(cd "$(dirname "$0")" && pwd)
LIST="${3:-$SMOKE/linux-distros.txt}"
LOGS=$(mktemp -d)
trap 'rm -rf "$LOGS"' EXIT

# A failure counts only when it repeats: a mirror in the middle of an update serves
# packages that don't fit each other for a few minutes. No second try for a run that
# hung (124) or found no package (2). `--init`, or bash in the container ignores the
# stop that `timeout` sends.
check() {
  local mode="$1" image="$2" kind="$3" log="$4" rc missing
  for attempt in 1 2; do
    rc=0
    timeout -k 30 900 docker run --rm --init --network host \
      -v "$SMOKE:/smoke:ro" -v "$ART:/art:ro" \
      "$image" bash /smoke/linux-package-smoke.sh "$mode" > "$log.out" 2>&1 || rc=$?
    case "$rc" in 0 | 2 | 124) break ;; esac
    [ "$attempt" -eq 1 ] && sleep "${RETRY_DELAY:-60}"
  done
  case "$rc" in
    0) echo "ok $mode $image $kind" > "$log.result" ;;
    3 | 124 | 125 | 137) echo "unchecked $mode $image $kind" > "$log.result" ;;
    *)
      missing=$(sed -nE 's/^[[:space:]]*([A-Za-z0-9_.+-]+\.so[0-9.]*) => not found$/\1/p' "$log.out" | sort -u | tr '\n' ' ')
      echo "failed $mode $image $kind $missing" | sed 's/ *$//' > "$log.result"
      ;;
  esac
}

n=0
while read -r mode image kind; do
  case "$mode" in '' | '#'*) continue ;; esac
  n=$((n + 1))
  # Four at a time: each is mostly downloading.
  while [ "$(jobs -rp | wc -l)" -ge 4 ]; do wait -n || true; done
  check "$mode" "$image" "${kind:-fixed}" "$LOGS/$(printf '%02d' "$n")" &
done < "$LIST"
wait
[ "$n" -gt 0 ] || { echo "no distributions in $LIST"; exit 2; }

for log in "$LOGS"/*.out; do
  echo "::group::$(cat "${log%.out}.result")"
  # A container must not be able to give the runner commands. The runner skips spaces
  # before `::`, and finds `##[` anywhere in a line.
  sed 's/^/| /; s/##\[/# [/g' "$log"
  echo "::endgroup::"
done
cat "$LOGS"/*.result | tee "$RESULTS"
