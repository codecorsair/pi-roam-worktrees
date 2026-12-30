#!/usr/bin/env bash
# Test and pack in a scratch copy. The SDK goes beside the plugin, never inside it:
# Roam refuses a directory plugin that contains its own SDK.
set -euo pipefail
root=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd)
out=${1:?usage: check.sh OUTPUT_DIRECTORY}
mkdir -p -- "$out"
out=$(cd -- "$out" && pwd)
work=$(mktemp -d)
trap 'rm -rf -- "$work"' EXIT
mkdir "$work/plugin"
git -C "$root" ls-files -z | tar -C "$root" --null -T - -cf - | tar -C "$work/plugin" -xf -
npm install --prefix "$work" --ignore-scripts --no-audit --no-fund --registry=https://registry.npmjs.org/ \
  @earendil-works/pi-roam@1.12.0
cd -- "$work/plugin"
node --disable-warning=ExperimentalWarning --import @earendil-works/pi-roam/v1/testing/register \
  --test --test-timeout=120000 'test/*.test.ts'
npm pack --ignore-scripts --pack-destination "$out"
mkdir "$work/unpacked"
tar -xzf "$out"/*.tgz -C "$work/unpacked"
node "$work/node_modules/@earendil-works/pi-roam/dist/pi-roam.js" plugin check "$work/unpacked/package"
