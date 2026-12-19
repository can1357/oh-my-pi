#!/usr/bin/env bash
# Run from the repository root after downloading the release binaries.
set -euo pipefail
tag=${1:?release tag}
binaries=${2:?directory containing omp release binaries}
archive=${3:?output .tar.gz path}
stage=$(mktemp -d)
trap 'rm -rf "$stage"' EXIT
root="$stage/omp-nix"
mkdir -p "$root"/{nix,scripts}
cp flake.nix flake.lock LICENSE "$root/"
cp nix/{release,home-manager,nixos-module}.nix "$root/nix/"
cp scripts/fix-dt-verdef.ts "$root/scripts/"

# Pin the exact assets being published, without putting hashes in the source tree.
(
  cd "$binaries"
  sha256sum omp-{linux,darwin}-{x64,arm64}
) | jq -Rn --arg tag "$tag" '{
  tag: $tag,
  hashes: [inputs | split("  ") | {key: .[1], value: .[0]}] | from_entries
}' > "$root/nix/release.json"
tar -C "$stage" -czf "$archive" omp-nix
