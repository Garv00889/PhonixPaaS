const express = require('express');
const http = require('http');
const cors = require('cors');
const path = require('path');
const fs = require('fs');
const os = require('os');

const db = require('./lib/db');
const auth = require('./lib/auth');
const telemetry = require('./lib/telemetry');
const git = require('./lib/git');
const processManager = require('./lib/process-manager');
const tunnel = require('./lib/tunnel');
const ws = require('./lib/ws');
const archive = require('./lib/archive');
const envUtils = require('./lib/env-utils');
const phoneHub = require('./lib/phone-hub');
const proxy = require('./lib/proxy');

auth.ensureDefaultAdmin();

const app = express();
const PORT = parseInt(process.env.PORT || '4000', 10);

app.use(cors());

// Reverse proxy for hosted websites (/site/<id>/, <id>.localhost, and custom domains)
app.use(proxy.handleProxyRequest);

app.use(express.json({ limit: '60mb' }));

// Dashboard live WebSocket clients
const dashboardWsClients = new Set();
phoneHub.onDashboardEvent((event) => {
  const payload = JSON.stringify(event);
  for (const client of dashboardWsClients) {
    if (client.isOpen) client.sendText(payload);
    else dashboardWsClients.delete(client);
  }
});

function getRequestBaseUrl(req) {
  const proto = (req.headers['x-forwarded-proto'] || req.protocol || 'http').split(',')[0].trim();
  const host = req.headers['x-forwarded-host'] || req.headers.host || `localhost:${PORT}`;
  return `${proto}://${host}`;
}

function getShareUrlsForProject(project, req) {
  const mainTunnel = tunnel.getTunnelStatus();
  const reqOrigin = getRequestBaseUrl(req);
  const proxyPath = `/site/${project.id}/`;
  const localShareUrl = `${reqOrigin}${proxyPath}`;
  const publicTunnelShareUrl = (mainTunnel.active && mainTunnel.url)
    ? `${mainTunnel.url.replace(/\/+$/, '')}${proxyPath}`
    : null;
  const directTunnelUrl = project.publicUrl || null;
  const shareUrl = directTunnelUrl || publicTunnelShareUrl || localShareUrl;

  const hostnameOnly = (req.headers.host || 'localhost').split(':')[0];
  const hostPort = (req.headers.host || `localhost:${PORT}`).split(':')[1];
  const subdomainUrl = hostnameOnly === 'localhost' || hostnameOnly === '127.0.0.1'
    ? `http://${project.id}.localhost${hostPort ? ':' + hostPort : ''}/`
    : null;

  return {
    shareUrl,
    localShareUrl,
    publicTunnelShareUrl,
    directTunnelUrl,
    subdomainUrl,
    proxyPath
  };
}

function enrichProject(project, req) {
  const nodeId = project.nodeId || 'local';
  const isRemote = nodeId !== 'local';
  const node = isRemote ? db.getNodeById(nodeId) : null;
  const nodeOnline = isRemote ? phoneHub.isNodeOnline(nodeId) : true;
  const proc = isRemote
    ? phoneHub.getRemoteProjectState(project.id)
    : processManager.getProjectProcessStatus(project.id);

  let effectiveStatus = project.status || 'STOPPED';
  if (isRemote && !nodeOnline) {
    effectiveStatus = 'OFFLINE';
  } else if (proc.isRunning) {
    effectiveStatus = 'RUNNING';
  } else if (effectiveStatus === 'RUNNING') {
    effectiveStatus = 'STOPPED';
  }

  return {
    ...project,
    nodeId,
    nodeName: isRemote ? (node?.name || nodeId) : 'Local Host Node',
    nodeOnline,
    isRunning: proc.isRunning && nodeOnline,
    pid: proc.pid,
    uptimeSeconds: proc.uptimeSeconds,
    status: effectiveStatus,
    metrics: proxy.getProjectMetrics(project.id),
    ...getShareUrlsForProject(project, req)
  };
}

function buildPhoneAgentBundle() {
  const rootDir = __dirname;
  const sharedModules = [
    ['../lib/ws', path.join(rootDir, 'lib', 'ws.js')],
    ['../lib/archive', path.join(rootDir, 'lib', 'archive.js')],
    ['../lib/env-utils', path.join(rootDir, 'lib', 'env-utils.js')],
    ['../lib/static-runner', path.join(rootDir, 'lib', 'static-runner.js')]
  ];

  const defs = sharedModules.map(([modId, filePath]) => {
    const src = fs.readFileSync(filePath, 'utf8');
    return `__phonixDefine(${JSON.stringify(modId)}, function(require, module, exports) {\n${src}\n});`;
  }).join('\n\n');

  let agentSrc = fs.readFileSync(path.join(rootDir, 'agent', 'phonix-agent.js'), 'utf8');
  agentSrc = agentSrc.replace(/^#![^\n]*\n/, '');

  return `#!/usr/bin/env node
// PhonixPaaS Standalone Phone Server Agent (Zero-dependency Bundle)
const __phonixModules = {};
const __phonixCache = {};
function __phonixDefine(id, fn) { __phonixModules[id] = fn; }
function __phonixRequire(id) {
  if (__phonixModules[id]) {
    if (!__phonixCache[id]) {
      const m = { exports: {} };
      __phonixCache[id] = m;
      __phonixModules[id](__phonixRequire, m, m.exports);
    }
    return __phonixCache[id].exports;
  }
  return require(id);
}
__phonixRequire.main = require.main;

${defs}

(function(require, module, exports) {
${agentSrc}
})(__phonixRequire, module, exports);
`;
}

// ----------------------------------------------------
// CORE PAGE ROUTES
// ----------------------------------------------------
app.get(['/', '/index.html'], (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'index.html'));
});

app.get(['/landing', '/landing.html'], (req, res) => res.redirect('/'));

app.get('/login', (req, res) => {
  const token = auth.extractToken(req);
  const session = auth.verifySessionToken(token);
  if (session && !req.query.force && !req.query.redirect) {
    return res.redirect('/dashboard');
  }
  res.sendFile(path.join(__dirname, 'public', 'login.html'));
});

app.get(['/dashboard', '/dashboard.html'], auth.requireAuth, (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'dashboard.html'));
});

app.use(express.static(path.join(__dirname, 'public'), {
  index: false,
  etag: true,
  maxAge: '5m'
}));

// ----------------------------------------------------
// STANDALONE AGENT DOWNLOAD & 1-LINE TERMUX CONNECT SCRIPT
// ----------------------------------------------------
app.get('/agent/phonix-agent.js', (req, res) => {
  try {
    res.setHeader('Content-Type', 'application/javascript; charset=utf-8');
    res.send(buildPhoneAgentBundle());
  } catch (err) {
    res.status(500).send(`// Error generating agent bundle: ${err.message}`);
  }
});

app.get('/connect/:pairCode', (req, res) => {
  const node = db.getNodeByPairCode(req.params.pairCode);
  if (!node) {
    res.status(404).setHeader('Content-Type', 'text/plain; charset=utf-8');
    return res.send(`echo "❌ Invalid or expired PhonixPaaS pair code: ${req.params.pairCode}"\nexit 1\n`);
  }

  const baseUrl = getRequestBaseUrl(req);
  const script = `#!/usr/bin/env bash
set -e
echo ""
echo "=========================================================="
echo " 📱 PhonixPaaS Phone Server Connector"
echo " Node: ${node.name.replace(/"/g, '')}"
echo "=========================================================="

if ! command -v node >/dev/null 2>&1; then
  echo "📦 Installing Node.js and Git in Termux..."
  if command -v pkg >/dev/null 2>&1; then
    pkg update -y && pkg install -y nodejs-lts git termux-api || pkg install -y nodejs git
  else
    echo "❌ Node.js is required. Please install Node.js 18+ first."
    exit 1
  fi
fi

if command -v termux-wake-lock >/dev/null 2>&1; then
  termux-wake-lock || true
fi

AGENT_DIR="$HOME/.phonix-agent"
mkdir -p "$AGENT_DIR"
echo "⬇️ Downloading Phonix Phone Agent..."
curl -fsSL "${baseUrl}/agent/phonix-agent.js" -o "$AGENT_DIR/phonix-agent.js"
chmod +x "$AGENT_DIR/phonix-agent.js"

echo "🚀 Connecting phone to ${baseUrl}..."
exec node "$AGENT_DIR/phonix-agent.js" --hub "${baseUrl}" --token "${node.pairToken}"
`;

  res.setHeader('Content-Type', 'text/x-shellscript; charset=utf-8');
  res.send(script);
});

app.get('/api/health', (req, res) => {
  const nodes = phoneHub.listNodesWithStatus();
  const projects = db.getProjects();
  res.json({
    success: true,
    ok: true,
    uptime: Math.floor(process.uptime()),
    isTermux: telemetry.isTermux,
    onlinePhoneNodes: nodes.filter((n) => n.online).length,
    totalPhoneNodes: nodes.length,
    totalProjects: projects.length
  });
});

// ----------------------------------------------------
// AUTHENTICATION API ENDPOINTS
// ----------------------------------------------------
app.post('/api/auth/login', (req, res) => {
  try {
    const { email, password } = req.body;
    if (!email || !password) {
      return res.status(400).json({ success: false, error: 'Email and password are required.' });
    }
    const user = auth.authenticate(email, password);
    if (!user) {
      return res.status(401).json({ success: false, error: 'Invalid email or password.' });
    }
    const token = auth.createSessionToken(user);
    res.setHeader('Set-Cookie', `phonix_token=${token}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${7 * 24 * 3600}`);
    res.json({ success: true, token, user });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

app.post('/api/auth/register', (req, res) => {
  try {
    const { name, email, password } = req.body;
    if (!email || !password) {
      return res.status(400).json({ success: false, error: 'Email and password are required.' });
    }
    if (password.length < 6) {
      return res.status(400).json({ success: false, error: 'Password must be at least 6 characters long.' });
    }
    const user = auth.createUser({ name, email, password });
    const token = auth.createSessionToken(user);
    res.setHeader('Set-Cookie', `phonix_token=${token}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${7 * 24 * 3600}`);
    res.json({ success: true, token, user });
  } catch (err) {
    res.status(400).json({ success: false, error: err.message });
  }
});

app.get('/api/auth/me', (req, res) => {
  const token = auth.extractToken(req);
  const session = auth.verifySessionToken(token);
  if (!session) {
    return res.status(401).json({ success: false, error: 'Not authenticated' });
  }
  res.json({ success: true, user: session });
});

app.post('/api/auth/logout', (req, res) => {
  res.setHeader('Set-Cookie', 'phonix_token=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0');
  res.json({ success: true, message: 'Logged out successfully.' });
});

app.post('/api/auth/change-password', auth.requireAuth, (req, res) => {
  try {
    const { currentPassword, newPassword } = req.body;
    if (!currentPassword || !newPassword || newPassword.length < 6) {
      return res.status(400).json({ success: false, error: 'Current password and new password (min 6 chars) required.' });
    }
    const verified = auth.authenticate(req.user.email, currentPassword);
    if (!verified) {
      return res.status(401).json({ success: false, error: 'Current password is incorrect.' });
    }
    auth.updatePassword(req.user.userId, newPassword);
    res.json({ success: true, message: 'Password updated successfully.' });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

app.post('/api/auth/forgot-password', (req, res) => {
  const { email } = req.body;
  db.logActivity({
    type: 'SYSTEM',
    title: 'Password Reset Requested',
    message: `Password reset request received for ${email || 'unknown'} on node.`,
    status: 'WARN'
  });
  res.json({
    success: true,
    message: 'Reset authorization logged on edge node. You can also sign in using the demo admin account.'
  });
});

// Optional external API key protection
app.use((req, res, next) => {
  const settings = db.getSettings();
  if (settings.adminApiKey && settings.adminApiKey.trim()) {
    const isExempt = req.path.startsWith('/api/webhook/') || req.path.startsWith('/api/auth/');
    if (['POST', 'PUT', 'PATCH', 'DELETE'].includes(req.method) && !isExempt) {
      const session = auth.verifySessionToken(auth.extractToken(req));
      if (!session) {
        const apiKey = req.headers['x-api-key'];
        if (apiKey !== settings.adminApiKey.trim()) {
          return res.status(401).json({ success: false, error: 'Unauthorized: Valid session or Admin API key required.' });
        }
      }
    }
  }
  next();
});

// ----------------------------------------------------
// PHONE SERVER NODES ENDPOINTS
// ----------------------------------------------------
app.get('/api/nodes', auth.requireAuth, (req, res) => {
  try {
    const nodes = phoneHub.listNodesWithStatus();
    const baseUrl = getRequestBaseUrl(req);
    const enriched = nodes.map((n) => ({
      ...n,
      connectCommand: `curl -sSL ${baseUrl}/connect/${n.pairCode} | bash`,
      manualCommand: `curl -fsSL ${baseUrl}/agent/phonix-agent.js -o phonix-agent.js && node phonix-agent.js --hub ${baseUrl} --token ${n.pairToken}`
    }));
    res.json({ success: true, data: enriched, hubUrl: baseUrl });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

app.post('/api/nodes', auth.requireAuth, (req, res) => {
  try {
    const { name } = req.body || {};
    const node = phoneHub.createPairingNode(name || 'My Android Phone');
    const baseUrl = getRequestBaseUrl(req);
    res.json({
      success: true,
      data: {
        ...node,
        online: false,
        connectCommand: `curl -sSL ${baseUrl}/connect/${node.pairCode} | bash`,
        manualCommand: `curl -fsSL ${baseUrl}/agent/phonix-agent.js -o phonix-agent.js && node phonix-agent.js --hub ${baseUrl} --token ${node.pairToken}`
      }
    });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

app.post('/api/nodes/:id/shutdown', auth.requireAuth, async (req, res) => {
  try {
    const result = await phoneHub.shutdownNode(req.params.id);
    res.json({ success: true, data: result, message: 'Phone server turned off. Hosted websites are now offline.' });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

app.delete('/api/nodes/:id', auth.requireAuth, async (req, res) => {
  try {
    await phoneHub.shutdownNode(req.params.id);
    db.deleteNode(req.params.id);
    res.json({ success: true, message: 'Phone node removed.' });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// ----------------------------------------------------
// TELEMETRY & SYSTEM ENDPOINTS
// ----------------------------------------------------
app.get('/api/telemetry', async (req, res) => {
  try {
    const requestedNodeId = req.query.nodeId;
    const settings = db.getSettings();
    const tunnelStatus = tunnel.getTunnelStatus();
    const nodes = phoneHub.listNodesWithStatus();
    const onlinePhone = requestedNodeId && requestedNodeId !== 'local'
      ? nodes.find((n) => n.id === requestedNodeId && n.online)
      : nodes.find((n) => n.online);

    const localStats = await telemetry.getSystemTelemetry();
    const activePhoneTelemetry = onlinePhone && onlinePhone.telemetry ? onlinePhone.telemetry : null;
    const primaryStats = activePhoneTelemetry || localStats;

    res.json({
      success: true,
      data: {
        ...primaryStats,
        activeNodeId: onlinePhone ? onlinePhone.id : 'local',
        activeNodeName: onlinePhone ? onlinePhone.name : (telemetry.isTermux ? 'Phone (Local Termux)' : 'Local Host (No Phone Connected)'),
        phoneConnected: Boolean(onlinePhone),
        onlinePhoneCount: nodes.filter((n) => n.online).length,
        totalPhoneCount: nodes.length,
        workspaceName: settings.workspaceName || 'My Workspace',
        masterSleep: settings.masterSleep || false,
        tunnel: tunnelStatus
      }
    });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

app.get('/api/telemetry/hardware', (req, res) => {
  try {
    const requestedNodeId = req.query.nodeId;
    const nodes = phoneHub.listNodesWithStatus();
    const targetNode = requestedNodeId && requestedNodeId !== 'local'
      ? nodes.find((n) => n.id === requestedNodeId && n.online)
      : nodes.find((n) => n.online);

    if (targetNode && targetNode.deviceInfo) {
      return res.json({
        success: true,
        data: {
          ...telemetry.getHardwareDiagnostics(),
          isTermux: Boolean(targetNode.deviceInfo.isTermux),
          platform: targetNode.deviceInfo.platform || 'Android (Termux)',
          arch: targetNode.deviceInfo.arch || 'arm64',
          hostname: targetNode.deviceInfo.hostname || targetNode.name,
          nodeVersion: targetNode.deviceInfo.nodeVersion || process.version,
          cpuModel: targetNode.deviceInfo.cpuModel || 'ARM64 Mobile SoC',
          cpuCores: targetNode.deviceInfo.cpuCores || 8,
          memoryTotalMB: targetNode.telemetry?.memory?.total || 4096,
          memoryFreeMB: targetNode.telemetry?.memory?.free || 2048,
          remoteNodeName: targetNode.name
        }
      });
    }

    res.json({ success: true, data: telemetry.getHardwareDiagnostics() });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

app.get('/api/telemetry/storage', (req, res) => {
  try {
    res.json({ success: true, data: telemetry.getStorageStats() });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

app.get('/api/telemetry/processes', (req, res) => {
  try {
    const localProcs = processManager.getRunningProcesses().map((p) => ({ ...p, nodeName: 'Local Host' }));
    const projects = db.getProjects().filter((p) => p.nodeId && p.nodeId !== 'local');
    const remoteProcs = [];
    for (const p of projects) {
      const st = phoneHub.getRemoteProjectState(p.id);
      if (st.isRunning) {
        const node = db.getNodeById(p.nodeId);
        remoteProcs.push({
          projectId: p.id,
          name: p.name,
          pid: st.pid,
          port: p.port,
          uptimeSeconds: st.uptimeSeconds,
          status: 'RUNNING',
          nodeName: node ? node.name : p.nodeId
        });
      }
    }
    res.json({ success: true, data: [...remoteProcs, ...localProcs] });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// ----------------------------------------------------
// ENVIRONMENT VARIABLE GROUPS (RENDER-STYLE SHARED .ENV)
// ----------------------------------------------------
app.get('/api/env-groups', auth.requireAuth, (req, res) => {
  res.json({ success: true, data: db.getEnvGroups() });
});

app.post('/api/env-groups', auth.requireAuth, (req, res) => {
  try {
    const { name, env, envText } = req.body || {};
    if (!name || !name.trim()) return res.status(400).json({ success: false, error: 'Group name is required.' });
    const mergedEnv = {
      ...(envText ? envUtils.parseEnvText(envText) : {}),
      ...(env && typeof env === 'object' ? env : {})
    };
    const saved = db.saveEnvGroup({ name, env: mergedEnv });
    res.json({ success: true, data: saved });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

app.put('/api/env-groups/:id', auth.requireAuth, (req, res) => {
  try {
    const { name, env, envText } = req.body || {};
    const mergedEnv = typeof envText === 'string'
      ? envUtils.parseEnvText(envText)
      : (env || {});
    const saved = db.saveEnvGroup({ id: req.params.id, name, env: mergedEnv });
    res.json({ success: true, data: saved });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

app.delete('/api/env-groups/:id', auth.requireAuth, (req, res) => {
  db.deleteEnvGroup(req.params.id);
  res.json({ success: true });
});

// ----------------------------------------------------
// PROJECT MANAGEMENT ENDPOINTS
// ----------------------------------------------------
app.get('/api/projects', (req, res) => {
  try {
    const projects = db.getProjects();
    res.json({ success: true, data: projects.map((p) => enrichProject(p, req)) });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

app.get('/api/projects/:id', auth.requireAuth, (req, res) => {
  try {
    const proj = db.getProjectById(req.params.id);
    if (!proj) return res.status(404).json({ success: false, error: 'Project not found.' });
    res.json({ success: true, data: enrichProject(proj, req) });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

app.post('/api/projects', auth.requireAuth, async (req, res) => {
  try {
    const {
      name,
      category = 'web-service',
      nodeId,
      gitUrl,
      branch = 'main',
      rootDir = '',
      buildCmd = '',
      startCmd = '',
      healthCheckPath = '/',
      autoResume = true,
      autoRestart = false,
      sharePin = '',
      port,
      env = {},
      envText = '',
      files = null,
      zipBase64 = null,
      autoStart = false
    } = req.body;

    if (!name || !name.trim()) {
      return res.status(400).json({ success: false, error: 'Project name is required.' });
    }

    const id = name.toLowerCase().replace(/[^a-z0-9_-]/g, '-').replace(/-+/g, '-').replace(/^-|-$/g, '') || `app-${Date.now()}`;
    if (db.getProjectById(id)) {
      return res.status(400).json({ success: false, error: `Project with name "${name}" already exists.` });
    }

    let targetNodeId = nodeId || 'local';
    if (targetNodeId === 'auto') {
      const onlinePhone = phoneHub.getFirstOnlinePhoneNode();
      targetNodeId = onlinePhone ? onlinePhone.id : 'local';
    }
    if (targetNodeId !== 'local') {
      const targetNode = db.getNodeById(targetNodeId);
      if (!targetNode) return res.status(404).json({ success: false, error: `Selected phone node "${targetNodeId}" not found.` });
      if (!phoneHub.isNodeOnline(targetNodeId)) {
        return res.status(503).json({ success: false, error: `Phone server "${targetNode.name}" is offline. Turn on Termux agent first.` });
      }
    }

    let assignedPort = port ? parseInt(port, 10) : null;
    if (!assignedPort) {
      const usedPorts = db.getProjects().map((p) => p.port).filter(Boolean);
      let candidate = 3001;
      while (usedPorts.includes(candidate) || candidate === PORT) candidate++;
      assignedPort = candidate;
    }

    const mergedEnv = {
      ...(envText ? envUtils.parseEnvText(envText) : {}),
      ...(env && typeof env === 'object' ? env : {})
    };

    const sourceType = zipBase64 || (Array.isArray(files) && files.length > 0)
      ? 'upload'
      : (gitUrl && gitUrl.trim() ? 'git' : 'template');

    let resolvedBuild = buildCmd ? buildCmd.trim() : '';
    let resolvedStart = startCmd ? startCmd.trim() : '';
    let commitInfo = null;
    let snapshotId = `snap-${Date.now()}`;
    let buildLogs = [];

    if (targetNodeId !== 'local') {
      const deployRes = await phoneHub.deployProjectToNode(targetNodeId, {
        id,
        name: name.trim(),
        gitUrl: gitUrl ? gitUrl.trim() : '',
        branch: branch ? branch.trim() : 'main',
        rootDir: rootDir ? rootDir.trim() : '',
        buildCmd: resolvedBuild,
        startCmd: resolvedStart,
        port: assignedPort,
        env: mergedEnv,
        files,
        zipBase64,
        snapshotId,
        autoRestart: Boolean(autoRestart),
        autoStart: Boolean(autoStart)
      });
      if (deployRes) {
        if (deployRes.buildCmd !== undefined) resolvedBuild = deployRes.buildCmd;
        if (deployRes.startCmd) resolvedStart = deployRes.startCmd;
        if (deployRes.commit) commitInfo = deployRes.commit;
        if (deployRes.snapshotId) snapshotId = deployRes.snapshotId;
        if (Array.isArray(deployRes.buildLogs)) buildLogs = deployRes.buildLogs;
      }
    } else {
      const projectDir = path.join(processManager.PROJECTS_ROOT, id);
      if (zipBase64) {
        archive.extractZipBuffer(Buffer.from(zipBase64, 'base64'), projectDir);
      } else if (Array.isArray(files) && files.length > 0) {
        archive.writeUploadedFiles(files, projectDir);
      } else if (gitUrl && gitUrl.trim()) {
        try {
          await git.cloneRepo(gitUrl.trim(), projectDir, branch.trim());
          commitInfo = await git.getLatestCommit(projectDir);
        } catch (cloneErr) {
          if (fs.existsSync(projectDir)) fs.rmSync(projectDir, { recursive: true, force: true });
          return res.status(400).json({ success: false, error: `Git clone failed: ${cloneErr.message}` });
        }
      } else {
        fs.mkdirSync(projectDir, { recursive: true });
        fs.writeFileSync(path.join(projectDir, 'index.html'), `<!DOCTYPE html><html><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${name}</title><style>body{font-family:system-ui,sans-serif;background:#09090b;color:#fff;display:flex;min-height:100vh;align-items:center;justify-content:center;margin:0}main{text-align:center;padding:2rem;border:1px solid #27272a;border-radius:1rem;background:#111114}h1{color:#ef233c;margin-top:0}</style></head><body><main><h1>${name}</h1><p>Hosted live on PhonixPaaS Edge Node (Port ${assignedPort}).</p></main></body></html>`, 'utf8');
      }

      const workDir = processManager.resolveWorkDir(projectDir, rootDir);
      const detected = archive.detectProjectDefaults(workDir);
      if (!resolvedBuild && detected.buildCmd) resolvedBuild = detected.buildCmd;
      if (!resolvedStart) resolvedStart = detected.startCmd || '__static__:.';
      processManager.writeEnvFile(workDir, { ...mergedEnv, PORT: assignedPort });
      archive.createDirectorySnapshot(projectDir, snapshotId);
    }

    const newProject = {
      id,
      name: name.trim(),
      category: category || 'web-service',
      nodeId: targetNodeId,
      rootDir: rootDir ? rootDir.trim() : '',
      sourceType,
      gitUrl: gitUrl ? gitUrl.trim() : '',
      branch: branch ? branch.trim() : 'main',
      buildCmd: resolvedBuild,
      startCmd: resolvedStart || 'npm start',
      healthCheckPath: healthCheckPath || '/',
      autoResume: Boolean(autoResume),
      autoRestart: Boolean(autoRestart),
      sharePin: sharePin ? String(sharePin).trim() : '',
      port: assignedPort,
      env: mergedEnv,
      status: autoStart ? 'RUNNING' : 'STOPPED',
      desiredState: autoStart ? 'RUNNING' : 'STOPPED',
      lastDeployedAt: new Date().toISOString(),
      commit: commitInfo,
      deployments: [
        {
          id: `dep-${Date.now()}`,
          version: 'v1.0.0',
          status: 'SUCCESS',
          trigger: sourceType === 'upload' ? 'File Upload' : (sourceType === 'git' ? 'Git Clone' : 'Starter'),
          commit: commitInfo || { hash: sourceType, message: `Deployed via ${sourceType}`, author: req.user?.name || 'Admin' },
          duration: '1.2s',
          snapshotId,
          envSnapshot: mergedEnv,
          buildCmd: resolvedBuild,
          startCmd: resolvedStart || 'npm start',
          deployedAt: new Date().toISOString(),
          logs: buildLogs.length ? buildLogs : [`[Phonix] Project "${name}" stored on ${targetNodeId === 'local' ? 'Local Node' : 'Phone Node ' + targetNodeId}.`]
        }
      ]
    };

    db.saveProject(newProject);
    if (targetNodeId === 'local' && autoStart) {
      await processManager.startProject(id);
    }

    db.logActivity({
      type: 'SYSTEM',
      title: 'Project Created',
      message: `Created "${name}" on ${targetNodeId === 'local' ? 'local server' : 'phone server'} (Port ${assignedPort}).`,
      status: 'SUCCESS'
    });

    res.json({ success: true, data: enrichProject(db.getProjectById(id), req) });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

app.patch('/api/projects/:id', auth.requireAuth, (req, res) => {
  try {
    const project = db.getProjectById(req.params.id);
    if (!project) return res.status(404).json({ success: false, error: 'Project not found.' });

    const allowed = ['name', 'category', 'gitUrl', 'branch', 'rootDir', 'buildCmd', 'startCmd', 'healthCheckPath', 'autoResume', 'autoRestart', 'sharePin', 'nodeId'];
    const updates = {};
    for (const key of allowed) {
      if (req.body[key] !== undefined) updates[key] = req.body[key];
    }
    const saved = db.saveProject({ ...project, ...updates });
    res.json({ success: true, data: enrichProject(saved, req) });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

app.post('/api/projects/:id/upload', auth.requireAuth, async (req, res) => {
  try {
    const { id } = req.params;
    const { files = null, zipBase64 = null, restart = true } = req.body || {};
    const project = db.getProjectById(id);
    if (!project) return res.status(404).json({ success: false, error: 'Project not found.' });
    if (!zipBase64 && (!Array.isArray(files) || files.length === 0)) {
      return res.status(400).json({ success: false, error: 'Provide files or zipBase64 payload.' });
    }

    const nodeId = project.nodeId || 'local';
    let snapshotId = `snap-${Date.now()}`;
    let buildLogs = [];

    if (nodeId !== 'local') {
      const dRes = await phoneHub.deployProjectToNode(nodeId, {
        id: project.id,
        name: project.name,
        gitUrl: project.gitUrl,
        branch: project.branch,
        rootDir: project.rootDir || '',
        buildCmd: project.buildCmd,
        startCmd: project.startCmd,
        port: project.port,
        env: project.env || {},
        files,
        zipBase64,
        snapshotId,
        autoRestart: Boolean(project.autoRestart),
        autoStart: Boolean(restart)
      });
      if (dRes?.snapshotId) snapshotId = dRes.snapshotId;
      if (Array.isArray(dRes?.buildLogs)) buildLogs = dRes.buildLogs;
    } else {
      const projectDir = path.join(processManager.PROJECTS_ROOT, id);
      if (zipBase64) archive.extractZipBuffer(Buffer.from(zipBase64, 'base64'), projectDir);
      else archive.writeUploadedFiles(files, projectDir);
      archive.createDirectorySnapshot(projectDir, snapshotId);
      if (restart) await processManager.startProject(id, { trigger: 'File Upload' });
    }

    db.saveProject({ ...project, sourceType: 'upload', status: restart ? 'RUNNING' : project.status });
    if (nodeId !== 'local') {
      db.addDeployment(id, {
        status: 'SUCCESS',
        trigger: 'File Upload',
        snapshotId,
        logs: buildLogs,
        commit: { hash: 'upload', message: 'Uploaded updated files from browser', author: req.user?.name || 'Admin' }
      });
    }
    res.json({ success: true, data: enrichProject(db.getProjectById(id), req) });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// File browser & in-browser editor (on phone or local host)
app.get('/api/projects/:id/files', auth.requireAuth, async (req, res) => {
  try {
    const project = db.getProjectById(req.params.id);
    if (!project) return res.status(404).json({ success: false, error: 'Project not found.' });
    const subDir = String(req.query.dir || '');
    if (project.nodeId && project.nodeId !== 'local') {
      const result = await phoneHub.listFilesOnNode(project.nodeId, project.id, subDir);
      return res.json({ success: true, data: result.files || [] });
    }
    const projectDir = path.join(processManager.PROJECTS_ROOT, project.id);
    res.json({ success: true, data: archive.listDirectoryFiles(projectDir, subDir) });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

app.get('/api/projects/:id/file', auth.requireAuth, async (req, res) => {
  try {
    const project = db.getProjectById(req.params.id);
    if (!project) return res.status(404).json({ success: false, error: 'Project not found.' });
    const filePath = String(req.query.path || '');
    if (project.nodeId && project.nodeId !== 'local') {
      const result = await phoneHub.readFileOnNode(project.nodeId, project.id, filePath);
      return res.json({ success: true, data: result });
    }
    const projectDir = path.join(processManager.PROJECTS_ROOT, project.id);
    res.json({ success: true, data: archive.readProjectFile(projectDir, filePath) });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

app.put('/api/projects/:id/file', auth.requireAuth, async (req, res) => {
  try {
    const project = db.getProjectById(req.params.id);
    if (!project) return res.status(404).json({ success: false, error: 'Project not found.' });
    const { path: relPath, content, restart = false } = req.body || {};
    if (!relPath) return res.status(400).json({ success: false, error: 'File path required.' });

    if (project.nodeId && project.nodeId !== 'local') {
      const result = await phoneHub.writeFileOnNode(project.nodeId, project.id, relPath, content, Boolean(restart));
      return res.json({ success: true, data: result });
    }
    const projectDir = path.join(processManager.PROJECTS_ROOT, project.id);
    const written = archive.writeProjectFile(projectDir, relPath, content);
    if (restart && processManager.getProjectProcessStatus(project.id).isRunning) {
      await processManager.startProject(project.id, { skipBuild: true, trigger: 'File Edit' });
    }
    res.json({ success: true, data: written });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

app.post('/api/projects/:id/start', auth.requireAuth, async (req, res) => {
  try {
    const { id } = req.params;
    const project = db.getProjectById(id);
    if (!project) return res.status(404).json({ success: false, error: 'Project not found.' });

    const nodeId = project.nodeId || 'local';
    let result;
    if (nodeId !== 'local') {
      result = await phoneHub.startProjectOnNode(nodeId, project);
      db.saveProject({ ...project, status: 'RUNNING', desiredState: 'RUNNING', pid: result?.pid || null });
      db.addDeployment(id, {
        status: 'SUCCESS',
        trigger: 'Manual Start',
        duration: '1.5s',
        logs: phoneHub.getRemoteLogs(id).slice(-25)
      });
    } else {
      result = await processManager.startProject(id);
    }

    const shareInfo = getShareUrlsForProject(db.getProjectById(id), req);
    res.json({ success: true, data: { ...result, ...shareInfo } });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

app.post('/api/projects/:id/stop', auth.requireAuth, async (req, res) => {
  try {
    const { id } = req.params;
    const project = db.getProjectById(id);
    if (!project) return res.status(404).json({ success: false, error: 'Project not found.' });

    const nodeId = project.nodeId || 'local';
    let result;
    if (nodeId !== 'local') {
      result = await phoneHub.stopProjectOnNode(nodeId, id);
      db.saveProject({ ...project, status: 'STOPPED', desiredState: 'STOPPED', pid: null, publicUrl: null });
      db.logActivity({
        type: 'POWER',
        title: `${project.name} Stopped`,
        message: 'Stopped on phone server. Website is now offline.',
        status: 'SUCCESS'
      });
    } else {
      result = await processManager.stopProject(id);
    }
    res.json({ success: true, data: result });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

app.post('/api/projects/:id/redeploy', auth.requireAuth, async (req, res) => {
  try {
    const { id } = req.params;
    const project = db.getProjectById(id);
    if (!project) return res.status(404).json({ success: false, error: 'Project not found.' });

    const nodeId = project.nodeId || 'local';
    const snapshotId = `snap-${Date.now()}`;
    if (nodeId !== 'local') {
      const dRes = await phoneHub.deployProjectToNode(nodeId, {
        id: project.id,
        name: project.name,
        gitUrl: project.gitUrl,
        branch: project.branch,
        rootDir: project.rootDir || '',
        buildCmd: project.buildCmd,
        startCmd: project.startCmd,
        port: project.port,
        env: project.env || {},
        snapshotId,
        autoRestart: Boolean(project.autoRestart),
        autoStart: true
      });
      db.saveProject({ ...project, status: 'RUNNING', desiredState: 'RUNNING' });
      db.addDeployment(id, {
        status: 'SUCCESS',
        trigger: 'Redeploy',
        snapshotId: dRes?.snapshotId || snapshotId,
        logs: Array.isArray(dRes?.buildLogs) ? dRes.buildLogs : phoneHub.getRemoteLogs(id).slice(-25)
      });
    } else {
      const projectDir = path.join(processManager.PROJECTS_ROOT, id);
      if (project.gitUrl) {
        await git.pullRepo(projectDir);
        project.commit = await git.getLatestCommit(projectDir);
        db.saveProject(project);
      }
      await processManager.startProject(id, { trigger: 'Redeploy' });
    }

    res.json({ success: true, message: 'Redeployed successfully.', data: enrichProject(db.getProjectById(id), req) });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

app.post('/api/projects/:id/rollback', auth.requireAuth, async (req, res) => {
  try {
    const { id } = req.params;
    const { deploymentId } = req.body;
    if (!deploymentId) return res.status(400).json({ success: false, error: 'deploymentId is required.' });
    const project = db.getProjectById(id);
    if (!project) return res.status(404).json({ success: false, error: 'Project not found.' });

    if (project.nodeId && project.nodeId !== 'local') {
      const dep = (project.deployments || []).find((d) => d.id === deploymentId);
      if (!dep) return res.status(404).json({ success: false, error: 'Deployment record not found.' });
      await phoneHub.rollbackProjectOnNode(project.nodeId, {
        id: project.id,
        snapshotId: dep.snapshotId,
        env: dep.envSnapshot || project.env,
        buildCmd: dep.buildCmd ?? project.buildCmd,
        startCmd: dep.startCmd || project.startCmd
      });
      if (dep.envSnapshot) project.env = dep.envSnapshot;
      db.saveProject({ ...project, status: 'RUNNING', desiredState: 'RUNNING' });
      db.addDeployment(id, {
        status: 'SUCCESS',
        trigger: `Rollback to ${dep.version}`,
        snapshotId: dep.snapshotId,
        logs: [`[Phonix] Rolled back to ${dep.version}`]
      });
      return res.json({ success: true, data: { success: true, version: dep.version } });
    }

    const result = await processManager.rollbackProject(id, deploymentId);
    res.json({ success: true, data: result });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

app.get('/api/projects/:id/logs', auth.requireAuth, async (req, res) => {
  try {
    const { id } = req.params;
    const type = String(req.query.type || 'all');
    const project = db.getProjectById(id);
    if (project && project.nodeId && project.nodeId !== 'local') {
      const logs = await phoneHub.fetchLogsFromNode(project.nodeId, id, type);
      return res.json({ success: true, data: logs });
    }
    res.json({ success: true, data: processManager.getLogs(id, type) });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

app.delete('/api/projects/:id/logs', auth.requireAuth, (req, res) => {
  const { id } = req.params;
  processManager.clearLogs(id);
  phoneHub.clearRemoteLogs(id);
  res.json({ success: true });
});

app.get('/api/projects/:id/env', auth.requireAuth, (req, res) => {
  try {
    const project = db.getProjectById(req.params.id);
    if (!project) return res.status(404).json({ success: false, error: 'Project not found.' });
    const env = project.env || {};
    res.json({
      success: true,
      data: {
        env,
        envText: envUtils.serializeEnvMap(env)
      }
    });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

app.put('/api/projects/:id/env', auth.requireAuth, async (req, res) => {
  try {
    const { id } = req.params;
    const { env, envText, restart = false } = req.body;
    const project = db.getProjectById(id);
    if (!project) return res.status(404).json({ success: false, error: 'Project not found.' });

    const nextEnv = typeof envText === 'string' && (!env || Object.keys(env).length === 0)
      ? envUtils.parseEnvText(envText)
      : (typeof envText === 'string' ? { ...envUtils.parseEnvText(envText), ...env } : (env || {}));

    project.env = nextEnv;
    db.saveProject(project);

    const nodeId = project.nodeId || 'local';
    if (nodeId !== 'local') {
      if (phoneHub.isNodeOnline(nodeId)) {
        await phoneHub.updateEnvOnNode(nodeId, id, nextEnv, Boolean(restart));
      }
    } else {
      const projectDir = path.join(processManager.PROJECTS_ROOT, id);
      const workDir = processManager.resolveWorkDir(projectDir, project.rootDir);
      if (fs.existsSync(workDir)) {
        processManager.writeEnvFile(workDir, { ...nextEnv, PORT: project.port });
      }
      if (restart && processManager.getProjectProcessStatus(id).isRunning) {
        await processManager.startProject(id, { skipBuild: true, trigger: 'Env Update' });
      }
    }

    db.logActivity({
      type: 'ENV',
      title: 'Environment Updated',
      message: `.env variables (${Object.keys(nextEnv).length} keys) saved for ${project.name}.`,
      status: 'SUCCESS'
    });
    res.json({ success: true, data: enrichProject(db.getProjectById(id), req) });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

app.delete('/api/projects/:id', auth.requireAuth, async (req, res) => {
  try {
    const { id } = req.params;
    const project = db.getProjectById(id);
    if (project && project.nodeId && project.nodeId !== 'local') {
      await phoneHub.deleteProjectOnNode(project.nodeId, id);
    } else {
      await processManager.stopProject(id);
      const projectDir = path.join(processManager.PROJECTS_ROOT, id);
      if (fs.existsSync(projectDir)) fs.rmSync(projectDir, { recursive: true, force: true });
    }
    db.deleteProject(id);
    res.json({ success: true, message: `Project ${id} deleted.` });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// ----------------------------------------------------
// DEPLOYMENTS ENDPOINT
// ----------------------------------------------------
app.get('/api/deployments', (req, res) => {
  try {
    const { projectId } = req.query;
    res.json({ success: true, data: db.getDeployments(projectId || null) });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// ----------------------------------------------------
// NETWORKING & DOMAINS ENDPOINTS
// ----------------------------------------------------
app.get('/api/networking/domains', (req, res) => {
  try {
    res.json({ success: true, data: db.getDomains() });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

app.post('/api/networking/domains', auth.requireAuth, (req, res) => {
  try {
    const { domain, projectId, port } = req.body;
    if (!domain || !domain.trim()) {
      return res.status(400).json({ success: false, error: 'Domain name is required.' });
    }
    const saved = db.saveDomain({
      domain: domain.trim(),
      projectId: projectId || null,
      port: port ? parseInt(port, 10) : 3001,
      sslStatus: 'ACTIVE'
    });
    res.json({ success: true, data: saved });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

app.delete('/api/networking/domains/:id', auth.requireAuth, (req, res) => {
  try {
    db.deleteDomain(req.params.id);
    res.json({ success: true, message: 'Domain removed.' });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

app.get('/api/networking/ports', (req, res) => {
  try {
    const projects = db.getProjects();
    const ports = projects.map((p) => {
      const enriched = enrichProject(p, req);
      return {
        port: p.port,
        projectId: p.id,
        projectName: p.name,
        nodeName: enriched.nodeName,
        protocol: 'HTTP/TCP',
        status: enriched.isRunning ? 'LISTENING' : (enriched.nodeOnline ? 'STANDBY' : 'OFFLINE'),
        localUrl: enriched.shareUrl
      };
    });
    ports.unshift({
      port: PORT,
      projectId: 'control-plane',
      projectName: 'PhonixPaaS Dashboard',
      nodeName: 'Control Plane',
      protocol: 'HTTP/WS',
      status: 'LISTENING',
      localUrl: getRequestBaseUrl(req)
    });
    res.json({ success: true, data: ports });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// ----------------------------------------------------
// TUNNEL ENDPOINTS
// ----------------------------------------------------
app.get('/api/tunnel', (req, res) => {
  res.json({ success: true, data: tunnel.getTunnelStatus() });
});

app.post('/api/tunnel/start', auth.requireAuth, async (req, res) => {
  try {
    const { token } = req.body;
    const result = (token && token.trim())
      ? await tunnel.startTokenTunnel(token.trim())
      : await tunnel.startQuickTunnel(PORT);
    res.json({ success: Boolean(result.active), data: result, error: result.error });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

app.post('/api/tunnel/stop', auth.requireAuth, (req, res) => {
  tunnel.stopTunnel();
  res.json({ success: true, message: 'Tunnel stopped.' });
});

app.post('/api/projects/:id/tunnel/start', auth.requireAuth, async (req, res) => {
  try {
    const { id } = req.params;
    const project = db.getProjectById(id);
    if (!project) return res.status(404).json({ success: false, error: 'Project not found.' });
    if (project.nodeId && project.nodeId !== 'local') {
      const shareInfo = getShareUrlsForProject(project, req);
      return res.json({ success: true, data: { active: true, url: shareInfo.shareUrl, mode: 'proxy' } });
    }
    const result = await tunnel.startProjectTunnel(id, project.port);
    res.json({ success: true, data: result });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

app.post('/api/projects/:id/tunnel/stop', auth.requireAuth, (req, res) => {
  tunnel.stopProjectTunnel(req.params.id);
  res.json({ success: true, message: 'Project tunnel stopped.' });
});

// ----------------------------------------------------
// DEVELOPER TOOLS: INTERACTIVE TERMINAL & WEBHOOKS
// ----------------------------------------------------
app.post('/api/tools/terminal/exec', auth.requireAuth, async (req, res) => {
  try {
    const { command, nodeId } = req.body;
    if (!command || !command.trim()) {
      return res.status(400).json({ success: false, error: 'Command string is required.' });
    }

    let result;
    const targetNodeId = nodeId || (phoneHub.getFirstOnlinePhoneNode()?.id || 'local');
    if (targetNodeId && targetNodeId !== 'local') {
      result = await phoneHub.execCommandOnNode(targetNodeId, command);
    } else {
      result = await processManager.executeCommand(command);
    }

    db.logActivity({
      type: 'SYSTEM',
      title: `Console Executed (${targetNodeId === 'local' ? 'Host' : targetNodeId})`,
      message: `$ ${command.trim().substring(0, 40)} (Code: ${result.code})`,
      status: result.code === 0 ? 'SUCCESS' : 'WARN'
    });
    res.json({ success: true, data: result });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

app.get('/api/tools/webhooks', (req, res) => {
  try {
    const baseUrl = getRequestBaseUrl(req);
    const list = db.getProjects().map((p) => ({
      projectId: p.id,
      projectName: p.name,
      gitUrl: p.gitUrl,
      webhookUrl: `${baseUrl}/api/webhook/${p.id}`,
      contentType: 'application/json',
      events: ['push']
    }));
    res.json({ success: true, data: list });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

app.post('/api/tools/webhooks/:id/test', auth.requireAuth, async (req, res) => {
  try {
    const project = db.getProjectById(req.params.id);
    if (!project) return res.status(404).json({ success: false, error: 'Project not found.' });
    db.logActivity({
      type: 'DEPLOY',
      title: `Webhook Test Ping: ${project.name}`,
      message: 'Simulated GitHub push payload processed.',
      status: 'SUCCESS'
    });
    res.json({ success: true, message: `Webhook test ping delivered to ${project.name}.` });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// ----------------------------------------------------
// INFRASTRUCTURE & WAKELOCK CONTROLS
// ----------------------------------------------------
app.get('/api/infrastructure/wakelock', (req, res) => {
  const onlinePhone = phoneHub.getFirstOnlinePhoneNode();
  const phoneWake = onlinePhone ? phoneHub.getLiveNodeTelemetry(onlinePhone.id)?.wakeLock : null;
  res.json({
    success: true,
    data: { wakeLock: typeof phoneWake === 'boolean' ? phoneWake : telemetry.getWakeLockStatus() }
  });
});

app.post('/api/infrastructure/wakelock', auth.requireAuth, async (req, res) => {
  try {
    const { enable, nodeId } = req.body;
    const targetNodeId = nodeId || (phoneHub.getFirstOnlinePhoneNode()?.id || 'local');
    let active;
    if (targetNodeId !== 'local') {
      const r = await phoneHub.toggleWakeLockOnNode(targetNodeId, enable);
      active = Boolean(r?.wakeLock);
    } else {
      active = telemetry.toggleWakeLock(enable);
    }
    db.updateSettings({ wakeLock: active });
    db.logActivity({
      type: 'SYSTEM',
      title: active ? 'Android WakeLock Acquired' : 'Android WakeLock Released',
      message: active ? 'CPU will stay awake when screen is off.' : 'CPU may sleep per OEM power saver.',
      status: active ? 'SUCCESS' : 'WARN'
    });
    res.json({ success: true, data: { wakeLock: active } });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// ----------------------------------------------------
// ACTIVITY LOG & SETTINGS
// ----------------------------------------------------
app.get('/api/activity', (req, res) => {
  try {
    const limit = parseInt(req.query.limit, 10) || 50;
    res.json({ success: true, data: db.getActivities(limit) });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

app.get('/api/settings', auth.requireAuth, (req, res) => {
  try {
    res.json({ success: true, data: db.getSettings() });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

app.put('/api/settings', auth.requireAuth, (req, res) => {
  try {
    res.json({ success: true, data: db.updateSettings(req.body) });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

app.get('/api/backup/export', auth.requireAuth, (req, res) => {
  try {
    const backup = db.exportBackup();
    res.setHeader('Content-Type', 'application/json');
    res.setHeader('Content-Disposition', `attachment; filename="phonix-backup-${new Date().toISOString().slice(0, 10)}.json"`);
    res.send(JSON.stringify(backup, null, 2));
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

app.post('/api/backup/import', auth.requireAuth, (req, res) => {
  try {
    db.importBackup(req.body.backup);
    res.json({ success: true, message: 'Backup restored successfully.' });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

app.post('/api/settings/reset', auth.requireAuth, (req, res) => {
  try {
    res.json({ success: true, message: 'Database reset to factory default.', data: db.resetDatabase() });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

app.post('/api/actions/sleep-all', auth.requireAuth, async (req, res) => {
  try {
    await processManager.sleepAll();
    const nodes = phoneHub.listNodesWithStatus().filter((n) => n.online);
    for (const n of nodes) {
      await phoneHub.sleepAllOnNode(n.id).catch(() => {});
    }
    for (const p of db.getProjects()) {
      if (p.nodeId && p.nodeId !== 'local') {
        db.saveProject({ ...p, status: 'STOPPED', desiredState: 'STOPPED', pid: null });
      }
    }
    res.json({ success: true, message: 'All projects put to sleep. Phone battery preserved.' });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// ----------------------------------------------------
// GITHUB WEBHOOK (AUTO-DEPLOY ON GIT PUSH)
// ----------------------------------------------------
app.post('/api/webhook/:id', async (req, res) => {
  try {
    const { id } = req.params;
    const project = db.getProjectById(id);
    if (!project) return res.status(404).json({ error: 'Project not found.' });

    const snapshotId = `snap-${Date.now()}`;
    if (project.nodeId && project.nodeId !== 'local') {
      await phoneHub.deployProjectToNode(project.nodeId, {
        id: project.id,
        name: project.name,
        gitUrl: project.gitUrl,
        branch: project.branch,
        rootDir: project.rootDir || '',
        buildCmd: project.buildCmd,
        startCmd: project.startCmd,
        port: project.port,
        env: project.env || {},
        snapshotId,
        autoRestart: Boolean(project.autoRestart),
        autoStart: true
      });
    } else {
      const projectDir = path.join(processManager.PROJECTS_ROOT, id);
      if (project.gitUrl) {
        await git.pullRepo(projectDir);
        project.commit = await git.getLatestCommit(projectDir);
        db.saveProject(project);
      }
      await processManager.startProject(id, { trigger: 'Git Webhook' });
    }

    db.logActivity({
      type: 'DEPLOY',
      title: `Git Push Received: ${project.name}`,
      message: `Triggered automated rebuild and deploy on ${project.branch || 'main'} branch.`,
      status: 'SUCCESS'
    });

    res.json({ success: true, message: 'Deployment triggered via webhook.' });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

function getLanUrls(port) {
  const urls = [];
  const nets = os.networkInterfaces();
  for (const name of Object.keys(nets)) {
    for (const net of nets[name] || []) {
      if (net.family === 'IPv4' && !net.internal) {
        urls.push(`http://${net.address}:${port}`);
      }
    }
  }
  return urls;
}

const server = http.createServer(app);

server.on('upgrade', (req, socket, head) => {
  if (!ws.isWebSocketUpgrade(req)) {
    socket.destroy();
    return;
  }
  const parsed = new URL(req.url || '/', 'http://localhost');
  if (parsed.pathname === '/ws/phone-agent') {
    phoneHub.handleAgentWebSocket(req, socket, head);
    return;
  }
  if (parsed.pathname === '/ws/dashboard') {
    const token = parsed.searchParams.get('token') || auth.extractToken(req);
    const session = auth.verifySessionToken(token);
    if (!session) {
      socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n');
      socket.destroy();
      return;
    }
    const conn = ws.acceptUpgrade(req, socket, head);
    if (conn) {
      dashboardWsClients.add(conn);
      conn.on('close', () => dashboardWsClients.delete(conn));
    }
    return;
  }
  socket.write('HTTP/1.1 404 Not Found\r\n\r\n');
  socket.destroy();
});

if (require.main === module) {
  server.listen(PORT, '0.0.0.0', () => {
    const lanUrls = getLanUrls(PORT);
    console.log(`\n======================================================`);
    console.log(` 🔥 PhonixPaaS is running at: http://localhost:${PORT}`);
    lanUrls.forEach((u) => console.log(` 📱 Phone / LAN Access:       ${u}`));
    console.log(` 🔌 Phone Agent WebSocket:    ws://localhost:${PORT}/ws/phone-agent`);
    console.log(` 🔋 Battery-Aware Self-Hosted PaaS Engine Active`);
    console.log(`======================================================\n`);
  });

  function handleCleanExit() {
    console.log('\n[Phonix] Stopping server and closing active tunnels...');
    tunnel.stopAllTunnels();
    process.exit(0);
  }
  process.on('SIGINT', handleCleanExit);
  process.on('SIGTERM', handleCleanExit);
}

module.exports = { app, server, buildPhoneAgentBundle };
