#!/usr/bin/env bash
# Download one published release file and check it against the release's SHA256SUMS.
#
#   lib/fetch.sh <server|agent|tightbeam|pack> <current|previous|below:TAG|TAG> <dir> [linux-x86_64|macos-arm64]
#
# current/previous are resolved by lib/window.mjs (latest release, and the release before it); below:TAG is the
# newest published release numbered below TAG.
# A pre-release tag can be named directly. Prints one JSON line: {part, tag, version, file, sha256}.
# Exits non-zero if the download fails or the checksum does not match.
set -euo pipefail
here=$(cd "$(dirname "$0")" && pwd)
part=${1:?part} which=${2:?current, previous or a tag} dir=${3:?directory} platform=${4:-linux-x86_64}
case $part in
  server|agent) repo=harklight-$part ;;
  tightbeam) repo=tightbeam ;;
  pack) repo=harklight-tightbeam-pack ;;
  *) sed -n '2,8p' "$0" >&2; exit 2 ;;
esac
# Use sha256sum where it exists, shasum otherwise.
sha256check() { if command -v sha256sum >/dev/null; then sha256sum -c -; else shasum -a 256 -c -; fi; }

case $which in
  current|previous) tag=$(node "$here/window.mjs" "$part" "--$which" | node -e 'process.stdout.write(JSON.parse(require("fs").readFileSync(0))[0].tag)') ;;
  below:*) tag=$(node "$here/window.mjs" "$part" --below "${which#below:}" | node -e 'process.stdout.write(JSON.parse(require("fs").readFileSync(0))[0].tag)') ;;
  *) tag=$which ;;
esac
version=${tag#v}; version=${version%%+*}

mkdir -p "$dir"
base="https://github.com/clickety-clacks/$repo/releases/download/${tag//+/%2B}"
curl -fsSL -o "$dir/SHA256SUMS" "$base/SHA256SUMS"

# The file for this part and platform, as named in SHA256SUMS.
case $part:$platform in
  server:linux-x86_64)    pattern="harklight-server-$version-linux-x86_64\.tar\.gz" ;;
  agent:linux-x86_64)     pattern="harklight-agent-$version-x86_64-unknown-linux-gnu\.tar\.gz" ;;
  agent:macos-arm64)      pattern="harklight-agent-$version-aarch64-apple-darwin\.tar\.gz" ;;
  tightbeam:linux-x86_64) pattern="tightbeam-$version-linux-x86_64-.*\.tgz" ;;
  tightbeam:macos-arm64)  pattern="tightbeam-$version-darwin-aarch64-.*\.tgz" ;;
  pack:*)                 pattern="harklight-pack-v$version\.tar\.gz" ;;
  *) echo "No $platform build of $part is published." >&2; exit 2 ;;
esac
file=$(awk '{ sub(/^\*/, "", $2); print $2 }' "$dir/SHA256SUMS" | grep -E "^$pattern\$" | head -1 || true)
[[ -n $file ]] || { echo "SHA256SUMS of $part $tag lists no file matching $pattern." >&2; exit 1; }

curl -fsSL -o "$dir/$file" "$base/$file"
(cd "$dir" && grep -E "[ *]$file\$" SHA256SUMS | sha256check >&2)
sha=$(grep -E "[ *]$file\$" "$dir/SHA256SUMS" | awk '{print $1}')
rm "$dir/SHA256SUMS"
printf '{"part":"%s","tag":"%s","version":"%s","file":"%s","sha256":"%s"}\n' "$part" "$tag" "$version" "$dir/$file" "$sha"
