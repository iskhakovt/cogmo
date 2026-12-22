#!/usr/bin/env bash
# Combine each image's per-platform digests into one manifest list, tagged as
# the release and `latest`. Takes the registry owner's prefix, the version, and
# a directory holding `<image>/<sha256 hex>`, a file per platform:
#
#   tag-release-images.sh ghcr.io/iskhakovt 1.46.0 /tmp/digests
#
# Nothing is tagged until every image's digests are found to cover both
# platforms, and `cogmo` is tagged last: it pulls the other two by its own
# version, so its tag means theirs exist.

set -euo pipefail

prefix="$1"
# An untagged commit's version has `+` before its build metadata, which a tag
# can't hold.
version="${2//+/-}"
digests="$3"
images=(cogmo-devbase cogmo-skills cogmo)

# Sets `sources` to the digest references of image $1.
read_sources() {
  sources=()
  local digest
  for digest in "$digests/$1"/*; do
    sources+=("$prefix/$1@sha256:$(basename "$digest")")
  done
}

shopt -s nullglob
for image in "${images[@]}"; do
  read_sources "$image"
  platforms=""
  if [[ ${#sources[@]} -gt 0 ]]; then
    manifest="$(docker buildx imagetools create --dry-run "${sources[@]}")"
    # An attestation's platform is `unknown/unknown`.
    platforms="$(jq -r '[.manifests[].platform | select(.os != "unknown") | "\(.os)/\(.architecture)"] | sort | join(" ")' <<<"$manifest")"
  fi
  echo "$image: $platforms"
  if [[ "$platforms" != "linux/amd64 linux/arm64" ]]; then
    echo "::error::$image covers '$platforms', not linux/amd64 and linux/arm64; nothing was tagged" >&2
    exit 1
  fi
done

for tag in "$version" latest; do
  for image in "${images[@]}"; do
    read_sources "$image"
    docker buildx imagetools create --tag "$prefix/$image:$tag" "${sources[@]}"
  done
done
