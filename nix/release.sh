#!/usr/bin/env bash
# Run from the release checkout after publishing the stable GitHub release.
set -euo pipefail
tag=${1:?release tag}
checksums=${2:?path to SHA256SUMS.txt}
ref=refs/heads/nix-release

# A delayed run or a retry must not roll the branch back. Keep every published
# snapshot reachable so old flake.lock revisions survive a fresh clone.
parents=()
remote=$(git ls-remote --heads origin "$ref")
if [[ -n "$remote" ]]; then
  git fetch --no-tags --depth=1 origin "$ref"
  tip=$(git rev-parse FETCH_HEAD)
  previous=$(git show "$tip:nix/release.json" | jq -er .tag)
  if [[ $(printf '%s\n' "$previous" "$tag" | sort -V | tail -1) == "$previous" ]]; then
    echo "nix-release already at $previous, skipping $tag"
    exit 0
  fi
  parents=(-p "$tip")
fi

stage=$(mktemp -d)
trap 'rm -rf "$stage"' EXIT
jq -Rn --arg tag "$tag" '
  [inputs | capture("^(?<value>[0-9a-f]{64})  (?<key>omp-(linux|darwin)-(x64|arm64))$")] as $assets
  | if ($assets | length) != 4 or ($assets | from_entries | length) != 4 then
      error("expected one checksum per Linux and Darwin binary")
    else {tag: $tag, hashes: ($assets | from_entries)} end
' "$checksums" > "$stage/release.json"

# Reuse the source flake's nixpkgs pins without pulling in its build toolchains.
jq '.nodes |= {root, nixpkgs, "nixpkgs-darwin-x64"}
    | .nodes.root.inputs |= {nixpkgs, "nixpkgs-darwin-x64"}' flake.lock > "$stage/flake.lock"

# Build an independent tree without changing the release checkout or its index.
export GIT_INDEX_FILE="$stage/index"
include() {
  local blob
  blob=$(git hash-object -w "$1")
  git update-index --add --cacheinfo "100644,$blob,${2:-$1}"
}
include nix/release-flake.nix flake.nix
include "$stage/flake.lock" flake.lock
include "$stage/release.json" nix/release.json
for file in LICENSE nix/{release,home-manager,nixos-module}.nix scripts/fix-dt-verdef.ts; do
  include "$file"
done

tree=$(git write-tree)
commit=$(git -c user.name='github-actions[bot]' \
  -c user.email='41898282+github-actions[bot]@users.noreply.github.com' \
  commit-tree "$tree" "${parents[@]}" -m "omp $tag")
git push origin "$commit:$ref"
