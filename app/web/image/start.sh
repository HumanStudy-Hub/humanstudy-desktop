#!/usr/bin/env bash
# Starts the web edition in the sandbox. HS_WEB_TOKEN must be set (the launcher passes it).
#   start.sh             detached, logs in $HS/server.log
#   start.sh foreground
set -euo pipefail
HS=${HS:-/vercel/sandbox/hs}
export HOME=$HS/home HS_USER_DATA=$HS/userData HS_APP_ROOT=$HS/app HUMANSTUDY_KERNEL_BIN=$HS/kernel/opencode
# start.sh kernel [tag]: install the Linux agent kernel <tag> (default: $HS/app/KERNEL) into $HS/kernel, verified
# against the release's SHA256SUMS.txt, then swap it in by rename (a running kernel keeps its old file). Used by
# setup.sh, and in the background below, so persistent sandboxes made from an older image get the app's kernel.
if [ "${1:-}" = kernel ]; then
  TAG=${2:-$(cat "$HS/app/KERNEL")}
  [ "$(cat "$HS/kernel/TAG" 2>/dev/null)" = "$TAG" ] && exit 0
  # Images made before TAG was recorded: the installed kernel reports its semver (hs-v1.19.6 -> 1.19.6).
  if [ ! -f "$HS/kernel/TAG" ] && "$HS/kernel/opencode" --version 2>/dev/null | grep -qx "\(opencode-humanstudy \)\?$(echo "${TAG#hs-v}" | sed 's/-[0-9]*$//')"; then
    echo "$TAG" >"$HS/kernel/TAG"; exit 0
  fi
  mkdir -p "$HS/kernel"
  # A sandbox stopped mid-download leaves its lock and partial files: clear those older than the download limit.
  find "$HS/kernel" -maxdepth 1 \( -name .lock -o -name '.new-*' \) -mmin +15 -exec rm -rf {} + 2>/dev/null || true
  mkdir "$HS/kernel/.lock" 2>/dev/null || { echo "a kernel update is already running"; exit 0; }
  tmp=$(mktemp -d "$HS/kernel/.new-XXXXXX")
  trap 'rm -rf "$tmp" "$HS/kernel/.lock"' EXIT
  case "$(uname -m)" in x86_64) A=x64;; aarch64) A=arm64;; *) echo "unsupported $(uname -m)"; exit 1;; esac
  ASSET=opencode-humanstudy-linux-$A.zip
  if [ "$A" = x64 ] && ! grep -q avx2 /proc/cpuinfo; then ASSET=opencode-humanstudy-linux-x64-baseline.zip; fi
  BASE=https://github.com/HumanStudy-Hub/opencode/releases/download/$TAG
  curl -fsSL --retry 2 --max-time 600 -o "$tmp/$ASSET" "$BASE/$ASSET"
  curl -fsSL --retry 2 --max-time 60 -o "$tmp/SHA256SUMS.txt" "$BASE/SHA256SUMS.txt"
  (cd "$tmp" && grep " $ASSET\$" SHA256SUMS.txt | sha256sum -c - >/dev/null)
  python3 -c "import zipfile,sys; zipfile.ZipFile(sys.argv[1]).extract('opencode', sys.argv[2])" "$tmp/$ASSET" "$tmp"
  chmod 755 "$tmp/opencode"
  "$tmp/opencode" --version >/dev/null
  mv -f "$tmp/opencode" "$HS/kernel/opencode"
  echo "$TAG" >"$HS/kernel/TAG"
  echo "kernel $TAG installed"
  exit 0
fi
PORT=${PORT:-3000}
export PORT NODE_ENV=production
: "${HS_WEB_TOKEN:?HS_WEB_TOKEN is required}"
export HS_WEB_TOKEN
# A newer app than the image (HS_APP_URL + HS_APP_SHA256, a release's humanstudy-web-<version>.tgz): install
# it before starting. Users' sandboxes are persistent, so this is how they get updates. Projects, account and
# conversations live outside $HS/app and are kept.
if [ "${HS_UPDATED:-}" != 1 ] && [ -n "${HS_APP_URL:-}" ] && [ -n "${HS_APP_SHA256:-}" ] && [ "$(cat "$HS/app/.sha256" 2>/dev/null)" != "$HS_APP_SHA256" ]; then
  tmp=$(mktemp -d "$HS/.app-XXXXXX")
  if curl -fsSL --max-time 120 -o "$tmp/app.tgz" "$HS_APP_URL" && echo "$HS_APP_SHA256  $tmp/app.tgz" | sha256sum -c - >/dev/null \
     && mkdir "$tmp/app" && tar -xzf "$tmp/app.tgz" -C "$tmp/app" && [ -f "$tmp/app/server.cjs" ]; then
    echo "$HS_APP_SHA256" >"$tmp/app/.sha256"
    pkill -f "$HS/app/server.cjs" 2>/dev/null || true
    mv "$HS/app" "$tmp/old" && mv "$tmp/app" "$HS/app"
    echo "updated the app to $(cat "$HS/app/VERSION")"
  else
    echo "app update failed; starting the installed version" >&2
  fi
  rm -rf "$tmp"
  # The new start.sh may differ: run it.
  HS_UPDATED=1 exec "$HS/app/start.sh" "$@"
fi
export HS_APP_VERSION=$(cat "$HS/app/VERSION")
if [ "${1:-}" = foreground ]; then exec node "$HS/app/server.cjs"; fi
# Replace a running server: it saves conversations on SIGTERM; give it up to 10 s before forcing.
if pkill -f "$HS/app/server.cjs" 2>/dev/null; then
  for i in $(seq 1 100); do pgrep -f "$HS/app/server.cjs" >/dev/null || break; sleep 0.1; done
  pkill -9 -f "$HS/app/server.cjs" 2>/dev/null || true
fi
setsid nohup node "$HS/app/server.cjs" >"$HS/server.log" 2>&1 </dev/null &
# The kernel download takes longer than the launcher waits for this script, so it runs on its own; the agent uses
# the new kernel from its next start. A failed download leaves the installed kernel and is retried next start.
if [ -f "$HS/app/KERNEL" ] && [ "$(cat "$HS/kernel/TAG" 2>/dev/null)" != "$(cat "$HS/app/KERNEL")" ]; then
  setsid nohup "$HS/app/start.sh" kernel >"$HS/kernel-update.log" 2>&1 </dev/null &
fi
for i in $(seq 1 100); do curl -sf "localhost:$PORT/healthz" >/dev/null && exit 0; sleep 0.1; done
echo "server did not start"; tail -20 "$HS/server.log"; exit 1
