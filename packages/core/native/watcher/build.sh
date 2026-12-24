#!/usr/bin/env bash
# Builds the watch library for Linux from its published source with watcher.patch, in the images its makers build theirs
# in: bash build.sh [target...], with docker. Writes <target>/watcher.node beside this file and SHA256SUMS.
# UNPATCHED=<folder> builds the source as published into that folder instead, to compare with.
set -euo pipefail
here=$(cd "$(dirname "$0")" && pwd)
version=2.5.1
image() {
  case $1 in
    linux-x64-glibc) echo "linux/amd64 almalinux-devtoolset11@sha256:804189d37b9dc41785f6f6ed7920189ac028422a38c057f4be372095a971f040" ;;
    linux-x64-musl) echo "linux/amd64 alpine@sha256:9f9ae976c523b0c9c8fe8add0b4819ed3c9acd726967c8d0c68a28d4e4442cfa" ;;
    linux-arm64-glibc) echo "linux/amd64 linux-arm64-lts@sha256:e48ef8388983e6d414d324cfe2c44d97d5f6783ac1084ca40ab4b6f0a8e779c0" ;;
    linux-arm64-musl) echo "linux/amd64 linux-arm64-musl@sha256:b3bfb322e4db917fd2fbadf693758f09fa4a2dc95c86cdc591b7d2605b6dc3c1" ;;
    *) echo "unknown target: $1" >&2; exit 2 ;;
  esac
}
# name, version, sha256 of the package on npm
packages="
@parcel/watcher $version bf7a6b5577a287153c9a6bf7be953556b998f2a57706eb7a5371ec7eb0088d41
node-addon-api 7.1.1 b10455d15a977c0cd17a1cb0eb679e03d939f8ef8d4302eb33e1f78dacc71f82
node-api-headers 1.5.0 59d0c186cb2db56fb5219219fdbcfb0573c33ff772494a23940564b9cfff881c
"
work=$(mktemp -d "${TMPDIR:-/tmp}/watcher-build-XXXXXX")
trap 'rm -rf "$work"' EXIT
sum() { if command -v sha256sum > /dev/null; then sha256sum "$@"; else shasum -a 256 "$@"; fi; }
while read -r name wanted hash; do
  [ -n "$name" ] || continue
  file=$work/${name##*/}.tgz
  curl -fsSL "https://registry.npmjs.org/$name/-/${name##*/}-$wanted.tgz" -o "$file"
  [ "$(sum "$file" | cut -d' ' -f1)" = "$hash" ] || { echo "$name $wanted isn't the package this was written for" >&2; exit 1; }
  mkdir "$work/${name##*/}" && tar -xzf "$file" -C "$work/${name##*/}" --strip-components=1
done <<< "$packages"
[ -n "${UNPATCHED:-}" ] || patch -s -p1 -d "$work/watcher" < "$here/watcher.patch"
cat > "$work/compile.sh" <<'C'
set -e
cd /work/watcher
export SOURCE_DATE_EPOCH=0
${CXX:-g++} -shared -fPIC -pthread -O3 -std=gnu++17 -fexceptions -o /work/watcher.node \
  -DNAPI_DISABLE_CPP_EXCEPTIONS -DBUILDING_NODE_EXTENSION -DNODE_GYP_MODULE_NAME=watcher \
  -DWATCHMAN -DINOTIFY -DBRUTE_FORCE -I/work/node-addon-api -I/work/node-api-headers/include \
  src/binding.cc src/Watcher.cc src/Backend.cc src/DirTree.cc src/Glob.cc src/Debounce.cc \
  src/watchman/BSER.cc src/watchman/WatchmanBackend.cc src/shared/BruteForceBackend.cc \
  src/linux/InotifyBackend.cc src/unix/legacy.cc
${STRIP:-strip} --strip-unneeded /work/watcher.node
C
[ $# -gt 0 ] || set -- linux-x64-glibc linux-x64-musl linux-arm64-glibc linux-arm64-musl
to=${UNPATCHED:-$here}
for target in "$@"; do
  read -r platform name <<< "$(image "$target")"
  docker run --rm --platform "$platform" --entrypoint sh -v "$work:/work" "ghcr.io/prebuild/$name" /work/compile.sh
  mkdir -p "$to/$target" && install -m 644 "$work/watcher.node" "$to/$target/watcher.node"
done
[ -n "${UNPATCHED:-}" ] || (cd "$here" && sum linux-*/watcher.node > SHA256SUMS)
