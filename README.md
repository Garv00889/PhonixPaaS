# 🔥 PhonixPaaS

> **Personal Phone Cloud PaaS: Connect your Android phone (Termux) to a full Vercel/Render-style deployment dashboard.**

---

## 💡 3-Part Architecture

1. **Main Deploy Website (`server.js`, `public/`):**
   - Full PaaS workspace with **Projects Overview**, **Dedicated Project Detail Console** (Overview, Deployments & Snapshots, Build/Runtime Logs, `.env` Vault, Phone File Explorer & Editor, Domains & PIN Protection, Request Metrics, Settings), **Env Groups**, **Phone Nodes**, **Domains & Tunnels**, **Remote Termux Shell**, and **Activity Audit Log**.
2. **Your Personal Phone Server (`agent/phonix-agent.js` in Termux):**
   - Connects outbound via WebSocket (`/ws/phone-agent`) to the main website.
   - Stores all deployed website files, snapshots, and `.env` secrets inside your phone's storage (`~/phonix-projects/`).
   - Streams battery/temperature/RAM telemetry and executes builds, Node/Python/static apps, and remote shell commands.
   - **Phone On = Website Live · Phone Off = Website Down (`503`).**
3. **Deployed Websites (`/site/<id>/`, `<id>.localhost:4000`, Cloudflare HTTPS):**
   - Every deployed project gets a shareable link routed live to your phone—and immediately returns `503 Personal Phone Server Offline` when stopped or turned off from your phone.

---

## 🚀 Quick Start

```bash
npm install
npm start
```

1. Open `http://localhost:4000` (or your LAN/Cloudflare URL) and sign in (`admin@phonixpaas.io` / `AdminPassword2026!`).
2. Go to **Phone Nodes** $\to$ **+ Pair New Phone** and run the generated 1-line command in **Termux** on your Android phone.
3. Click **New Project**, choose your phone server, deploy from **Git**, **Folder / `.zip` Upload**, or **Template** with `.env` secrets, and share the live link with friends.
4. Type `off` (or press `Ctrl+C`) in Termux—or use `http://127.0.0.1:4550` on your phone—to turn off the phone server and take all hosted websites offline.

---

## 🧪 Tests

```bash
npm test
```

---

## 📄 License

MIT License
