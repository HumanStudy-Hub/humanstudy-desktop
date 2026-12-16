#!/usr/bin/env bash
# Prepares a Vercel Sandbox as the base image of the web edition (run once, then snapshot):
#   the web build (out/web, copied to $HS/app), the HumanStudy agent kernel for Linux, and the
#   research runtime, which the app installs itself on its first start.
#   usage: setup.sh [kernel-tag]          default: the tag in KERNEL next to this script (hs-v1.19.6)
set -euo pipefail
HS=${HS:-/vercel/sandbox/hs}
TAG=${1:-$(cat "$HS/app/KERNEL")}
mkdir -p "$HS/kernel" "$HS/userData" "$HS/home"
# The same verified download start.sh uses to update the kernel of existing sandboxes.
HS_KERNEL_WAIT=1 "$HS/app/start.sh" kernel "$TAG"
[ "$(cat "$HS/kernel/TAG")" = "$TAG" ] || { echo "kernel $TAG was not installed"; exit 1; }
"$HS/kernel/opencode" --version
# First start installs the research runtime into userData; wait for it, then stop.
HS_WEB_TOKEN=setup PORT=3999 "$HS/app/start.sh" foreground &
PID=$!
for i in $(seq 1 360); do
  S=$(curl -s -XPOST -H 'Authorization: Bearer setup' -H 'Content-Type: application/json' localhost:3999/ipc/kernel:installStatus -d '{"args":[]}' || true)
  case "$S" in *'"state":"ready"'*) echo "runtime ready"; break;; *'"state":"error"'*) echo "install failed: $S"; kill $PID; exit 1;; esac
  sleep 5
  [ "$i" = 360 ] && { echo "runtime install did not finish in 30 minutes"; kill $PID; exit 1; }
done
kill $PID; wait $PID 2>/dev/null || true
# Nothing user- or install-specific in the image: each user gets their own ids on first start.
rm -rf "$HS/userData/account.json" "$HS/userData/telemetry.json" "$HS/userData/uploads" "$HS/home/HumanStudy Hub" "$HS/home/.humanstudy-web"
echo "image ready"
