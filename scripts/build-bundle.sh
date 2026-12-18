#!/usr/bin/env bash
# Packs a self-contained release for one platform: build/release/ra-<target>.tar.gz
#   scripts/build-bundle.sh <darwin-arm64|darwin-x64|linux-arm64|linux-x64>
# Needs: `npm run build:server` done, and build/tmux-<target>/tmux (scripts/build-tmux*.sh).
# Linux targets build node-pty inside Docker (node:22-bullseye) unless already on that platform.
#
# Bundle layout (top folder "ra"):  VERSION  bin/ra  bin/tmux  node/bin/node  app/{dist,node_modules,package.json}
set -euo pipefail

TARGET="${1:?target}"
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT"
VERSION="${RA_VERSION:-$(node -p "require('./package.json').version")}"
NODE_V="${NODE_VERSION:-22.23.4}"
STAGE="$ROOT/build/stage-$TARGET"
B="$STAGE/ra"
mkdir -p "$ROOT/build/release"
rm -rf "$STAGE"
mkdir -p "$B/bin" "$B/node/bin" "$B/app"

[ -f dist/cli.js ] || { echo "run npm run build:server first" >&2; exit 1; }
[ -x "build/tmux-$TARGET/tmux" ] || { echo "missing build/tmux-$TARGET/tmux" >&2; exit 1; }

sha256() { if command -v sha256sum >/dev/null; then sha256sum "$1" | cut -d' ' -f1; else shasum -a 256 "$1" | cut -d' ' -f1; fi; }

echo "== node $NODE_V ($TARGET)"
NODE_PKG="node-v$NODE_V-$TARGET"
CACHE="$ROOT/build/cache"; mkdir -p "$CACHE"
[ -f "$CACHE/$NODE_PKG.tar.gz" ] || curl -fsSL "https://nodejs.org/dist/v$NODE_V/$NODE_PKG.tar.gz" -o "$CACHE/$NODE_PKG.tar.gz"
curl -fsSL "https://nodejs.org/dist/v$NODE_V/SHASUMS256.txt" -o "$CACHE/SHASUMS256-$NODE_V.txt"
want="$(awk -v f="$NODE_PKG.tar.gz" '$2 == f { print $1 }' "$CACHE/SHASUMS256-$NODE_V.txt")"
[ -n "$want" ] && [ "$want" = "$(sha256 "$CACHE/$NODE_PKG.tar.gz")" ] || { echo "node checksum mismatch" >&2; exit 1; }
tar -xzf "$CACHE/$NODE_PKG.tar.gz" -C "$STAGE" "$NODE_PKG/bin/node" "$NODE_PKG/LICENSE"
mv "$STAGE/$NODE_PKG/bin/node" "$B/node/bin/node"
mv "$STAGE/$NODE_PKG/LICENSE" "$B/node/LICENSE"
rm -rf "$STAGE/$NODE_PKG"

echo "== app $VERSION"
cp -R dist "$B/app/dist"
cp package.json package-lock.json "$B/app/"
host="$(uname -s | tr 'A-Z' 'a-z')-$(uname -m | sed -e 's/aarch64/arm64/' -e 's/x86_64/x64/')"
case "$TARGET" in
  darwin-*)
    # node-pty ships prebuilt binaries for both Mac architectures.
    (cd "$B/app" && npm ci --omit=dev --no-audit --no-fund --loglevel=error >/dev/null) ;;
  linux-*)
    if [ "$host" = "$TARGET" ] && [ -z "${RA_FORCE_DOCKER:-}" ]; then
      (cd "$B/app" && npm ci --omit=dev --no-audit --no-fund --loglevel=error >/dev/null)
    else
      plat="linux/${TARGET#linux-}"; plat="${plat/x64/amd64}"
      # bullseye: glibc 2.31, so the compiled node-pty runs on most current distributions.
      docker run --rm --platform "$plat" -v "$B/app":/app -w /app node:22-bullseye \
        sh -c "npm ci --omit=dev --no-audit --no-fund --loglevel=error >/dev/null && chown -R $(id -u):$(id -g) node_modules"
    fi ;;
esac
# Keep only this platform's node-pty binaries.
if [ -d "$B/app/node_modules/node-pty/prebuilds" ]; then
  for d in "$B/app/node_modules/node-pty/prebuilds"/*; do [ "$(basename "$d")" = "$TARGET" ] || rm -rf "$d"; done
fi
rm -rf "$B/app/node_modules/node-pty/deps" "$B/app/node_modules/node-pty/src" "$B/app/node_modules/node-pty/third_party"

echo "== tmux"
cp "build/tmux-$TARGET/tmux" "$B/bin/tmux"

cat > "$B/bin/ra" <<'LAUNCHER'
#!/bin/sh
# remote-assistant launcher: runs the bundled Node with the bundled tmux.
self=$0
while [ -L "$self" ]; do
  link=$(readlink "$self")
  case $link in /*) self=$link ;; *) self=$(dirname "$self")/$link ;; esac
done
d=$(cd "$(dirname "$self")/.." && pwd -P)
if [ "$(uname -s)" = Linux ] && [ -z "${TERMINFO_DIRS:-}" ]; then
  TERMINFO_DIRS=/etc/terminfo:/lib/terminfo:/usr/share/terminfo:/usr/lib/terminfo; export TERMINFO_DIRS
fi
RA_BUNDLE_DIR=$d RA_TMUX_BIN=$d/bin/tmux exec "$d/node/bin/node" "$d/app/dist/cli.js" "$@"
LAUNCHER
chmod +x "$B/bin/ra" "$B/bin/tmux" "$B/node/bin/node"
echo "$VERSION" > "$B/VERSION"

OUT="$ROOT/build/release/ra-$TARGET.tar.gz"
# No macOS/Docker extended attributes in the archive (they make GNU tar print warnings).
COPYFILE_DISABLE=1 tar --no-xattrs -C "$STAGE" -czf "$OUT" ra
echo "built $OUT ($(du -h "$OUT" | cut -f1))"
