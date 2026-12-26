const crypto = require('crypto');
const db = require('./db');
const ws = require('./ws');

const HEARTBEAT_INTERVAL_MS = 5000;
const HEARTBEAT_TIMEOUT_MS = 18000;

const liveConnections = new Map();
const remoteProjectLogs = new Map(); // projectId -> { all: string[], build: string[], runtime: string[] }
const remoteProcessState = new Map(); // projectId -> { isRunning, pid, uptimeSeconds, status }
const guardianCooldown = new Map(); // nodeId -> timestamp
const dashboardListeners = new Set();

function onDashboardEvent(fn) {
  dashboardListeners.add(fn);
  return () => dashboardListeners.delete(fn);
}

function emitDashboardEvent(event) {
  for (const fn of dashboardListeners) {
    try { fn(event); } catch {}
  }
}

function generateToken() {
  return 'phx_' + crypto.randomBytes(20).toString('hex');
}

function generatePairCode() {
  return crypto.randomBytes(3).toString('hex').toUpperCase();
}

function createPairingNode(name = 'My Android Phone') {
  const id = 'node-' + crypto.randomBytes(4).toString('hex');
  const pairToken = generateToken();
  const pairCode = generatePairCode();

  const node = {
    id,
    name: (name || 'My Android Phone').trim(),
    pairToken,
    pairCode,
    autoResume: true,
    createdAt: new Date().toISOString(),
    lastSeenAt: null,
    deviceInfo: null,
    telemetry: null
  };

  db.saveNode(node);
  db.logActivity({
    type: 'SYSTEM',
    title: 'Phone Pairing Created',
    message: `Created pairing for "${node.name}" (Code: ${pairCode}).`,
    status: 'SUCCESS'
  });
  return node;
}

function isNodeOnline(nodeId) {
  if (!nodeId || nodeId === 'local') return true;
  const entry = liveConnections.get(nodeId);
  return Boolean(entry && entry.conn && entry.conn.isOpen);
}

function getLiveNodeTelemetry(nodeId) {
  const entry = liveConnections.get(nodeId);
  return entry ? entry.telemetry : null;
}

function getFirstOnlinePhoneNode() {
  for (const [nodeId, entry] of liveConnections.entries()) {
    if (entry.conn && entry.conn.isOpen) {
      return db.getNodeById(nodeId);
    }
  }
  return null;
}

function listNodesWithStatus() {
  const nodes = db.getNodes();
  const projects = db.getProjects();

  return nodes.map((n) => {
    const entry = liveConnections.get(n.id);
    const online = Boolean(entry && entry.conn && entry.conn.isOpen);
    const hostedProjects = projects.filter((p) => p.nodeId === n.id);
    return {
      id: n.id,
      name: n.name,
      pairCode: n.pairCode,
      pairToken: n.pairToken,
      online,
      autoResume: n.autoResume !== false,
      lastSeenAt: entry ? new Date(entry.lastSeenAt).toISOString() : n.lastSeenAt,
      deviceInfo: (entry && entry.deviceInfo) || n.deviceInfo || null,
      telemetry: (entry && entry.telemetry) || n.telemetry || null,
      projectCount: hostedProjects.length,
      runningCount: online
        ? hostedProjects.filter((p) => getRemoteProjectState(p.id).isRunning).length
        : 0,
      createdAt: n.createdAt
    };
  });
}

function getRemoteProjectState(projectId) {
  const proj = db.getProjectById(projectId);
  if (!proj || !proj.nodeId || proj.nodeId === 'local') {
    return { isRunning: false, pid: null, uptimeSeconds: 0, status: 'STOPPED' };
  }
  if (!isNodeOnline(proj.nodeId)) {
    return { isRunning: false, pid: null, uptimeSeconds: 0, status: 'OFFLINE' };
  }
  const st = remoteProcessState.get(projectId);
  if (st) return st;
  return {
    isRunning: proj.status === 'RUNNING',
    pid: proj.pid || null,
    uptimeSeconds: 0,
    status: proj.status || 'STOPPED'
  };
}

function ensureLogBucket(projectId) {
  if (!remoteProjectLogs.has(projectId)) {
    remoteProjectLogs.set(projectId, { all: [], build: [], runtime: [] });
  }
  return remoteProjectLogs.get(projectId);
}

function getRemoteLogs(projectId, type = 'all') {
  const bucket = remoteProjectLogs.get(projectId);
  if (!bucket) return [];
  if (type === 'build') return bucket.build;
  if (type === 'runtime') return bucket.runtime;
  return bucket.all;
}

function clearRemoteLogs(projectId) {
  remoteProjectLogs.set(projectId, { all: [], build: [], runtime: [] });
}

function appendRemoteLog(projectId, lineOrLines, stream = 'runtime') {
  const bucket = ensureLogBucket(projectId);
  const items = Array.isArray(lineOrLines) ? lineOrLines : [lineOrLines];
  const added = [];
  for (const item of items) {
    if (item && String(item).trim()) {
      const str = String(item);
      bucket.all.push(str);
      if (stream === 'build') bucket.build.push(str);
      else bucket.runtime.push(str);
      added.push(str);
    }
  }
  for (const key of ['all', 'build', 'runtime']) {
    if (bucket[key].length > 350) {
      bucket[key].splice(0, bucket[key].length - 350);
    }
  }
  if (added.length > 0) {
    emitDashboardEvent({ type: 'project_log', projectId, stream, lines: added });
  }
}

function checkBatteryThermalGuardian(nodeId, telemetry) {
  if (!telemetry || !telemetry.battery) return;
  const now = Date.now();
  if (now - (guardianCooldown.get(nodeId) || 0) < 60000) return;

  const settings = db.getSettings();
  const minBatt = Number(settings.autoSleepBattery || 0);
  const maxTemp = Number(settings.autoSleepTemp || 0);
  const batt = telemetry.battery;
  const isUnplugged = String(batt.plugged || '').toUpperCase() === 'UNPLUGGED';

  let triggerReason = null;
  if (maxTemp > 0 && typeof batt.temperature === 'number' && batt.temperature >= maxTemp) {
    triggerReason = `Thermal threshold reached (${batt.temperature}°C >= ${maxTemp}°C)`;
  } else if (minBatt > 0 && isUnplugged && typeof batt.percentage === 'number' && batt.percentage <= minBatt) {
    triggerReason = `Low battery threshold reached (${batt.percentage}% <= ${minBatt}%)`;
  }

  if (!triggerReason) return;
  const runningOnNode = db.getProjects().filter((p) => p.nodeId === nodeId && getRemoteProjectState(p.id).isRunning);
  if (runningOnNode.length === 0) return;

  guardianCooldown.set(nodeId, now);
  sleepAllOnNode(nodeId).catch(() => {});
  for (const p of runningOnNode) {
    db.saveProject({ ...p, status: 'STOPPED', desiredState: 'STOPPED', pid: null });
    remoteProcessState.set(p.id, { isRunning: false, pid: null, uptimeSeconds: 0, status: 'STOPPED' });
  }
  db.logActivity({
    type: 'POWER',
    title: 'Battery/Thermal Guardian Triggered',
    message: `${triggerReason}. Put ${runningOnNode.length} website(s) to sleep.`,
    status: 'WARN'
  });
}

function markNodeDisconnected(nodeId, reason = 'Connection closed') {
  const entry = liveConnections.get(nodeId);
  if (!entry) return;

  liveConnections.delete(nodeId);

  for (const [reqId, pending] of entry.pendingRpcs.entries()) {
    clearTimeout(pending.timer);
    pending.reject(new Error(`Phone server offline: ${reason}`));
    entry.pendingRpcs.delete(reqId);
  }

  const node = db.getNodeById(nodeId);
  if (node) {
    db.saveNode({
      ...node,
      lastSeenAt: new Date(entry.lastSeenAt || Date.now()).toISOString(),
      telemetry: entry.telemetry || node.telemetry
    });
  }

  const projects = db.getProjects().filter((p) => p.nodeId === nodeId);
  for (const p of projects) {
    remoteProcessState.set(p.id, {
      isRunning: false,
      pid: null,
      uptimeSeconds: 0,
      status: 'OFFLINE'
    });
    if (p.status === 'RUNNING' || p.status === 'BUILDING') {
      db.saveProject({ ...p, status: 'OFFLINE', pid: null });
    }
    appendRemoteLog(p.id, `[${new Date().toLocaleTimeString()}] [Phonix] Phone server "${node ? node.name : nodeId}" went OFFLINE (${reason}). Website is now DOWN.`);
  }

  db.logActivity({
    type: 'POWER',
    title: `Phone Server Offline: ${node ? node.name : nodeId}`,
    message: `${reason}. ${projects.length} hosted website(s) taken offline.`,
    status: 'WARN'
  });

  emitDashboardEvent({ type: 'node_status', nodeId, online: false, reason });
}

function handleAgentWebSocket(req, socket, head) {
  const conn = ws.acceptUpgrade(req, socket, head);
  if (!conn) return;

  let authedNodeId = null;

  const authTimeout = setTimeout(() => {
    if (!authedNodeId) {
      conn.sendJson({ type: 'auth_error', error: 'Authentication timeout' });
      conn.close(4001, 'Authentication timeout');
    }
  }, 10000);

  const tryAuth = (token, deviceInfo = null, telemetry = null) => {
    const node = db.getNodeByToken(token);
    if (!node) {
      conn.sendJson({ type: 'auth_error', error: 'Invalid pairing token' });
      conn.close(4001, 'Invalid pairing token');
      return false;
    }

    clearTimeout(authTimeout);
    authedNodeId = node.id;

    const prev = liveConnections.get(node.id);
    if (prev && prev.conn !== conn) {
      prev.superseded = true;
      for (const [reqId, pending] of prev.pendingRpcs.entries()) {
        clearTimeout(pending.timer);
        pending.reject(new Error('Phone agent reconnected on a new session'));
        prev.pendingRpcs.delete(reqId);
      }
      liveConnections.delete(node.id);
      try { prev.conn.close(1000, 'Superseded by newer connection'); } catch {}
    }

    const entry = {
      nodeId: node.id,
      conn,
      lastSeenAt: Date.now(),
      deviceInfo: deviceInfo || node.deviceInfo || {},
      telemetry: telemetry || node.telemetry || null,
      pendingRpcs: new Map(),
      superseded: false
    };
    liveConnections.set(node.id, entry);

    db.saveNode({
      ...node,
      lastSeenAt: new Date().toISOString(),
      deviceInfo: entry.deviceInfo,
      telemetry: entry.telemetry
    });

    db.logActivity({
      type: 'SYSTEM',
      title: `Phone Server Online: ${node.name}`,
      message: `Connected from ${entry.deviceInfo?.platform || 'Termux'} (${entry.deviceInfo?.arch || 'ARM64'}).`,
      status: 'SUCCESS'
    });

    const nodeProjects = db.getProjects()
      .filter((p) => p.nodeId === node.id)
      .map((p) => ({
        id: p.id,
        name: p.name,
        category: p.category,
        gitUrl: p.gitUrl,
        branch: p.branch,
        rootDir: p.rootDir || '',
        buildCmd: p.buildCmd,
        startCmd: p.startCmd,
        port: p.port,
        env: p.env || {},
        autoRestart: Boolean(p.autoRestart),
        desiredState: (p.autoResume !== false && p.desiredState === 'RUNNING') ? 'RUNNING' : 'STOPPED'
      }));

    conn.sendJson({
      type: 'auth_ok',
      nodeId: node.id,
      nodeName: node.name,
      autoResume: node.autoResume !== false,
      projects: nodeProjects
    });

    emitDashboardEvent({ type: 'node_status', nodeId: node.id, online: true });
    return true;
  };

  const headerToken = req.headers['x-phonix-token'];
  if (headerToken) tryAuth(headerToken);

  conn.on('pong', () => {
    if (authedNodeId) {
      const entry = liveConnections.get(authedNodeId);
      if (entry && entry.conn === conn) entry.lastSeenAt = Date.now();
    }
  });

  conn.on('message', (raw) => {
    let msg;
    try { msg = JSON.parse(raw.toString()); } catch { return; }

    if (!authedNodeId) {
      if (msg.type === 'auth') tryAuth(msg.token, msg.deviceInfo, msg.telemetry);
      return;
    }

    const entry = liveConnections.get(authedNodeId);
    if (!entry || entry.conn !== conn) return;
    entry.lastSeenAt = Date.now();

    if (msg.type === 'telemetry') {
      entry.telemetry = msg.telemetry || entry.telemetry;
      if (msg.deviceInfo) entry.deviceInfo = msg.deviceInfo;
      if (Array.isArray(msg.processes)) {
        const runningIds = new Set();
        for (const proc of msg.processes) {
          runningIds.add(proc.projectId);
          remoteProcessState.set(proc.projectId, {
            isRunning: true,
            pid: proc.pid || null,
            uptimeSeconds: proc.uptimeSeconds || 0,
            status: 'RUNNING'
          });
        }
        const nodeProjects = db.getProjects().filter((p) => p.nodeId === authedNodeId);
        for (const p of nodeProjects) {
          if (!runningIds.has(p.id)) {
            const curr = remoteProcessState.get(p.id);
            if (!curr || curr.status === 'OFFLINE' || curr.isRunning) {
              remoteProcessState.set(p.id, {
                isRunning: false,
                pid: null,
                uptimeSeconds: 0,
                status: p.status === 'ERROR' ? 'ERROR' : 'STOPPED'
              });
            }
          }
        }
      }
      checkBatteryThermalGuardian(authedNodeId, entry.telemetry);
      emitDashboardEvent({ type: 'telemetry', nodeId: authedNodeId, telemetry: entry.telemetry });
      return;
    }

    if (msg.type === 'heartbeat') {
      conn.sendJson({ type: 'heartbeat_ack', ts: Date.now() });
      return;
    }

    if (msg.type === 'project_status') {
      const { projectId, status, pid, uptimeSeconds } = msg;
      remoteProcessState.set(projectId, {
        isRunning: status === 'RUNNING',
        pid: pid || null,
        uptimeSeconds: uptimeSeconds || 0,
        status: status || 'STOPPED'
      });
      const proj = db.getProjectById(projectId);
      if (proj && proj.nodeId === authedNodeId) {
        db.saveProject({ ...proj, status, pid: pid || null });
      }
      emitDashboardEvent({ type: 'project_status', projectId, status, pid });
      return;
    }

    if (msg.type === 'project_log') {
      appendRemoteLog(msg.projectId, msg.lines || msg.line, msg.stream || 'runtime');
      return;
    }

    if (msg.type === 'phone_shutdown') {
      markNodeDisconnected(authedNodeId, msg.reason || 'Turned off from phone');
      conn.close(1000, 'Phone shutdown acknowledged');
      return;
    }

    if (msg.type === 'rpc_response' && msg.reqId) {
      const pending = entry.pendingRpcs.get(msg.reqId);
      if (pending) {
        clearTimeout(pending.timer);
        entry.pendingRpcs.delete(msg.reqId);
        if (msg.error) pending.reject(new Error(msg.error));
        else pending.resolve(msg.data);
      }
    }
  });

  conn.on('close', (_code, reason) => {
    clearTimeout(authTimeout);
    if (!authedNodeId) return;
    const entry = liveConnections.get(authedNodeId);
    if (entry && entry.conn === conn && !entry.superseded) {
      markNodeDisconnected(authedNodeId, reason || 'Phone disconnected');
    }
  });
}

function sendRpc(nodeId, action, payload = {}, timeoutMs = 45000) {
  const entry = liveConnections.get(nodeId);
  if (!entry || !entry.conn || !entry.conn.isOpen) {
    return Promise.reject(new Error('Target phone server is offline. Connect your phone in Termux first.'));
  }

  const reqId = `rpc-${Date.now()}-${crypto.randomBytes(4).toString('hex')}`;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      entry.pendingRpcs.delete(reqId);
      reject(new Error(`Phone server RPC "${action}" timed out after ${Math.round(timeoutMs / 1000)}s.`));
    }, timeoutMs);

    entry.pendingRpcs.set(reqId, { resolve, reject, timer });
    const sent = entry.conn.sendJson({ type: 'rpc_request', reqId, action, payload });
    if (!sent) {
      clearTimeout(timer);
      entry.pendingRpcs.delete(reqId);
      reject(new Error('Failed to write to phone WebSocket connection.'));
    }
  });
}

async function deployProjectToNode(nodeId, payload) {
  const result = await sendRpc(nodeId, 'deploy_project', payload, 180000);
  if (payload.autoStart && result && result.pid) {
    remoteProcessState.set(payload.id, {
      isRunning: true,
      pid: result.pid,
      uptimeSeconds: 0,
      status: 'RUNNING'
    });
  }
  return result;
}

async function startProjectOnNode(nodeId, project) {
  const result = await sendRpc(nodeId, 'start_project', {
    id: project.id,
    name: project.name,
    gitUrl: project.gitUrl,
    branch: project.branch,
    rootDir: project.rootDir || '',
    buildCmd: project.buildCmd,
    startCmd: project.startCmd,
    port: project.port,
    env: project.env || {},
    autoRestart: Boolean(project.autoRestart)
  }, 180000);

  remoteProcessState.set(project.id, {
    isRunning: true,
    pid: result?.pid || null,
    uptimeSeconds: 0,
    status: 'RUNNING'
  });
  return result;
}

async function stopProjectOnNode(nodeId, projectId) {
  if (!isNodeOnline(nodeId)) {
    remoteProcessState.set(projectId, { isRunning: false, pid: null, uptimeSeconds: 0, status: 'OFFLINE' });
    return { success: true, offline: true };
  }
  const result = await sendRpc(nodeId, 'stop_project', { id: projectId }, 15000);
  remoteProcessState.set(projectId, { isRunning: false, pid: null, uptimeSeconds: 0, status: 'STOPPED' });
  return result;
}

async function rollbackProjectOnNode(nodeId, payload) {
  const result = await sendRpc(nodeId, 'rollback_project', payload, 120000);
  if (result && result.pid) {
    remoteProcessState.set(payload.id, {
      isRunning: true,
      pid: result.pid,
      uptimeSeconds: 0,
      status: 'RUNNING'
    });
  }
  return result;
}

async function deleteProjectOnNode(nodeId, projectId) {
  remoteProjectLogs.delete(projectId);
  remoteProcessState.delete(projectId);
  if (!isNodeOnline(nodeId)) return { success: true, skippedRemote: true };
  return sendRpc(nodeId, 'delete_project', { id: projectId }, 20000);
}

async function updateEnvOnNode(nodeId, projectId, env, restart = false) {
  if (!isNodeOnline(nodeId)) {
    throw new Error('Phone server is offline. Connect phone to sync .env file.');
  }
  return sendRpc(nodeId, 'update_env', { id: projectId, env, restart }, 60000);
}

async function fetchLogsFromNode(nodeId, projectId, type = 'all') {
  if (!isNodeOnline(nodeId)) {
    return getRemoteLogs(projectId, type);
  }
  try {
    const res = await sendRpc(nodeId, 'get_logs', { id: projectId, type }, 8000);
    if (res && Array.isArray(res.logs)) {
      if (type === 'all') {
        ensureLogBucket(projectId).all = res.logs;
      }
      return res.logs;
    }
  } catch {}
  return getRemoteLogs(projectId, type);
}

async function listFilesOnNode(nodeId, projectId, subDir = '') {
  return sendRpc(nodeId, 'list_files', { id: projectId, dir: subDir }, 10000);
}

async function readFileOnNode(nodeId, projectId, relPath) {
  return sendRpc(nodeId, 'read_file', { id: projectId, path: relPath }, 10000);
}

async function writeFileOnNode(nodeId, projectId, relPath, content, restart = false) {
  return sendRpc(nodeId, 'write_file', { id: projectId, path: relPath, content, restart }, 30000);
}

async function execCommandOnNode(nodeId, command) {
  return sendRpc(nodeId, 'exec_command', { command }, 20000);
}

async function toggleWakeLockOnNode(nodeId, enable) {
  return sendRpc(nodeId, 'toggle_wakelock', { enable: Boolean(enable) }, 8000);
}

async function sleepAllOnNode(nodeId) {
  return sendRpc(nodeId, 'sleep_all', {}, 20000);
}

async function shutdownNode(nodeId) {
  const entry = liveConnections.get(nodeId);
  if (!entry || !entry.conn || !entry.conn.isOpen) {
    return { success: true, alreadyOffline: true };
  }
  try {
    await sendRpc(nodeId, 'shutdown_agent', {}, 5000);
  } catch {}
  markNodeDisconnected(nodeId, 'Turned off remotely from dashboard');
  return { success: true };
}

async function proxyHttp(nodeId, { port, method, path, headers, bodyBase64 }) {
  return sendRpc(nodeId, 'proxy_http', { port, method, path, headers, bodyBase64 }, 30000);
}

const heartbeatSweep = setInterval(() => {
  const now = Date.now();
  for (const [nodeId, entry] of liveConnections.entries()) {
    if (!entry.conn || !entry.conn.isOpen) {
      markNodeDisconnected(nodeId, 'Socket dropped');
      continue;
    }
    if (now - entry.lastSeenAt > HEARTBEAT_TIMEOUT_MS) {
      try { entry.conn.close(4002, 'Heartbeat timeout'); } catch {}
      markNodeDisconnected(nodeId, 'Phone unreachable (heartbeat timeout)');
      continue;
    }
    entry.conn.ping('hb');
  }
}, HEARTBEAT_INTERVAL_MS);
if (heartbeatSweep.unref) heartbeatSweep.unref();

module.exports = {
  onDashboardEvent,
  emitDashboardEvent,
  createPairingNode,
  isNodeOnline,
  getLiveNodeTelemetry,
  getFirstOnlinePhoneNode,
  listNodesWithStatus,
  getRemoteProjectState,
  getRemoteLogs,
  clearRemoteLogs,
  appendRemoteLog,
  handleAgentWebSocket,
  deployProjectToNode,
  startProjectOnNode,
  stopProjectOnNode,
  rollbackProjectOnNode,
  deleteProjectOnNode,
  updateEnvOnNode,
  fetchLogsFromNode,
  listFilesOnNode,
  readFileOnNode,
  writeFileOnNode,
  execCommandOnNode,
  toggleWakeLockOnNode,
  sleepAllOnNode,
  shutdownNode,
  proxyHttp
};
