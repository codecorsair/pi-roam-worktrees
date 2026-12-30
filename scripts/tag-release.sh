#!/usr/bin/env bash
# Push a release tag when package.json names a version npm does not have yet.
set -euo pipefail
cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.."
tag=v$(node -p 'require("./package.json").version')
unreleased=
for manifest in package.json; do
  read -r name version < <(node -p 'const p = require(process.argv[1]); `${p.name} ${p.version}`' "./$manifest")
  status=$(curl -sS -o /dev/null -w '%{http_code}' "https://registry.npmjs.org/$name/$version")
  case $status in
    200) echo "$name@$version is already on npm" ;;
    404) unreleased=1 ;;
    *) echo "npm registry answered $status for $name@$version" >&2; exit 1 ;;
  esac
done
[[ $unreleased ]] || exit 0
if git ls-remote --exit-code --tags origin "refs/tags/$tag" >/dev/null; then
  echo "$tag already exists"
  exit 0
fi
git tag "$tag"
git push origin "refs/tags/$tag"
