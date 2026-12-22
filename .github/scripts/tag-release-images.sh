#!/usr/bin/env bash
# Combine each image's per-platform digests into one manifest list, tagged as
# the release and `latest`. Takes the registry owner's prefix, the version, and
# a directory holding `<image>/<sha256 hex>`, a file per platform:
#
#   tag-release-images.sh ghcr.io/iskhakovt 1.46.0 /tmp/digests
#
# Nothing is tagged until every image has a digest for both platforms, and
# `cogmo` is tagged last: it pulls the other two by its own version, so its tag
# means theirs exist.

set -euo pipefail

prefix="$1"
version="$2"
digests="$3"
images=(cogmo-devbase cogmo-skills cogmo)

shopt -s nullglob
for image in "${images[@]}"; do
  found=("$digests/$image"/*)
  if [[ ${#found[@]} -ne 2 ]]; then
    echo "::error::$image has ${#found[@]} digests, not one for each of linux/amd64 and linux/arm64" >&2
    exit 1
  fi
done

for tag in "$version" latest; do
  for image in "${images[@]}"; do
    sources=()
    for digest in "$digests/$image"/*; do
      sources+=("$prefix/$image@sha256:$(basename "$digest")")
    done
    docker buildx imagetools create --tag "$prefix/$image:$tag" "${sources[@]}"
  done
done

for image in "${images[@]}"; do
  platforms="$(docker buildx imagetools inspect --raw "$prefix/$image:$version" |
    jq -r '[.manifests[].platform | select(.os == "linux") | "\(.os)/\(.architecture)"] | sort | join(" ")')"
  echo "$prefix/$image:$version $platforms"
  if [[ "$platforms" != "linux/amd64 linux/arm64" ]]; then
    echo "::error::$image:$version covers '$platforms'" >&2
    exit 1
  fi
done
