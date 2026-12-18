#!/usr/bin/env bash
# remote-assistant installer: build, put `ra` on PATH, then run the guided setup.
#   ./install.sh            interactive
#   ./install.sh --yes      accept all defaults
set -euo pipefail
cd "$(dirname "$0")"

bold=$'\e[1m'; red=$'\e[31m'; green=$'\e[32m'; dim=$'\e[2m'; off=$'\e[0m'
step() { printf '\n%s==>%s %s\n' "$bold" "$off" "$1"; }
die()  { printf '%s✗ %s%s\n' "$red" "$1" "$off" >&2; exit 1; }

case "$(uname)" in Darwin|Linux) ;; *) echo "${dim}Note: only macOS (launchd) and Linux (systemd) are supported; Windows is planned.${off}" ;; esac

step "Checking Node.js"
if ! command -v node >/dev/null || (( $(node -p 'process.versions.node.split(".")[0]') < 22 )); then
  if command -v brew >/dev/null; then
    read -r -p "Node.js 22+ is required. Install with Homebrew? [Y/n] " a
    [[ "${a:-y}" =~ ^[Yy] ]] || die "Install Node.js 22+ and re-run."
    brew install node@22 && brew link --overwrite --force node@22
  else
    die "Install Node.js 22+ (https://nodejs.org) and re-run."
  fi
fi
echo "${green}✓${off} node $(node -v)"

step "Installing dependencies"
npm install --no-audit --no-fund --loglevel=error >/dev/null
echo "${green}✓${off} dependencies"

step "Building"
npm run --silent build >/dev/null
echo "${green}✓${off} built"

step "Installing the ra command"
if ! npm link --loglevel=error >/dev/null 2>&1; then
  die "npm link failed (global npm folder not writable?). Try: sudo npm link, or set an npm prefix in your home dir."
fi
command -v ra >/dev/null || die "ra is not on PATH; add $(npm prefix -g)/bin to PATH."
echo "${green}✓${off} $(command -v ra)"

exec ra setup "$@"
