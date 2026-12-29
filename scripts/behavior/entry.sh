#!/bin/bash
# The container's two jobs: `signin` keeps a Claude sign-in in a volume, anything else is run.ts's
# arguments. Trials run on the container's own disk; what each recorded is copied out after it.
set -euo pipefail
if [ "${1:-}" = signin ]; then
  claude setup-token
  read -rsp "Paste the token shown above (it stays hidden), then press Enter: " token
  # A narrow window wraps the token, and the copy then holds line breaks.
  while read -rs -t 0.5 more; do token+=$more; done
  token=${token//[[:space:]]/}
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
if [ ! -w /results ]; then
  echo "The results folder is not writable for this container's user (uid $(id -u))."
  echo "Create it on the host and make it so: mkdir -p behavior-results && chmod a+rwx behavior-results"
  exit 1
fi
# The image's own browser, whichever build @playwright/test would ask for.
RIG_CHROMIUM=$(ls -d /ms-playwright/chromium-*/*/chrome | tail -n 1)
export RIG_CHROMIUM
exec node_modules/.bin/tsx scripts/behavior/run.ts "$@" --out /work --copy-to /results
