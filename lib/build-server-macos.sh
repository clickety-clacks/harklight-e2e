#!/usr/bin/env bash
# Build a Server package folder on a Mac from a harklight-server checkout. Mac legs run this build of the
# commit under test, because Server release packages are Linux builds.
#   lib/build-server-macos.sh <server checkout> <output folder>
# Taken from harklight-app e2e/lib/build-server.sh (same layout as a release package and as
# harklight-server's scripts/history-continuity/source-fixture.sh), so the stack fixture can start it.
set -euo pipefail
source_dir=$(cd "${1:?server checkout}" && pwd -P)
package=${2:?output folder}
mkdir -p "$(dirname "$package")"
package=$(cd "$(dirname "$package")" && pwd -P)/$(basename "$package")
cd "$source_dir"
export MIX_ENV=prod ATTENTION_SERVER_ENABLE=0
mix local.hex --force --if-missing >/dev/null
mix local.rebar --force --if-missing >/dev/null
mix deps.get --only prod
mix release attention_server --path "$package" --overwrite
install -m 755 scripts/harklight "$package/bin/harklight"
install -m 755 scripts/bootstrap.sh "$package/bin/harklight-bootstrap"
for optional in install-release.sh:harklight-release-install check-store-compatibility.py:harklight-check-store \
                start-server-checked.sh:harklight-start-server-checked; do
    if [[ -f "scripts/${optional%%:*}" ]]; then
        install -m 755 "scripts/${optional%%:*}" "$package/bin/${optional##*:}"
    fi
done
if [[ -f scripts/build-skills.sh ]]; then
    scripts/build-skills.sh "$package/skills"
fi
if [[ -d scripts/e2e-stack ]]; then
    mkdir -p "$package/fixtures/e2e-stack"
    install -m 755 scripts/e2e-stack/stack "$package/fixtures/e2e-stack/stack"
fi
# The store format lines (relay_store_format, auth_generation) as this commit's build-package.sh writes them:
# the fixture's upgrade runs the store converter by them, as it does for a release package.
printf 'product=Harklight Server\nversion=%s\n%bsource_commit=%s\nbuild_system=%s\n' \
    "$(sed -n 's/^version=//p' scripts/build-package.sh)" \
    "$(sed -n "s/^ *printf '\(relay_store_format=[^']*\)'.*/\1/p" scripts/build-package.sh)" \
    "$(git rev-parse HEAD)" "$(uname -srm)" > "$package/BUILD_INFO"
printf '%s\n' "$package"
