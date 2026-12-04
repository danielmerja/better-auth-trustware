#!/usr/bin/env bash
# Pack the built package and install it into an empty project with plain npm,
# which (unlike pnpm) fails outright on a peer dependency conflict.
#   pnpm build && bash scripts/install-check.sh
set -euo pipefail
root=$(cd "$(dirname "$0")/.." && pwd)
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
(cd "$root" && npm pack --ignore-scripts --pack-destination "$work" >/dev/null)

for extra in "" "better-auth@latest"; do
  app=$(mktemp -d "$work/app.XXXXXX")
  cd "$app"
  npm init -y >/dev/null
  echo "== npm install better-auth-trustware ${extra}"
  # shellcheck disable=SC2086
  npm install --no-audit --no-fund --ignore-scripts "$work"/better-auth-trustware-*.tgz $extra
  node --input-type=module -e '
    for (const entry of ["", "/client", "/testing"]) await import("better-auth-trustware" + entry);
    console.log("all entry points import");
  '
done
