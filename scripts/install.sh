#!/usr/bin/env bash
set -euo pipefail

HERMES_HOME_DIR="${1:-${HERMES_HOME:-$HOME/.hermes}}"
REPO_ROOT="$(cd "$(dirname "$0")/.." && pwd)"
PLUGIN_DST="$HERMES_HOME_DIR/plugins/usage-meter"
UI_DST="$HERMES_HOME_DIR/desktop-plugins/usage-meter"

mkdir -p "$PLUGIN_DST/dashboard" "$UI_DST"
cp -R "$REPO_ROOT/plugin/"* "$PLUGIN_DST/"
cp "$REPO_ROOT/desktop-plugin/plugin.js" "$UI_DST/plugin.js"

echo "Installed backend plugin to: $PLUGIN_DST"
echo "Installed desktop UI plugin to: $UI_DST"
echo ""
echo "Next steps:"
echo "  1. Enable the backend plugin on your default profile:"
echo "       hermes plugins enable usage-meter"
echo "  2. If Hermes Desktop launches under another profile <p>, also add 'usage-meter' to that profile's plugins.enabled."
echo "     (Tip: check logs/desktop.log for 'active key=<profile>')"
