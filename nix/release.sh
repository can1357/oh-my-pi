#!/usr/bin/env bash
# Publish or stage the standalone prebuilt flake for the nix-release branch.
#
# Usage:
#   bash nix/release.sh <release-tag> <checksums-file>
#   bash nix/release.sh --stage <out-dir> <release-tag> <checksums-file>
set -euo pipefail

stage_out=""
if [[ "${1:-}" == "--stage" ]]; then
  stage_out=${2:?output directory required for --stage}
  shift 2
fi

tag=${1:?release tag required (e.g. v19.8.12)}
checksums=${2:?path to SHA256SUMS.txt required}
git_remote=${NIX_RELEASE_REMOTE:-origin}
ref=refs/heads/nix-release

if [[ ! "$tag" =~ ^v[0-9]+\.[0-9]+\.[0-9]+$ ]]; then
  echo "refusing non-stable release tag: $tag" >&2
  exit 1
fi

if [[ ! -f "$checksums" ]]; then
  echo "checksums file not found: $checksums" >&2
  exit 1
fi

stage_tree() {
  local dest=$1
  mkdir -p "$dest/nix" "$dest/scripts"

  jq -Rn --arg tag "$tag" '
    [inputs | capture("^(?<value>[0-9a-f]{64})  (?<key>omp-(linux|darwin)-(x64|arm64))$")] as $assets
    | if ($assets | length) != 4 or ($assets | from_entries | length) != 4 then
        error("expected one checksum per Linux and Darwin binary")
      else {tag: $tag, hashes: ($assets | from_entries)} end
  ' "$checksums" > "$dest/nix/release.json"

  # Reuse the source flake's nixpkgs pins without pulling in its build toolchains.
  # Fail loudly if either expected input disappears or gains transitive inputs.
  jq '
    . as $lock
    | $lock.nodes.root.inputs as $root_inputs
    | ["nixpkgs", "nixpkgs-darwin-x64"] as $wanted
    | reduce $wanted[] as $k (
        {nodes: {}, inputs: {}};
        ($root_inputs[$k] // error("flake.lock missing root input: \($k)")) as $node_name
        | ($lock.nodes[$node_name] // error("flake.lock missing node: \($node_name)")) as $node
        | if (($node.inputs // {}) | length) != 0 then
            error("flake.lock node \($node_name) has unexpected transitive inputs")
          else . end
        | .nodes[$node_name] = $node
        | .inputs[$k] = $node_name
      )
    | {
        nodes: (.nodes + {root: {inputs: .inputs}}),
        root: $lock.root,
        version: $lock.version
      }
  ' flake.lock > "$dest/flake.lock"

  cp nix/release-flake.nix "$dest/flake.nix"
  cp LICENSE "$dest/LICENSE"
  cp nix/release.nix "$dest/nix/release.nix"
  cp nix/home-manager.nix "$dest/nix/home-manager.nix"
  cp nix/nixos-module.nix "$dest/nix/nixos-module.nix"
  cp scripts/fix-dt-verdef.ts "$dest/scripts/fix-dt-verdef.ts"
}

if [[ -n "$stage_out" ]]; then
  stage_tree "$stage_out"
  exit 0
fi

# A delayed run or a retry must not roll the branch back. Keep every published
# snapshot reachable so old flake.lock revisions survive a fresh clone.
parents=()
remote=$(git ls-remote --heads "$git_remote" "$ref")
if [[ -n "$remote" ]]; then
  git fetch --no-tags --depth=1 "$git_remote" "$ref"
  tip=$(git rev-parse FETCH_HEAD)
  previous=$(git show "$tip:nix/release.json" | jq -er .tag)
  if [[ $(printf '%s\n' "$previous" "$tag" | sort -V | tail -n 1) == "$previous" ]]; then
    echo "nix-release already at $previous, skipping $tag"
    exit 0
  fi
  parents=(-p "$tip")
fi

stage=$(mktemp -d)
trap 'rm -rf "$stage"' EXIT
stage_tree "$stage/tree"

# Build an independent tree without touching the release checkout or its index.
export GIT_INDEX_FILE="$stage/index"
for rel in \
  LICENSE \
  flake.lock \
  flake.nix \
  nix/home-manager.nix \
  nix/nixos-module.nix \
  nix/release.json \
  nix/release.nix \
  scripts/fix-dt-verdef.ts; do
  blob=$(git hash-object -w "$stage/tree/$rel")
  git update-index --add --cacheinfo "100644,$blob,$rel"
done

tree=$(git write-tree)
commit=$(git -c user.name='github-actions[bot]' \
  -c user.email='41898282+github-actions[bot]@users.noreply.github.com' \
  commit-tree "$tree" "${parents[@]}" -m "omp $tag")
git push "$git_remote" "$commit:$ref"
