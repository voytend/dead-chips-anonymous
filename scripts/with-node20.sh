#!/usr/bin/env bash
# Use project-local Node 20 (for Playwright / modern tooling).
# Server still runs fine on system Node 18; this is for tests that need 20+.
NODE20_HOME="${NODE20_HOME:-$HOME/.local/share/node-20}"
if [ ! -x "$NODE20_HOME/bin/node" ]; then
  echo "Node 20 not found at $NODE20_HOME" >&2
  echo "Install with:" >&2
  echo "  mkdir -p $NODE20_HOME && curl -fsSL https://nodejs.org/dist/v20.18.1/node-v20.18.1-linux-x64.tar.xz | tar -xJ -C $NODE20_HOME --strip-components=1" >&2
  exit 1
fi
export PATH="$NODE20_HOME/bin:$PATH"
echo "Node $(node --version) (from $NODE20_HOME)"
exec "$@"
