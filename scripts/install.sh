#!/data/data/com.termux/files/usr/bin/bash
# ==============================================================================
# PhonixPaaS - Automated 1-Command Phone Setup Script
# Turns any Android device running Termux into a battery-aware personal PaaS
# ==============================================================================

set -e

echo "🔥 [PhonixPaaS] Starting installation on Android (Termux)..."

# 1. Update Termux Packages
echo "📦 Updating package repositories..."
pkg update -y && pkg upgrade -y

# 2. Install essential runtimes & tools
echo "⚙️ Installing Node.js, Git, and Termux:API..."
pkg install -y nodejs git termux-api openssh || pkg install -y nodejs git openssh

# Optional: Install cloudflared if available in Termux repo for public HTTPS URLs
pkg install -y cloudflared 2>/dev/null || echo "ℹ️ Optional: install cloudflared later for public HTTPS links."

# 3. Prevent Android from putting CPU to sleep
echo "🔋 Acquiring Android wake lock..."
if command -v termux-wake-lock >/dev/null 2>&1; then
    termux-wake-lock || true
fi

# 4. Clone or update PhonixPaaS repository
INSTALL_DIR="$HOME/phonix-paas"
if [ -d "$INSTALL_DIR/.git" ]; then
    echo "🔄 Existing installation found. Pulling latest updates..."
    cd "$INSTALL_DIR"
    git pull --ff-only || true
else
    echo "📥 Cloning PhonixPaaS repository..."
    git clone https://github.com/Garv00889/PhonixPaaS.git "$INSTALL_DIR"
    cd "$INSTALL_DIR"
fi

# 5. Install production dependencies (~3MB)
echo "📦 Installing npm dependencies..."
npm install --omit=dev --no-audit --no-fund

# 6. Setup auto-start on device reboot (Termux:Boot)
BOOT_DIR="$HOME/.termux/boot"
mkdir -p "$BOOT_DIR"
cat << 'EOF' > "$BOOT_DIR/phonix-boot.sh"
#!/data/data/com.termux/files/usr/bin/bash
command -v termux-wake-lock >/dev/null 2>&1 && termux-wake-lock || true
cd "$HOME/phonix-paas"
node server.js > "$HOME/phonix-boot.log" 2>&1 &
EOF
chmod +x "$BOOT_DIR/phonix-boot.sh"

# 7. Discover phone IP address
IP_ADDR=$(ip -4 addr show wlan0 2>/dev/null | awk '/inet /{print $2}' | cut -d/ -f1 | head -n1)
if [ -z "$IP_ADDR" ]; then
    IP_ADDR=$(ifconfig wlan0 2>/dev/null | awk '/inet /{print $2}' | head -n1 || echo "localhost")
fi

echo ""
echo "=================================================================="
echo " 🎉 PhonixPaaS successfully installed!"
echo "=================================================================="
echo ""
echo "🚀 To start PhonixPaaS right now, run:"
echo "   cd ~/phonix-paas && npm start"
echo ""
echo "🔁 Or enable 24/7 background autostart:"
echo "   bash ~/phonix-paas/scripts/setup-autostart.sh"
echo ""
echo "📱 Open this link on your Phone or Laptop browser (same Wi-Fi):"
echo "   http://${IP_ADDR:-localhost}:4000"
echo ""
echo "🔋 Tip: Disable Android Battery Optimization for Termux in Settings"
echo "=================================================================="
