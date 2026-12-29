#!/bin/bash
# The container's two jobs: `signin` keeps a Claude sign-in in a volume, anything else is run.ts's
# arguments. Trials run on the container's own disk; only what they recorded is copied out.
set -euo pipefail
if [ "${1:-}" = signin ]; then
  claude setup-token
  read -rsp "Paste the token shown above (it stays hidden), then press Enter: " token
  echo
  case "$token" in sk-ant-oat*) ;; *) echo "That does not look like the token."; exit 1 ;; esac
  (umask 077 && printf %s "$token" >/signin/token)
  echo "Saved. You can close this window."
  exit 0
fi
if [ -r /signin/token ]; then
  CLAUDE_CODE_OAUTH_TOKEN=$(cat /signin/token)
  export CLAUDE_CODE_OAUTH_TOKEN
fi
# The image's own browser, whichever build @playwright/test would ask for.
RIG_CHROMIUM=$(ls -d /ms-playwright/chromium-*/*/chrome)
export RIG_CHROMIUM
status=0
node_modules/.bin/tsx scripts/behavior/run.ts "$@" --out /work || status=$?
cd /work
find . -type f \( -path './*/docs/*' -o -name '*.json' -o -name '*.jsonl' -o -name '*.log' -o -name '*.png' \) \
  -not -path './*/home/*' -not -path './*/data/*' -print0 | tar --null -T - -cf - | tar -xf - -C /results --no-same-owner --no-same-permissions
exit $status
