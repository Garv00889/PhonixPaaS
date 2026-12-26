#!/data/data/com.termux/files/usr/bin/bash
# ==============================================================================
# PhonixPaaS - Phone Server Connector for Android Termux
# Usage: bash scripts/connect-phone.sh <HUB_URL> <PAIR_TOKEN>
# ==============================================================================

set -e

HUB_URL="${1:-$PHONIX_HUB}"
PAIR_TOKEN="${2:-$PHONIX_TOKEN}"

if [ -z "$HUB_URL" ] || [ -z "$PAIR_TOKEN" ]; then
    echo "Usage: bash scripts/connect-phone.sh <HUB_URL> <PAIR_TOKEN>"
    echo "Example: bash scripts/connect-phone.sh http://192.168.1.10:4000 phx_abc123..."
    exit 1
fi

if ! command -v node >/dev/null 2>&1; then
    echo "📦 Installing Node.js & Git in Termux..."
    pkg update -y && pkg install -y nodejs-lts git termux-api || pkg install -y nodejs git
fi

if command -v termux-wake-lock >/dev/null 2>&1; then
    termux-wake-lock || true
fi

SCRIPT_DIR="$(cd "$(dirname "$0")/.." && pwd)"
if [ -f "$SCRIPT_DIR/agent/phonix-agent.js" ]; then
    exec node "$SCRIPT_DIR/agent/phonix-agent.js" --hub "$HUB_URL" --token "$PAIR_TOKEN"
else
    AGENT_DIR="$HOME/.phonix-agent"
    mkdir -p "$AGENT_DIR"
    curl -fsSL "${HUB_URL%/}/agent/phonix-agent.js" -o "$AGENT_DIR/phonix-agent.js"
    exec node "$AGENT_DIR/phonix-agent.js" --hub "$HUB_URL" --token "$PAIR_TOKEN"
fi
