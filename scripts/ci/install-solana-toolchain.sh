#!/usr/bin/env bash
# Installs the pinned Solana toolchain on a Linux x86_64 CI runner: the Solana
# CLI (Agave), platform-tools, the Anchor CLI and Surfpool. Each download is
# checked against the SHA-256 GitHub publishes for it, and whatever is already
# installed (from the CI cache) is kept. The versions match anchor/Anchor.toml's
# [toolchain] and the README.
#
# Unpacked with tar rather than through the official installers: agave-install
# can't unpack the 4.1.2 archive ("failed to iterate over archive"), and
# cargo-build-sbf would otherwise look up platform-tools on GitHub at build time.
#
#   bash scripts/ci/install-solana-toolchain.sh
set -euo pipefail

SOLANA_VERSION=4.1.2
SOLANA_SHA256=5991d027a686eb419a709a479178b33eb83501e8a2bfbf599a81a286bfcbf770
PLATFORM_TOOLS_VERSION=v1.57
PLATFORM_TOOLS_SHA256=b0f7af104adf726fff2a6a09ea2eb2f2d2965c92295f4d7388c08d140e0c2b00
ANCHOR_VERSION=1.2.2
ANCHOR_SHA256=e2c35a973bcfe476f3a89b120e99820f917229faf33d3e71f6625bd94199e741
SURFPOOL_VERSION=1.7.0
SURFPOOL_SHA256=5bef2b0b186a74622508f104b6d2e4e2db040932b6d8f3a811172e241f802a63

BIN="$HOME/.local/bin"
SOLANA_INSTALL="$HOME/.local/share/solana/install"
SOLANA_RELEASE="$SOLANA_INSTALL/releases/$SOLANA_VERSION"
PLATFORM_TOOLS="$HOME/.cache/solana/$PLATFORM_TOOLS_VERSION/platform-tools"

tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT

# fetch <url> <sha256> <file>: downloads, then refuses anything but the expected bytes.
fetch() {
  curl --fail --silent --show-error --location --retry 5 --retry-all-errors \
    --output "$3" "$1"
  echo "$2  $3" | sha256sum --check --quiet
}

mkdir -p "$BIN" "$SOLANA_INSTALL/releases"

if [ ! -x "$SOLANA_RELEASE/solana-release/bin/solana" ]; then
  fetch "https://release.anza.xyz/v$SOLANA_VERSION/solana-release-x86_64-unknown-linux-gnu.tar.bz2" \
    "$SOLANA_SHA256" "$tmp/solana.tar.bz2"
  mkdir -p "$SOLANA_RELEASE"
  tar -xjf "$tmp/solana.tar.bz2" -C "$SOLANA_RELEASE"
fi
ln -sfn "$SOLANA_RELEASE/solana-release" "$SOLANA_INSTALL/active_release"

if [ ! -x "$PLATFORM_TOOLS/rust/bin/rustc" ]; then
  fetch "https://github.com/anza-xyz/platform-tools/releases/download/$PLATFORM_TOOLS_VERSION/platform-tools-linux-x86_64.tar.bz2" \
    "$PLATFORM_TOOLS_SHA256" "$tmp/platform-tools.tar.bz2"
  mkdir -p "$PLATFORM_TOOLS"
  tar -xjf "$tmp/platform-tools.tar.bz2" -C "$PLATFORM_TOOLS"
fi

if ! "$BIN/anchor" --version 2>/dev/null | grep -qx "anchor-cli $ANCHOR_VERSION"; then
  fetch "https://github.com/solana-foundation/anchor/releases/download/v$ANCHOR_VERSION/anchor-$ANCHOR_VERSION-x86_64-unknown-linux-gnu" \
    "$ANCHOR_SHA256" "$tmp/anchor"
  install -m 755 "$tmp/anchor" "$BIN/anchor"
fi

if ! "$BIN/surfpool" --version 2>/dev/null | grep -qx "surfpool $SURFPOOL_VERSION"; then
  fetch "https://github.com/solana-foundation/surfpool/releases/download/v$SURFPOOL_VERSION/surfpool-linux-x64.tar.gz" \
    "$SURFPOOL_SHA256" "$tmp/surfpool.tar.gz"
  tar -xzf "$tmp/surfpool.tar.gz" -C "$tmp" surfpool
  install -m 755 "$tmp/surfpool" "$BIN/surfpool"
fi

# Later steps of the same GitHub Actions job find the tools on PATH.
if [ -n "${GITHUB_PATH:-}" ]; then
  echo "$BIN" >>"$GITHUB_PATH"
  echo "$SOLANA_INSTALL/active_release/bin" >>"$GITHUB_PATH"
fi

export PATH="$BIN:$SOLANA_INSTALL/active_release/bin:$PATH"
solana --version
cargo-build-sbf --version | head -1
anchor --version
surfpool --version
