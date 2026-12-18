/**
 * Fallback installer that builds from source on the laptop, served at /install-source:
 *   curl -fsSL https://<relay>/install-source | sh -s -- <LINK-CODE>
 * For when the prebuilt bundle (/install) doesn't work on a machine. It uses the laptop's own Node
 * (22+) and tmux when present; otherwise it downloads Node from nodejs.org (checksum-verified, no
 * sudo) and installs tmux (and, on Linux, compilers for node-pty) with the system package manager.
 */
const sq = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;
export const SOURCE_NODE_VERSION = "22.23.4";

export function installSourceScript(relay: string, repo: string | null): string {
  return `#!/bin/sh
# remote-assistant: install from source (fallback), served by ${relay}. Source: relay/src/install-source.ts
set -eu

RELAY=${sq(relay)}
REPO=${sq(repo ?? "")}
NODE_V=${SOURCE_NODE_VERSION}
NODE_DIST="\${RA_NODE_DIST:-https://nodejs.org/dist}"
SOURCE_URL="\${RA_SOURCE_URL:-}"
CODE="\${1:-}"
PAIR="\${2:-}"  # optional: pairing token from the browser that created the command
RAH="$HOME/.remote-assistant"

say() { printf '%s\\n' "$*"; }
die() { printf 'remote-assistant install: %s\\n' "$*" >&2; exit 1; }

case "$(uname -s)" in Darwin) os=darwin ;; Linux) os=linux ;; *) die "unsupported system: $(uname -s) (macOS and Linux for now)" ;; esac
case "$(uname -m)" in arm64|aarch64) arch=arm64 ;; x86_64|amd64) arch=x64 ;; *) die "unsupported processor: $(uname -m)" ;; esac
command -v curl >/dev/null 2>&1 || die "curl is required"
command -v tar >/dev/null 2>&1 || die "tar is required"
if command -v shasum >/dev/null 2>&1; then sha256() { shasum -a 256 "$1" | cut -d' ' -f1; }
elif command -v sha256sum >/dev/null 2>&1; then sha256() { sha256sum "$1" | cut -d' ' -f1; }
else die "shasum or sha256sum is required"; fi
if [ "$(id -u)" = 0 ]; then SUDO=""; elif command -v sudo >/dev/null 2>&1; then SUDO="sudo"; else SUDO="-"; fi

say "remote-assistant: installing from source ($os-$arch)"

# ---- system packages: tmux (+ compilers for node-pty on Linux) ----
need_tmux=0; command -v tmux >/dev/null 2>&1 || need_tmux=1
need_build=0
if [ "$os" = linux ]; then for t in make g++ python3; do command -v "$t" >/dev/null 2>&1 || need_build=1; done; fi
if [ "$need_tmux" = 1 ] || [ "$need_build" = 1 ]; then
  if [ "$os" = darwin ]; then
    command -v brew >/dev/null 2>&1 || die "tmux is needed: install Homebrew (https://brew.sh), then run this again"
    say "  installing tmux with Homebrew"
    brew install tmux >/dev/null
  else
    [ "$SUDO" = "-" ] && die "please install: tmux make g++ python3 (no sudo available), then run this again"
    pkgs=""
    if command -v apt-get >/dev/null 2>&1; then
      [ "$need_tmux" = 1 ] && pkgs="$pkgs tmux"; [ "$need_build" = 1 ] && pkgs="$pkgs build-essential python3"
      say "  installing$pkgs (apt; may ask for your password)"
      $SUDO apt-get update -qq >/dev/null && $SUDO env DEBIAN_FRONTEND=noninteractive apt-get install -y -qq $pkgs >/dev/null
    elif command -v dnf >/dev/null 2>&1 || command -v yum >/dev/null 2>&1; then
      pm=$(command -v dnf >/dev/null 2>&1 && echo dnf || echo yum)
      [ "$need_tmux" = 1 ] && pkgs="$pkgs tmux"; [ "$need_build" = 1 ] && pkgs="$pkgs gcc-c++ make python3"
      say "  installing$pkgs ($pm; may ask for your password)"
      $SUDO $pm install -y -q $pkgs >/dev/null
    elif command -v pacman >/dev/null 2>&1; then
      [ "$need_tmux" = 1 ] && pkgs="$pkgs tmux"; [ "$need_build" = 1 ] && pkgs="$pkgs base-devel python"
      say "  installing$pkgs (pacman; may ask for your password)"
      $SUDO pacman -S --noconfirm --needed $pkgs >/dev/null
    elif command -v zypper >/dev/null 2>&1; then
      [ "$need_tmux" = 1 ] && pkgs="$pkgs tmux"; [ "$need_build" = 1 ] && pkgs="$pkgs gcc-c++ make python3"
      say "  installing$pkgs (zypper; may ask for your password)"
      $SUDO zypper -n install $pkgs >/dev/null
    else
      die "please install tmux, make, g++ and python3 with your package manager, then run this again"
    fi
  fi
fi
TMUX_PATH=$(command -v tmux) || die "tmux didn't install"

# ---- Node.js 22+: the laptop's own, else the official build in ~/.remote-assistant (no sudo) ----
NODE=""
if command -v node >/dev/null 2>&1 && [ "$(node -p 'process.versions.node.split(".")[0]' 2>/dev/null || echo 0)" -ge 22 ]; then
  NODE=$(command -v node)
  say "  using Node $(node -v)"
else
  pkg="node-v$NODE_V-$os-$arch"
  say "  downloading Node $NODE_V from $NODE_DIST"
  tmpn=$(mktemp -d)
  curl -fsSL "$NODE_DIST/v$NODE_V/SHASUMS256.txt" -o "$tmpn/SUMS" || die "couldn't download Node checksums"
  curl -fsSL "$NODE_DIST/v$NODE_V/$pkg.tar.gz" -o "$tmpn/$pkg.tar.gz" || die "couldn't download Node"
  want=$(awk -v f="$pkg.tar.gz" '$2 == f { print $1 }' "$tmpn/SUMS")
  [ -n "$want" ] && [ "$want" = "$(sha256 "$tmpn/$pkg.tar.gz")" ] || die "Node checksum mismatch"
  mkdir -p "$RAH"
  rm -rf "$RAH/node-v$NODE_V"
  tar -xzf "$tmpn/$pkg.tar.gz" -C "$tmpn" && mv "$tmpn/$pkg" "$RAH/node-v$NODE_V"
  rm -rf "$tmpn"
  NODE="$RAH/node-v$NODE_V/bin/node"
fi
PATH="$(dirname "$NODE"):$PATH"; export PATH

# ---- the app: latest release's source (or main), built here ----
if [ -z "$SOURCE_URL" ]; then
  [ -n "$REPO" ] || die "this relay has no source repository configured (RA_RELEASE_REPO)"
  tag=$(curl -fsSL "https://api.github.com/repos/$REPO/releases/latest" 2>/dev/null | sed -n 's/.*"tag_name": *"\\([^"]*\\)".*/\\1/p' | head -n 1)
  if [ -n "$tag" ]; then SOURCE_URL="https://github.com/$REPO/archive/refs/tags/$tag.tar.gz"; else SOURCE_URL="https://github.com/$REPO/archive/refs/heads/main.tar.gz"; fi
fi
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT INT TERM
say "  downloading source: $SOURCE_URL"
curl -fsSL "$SOURCE_URL" -o "$work/src.tar.gz" || die "couldn't download the source"
mkdir -p "$work/src" && tar -xzf "$work/src.tar.gz" -C "$work/src"
top=$(ls "$work/src" | head -n 1)
[ -f "$work/src/$top/package.json" ] || die "unexpected source archive"
say "  building (npm ci + compile; a few minutes)"
(cd "$work/src/$top" && npm ci --no-audit --no-fund --loglevel=error >/dev/null && npm run build:server >/dev/null) || die "the build failed (see above)"
mkdir -p "$RAH"
rm -rf "$RAH/source.new" && mv "$work/src/$top" "$RAH/source.new"
rm -rf "$RAH/source" && mv "$RAH/source.new" "$RAH/source"

# ---- the ra command ----
mkdir -p "$HOME/.local/bin"
rm -f "$HOME/.local/bin/ra"
cat > "$HOME/.local/bin/ra" <<LAUNCHER
#!/bin/sh
# remote-assistant (installed from source)
RA_TMUX_BIN='$TMUX_PATH' RA_SOURCE_DIR='$RAH/source' exec '$NODE' '$RAH/source/dist/cli.js' "\\$@"
LAUNCHER
chmod +x "$HOME/.local/bin/ra"
say "  installed: $HOME/.local/bin/ra"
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

RA="$HOME/.local/bin/ra"
if [ -z "$CODE" ]; then
  if [ -f "$RAH/cloud.json" ]; then
    say "  updated; restarting the daemon"
    "$RA" service install >/dev/null 2>&1 || say "  (restart it with: ra service restart)"
  else
    say ""; say "Next: ra setup --relay $RELAY"
  fi
  exit 0
fi
set -- setup --relay "$RELAY" --link-code "$CODE"
if [ -n "$PAIR" ]; then set -- "$@" --pair-token "$PAIR"; fi
[ "\${RA_INSTALL_NO_SERVICE:-}" = 1 ] && set -- "$@" --no-service
say ""
if (exec </dev/tty) 2>/dev/null; then exec "$RA" "$@" </dev/tty; else exec "$RA" "$@"; fi
`;
}
