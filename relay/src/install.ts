/**
 * The one-line installer, served at /install:
 *   curl -fsSL https://<relay>/install | sh -s -- <LINK-CODE>
 * Downloads the release bundle for this OS/CPU, checks its SHA-256 against the release's checksum
 * list, installs into ~/.remote-assistant/app (no sudo), puts `ra` in ~/.local/bin and runs
 * `ra setup` with the relay and the pre-approved link code.
 */
const sq = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`; // POSIX single-quote

export function installScript(relay: string, releaseBase: string | null): string {
  return `#!/bin/sh
# remote-assistant installer, served by ${relay}
# Installs into ~/.remote-assistant/app and ~/.local/bin (no sudo). Source: relay/src/install.ts
set -eu

RELAY=${sq(relay)}
BASE="\${RA_INSTALL_BASE:-${releaseBase ? releaseBase.replace(/["`$\\]/g, "") : ""}}"
CODE="\${1:-}"
PAIR="\${2:-}"  # optional: pairing token from the browser that created the command

say() { printf '%s\\n' "$*"; }
die() { printf 'remote-assistant install: %s\\n' "$*" >&2; exit 1; }
# Problems with the prebuilt bundle: point at the build-from-source installer (same code works).
die_bundle() {
  printf 'remote-assistant install: %s\\n' "$*" >&2
  printf '\\nThe prebuilt bundle did not work here. Install from source instead (same code):\\n  curl -fsSL %s/install-source | sh -s -- %s %s\\n' "$RELAY" "$CODE" "$PAIR" >&2
  exit 1
}

[ -n "$BASE" ] || die "this relay has no release configured (its owner needs to set RA_RELEASE_REPO)"
case "$(uname -s)" in
  Darwin) os=darwin ;;
  Linux) os=linux ;;
  *) die "unsupported system: $(uname -s) (macOS and Linux for now; Windows is planned)" ;;
esac
case "$(uname -m)" in
  arm64|aarch64) arch=arm64 ;;
  x86_64|amd64) arch=x64 ;;
  *) die_bundle "no prebuilt bundle for this processor: $(uname -m)" ;;
esac
target="$os-$arch"
asset="ra-$target.tar.gz"

command -v curl >/dev/null 2>&1 || die "curl is required"
command -v tar >/dev/null 2>&1 || die "tar is required"
if command -v shasum >/dev/null 2>&1; then sha256() { shasum -a 256 "$1" | cut -d' ' -f1; }
elif command -v sha256sum >/dev/null 2>&1; then sha256() { sha256sum "$1" | cut -d' ' -f1; }
else die "shasum or sha256sum is required"; fi

APP="$HOME/.remote-assistant/app"
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT INT TERM

say "remote-assistant: installing for $target"
curl -fsSL "$BASE/SHA256SUMS" -o "$tmp/SHA256SUMS" || die_bundle "couldn't download the checksum list from $BASE"
curl -fSL --progress-bar "$BASE/$asset" -o "$tmp/$asset" || die_bundle "couldn't download $asset"
expected=$(awk -v a="$asset" '$2 == a || $2 == "*" a { print $1 }' "$tmp/SHA256SUMS")
[ -n "$expected" ] || die_bundle "no prebuilt bundle for $target in the release"
actual=$(sha256 "$tmp/$asset")
[ "$expected" = "$actual" ] || die "checksum mismatch for $asset, not installing it"
say "  verified sha256 $actual"

tar -xzf "$tmp/$asset" -C "$tmp"
version=$(cat "$tmp/ra/VERSION")
case "$version" in ''|*[!0-9A-Za-z._-]*) die "the release has an invalid version" ;; esac
mkdir -p "$APP/versions"
rm -rf "$APP/versions/$version"
mv "$tmp/ra" "$APP/versions/$version"
rm -f "$APP/current"
ln -s "versions/$version" "$APP/current"
printf '{"base":"%s","target":"%s"}\\n' "$BASE" "$target" > "$APP/install.json"
mkdir -p "$HOME/.local/bin"
ln -sf "$APP/current/bin/ra" "$HOME/.local/bin/ra"
"$APP/current/bin/ra" version >/dev/null 2>&1 || die_bundle "the bundled program doesn't run on this machine"
say "  installed version $version"

# Put ~/.local/bin on PATH for new terminals (one marked line, only if missing).
case ":$PATH:" in
  *":$HOME/.local/bin:"*) ;;
  *)
    case "$(basename "\${SHELL:-sh}")" in
      zsh) rc="$HOME/.zshrc" ;;
      bash) if [ "$os" = darwin ]; then rc="$HOME/.bash_profile"; else rc="$HOME/.bashrc"; fi ;;
      *) rc="$HOME/.profile" ;;
    esac
    grep -q 'remote-assistant PATH' "$rc" 2>/dev/null || printf '\\nexport PATH="$HOME/.local/bin:$PATH"  # remote-assistant PATH\\n' >> "$rc"
    say "  added ~/.local/bin to PATH in $rc (for new terminals)"
    ;;
esac

RA="$APP/current/bin/ra"
if [ -z "$CODE" ]; then
  say ""
  say "Next: $RA setup --relay $RELAY"
  exit 0
fi
set -- setup --relay "$RELAY" --link-code "$CODE"
if [ -n "$PAIR" ]; then set -- "$@" --pair-token "$PAIR"; fi
[ "\${RA_INSTALL_NO_SERVICE:-}" = 1 ] && set -- "$@" --no-service
say ""
# Run setup on the terminal (this script itself arrived on stdin via curl | sh).
if (exec </dev/tty) 2>/dev/null; then exec "$RA" "$@" </dev/tty; else exec "$RA" "$@"; fi
`;
}
