#!/usr/bin/env bash
# Fetch and verify the exact Linux package before handing it to the existing Linux legs.
set -euo pipefail
tuple=${1:?tuple.json}
out=${2:?output directory}
repo=clickety-clacks/harklight-server
commit=$(jq -er '.parts.server.commit' "$tuple")
version=$(jq -er '.parts.server.version' "$tuple")
artifact=$(jq -er '.parts.server.linux_archive.artifact_id' "$tuple")
run=$(jq -er '.parts.server.linux_archive.run_id' "$tuple")
digest=$(jq -er '.parts.server.linux_archive.sha256' "$tuple")

metadata=$(gh api "repos/$repo/actions/artifacts/$artifact")
if ! jq -e --arg commit "$commit" --arg run "$run" '
  .expired == false and .workflow_run.head_sha == $commit and (.workflow_run.id | tostring) == $run
' <<<"$metadata" >/dev/null; then
  echo "Server artifact $artifact does not match run $run at $commit, or has expired" >&2
  exit 1
fi

scratch=$(mktemp -d)
trap 'rm -rf "$scratch"' EXIT
gh api "repos/$repo/actions/artifacts/$artifact/zip" >"$scratch/artifact.zip"
name="harklight-server-$version-linux-x86_64"
package="$scratch/$name.tar.gz"
unzip -p "$scratch/artifact.zip" "$name.tar.gz" >"$package"
printf '%s  %s\n' "$digest" "$package" | sha256sum --check
build_info=$(tar -xOzf "$package" "$name/BUILD_INFO")
if ! grep -Fxq "source_commit=$commit" <<<"$build_info" || ! grep -Fxq "version=$version" <<<"$build_info"; then
  echo "Server package BUILD_INFO does not match $version at $commit" >&2
  exit 1
fi

manifest=priv/harklight-web/manifest.json
expected=$(gh api "repos/$repo/contents/$manifest?ref=$commit" --jq .content | base64 -d)
bundled=$(tar -xOzf "$package" "$name/lib/attention_server-$version/$manifest")
if ! jq -e --argjson bundled "$bundled" '
  .source_commit != null and .api_version != null and
  .source_commit == $bundled.source_commit and .api_version == $bundled.api_version and
  .archive_sha256 == $bundled.archive_sha256
' <<<"$expected" >/dev/null; then
  echo "Bundled Web manifest does not match Server $commit" >&2
  exit 1
fi

mkdir -p "$out"
cp "$package" "$out/"
jq -n --arg artifact "$artifact" --arg run "$run" --arg digest "$digest" \
  --arg commit "$commit" --arg version "$version" --argjson web "$bundled" \
  '{artifact_id:$artifact,run_id:$run,sha256:$digest,source_commit:$commit,version:$version,bundled_web:$web}'
