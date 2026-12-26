// ==============================================================================
// PHONIXPAAS CONSOLE CONTROLLER
// Full Vercel/Render-Style Workspace + Dedicated Project Detail Console
// ==============================================================================

let currentView = 'dashboard';
let activeProjectId = null;
let activeProjectDetail = null;
let activeProjectTab = 'overview';
let detailLogType = 'all';
let detailLogsCache = [];
let detailEnvMode = 'rows';
let detailFilesDir = '';

let allProjectsData = [];
let allNodesData = [];
let allEnvGroups = [];
let currentFilter = 'all';
let tunnelMode = 'quick';
let deploySourceMode = 'git';

let pendingUploadFiles = [];
let pendingUploadZipBase64 = null;
let inlineUploadFiles = [];
let inlineUploadZipBase64 = null;
let dashWs = null;

const BREADCRUMB_MAP = {
  dashboard: { section: 'Overview', page: 'Dashboard & Health' },
  nodes: { section: 'Infrastructure', page: 'Phone Servers (Termux)' },
  projects: { section: 'Projects', page: 'Services & Websites' },
  project: { section: 'Projects', page: 'Service Detail' },
  deployments: { section: 'Releases', page: 'Deployments & Snapshots' },
  envgroups: { section: 'Secrets', page: 'Environment Groups' },
  networking: { section: 'Networking', page: 'Domains & Tunnels' },
  monitoring: { section: 'Hardware', page: 'Sysfs & Live Processes' },
  devtools: { section: 'Developer Tools', page: 'Remote Termux Shell' },
  infrastructure: { section: 'Hardware', page: 'Power & WakeLock' },
  activity: { section: 'Audit', page: 'Activity Log' },
  settings: { section: 'Workspace', page: 'Settings & Backup' }
};

function getAuthHeaders(extra = {}) {
  const token = localStorage.getItem('phonix_token');
  return { ...extra, ...(token ? { Authorization: `Bearer ${token}` } : {}) };
}

document.addEventListener('DOMContentLoaded', async () => {
  initRouting();
  initEventListeners();

  const ok = await checkDashboardAuth();
  if (!ok) return;

  connectDashboardWebSocket();
  await fetchAllCoreData();

  setInterval(() => {
    if (document.hidden) return;
    fetchTelemetry();
    fetchNodes(currentView === 'nodes');
    fetchProjects(currentView === 'projects' || currentView === 'dashboard');
    if (currentView === 'dashboard' || currentView === 'activity') fetchActivity();
    if (currentView === 'monitoring') fetchMonitoring();
    if (currentView === 'project' && activeProjectId) {
      refreshActiveProjectDetail(false);
    }
  }, 5000);
});

async function checkDashboardAuth() {
  try {
    const res = await fetch('/api/auth/me', { headers: getAuthHeaders() });
    if (!res.ok) {
      window.location.href = `/login?redirect=${encodeURIComponent(window.location.pathname + window.location.hash)}`;
      return false;
    }
    const json = await res.json();
    if (!json.success || !json.user) {
      window.location.href = `/login?redirect=${encodeURIComponent(window.location.pathname + window.location.hash)}`;
      return false;
    }
    const avatar = document.getElementById('topNavUserAvatar');
    if (avatar) avatar.innerText = (json.user.name || json.user.email || 'A').charAt(0).toUpperCase();
    return true;
  } catch {
    return true;
  }
}

function connectDashboardWebSocket() {
  try {
    const token = localStorage.getItem('phonix_token') || '';
    const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
    const wsUrl = `${proto}//${location.host}/ws/dashboard${token ? '?token=' + encodeURIComponent(token) : ''}`;
    dashWs = new WebSocket(wsUrl);
    dashWs.onmessage = (evt) => {
      try {
        const msg = JSON.parse(evt.data);
        if (msg.type === 'node_status') {
          fetchNodes(currentView === 'nodes');
          fetchProjects(currentView === 'projects' || currentView === 'dashboard');
          if (currentView === 'project' && activeProjectId) refreshActiveProjectDetail(false);
        } else if (msg.type === 'project_status') {
          fetchProjects(currentView === 'projects' || currentView === 'dashboard');
          if (currentView === 'project' && msg.projectId === activeProjectId) refreshActiveProjectDetail(false);
        } else if (msg.type === 'project_log' && currentView === 'project' && msg.projectId === activeProjectId) {
          if (detailLogType === 'all' || detailLogType === (msg.stream || 'runtime')) {
            detailLogsCache = [...detailLogsCache, ...(msg.lines || [])].slice(-350);
            renderDetailLogs();
          }
        } else if (msg.type === 'telemetry') {
          fetchTelemetry();
        }
      } catch {}
    };
    dashWs.onclose = () => {
      setTimeout(connectDashboardWebSocket, 5000);
    };
  } catch {}
}

async function handleLogout() {
  try { await fetch('/api/auth/logout', { method: 'POST' }); } catch {}
  localStorage.removeItem('phonix_user');
  localStorage.removeItem('phonix_token');
  window.location.href = '/login';
}

function initEventListeners() {
  document.getElementById('newProjectForm')?.addEventListener('submit', handleNewProjectSubmit);
  document.getElementById('pairPhoneForm')?.addEventListener('submit', handleCreatePhonePairing);
  document.getElementById('sidebarSleepBtn')?.addEventListener('click', handleMasterSleep);

  document.getElementById('projectSearchInput')?.addEventListener('input', () => {
    if (currentView !== 'projects') switchView('projects');
    renderProjects(allProjectsData);
  });

  document.querySelectorAll('#projectFilterTabs .rd-tab-pill').forEach((pill) => {
    pill.addEventListener('click', () => {
      document.querySelectorAll('#projectFilterTabs .rd-tab-pill').forEach((p) => p.classList.remove('active'));
      pill.classList.add('active');
      currentFilter = pill.getAttribute('data-filter') || 'all';
      renderProjects(allProjectsData);
    });
  });

  document.getElementById('devTerminalForm')?.addEventListener('submit', (e) => {
    e.preventDefault();
    const inp = document.getElementById('devTerminalInput');
    if (inp.value.trim()) {
      executeTerminalCommand(inp.value.trim());
      inp.value = '';
    }
  });

  document.getElementById('dashTunnelToggleBtn')?.addEventListener('click', toggleTunnelAction);
  document.getElementById('btnStartTunnelNet')?.addEventListener('click', toggleTunnelAction);
  document.getElementById('btnTunnelQuickMode')?.addEventListener('click', () => selectTunnelMode('quick'));
  document.getElementById('btnTunnelTokenMode')?.addEventListener('click', () => selectTunnelMode('token'));
  document.getElementById('addDomainForm')?.addEventListener('submit', handleAddDomainSubmit);
  document.getElementById('infraWakeLockToggle')?.addEventListener('change', (e) => toggleWakeLockAction(e.target.checked));

  document.getElementById('btnSaveAllSettings')?.addEventListener('click', async () => {
    const body = {
      workspaceName: document.getElementById('setWorkspaceName')?.value.trim(),
      autoSleepBattery: parseInt(document.getElementById('setAutoSleepBattery')?.value || '20', 10),
      autoSleepTemp: parseInt(document.getElementById('setAutoSleepTemp')?.value || '43', 10),
      adminApiKey: document.getElementById('setAdminApiKey')?.value.trim() || ''
    };
    const res = await fetch('/api/settings', {
      method: 'PUT',
      headers: getAuthHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify(body)
    });
    const json = await res.json();
    if (json.success) {
      showToast('Settings saved.');
      fetchTelemetry();
    } else showToast(json.error || 'Save failed');
  });
}

// ----------------------------------------------------
// ROUTING
// ----------------------------------------------------
function initRouting() {
  window.addEventListener('hashchange', handleHashRoute);
  handleHashRoute();
}

function handleHashRoute() {
  const raw = (window.location.hash || '#dashboard').replace(/^#/, '');
  if (raw.startsWith('project/')) {
    const id = decodeURIComponent(raw.slice('project/'.length));
    openProjectDetail(id, false);
    return;
  }
  const view = BREADCRUMB_MAP[raw] ? raw : 'dashboard';
  switchView(view, false);
}

function switchView(viewName, updateHash = true) {
  if (!BREADCRUMB_MAP[viewName]) viewName = 'dashboard';
  currentView = viewName;
  if (viewName !== 'project') activeProjectId = null;

  if (updateHash) window.location.hash = viewName;

  const info = BREADCRUMB_MAP[viewName];
  const secEl = document.getElementById('breadcrumbSection');
  const pageEl = document.getElementById('breadcrumbPage');
  if (secEl) secEl.innerText = info.section;
  if (pageEl) {
    pageEl.innerText = viewName === 'project' && activeProjectDetail
      ? activeProjectDetail.name
      : info.page;
  }

  document.querySelectorAll('.rd-nav-item').forEach((el) => {
    const target = el.getAttribute('data-view');
    el.classList.toggle('active', target === viewName || (viewName === 'project' && target === 'projects'));
  });

  document.querySelectorAll('.rd-view').forEach((v) => v.classList.remove('active'));
  document.getElementById(`view-${viewName}`)?.classList.add('active');

  if (viewName === 'dashboard') {
    fetchTelemetry();
    fetchNodes(false);
    fetchProjects(true);
    fetchActivity();
  } else if (viewName === 'projects') {
    fetchTelemetry();
    fetchNodes(false);
    fetchProjects(true);
  } else if (viewName === 'nodes') {
    fetchNodes(true);
  } else if (viewName === 'deployments') {
    fetchDeployments();
  } else if (viewName === 'envgroups') {
    fetchEnvGroups();
  } else if (viewName === 'networking') {
    fetchNetworking();
  } else if (viewName === 'monitoring') {
    fetchMonitoring();
  } else if (viewName === 'infrastructure') {
    fetchHardwareProfile();
  } else if (viewName === 'devtools') {
    fetchNodes(false);
    fetchWebhooks();
  } else if (viewName === 'activity') {
    fetchActivity();
  } else if (viewName === 'settings') {
    fetchSettings();
  }
}

async function fetchAllCoreData() {
  await Promise.all([
    fetchNodes(false),
    fetchTelemetry(),
    fetchProjects(true),
    fetchActivity(),
    fetchEnvGroups(),
    fetchNetworking(),
    fetchHardwareProfile()
  ]);
  if (currentView === 'project' && activeProjectId) {
    await refreshActiveProjectDetail(true);
  }
}

// ----------------------------------------------------
// TELEMETRY & NODES
// ----------------------------------------------------
async function fetchNodes(render = true) {
  try {
    const res = await fetch('/api/nodes', { headers: getAuthHeaders() });
    if (!res.ok) return;
    const json = await res.json();
    if (!json.success) return;
    allNodesData = json.data || [];
    updateNodeSelectorsAndBanner();
    if (render) renderPhoneNodes();
  } catch {}
}

function updateNodeSelectorsAndBanner() {
  const onlineNodes = allNodesData.filter((n) => n.online);
  const sideCountEl = document.getElementById('sidePhoneCount');
  if (sideCountEl) sideCountEl.innerText = `${onlineNodes.length}/${allNodesData.length}`;

  const badgeDot = document.getElementById('phoneBadgeDot');
  const badgeText = document.getElementById('phoneBadgeText');
  const nodePill = document.getElementById('activeNodeStatusPill');

  if (onlineNodes.length > 0) {
    if (badgeDot) badgeDot.style.background = '#10b981';
    if (badgeText) badgeText.innerText = `${onlineNodes[0].name} (ON)`;
    if (nodePill) { nodePill.className = 'rd-badge rd-badge-success ml-1'; nodePill.innerText = `Phone Online (${onlineNodes[0].name})`; }
  } else if (allNodesData.length > 0) {
    if (badgeDot) badgeDot.style.background = '#ef233c';
    if (badgeText) badgeText.innerText = 'Phone Offline';
    if (nodePill) { nodePill.className = 'rd-badge rd-badge-error ml-1'; nodePill.innerText = 'Phone Offline'; }
  } else {
    if (badgeDot) badgeDot.style.background = '#facc15';
    if (badgeText) badgeText.innerText = 'Connect Phone';
    if (nodePill) { nodePill.className = 'rd-badge rd-badge-warn ml-1'; nodePill.innerText = 'Local Host Ready'; }
  }

  const bannerTitle = document.getElementById('dashPhoneBannerTitle');
  const bannerSub = document.getElementById('dashPhoneBannerSub');
  const bannerActions = document.getElementById('dashPhoneBannerActions');
  if (bannerTitle && bannerSub && bannerActions) {
    if (onlineNodes.length > 0) {
      const n = onlineNodes[0];
      bannerTitle.innerText = `Connected Phone Server: ${n.name} (ONLINE)`;
      bannerSub.innerText = `${n.deviceInfo?.platform || 'Termux'} (${n.deviceInfo?.arch || 'arm64'}) · ${n.runningCount} live site(s) · Stored on phone`;
      bannerActions.innerHTML = `
        <button type="button" onclick="openNewProjectModal('${n.id}')" class="px-4 py-2 rounded-xl bg-[#ef233c] hover:bg-[#d90429] text-white text-xs font-bold uppercase">+ Deploy to Phone</button>
        <button type="button" onclick="openPhoneTerminal('${n.id}')" class="rd-mini-btn">Termux Shell</button>
        <button type="button" onclick="shutdownPhoneNode('${n.id}', '${escapeJs(n.name)}')" class="rd-mini-btn" style="color:#ff6b81;">Turn Off Phone</button>
      `;
    } else if (allNodesData.length > 0) {
      bannerTitle.innerText = `Phone Server Offline (${allNodesData[0].name})`;
      bannerSub.innerText = 'Phone is turned off or Termux agent stopped. Phone-hosted websites currently return 503 Offline.';
      bannerActions.innerHTML = `
        <button type="button" onclick="switchView('nodes')" class="px-4 py-2 rounded-xl bg-[#ef233c] hover:bg-[#d90429] text-white text-xs font-bold uppercase">Reconnect Phone</button>
        <button type="button" onclick="openConnectPhoneModal()" class="rd-mini-btn">+ Pair Another</button>
      `;
    } else {
      bannerTitle.innerText = 'Connect Your Android Phone (Termux)';
      bannerSub.innerText = 'Pair your phone so deployed websites & .env files live on your phone and go down when turned off.';
      bannerActions.innerHTML = `<button type="button" onclick="openConnectPhoneModal()" class="px-4 py-2 rounded-xl bg-[#ef233c] hover:bg-[#d90429] text-white text-xs font-bold uppercase">+ Pair Phone</button>`;
    }
  }

  const nodeSelect = document.getElementById('projectNodeId');
  if (nodeSelect) {
    const prev = nodeSelect.value;
    const opts = allNodesData.map((n) => `<option value="${n.id}">${n.online ? '📱 ' + escapeHtml(n.name) + ' (ONLINE)' : '📴 ' + escapeHtml(n.name) + ' (OFFLINE)'}</option>`).join('');
    nodeSelect.innerHTML = `${opts}<option value="local">🖥️ Local Host Server</option>`;
    if (prev && [...nodeSelect.options].some((o) => o.value === prev)) nodeSelect.value = prev;
    else if (onlineNodes.length > 0) nodeSelect.value = onlineNodes[0].id;
  }

  const termSelect = document.getElementById('terminalNodeSelect');
  if (termSelect) {
    const prevT = termSelect.value;
    const opts = allNodesData.map((n) => `<option value="${n.id}" ${n.online ? '' : 'disabled'}>📱 ${escapeHtml(n.name)} (${n.online ? 'ONLINE' : 'OFFLINE'})</option>`).join('');
    termSelect.innerHTML = `${opts}<option value="local">🖥️ Local Host</option>`;
    if (prevT && [...termSelect.options].some((o) => o.value === prevT && !o.disabled)) termSelect.value = prevT;
    else if (onlineNodes.length > 0) termSelect.value = onlineNodes[0].id;
  }
}

function renderPhoneNodes() {
  const grid = document.getElementById('phoneNodesGrid');
  if (!grid) return;
  if (allNodesData.length === 0) {
    grid.innerHTML = `<div class="md:col-span-2 glass-card rounded-2xl p-8 text-center space-y-3"><h3 class="text-lg font-bold font-manrope text-white">No Phone Servers Paired</h3><p class="text-xs font-mono text-zinc-400">Click "+ Pair New Phone" and paste the command in Termux on your phone.</p><button type="button" onclick="openConnectPhoneModal()" class="px-5 py-2.5 rounded-xl bg-[#ef233c] hover:bg-[#d90429] text-white text-xs font-bold uppercase">+ Pair New Phone</button></div>`;
    return;
  }

  grid.innerHTML = allNodesData.map((n) => {
    const batt = n.telemetry?.battery;
    const mem = n.telemetry?.memory;
    return `
      <div class="rd-project-card space-y-4">
        <div class="flex items-start justify-between gap-2">
          <div>
            <h3 class="text-base font-bold font-manrope text-white flex items-center gap-2">
              <iconify-icon icon="lucide:smartphone" class="w-4 h-4 text-[#ef233c]"></iconify-icon>
              <span>${escapeHtml(n.name)}</span>
              <span class="rd-badge ${n.online ? 'rd-badge-success' : 'rd-badge-error'}">${n.online ? 'ONLINE' : 'OFFLINE'}</span>
            </h3>
            <div class="text-[11px] font-mono text-zinc-400 mt-1">${escapeHtml(n.deviceInfo?.platform || 'Android Termux')} · ${escapeHtml(n.deviceInfo?.arch || 'arm64')} · IP ${escapeHtml(n.deviceInfo?.ip || '--')}</div>
          </div>
          <span class="rd-badge rd-badge-neutral">${escapeHtml(n.pairCode)}</span>
        </div>
        <div class="rd-metrics-grid-3 text-xs font-mono">
          <div class="p-2.5 rounded-xl bg-black/50 border border-white/5"><div class="text-zinc-500 text-[10px]">Battery</div><div class="font-bold text-white">${batt ? `${batt.percentage}% · ${batt.temperature}°C` : '--'}</div></div>
          <div class="p-2.5 rounded-xl bg-black/50 border border-white/5"><div class="text-zinc-500 text-[10px]">RAM</div><div class="font-bold text-white">${mem ? `${mem.used}/${mem.total} MB` : '--'}</div></div>
          <div class="p-2.5 rounded-xl bg-black/50 border border-white/5"><div class="text-zinc-500 text-[10px]">Sites Live</div><div class="font-bold text-white">${n.runningCount}/${n.projectCount}</div></div>
        </div>
        <div class="p-2.5 rounded-xl bg-black/60 border border-white/10 font-mono text-[11px] text-zinc-300 flex items-center justify-between gap-2">
          <span class="truncate">${escapeHtml(n.connectCommand)}</span>
          <button type="button" onclick="copyText('${escapeJs(n.connectCommand)}')" class="rd-mini-btn shrink-0">Copy</button>
        </div>
        <div class="flex flex-wrap gap-2 pt-2 border-t border-white/5">
          ${n.online ? `
            <button type="button" onclick="openNewProjectModal('${n.id}')" class="rd-mini-btn rd-mini-btn-primary">+ Deploy Site</button>
            <button type="button" onclick="openPhoneTerminal('${n.id}')" class="rd-mini-btn">Termux Shell</button>
            <button type="button" onclick="shutdownPhoneNode('${n.id}', '${escapeJs(n.name)}')" class="rd-mini-btn" style="color:#ff6b81;">Turn Off Phone</button>
          ` : `<button type="button" onclick="showNodePairDetails('${n.id}')" class="rd-mini-btn">Reconnect Command</button>`}
          <button type="button" onclick="deletePhoneNode('${n.id}', '${escapeJs(n.name)}')" class="rd-mini-btn">Remove</button>
        </div>
      </div>
    `;
  }).join('');
}

async function fetchTelemetry() {
  try {
    const res = await fetch('/api/telemetry');
    const json = await res.json();
    if (!json.success) return;
    const d = json.data;
    const batt = d.battery || {};
    const mem = d.memory || {};
    const stor = d.storage || {};

    const wsEl = document.getElementById('workspaceTitle');
    if (wsEl) wsEl.innerText = d.activeNodeName ? `${d.activeNodeName} (${d.workspaceName || 'Edge'})` : (d.workspaceName || 'PhonixPaaS Edge Cluster');
    const archEl = document.getElementById('workspaceArchTag');
    if (archEl) archEl.innerText = d.phoneConnected ? '(Phone Connected)' : '(Local Host Mode)';

    const battStatusEl = document.getElementById('statBatteryStatusBadge');
    if (battStatusEl) battStatusEl.innerText = String(batt.status || 'READY').toUpperCase();

    const topBattEl = document.getElementById('topbarBattery');
    const topTempEl = document.getElementById('topbarTemp');
    if (topBattEl) topBattEl.innerText = `${batt.percentage ?? '--'}%`;
    if (topTempEl) topTempEl.innerText = `${batt.temperature ?? '--'}°C`;

    const statBattEl = document.getElementById('statBatteryVal');
    const statBattBar = document.getElementById('statBatteryBar');
    const statBattSub = document.getElementById('statBatterySub');
    if (statBattEl) statBattEl.innerText = `${batt.percentage ?? '--'}%`;
    if (statBattBar) statBattBar.style.width = `${Math.min(100, Math.max(0, batt.percentage || 0))}%`;
    if (statBattSub) statBattSub.innerText = `Temp: ${batt.temperature ?? '--'}°C · ${batt.status || 'UNKNOWN'}`;

    const ramPct = mem.total ? Math.round((mem.used / mem.total) * 100) : 0;
    const statRamEl = document.getElementById('statRamVal');
    const statRamPctEl = document.getElementById('statRamPercent');
    const statRamBar = document.getElementById('statRamBar');
    const statRamSub = document.getElementById('statRamSub');
    if (statRamEl) statRamEl.innerText = `${mem.used ?? '--'} MB`;
    if (statRamPctEl) statRamPctEl.innerText = `${ramPct}%`;
    if (statRamBar) statRamBar.style.width = `${Math.min(100, Math.max(0, ramPct))}%`;
    if (statRamSub) statRamSub.innerText = `${mem.free ?? '--'} MB free of ${mem.total ?? '--'} MB`;

    const storPct = stor.percentage || 0;
    const statStorEl = document.getElementById('statStorageVal');
    const statStorPctEl = document.getElementById('statStoragePercent');
    const statStorBar = document.getElementById('statStorageBar');
    const statStorSub = document.getElementById('statStorageSub');
    if (statStorEl) statStorEl.innerText = `${stor.usedGB ?? '--'} GB`;
    if (statStorPctEl) statStorPctEl.innerText = `${storPct}%`;
    if (statStorBar) statStorBar.style.width = `${Math.min(100, Math.max(0, storPct))}%`;
    if (statStorSub) statStorSub.innerText = `${stor.freeGB ?? '--'} GB free of ${stor.totalGB ?? '--'} GB`;

    const tunnelEl = document.getElementById('dashTunnelUrl');
    const tunnelBtn = document.getElementById('dashTunnelToggleBtn');
    if (tunnelEl && tunnelBtn) {
      if (d.tunnel?.active && d.tunnel?.url) {
        tunnelEl.innerHTML = `<span class="w-2 h-2 rounded-full bg-emerald-400"></span><a href="${escapeHtml(d.tunnel.url)}" target="_blank" class="text-[#ff6b81] underline truncate max-w-[220px]">${escapeHtml(d.tunnel.url)}</a>`;
        tunnelBtn.innerText = 'Stop Tunnel';
      } else {
        tunnelEl.innerHTML = `<span class="w-2 h-2 rounded-full bg-[#ef233c]"></span><span class="truncate max-w-[220px]">Tunnel: inactive (Proxy Active)</span>`;
        tunnelBtn.innerText = 'Start Tunnel';
      }
    }
  } catch {}
}

async function fetchHardwareProfile() {
  try {
    const res = await fetch('/api/telemetry/hardware');
    const json = await res.json();
    if (!json.success) return;
    const h = json.data || {};
    const nodeEl = document.getElementById('infraNode');
    const archEl = document.getElementById('infraArch');
    const osEl = document.getElementById('infraOs');
    const cpuEl = document.getElementById('infraCpu');
    if (nodeEl) nodeEl.innerText = h.remoteNodeName ? `${h.remoteNodeName} (${h.cpuModel || 'ARM64'})` : (h.cpuModel || h.hostname || '--');
    if (archEl) archEl.innerText = h.arch || '--';
    if (osEl) osEl.innerText = h.platform || '--';
    if (cpuEl) cpuEl.innerText = `${h.cpuCores || '--'} Cores · Node ${h.nodeVersion || ''}`;
  } catch {}
}

async function fetchMonitoring() {
  try {
    const [telRes, procRes, actRes] = await Promise.all([
      fetch('/api/telemetry').then((r) => r.json()),
      fetch('/api/telemetry/processes').then((r) => r.json()),
      fetch('/api/activity?limit=25').then((r) => r.json())
    ]);
    await fetchHardwareProfile();
    if (telRes.success) {
      const b = telRes.data.battery || {};
      const stEl = document.getElementById('monBatteryStatus');
      const pctEl = document.getElementById('monBatteryPct');
      const tmpEl = document.getElementById('monBatteryTemp');
      const vltEl = document.getElementById('monBatteryVolt');
      const lblEl = document.getElementById('monNodeLabel');
      if (stEl) stEl.innerText = b.status || '--';
      if (pctEl) pctEl.innerText = `${b.percentage ?? '--'}%`;
      if (tmpEl) tmpEl.innerText = `${b.temperature ?? '--'}°C`;
      if (vltEl) vltEl.innerText = b.voltage || '4.15V';
      if (lblEl) lblEl.innerText = telRes.data.activeNodeName ? `Phone: ${telRes.data.activeNodeName}` : 'Local Host Hardware';
    }
    const procsBody = document.getElementById('processesTableBody');
    if (procsBody && procRes.success) {
      procsBody.innerHTML = (procRes.data || []).map((p) => `
        <tr>
          <td class="p-2.5 text-[#ff6b81]">${escapeHtml(String(p.pid || '--'))}</td>
          <td class="p-2.5 font-bold text-white">${escapeHtml(p.name || p.projectId)}</td>
          <td class="p-2.5">${escapeHtml(p.nodeName || 'Local Host')}</td>
          <td class="p-2.5">:${p.port}</td>
          <td class="p-2.5">${p.uptimeSeconds || 0}s</td>
          <td class="p-2.5"><span class="rd-badge rd-badge-success">${escapeHtml(p.status || 'RUNNING')}</span></td>
        </tr>
      `).join('') || '<tr><td colspan="6" class="p-4 text-center text-zinc-500">No active site processes running right now.</td></tr>';
    }
    const termOut = document.getElementById('terminalOutput');
    if (termOut && actRes.success) {
      termOut.innerHTML = (actRes.data || []).map((a) => `
        <div><span class="text-zinc-500">[${new Date(a.timestamp).toLocaleTimeString()}]</span> <span class="text-[#ef233c]">${escapeHtml(a.type)}</span> <strong class="text-white">${escapeHtml(a.title)}</strong> — ${escapeHtml(a.message)}</div>
      `).join('') || '<div class="text-zinc-500">No system events recorded yet.</div>';
    }
  } catch {}
}

// ----------------------------------------------------
// PROJECTS LIST
// ----------------------------------------------------
async function fetchProjects(render = true) {
  try {
    const res = await fetch('/api/projects', { headers: getAuthHeaders() });
    const json = await res.json();
    if (!json.success) return;
    allProjectsData = json.data || [];

    const total = allProjectsData.length;
    const running = allProjectsData.filter((p) => p.isRunning).length;
    const stopped = total - running;

    const cAll = document.getElementById('countAll');
    const cRun = document.getElementById('countRunning');
    const cStop = document.getElementById('countStopped');
    const cSide = document.getElementById('sideProjectCount');
    const cBadge = document.getElementById('statActiveServices');
    const cBar = document.getElementById('statServicesBar');
    if (cAll) cAll.innerText = total;
    if (cRun) cRun.innerText = running;
    if (cStop) cStop.innerText = stopped;
    if (cSide) cSide.innerText = total;
    if (cBadge) cBadge.innerText = `${running} Live`;
    if (cBar) cBar.style.width = total ? `${Math.round((running / total) * 100)}%` : '0%';

    const domSel = document.getElementById('newDomainService');
    if (domSel) {
      domSel.innerHTML = allProjectsData.map((p) => `<option value="${p.id}:${p.port}">${escapeHtml(p.name)} (:${p.port})</option>`).join('');
    }
    if (render) renderProjects(allProjectsData);
  } catch {}
}

function buildProjectCardHtml(p) {
  let badgeClass = 'rd-badge-neutral';
  let badgeText = 'STOPPED';
  if (p.nodeId !== 'local' && !p.nodeOnline) { badgeClass = 'rd-badge-error'; badgeText = 'PHONE OFFLINE'; }
  else if (p.isRunning) { badgeClass = 'rd-badge-success'; badgeText = 'LIVE'; }
  else if (p.status === 'ERROR') { badgeClass = 'rd-badge-error'; badgeText = 'ERROR'; }

  const shareUrl = p.shareUrl || `/site/${p.id}/`;
  const hostLabel = p.nodeId !== 'local' ? `Phone: ${p.nodeName}` : 'Local Host';

  return `
    <div class="rd-project-card flex flex-col justify-between gap-3.5 cursor-pointer" onclick="openProjectDetail('${p.id}')">
      <div class="space-y-1.5">
        <div class="flex items-start justify-between gap-2">
          <div class="min-w-0">
            <h3 class="text-sm sm:text-base font-bold font-manrope text-white truncate">${escapeHtml(p.name)}</h3>
            <div class="text-[11px] font-mono text-zinc-400 mt-0.5 truncate">${escapeHtml(hostLabel)} · :${p.port} · ${escapeHtml(p.category || 'app')}</div>
          </div>
          <span class="rd-badge ${badgeClass}">${badgeText}</span>
        </div>
        <div class="text-[11px] font-mono text-zinc-500 truncate">${escapeHtml(p.gitUrl || (p.sourceType === 'upload' ? 'Uploaded Files / ZIP' : 'Hosted Project'))}</div>
      </div>

      <div class="space-y-2.5" onclick="event.stopPropagation()">
        <div class="p-2 rounded-xl bg-black/60 border border-white/10 flex items-center justify-between gap-2 text-[11px] font-mono">
          <a href="${escapeHtml(shareUrl)}" target="_blank" class="truncate underline ${p.isRunning ? 'text-emerald-400' : 'text-[#ff6b81]'}">${escapeHtml(shareUrl.replace(/^https?:\/\//, ''))}</a>
          <button type="button" onclick="copyText('${escapeJs(shareUrl)}')" class="rd-mini-btn shrink-0">Copy</button>
        </div>

        <div class="flex flex-wrap items-center justify-between pt-2 border-t border-white/5 text-[11px] font-mono text-zinc-400 gap-2">
          <span>${p.metrics?.totalRequests || 0} reqs · ${p.deployments?.length || 0} deploys</span>
          <div class="flex flex-wrap gap-1.5">
            <button type="button" onclick="openProjectTabQuick('${p.id}', 'logs')" class="rd-mini-btn">Logs</button>
            <button type="button" onclick="openProjectTabQuick('${p.id}', 'env')" class="rd-mini-btn">.env</button>
            <button type="button" onclick="openProjectDetail('${p.id}')" class="rd-mini-btn">Manage →</button>
            <button type="button" onclick="toggleProjectPower('${p.id}', ${!p.isRunning})" class="rd-mini-btn" style="color:${p.isRunning ? '#ff6b81' : '#34d399'};">${p.isRunning ? 'Stop' : 'Start'}</button>
          </div>
        </div>
      </div>
    </div>
  `;
}

function renderProjects(projects) {
  const q = (document.getElementById('projectSearchInput')?.value || '').trim().toLowerCase();

  const filtered = projects.filter((p) => {
    if (q && !p.name.toLowerCase().includes(q) && !(p.gitUrl || '').toLowerCase().includes(q)) return false;
    if (currentFilter === 'running') return p.isRunning;
    if (currentFilter === 'stopped') return !p.isRunning;
    if (currentFilter === 'static-site') return p.category === 'static-site';
    if (currentFilter === 'api') return p.category === 'api';
    return true;
  });

  const createCard = `
    <div class="rd-create-project-card" onclick="openNewProjectModal()">
      <div class="w-10 h-10 rounded-full bg-[#ef233c]/15 border border-[#ef233c]/40 flex items-center justify-center text-[#ef233c]">
        <iconify-icon icon="lucide:plus" class="w-5 h-5"></iconify-icon>
      </div>
      <div class="text-sm font-bold font-manrope text-white">Deploy New Website</div>
      <div class="text-[11px] font-mono text-zinc-400 text-center">Git repo, folder, or .zip directly to your phone</div>
    </div>
  `;

  const dashGrid = document.getElementById('projectsGrid');
  if (dashGrid) {
    dashGrid.innerHTML = (projects.length === 0
      ? createCard
      : projects.slice(0, 4).map(buildProjectCardHtml).join('') + (projects.length < 4 ? createCard : ''));
  }

  const fullGrid = document.getElementById('projectsFullGrid');
  if (!fullGrid) return;
  if (filtered.length === 0) {
    fullGrid.innerHTML = `
      <div class="md:col-span-2 glass-card rounded-2xl p-8 text-center space-y-3">
        <div class="text-lg font-bold font-manrope text-white">No Websites Match This Filter</div>
        <p class="text-xs font-mono text-zinc-400">Pair your Android phone and deploy a Git repo, folder, or .zip archive with .env variables.</p>
        <button type="button" onclick="openNewProjectModal()" class="px-5 py-2.5 rounded-xl bg-[#ef233c] hover:bg-[#d90429] text-white text-xs font-bold uppercase">+ Deploy Website</button>
      </div>
    `;
    return;
  }

  fullGrid.innerHTML = filtered.map(buildProjectCardHtml).join('') + createCard;
}

async function openProjectTabQuick(projectId, tabName) {
  activeProjectTab = tabName;
  await openProjectDetail(projectId);
  switchProjectTab(tabName);
}

// ----------------------------------------------------
// DEDICATED PROJECT DETAIL CONSOLE
// ----------------------------------------------------
async function openProjectDetail(projectId, updateHash = true) {
  activeProjectId = projectId;
  currentView = 'project';
  if (updateHash) window.location.hash = `project/${encodeURIComponent(projectId)}`;
  switchView('project', false);
  await refreshActiveProjectDetail(true);
  switchProjectTab(activeProjectTab || 'overview');
}

async function refreshActiveProjectDetail(loadSecondary = true) {
  if (!activeProjectId) return;
  try {
    const res = await fetch(`/api/projects/${activeProjectId}`, { headers: getAuthHeaders() });
    if (!res.ok) { switchView('projects'); return; }
    const json = await res.json();
    const p = json.data;
    activeProjectDetail = p;

    document.getElementById('breadcrumbSection').innerText = 'Projects';
    document.getElementById('breadcrumbPage').innerText = p.name;
    document.getElementById('detailProjName').innerText = p.name;

    const statusBadge = document.getElementById('detailProjStatusBadge');
    if (p.nodeId !== 'local' && !p.nodeOnline) { statusBadge.className = 'rd-badge rd-badge-error'; statusBadge.innerText = 'PHONE OFFLINE (DOWN)'; }
    else if (p.isRunning) { statusBadge.className = 'rd-badge rd-badge-success'; statusBadge.innerText = 'LIVE'; }
    else { statusBadge.className = 'rd-badge rd-badge-neutral'; statusBadge.innerText = p.status || 'STOPPED'; }

    const nodeBadge = document.getElementById('detailProjNodeBadge');
    nodeBadge.className = `rd-badge ${p.nodeId === 'local' ? 'rd-badge-neutral' : (p.nodeOnline ? 'rd-badge-success' : 'rd-badge-error')}`;
    nodeBadge.innerText = p.nodeId === 'local' ? 'Local Host' : `Phone: ${p.nodeName}`;

    document.getElementById('detailProjMeta').innerText = `ID: ${p.id} · Port :${p.port} · ${p.category}`;
    document.getElementById('detailProjTopActions').innerHTML = `
      <button onclick="toggleProjectPower('${p.id}', ${!p.isRunning})" class="px-3.5 py-2 rounded-lg text-xs font-bold uppercase ${p.isRunning ? 'bg-white/10 text-[#ff4d6d]' : 'bg-emerald-600 text-white'}">${p.isRunning ? 'Stop' : 'Start'}</button>
      <button onclick="redeployProject('${p.id}')" class="px-3.5 py-2 rounded-lg bg-[#ef233c] text-white text-xs font-bold uppercase">Redeploy</button>
    `;

    // Overview Tab
    const shareUrl = p.shareUrl || `/site/${p.id}/`;
    const urlEl = document.getElementById('detailPrimaryUrl');
    urlEl.href = shareUrl;
    urlEl.innerText = shareUrl;
    document.getElementById('detailOpenBtn').href = shareUrl;
    document.getElementById('detailShareState').innerText = p.isRunning ? '🟢 Responding 200 OK' : '🔴 Returning 503 Offline';
    document.getElementById('detailSubdomainUrl').innerText = p.subdomainUrl || 'N/A';
    document.getElementById('detailHostInfo').innerText = p.nodeId === 'local' ? 'Stored locally in ./projects' : `Stored on phone "${p.nodeName}"`;
    document.getElementById('detailBuildCmd').innerText = p.buildCmd || '(none)';
    document.getElementById('detailStartCmd').innerText = p.startCmd || '(none)';
    document.getElementById('detailRootDir').innerText = p.rootDir || './';
    document.getElementById('detailPidUptime').innerText = p.isRunning ? `PID ${p.pid} · ${p.uptimeSeconds}s` : 'Stopped';
    document.getElementById('detailLastDeploy').innerText = p.lastDeployedAt ? new Date(p.lastDeployedAt).toLocaleString() : '--';

    // Metrics Tab
    const m = p.metrics || {};
    document.getElementById('metTotalReqs').innerText = m.totalRequests || 0;
    document.getElementById('met2xx').innerText = m.status2xx || 0;
    document.getElementById('metErrors').innerText = (m.status4xx || 0) + (m.status5xx || 0);
    document.getElementById('metLatency').innerText = `${m.avgLatencyMs || 0} ms`;

    // Deployments table
    const depBody = document.getElementById('detailDeploymentsBody');
    depBody.innerHTML = (p.deployments || []).map((d) => `
      <tr>
        <td class="p-2.5 font-bold">${escapeHtml(d.version)}</td>
        <td class="p-2.5">${escapeHtml(d.trigger || 'Deploy')}</td>
        <td class="p-2.5">${escapeHtml(d.commit?.hash || '')} ${escapeHtml(d.commit?.message || '')}</td>
        <td class="p-2.5"><span class="rd-badge ${d.status === 'SUCCESS' ? 'rd-badge-success' : 'rd-badge-error'}">${d.status}</span></td>
        <td class="p-2.5">${escapeHtml(d.duration || '--')}</td>
        <td class="p-2.5 text-zinc-400">${new Date(d.deployedAt).toLocaleString()}</td>
        <td class="p-2.5 text-right">
          <button type="button" onclick="viewDeploymentLogs('${d.id}')" class="rd-mini-btn">Logs</button>
          <button type="button" onclick="rollbackProject('${p.id}', '${d.id}')" class="rd-mini-btn">Rollback</button>
        </td>
      </tr>
    `).join('') || '<tr><td colspan="7" class="p-4 text-center text-zinc-500">No deployments yet.</td></tr>';

    if (loadSecondary) {
      document.getElementById('cfgGitUrl').value = p.gitUrl || '';
      document.getElementById('cfgBranch').value = p.branch || 'main';
      document.getElementById('cfgRootDir').value = p.rootDir || '';
      document.getElementById('cfgHealthPath').value = p.healthCheckPath || '/';
      document.getElementById('cfgBuildCmd').value = p.buildCmd || '';
      document.getElementById('cfgStartCmd').value = p.startCmd || '';
      document.getElementById('cfgSharePin').value = p.sharePin || '';
      document.getElementById('cfgProjectName').value = p.name || '';
      document.getElementById('cfgAutoResume').checked = p.autoResume !== false;
      document.getElementById('cfgAutoRestart').checked = Boolean(p.autoRestart);
      await loadDetailEnv();
      await loadDetailDomains();
    }
  } catch {}
}

function switchProjectTab(tabName) {
  activeProjectTab = tabName;
  document.querySelectorAll('#projDetailTabs .rd-tab-pill').forEach((el) => {
    el.classList.toggle('active', el.getAttribute('data-ptab') === tabName);
  });
  document.querySelectorAll('.proj-tab-panel').forEach((el) => el.classList.remove('active'));
  document.getElementById(`projTab-${tabName}`)?.classList.add('active');

  if (tabName === 'logs') loadDetailLogs();
  else if (tabName === 'files') loadProjectFiles('');
  else if (tabName === 'env') loadDetailEnv();
  else if (tabName === 'domains') loadDetailDomains();
}

function viewDeploymentLogs(depId) {
  const dep = (activeProjectDetail?.deployments || []).find((d) => d.id === depId);
  if (!dep) return;
  switchProjectTab('logs');
  detailLogsCache = dep.logs || ['No saved build logs for this deployment.'];
  renderDetailLogs();
}

async function setDetailLogType(t) {
  detailLogType = t;
  ['All', 'Build', 'Runtime'].forEach((k) => {
    document.getElementById(`logType${k}`)?.classList.toggle('active', k.toLowerCase() === t);
  });
  await loadDetailLogs();
}

async function loadDetailLogs() {
  if (!activeProjectId) return;
  const res = await fetch(`/api/projects/${activeProjectId}/logs?type=${detailLogType}`, { headers: getAuthHeaders() });
  const json = await res.json();
  if (json.success) {
    detailLogsCache = json.data || [];
    renderDetailLogs();
  }
}

function renderDetailLogs() {
  const screen = document.getElementById('detailLogsScreen');
  if (!screen) return;
  const filter = (document.getElementById('detailLogFilter')?.value || '').toLowerCase();
  const lines = filter ? detailLogsCache.filter((l) => l.toLowerCase().includes(filter)) : detailLogsCache;
  screen.innerText = lines.length ? lines.join('\n') : 'No log lines recorded yet.';
  screen.scrollTop = screen.scrollHeight;
}

async function clearCurrentProjectLogs() {
  if (!activeProjectId) return;
  await fetch(`/api/projects/${activeProjectId}/logs`, { method: 'DELETE', headers: getAuthHeaders() });
  detailLogsCache = [];
  renderDetailLogs();
}

// Project Detail Env Editor
async function loadDetailEnv() {
  if (!activeProjectId) return;
  const res = await fetch(`/api/projects/${activeProjectId}/env`, { headers: getAuthHeaders() });
  const json = await res.json();
  if (!json.success) return;
  const env = json.data.env || {};
  populateDetailEnvRows(env);
  document.getElementById('detailEnvRawTextarea').value = json.data.envText || serializeEnvObjClient(env);

  const grpSel = document.getElementById('detailEnvGroupSelect');
  if (grpSel) {
    grpSel.innerHTML = '<option value="">Import Env Group...</option>' + allEnvGroups.map((g) => `<option value="${g.id}">${escapeHtml(g.name)} (${Object.keys(g.env || {}).length})</option>`).join('');
  }
}

function populateDetailEnvRows(env) {
  const wrap = document.getElementById('detailEnvRows');
  wrap.innerHTML = '';
  const keys = Object.keys(env || {});
  if (keys.length === 0) addDetailEnvRow('', '');
  else keys.forEach((k) => addDetailEnvRow(k, env[k]));
}

function addDetailEnvRow(key = '', val = '') {
  const wrap = document.getElementById('detailEnvRows');
  const row = document.createElement('div');
  row.className = 'rd-env-row';
  row.innerHTML = `
    <input type="text" placeholder="KEY" value="${escapeHtml(key)}" class="rd-input detail-env-key">
    <div class="relative">
      <input type="password" placeholder="VALUE" value="${escapeHtml(val)}" class="rd-input pr-8 detail-env-val">
      <button type="button" onclick="const i=this.previousElementSibling;i.type=i.type==='password'?'text':'password'" class="absolute right-2 top-1/2 -translate-y-1/2 text-zinc-400 hover:text-white text-xs"><iconify-icon icon="lucide:eye" class="w-3.5 h-3.5"></iconify-icon></button>
    </div>
    <button type="button" onclick="this.parentElement.remove()" class="rd-mini-btn text-center text-[#ff6b81]">✕</button>
  `;
  wrap.appendChild(row);
}

function collectDetailEnvFromRows() {
  const env = {};
  document.querySelectorAll('#detailEnvRows > div').forEach((r) => {
    const k = r.querySelector('.detail-env-key')?.value.trim();
    const v = r.querySelector('.detail-env-val')?.value ?? '';
    if (k) env[k] = v;
  });
  return env;
}

function switchDetailEnvMode(mode) {
  if (mode === detailEnvMode) return;
  if (mode === 'raw') {
    document.getElementById('detailEnvRawTextarea').value = serializeEnvObjClient(collectDetailEnvFromRows());
    document.getElementById('detailEnvRows').style.display = 'none';
    document.getElementById('detailEnvRawWrap').style.display = 'block';
    document.getElementById('detailBtnAddEnv').style.display = 'none';
  } else {
    populateDetailEnvRows(parseEnvTextClient(document.getElementById('detailEnvRawTextarea').value));
    document.getElementById('detailEnvRows').style.display = 'block';
    document.getElementById('detailEnvRawWrap').style.display = 'none';
    document.getElementById('detailBtnAddEnv').style.display = 'inline-block';
  }
  detailEnvMode = mode;
  document.getElementById('detailEnvModeRows').classList.toggle('active', mode === 'rows');
  document.getElementById('detailEnvModeRaw').classList.toggle('active', mode === 'raw');
}

function applySelectedEnvGroup() {
  const gid = document.getElementById('detailEnvGroupSelect')?.value;
  const grp = allEnvGroups.find((g) => g.id === gid);
  if (!grp) return;
  const current = detailEnvMode === 'raw' ? parseEnvTextClient(document.getElementById('detailEnvRawTextarea').value) : collectDetailEnvFromRows();
  const merged = { ...current, ...(grp.env || {}) };
  populateDetailEnvRows(merged);
  document.getElementById('detailEnvRawTextarea').value = serializeEnvObjClient(merged);
  showToast(`Imported variables from "${grp.name}". Click Save to apply.`);
}

async function importEnvIntoDetail(file) {
  if (!file) return;
  const text = await file.text();
  const parsed = parseEnvTextClient(text);
  document.getElementById('detailEnvRawTextarea').value = text;
  populateDetailEnvRows(parsed);
  showToast(`Loaded ${Object.keys(parsed).length} variable(s) from ${file.name}`);
}

function downloadDetailEnv() {
  const text = detailEnvMode === 'raw' ? document.getElementById('detailEnvRawTextarea').value : serializeEnvObjClient(collectDetailEnvFromRows());
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob([text], { type: 'text/plain' }));
  a.download = `${activeProjectId || 'project'}.env`;
  a.click();
}

async function saveDetailEnv(restart = false) {
  if (!activeProjectId) return;
  const body = detailEnvMode === 'raw'
    ? { envText: document.getElementById('detailEnvRawTextarea').value, restart }
    : { env: collectDetailEnvFromRows(), restart };
  const res = await fetch(`/api/projects/${activeProjectId}/env`, {
    method: 'PUT',
    headers: getAuthHeaders({ 'Content-Type': 'application/json' }),
    body: JSON.stringify(body)
  });
  const json = await res.json();
  if (json.success) {
    showToast(restart ? '.env saved & restarted!' : '.env saved!');
    await refreshActiveProjectDetail(false);
  } else showToast(json.error || 'Failed to save .env');
}

// File Explorer & Editor
async function loadProjectFiles(dir = '') {
  if (!activeProjectId) return;
  detailFilesDir = dir;
  document.getElementById('detailFilesCurDir').innerText = '/' + dir;
  const tree = document.getElementById('detailFileTree');
  tree.innerHTML = '<div class="text-zinc-500 p-2">Loading files from server...</div>';

  try {
    const res = await fetch(`/api/projects/${activeProjectId}/files?dir=${encodeURIComponent(dir)}`, { headers: getAuthHeaders() });
    const json = await res.json();
    if (!json.success) { tree.innerHTML = `<div class="text-red-400 p-2">${escapeHtml(json.error)}</div>`; return; }

    let html = '';
    if (dir) {
      const parent = dir.includes('/') ? dir.slice(0, dir.lastIndexOf('/')) : '';
      html += `<div onclick="loadProjectFiles('${escapeJs(parent)}')" class="p-1.5 rounded hover:bg-white/5 cursor-pointer text-zinc-400">📁 ..</div>`;
    }
    html += (json.data || []).map((f) => {
      if (f.isDirectory) {
        return `<div onclick="loadProjectFiles('${escapeJs(f.path)}')" class="p-1.5 rounded hover:bg-white/5 cursor-pointer text-blue-400">📁 ${escapeHtml(f.name)}</div>`;
      }
      return `<div onclick="openProjectFile('${escapeJs(f.path)}')" class="p-1.5 rounded hover:bg-white/5 cursor-pointer flex justify-between"><span>📄 ${escapeHtml(f.name)}</span><span class="text-zinc-500">${(f.size / 1024).toFixed(1)} KB</span></div>`;
    }).join('') || '<div class="text-zinc-500 p-2">Directory is empty.</div>';
    tree.innerHTML = html;
  } catch (err) {
    tree.innerHTML = `<div class="text-red-400 p-2">${escapeHtml(err.message)}</div>`;
  }
}

async function openProjectFile(relPath) {
  const res = await fetch(`/api/projects/${activeProjectId}/file?path=${encodeURIComponent(relPath)}`, { headers: getAuthHeaders() });
  const json = await res.json();
  if (!json.success) { showToast(json.error || 'Could not read file'); return; }
  document.getElementById('detailEditingFilePath').innerText = json.data.path;
  document.getElementById('detailFileEditor').value = json.data.content;
}

async function saveDetailFile(restart = false) {
  const relPath = document.getElementById('detailEditingFilePath').innerText;
  if (!relPath || relPath === 'Select a file') { showToast('Select a file first.'); return; }
  const content = document.getElementById('detailFileEditor').value;
  const res = await fetch(`/api/projects/${activeProjectId}/file`, {
    method: 'PUT',
    headers: getAuthHeaders({ 'Content-Type': 'application/json' }),
    body: JSON.stringify({ path: relPath, content, restart })
  });
  const json = await res.json();
  if (json.success) {
    showToast(restart ? `Saved ${relPath} & restarted!` : `Saved ${relPath}!`);
    loadProjectFiles(detailFilesDir);
  } else showToast(json.error || 'Save failed');
}

async function handleInlineUploadFiles(fileList) {
  const res = await readFilesForUpload(fileList);
  inlineUploadFiles = res.files;
  inlineUploadZipBase64 = res.zipBase64;
  document.getElementById('inlineUploadSummary').innerText = res.label;
}

async function submitInlineUpload() {
  if (!activeProjectId || (!inlineUploadZipBase64 && inlineUploadFiles.length === 0)) {
    showToast('Select files or a .zip archive first.');
    return;
  }
  const res = await fetch(`/api/projects/${activeProjectId}/upload`, {
    method: 'POST',
    headers: getAuthHeaders({ 'Content-Type': 'application/json' }),
    body: JSON.stringify({ files: inlineUploadFiles, zipBase64: inlineUploadZipBase64, restart: true })
  });
  const json = await res.json();
  if (json.success) {
    showToast('Uploaded to phone & restarted!');
    inlineUploadFiles = [];
    inlineUploadZipBase64 = null;
    document.getElementById('inlineUploadSummary').innerText = 'No files queued.';
    await refreshActiveProjectDetail(false);
    await loadProjectFiles('');
  } else showToast(json.error || 'Upload failed');
}

async function saveProjectBuildConfig() {
  const res = await fetch(`/api/projects/${activeProjectId}`, {
    method: 'PATCH',
    headers: getAuthHeaders({ 'Content-Type': 'application/json' }),
    body: JSON.stringify({
      gitUrl: document.getElementById('cfgGitUrl').value.trim(),
      branch: document.getElementById('cfgBranch').value.trim(),
      rootDir: document.getElementById('cfgRootDir').value.trim(),
      healthCheckPath: document.getElementById('cfgHealthPath').value.trim(),
      buildCmd: document.getElementById('cfgBuildCmd').value.trim(),
      startCmd: document.getElementById('cfgStartCmd').value.trim()
    })
  });
  const json = await res.json();
  if (json.success) { showToast('Build & run config saved!'); refreshActiveProjectDetail(false); }
  else showToast(json.error);
}

async function saveProjectPin() {
  const res = await fetch(`/api/projects/${activeProjectId}`, {
    method: 'PATCH',
    headers: getAuthHeaders({ 'Content-Type': 'application/json' }),
    body: JSON.stringify({ sharePin: document.getElementById('cfgSharePin').value.trim() })
  });
  const json = await res.json();
  if (json.success) showToast('Share link access PIN updated!');
  else showToast(json.error);
}

async function loadDetailDomains() {
  const res = await fetch('/api/networking/domains');
  const json = await res.json();
  const list = (json.data || []).filter((d) => d.projectId === activeProjectId);
  const el = document.getElementById('detailDomainsList');
  el.innerHTML = list.map((d) => `
    <div class="flex justify-between items-center p-2 rounded-xl bg-black/50 border border-white/10">
      <span>${escapeHtml(d.domain)}</span>
      <button type="button" onclick="deleteDomain('${d.id}').then(loadDetailDomains)" class="rd-mini-btn text-[#ff6b81]">Remove</button>
    </div>
  `).join('') || '<div class="text-zinc-500">No custom domains bound to this project.</div>';
}

async function addDetailDomain() {
  const domain = document.getElementById('detailNewDomainInput').value.trim();
  if (!domain || !activeProjectDetail) return;
  const res = await fetch('/api/networking/domains', {
    method: 'POST',
    headers: getAuthHeaders({ 'Content-Type': 'application/json' }),
    body: JSON.stringify({ domain, projectId: activeProjectId, port: activeProjectDetail.port })
  });
  const json = await res.json();
  if (json.success) {
    document.getElementById('detailNewDomainInput').value = '';
    loadDetailDomains();
    showToast(`Domain ${domain} mapped!`);
  } else showToast(json.error);
}

async function saveProjectSettings() {
  const res = await fetch(`/api/projects/${activeProjectId}`, {
    method: 'PATCH',
    headers: getAuthHeaders({ 'Content-Type': 'application/json' }),
    body: JSON.stringify({
      name: document.getElementById('cfgProjectName').value.trim(),
      autoResume: document.getElementById('cfgAutoResume').checked,
      autoRestart: document.getElementById('cfgAutoRestart').checked
    })
  });
  const json = await res.json();
  if (json.success) { showToast('Project settings saved!'); refreshActiveProjectDetail(false); }
  else showToast(json.error);
}

async function deleteCurrentDetailProject() {
  if (!activeProjectDetail) return;
  await deleteProject(activeProjectId, activeProjectDetail.name);
  switchView('projects');
}

// ----------------------------------------------------
// ENV GROUPS
// ----------------------------------------------------
async function fetchEnvGroups() {
  try {
    const res = await fetch('/api/env-groups', { headers: getAuthHeaders() });
    if (!res.ok) return;
    const json = await res.json();
    allEnvGroups = json.data || [];
    const list = document.getElementById('envGroupsList');
    if (!list) return;
    list.innerHTML = allEnvGroups.map((g) => `
      <div class="rd-project-card space-y-2 text-xs font-mono">
        <div class="flex justify-between items-center">
          <strong class="text-white font-manrope text-sm">${escapeHtml(g.name)}</strong>
          <button type="button" onclick="deleteEnvGroup('${g.id}')" class="rd-mini-btn text-[#ff6b81]">Delete</button>
        </div>
        <div class="text-zinc-400">${Object.keys(g.env || {}).length} variable(s): ${escapeHtml(Object.keys(g.env || {}).join(', '))}</div>
      </div>
    `).join('') || '<div class="md:col-span-2 glass-card rounded-2xl p-6 text-center text-xs font-mono text-zinc-500">No shared Env Groups created yet.</div>';
  } catch {}
}

async function createEnvGroup() {
  const name = document.getElementById('newEnvGroupName').value.trim();
  const envText = document.getElementById('newEnvGroupText').value;
  if (!name) { showToast('Group name is required.'); return; }
  const res = await fetch('/api/env-groups', {
    method: 'POST',
    headers: getAuthHeaders({ 'Content-Type': 'application/json' }),
    body: JSON.stringify({ name, envText })
  });
  const json = await res.json();
  if (json.success) {
    document.getElementById('newEnvGroupName').value = '';
    document.getElementById('newEnvGroupText').value = '';
    await fetchEnvGroups();
    showToast('Env Group created!');
  } else showToast(json.error);
}

async function deleteEnvGroup(id) {
  await fetch(`/api/env-groups/${id}`, { method: 'DELETE', headers: getAuthHeaders() });
  await fetchEnvGroups();
}

// ----------------------------------------------------
// GLOBAL DEPLOYMENTS, NETWORKING, ACTIVITY, SETTINGS
// ----------------------------------------------------
async function fetchDeployments() {
  const res = await fetch('/api/deployments');
  const json = await res.json();
  const tbody = document.getElementById('deploymentsTableBody');
  if (!tbody) return;
  tbody.innerHTML = (json.data || []).map((d) => `
    <tr>
      <td class="p-2.5 font-bold">${escapeHtml(d.version)}</td>
      <td class="p-2.5">${escapeHtml(d.projectName || d.projectId)}</td>
      <td class="p-2.5">${escapeHtml(d.commit?.hash || '')} ${escapeHtml(d.commit?.message || '')}</td>
      <td class="p-2.5"><span class="rd-badge ${d.status === 'SUCCESS' ? 'rd-badge-success' : 'rd-badge-error'}">${d.status}</span></td>
      <td class="p-2.5">${escapeHtml(d.duration || '--')}</td>
      <td class="p-2.5 text-zinc-400">${new Date(d.deployedAt).toLocaleString()}</td>
      <td class="p-2.5 text-right"><button type="button" onclick="openProjectDetail('${d.projectId}')" class="rd-mini-btn">Inspect</button></td>
    </tr>
  `).join('') || '<tr><td colspan="7" class="p-4 text-center text-zinc-500">No deployments recorded.</td></tr>';
}

async function fetchNetworking() {
  const [pJson, dJson, tJson] = await Promise.all([
    fetch('/api/networking/ports').then((r) => r.json()),
    fetch('/api/networking/domains').then((r) => r.json()),
    fetch('/api/tunnel').then((r) => r.json())
  ]);
  const portsBody = document.getElementById('portsTableBody');
  if (portsBody && pJson.success) {
    portsBody.innerHTML = pJson.data.map((p) => `
      <tr>
        <td class="p-2 text-[#ff4d6d]">:${p.port}</td>
        <td class="p-2">${escapeHtml(p.projectName)}</td>
        <td class="p-2"><span class="rd-badge ${p.status === 'LISTENING' ? 'rd-badge-success' : 'rd-badge-neutral'}">${p.status}</span></td>
        <td class="p-2"><a href="${escapeHtml(p.localUrl)}" target="_blank" class="underline text-[#ff6b81]">Open ↗</a></td>
      </tr>
    `).join('');
  }
  const domBody = document.getElementById('domainsTableBody');
  if (domBody && dJson.success) {
    domBody.innerHTML = (dJson.data || []).map((d) => `
      <tr>
        <td class="p-2 font-bold">${escapeHtml(d.domain)}</td>
        <td class="p-2">${escapeHtml(d.projectId || '')}</td>
        <td class="p-2">:${d.port}</td>
        <td class="p-2"><span class="rd-badge rd-badge-success">ACTIVE</span></td>
        <td class="p-2 text-right"><button type="button" onclick="deleteDomain('${d.id}')" class="rd-mini-btn text-[#ff6b81]">Remove</button></td>
      </tr>
    `).join('') || '<tr><td colspan="5" class="p-3 text-center text-zinc-500">No custom domains configured.</td></tr>';
  }
  if (tJson.success) {
    const t = tJson.data;
    const badge = document.getElementById('netTunnelBadge');
    const btn = document.getElementById('btnStartTunnelNet');
    if (badge) { badge.className = `rd-badge ${t.active ? 'rd-badge-success' : 'rd-badge-neutral'}`; badge.innerText = t.active ? `Live (${t.url})` : 'INACTIVE'; }
    if (btn) btn.innerText = t.active ? 'Stop Tunnel' : 'Start Cloudflare Tunnel';
  }
}

async function fetchActivity() {
  const res = await fetch('/api/activity?limit=80');
  const json = await res.json();
  if (!json.success) return;
  const filter = document.getElementById('activityFilterSelect')?.value || 'ALL';
  const items = filter === 'ALL' ? json.data : json.data.filter((a) => a.type === filter);
  const html = items.map((a) => `
    <div class="flex justify-between gap-3 py-2 border-b border-white/5 last:border-none">
      <div><span class="rd-badge ${a.status === 'SUCCESS' ? 'rd-badge-success' : 'rd-badge-warn'} mr-2">${escapeHtml(a.type)}</span><strong class="text-white">${escapeHtml(a.title)}</strong> <span class="text-zinc-400">— ${escapeHtml(a.message)}</span></div>
      <span class="text-zinc-500 shrink-0">${new Date(a.timestamp).toLocaleTimeString()}</span>
    </div>
  `).join('') || '<div class="text-zinc-500">No matching events.</div>';
  const dashList = document.getElementById('dashboardActivityList');
  const fullList = document.getElementById('activityFullList');
  if (dashList) dashList.innerHTML = html;
  if (fullList) fullList.innerHTML = html;
}

async function fetchWebhooks() {
  const res = await fetch('/api/tools/webhooks');
  const json = await res.json();
  const tbody = document.getElementById('webhooksTableBody');
  if (!tbody || !json.success) return;
  tbody.innerHTML = json.data.map((w) => `
    <tr>
      <td class="p-2 font-bold">${escapeHtml(w.projectName)}</td>
      <td class="p-2 text-[#ff6b81]">${escapeHtml(w.webhookUrl)}</td>
      <td class="p-2 text-right"><button type="button" onclick="copyText('${escapeJs(w.webhookUrl)}')" class="rd-mini-btn">Copy</button> <button type="button" onclick="testWebhookPing('${w.projectId}')" class="rd-mini-btn">Ping</button></td>
    </tr>
  `).join('');
}

async function fetchSettings() {
  const res = await fetch('/api/settings', { headers: getAuthHeaders() });
  const json = await res.json();
  if (!json.success) return;
  const s = json.data;
  document.getElementById('setWorkspaceName').value = s.workspaceName || 'My Workspace';
  document.getElementById('setAutoSleepBattery').value = s.autoSleepBattery ?? 20;
  document.getElementById('setAutoSleepTemp').value = s.autoSleepTemp ?? 43;
  document.getElementById('setAdminApiKey').value = s.adminApiKey || '';
  const wl = await fetch('/api/infrastructure/wakelock').then((r) => r.json());
  if (wl.success) document.getElementById('infraWakeLockToggle').checked = Boolean(wl.data.wakeLock);
}

// ----------------------------------------------------
// ACTIONS
// ----------------------------------------------------
function openConnectPhoneModal() {
  document.getElementById('pairCommandResult').style.display = 'none';
  openModal('connectPhoneModal');
}

async function handleCreatePhonePairing(e) {
  e.preventDefault();
  const name = document.getElementById('pairPhoneName').value.trim() || 'My Android Phone';
  const res = await fetch('/api/nodes', {
    method: 'POST',
    headers: getAuthHeaders({ 'Content-Type': 'application/json' }),
    body: JSON.stringify({ name })
  });
  const json = await res.json();
  if (!json.success) { showToast(json.error); return; }
  document.getElementById('pairOneLineCmd').innerText = json.data.connectCommand;
  document.getElementById('pairManualCmd').innerText = json.data.manualCommand;
  document.getElementById('pairCommandResult').style.display = 'block';
  await fetchNodes(currentView === 'nodes');
  showToast(`Pairing code ${json.data.pairCode} ready!`);
}

function showNodePairDetails(nodeId) {
  const n = allNodesData.find((x) => x.id === nodeId);
  if (!n) return;
  document.getElementById('pairPhoneName').value = n.name;
  document.getElementById('pairOneLineCmd').innerText = n.connectCommand;
  document.getElementById('pairManualCmd').innerText = n.manualCommand;
  document.getElementById('pairCommandResult').style.display = 'block';
  openModal('connectPhoneModal');
}

async function shutdownPhoneNode(nodeId, name) {
  if (!confirm(`Turn off "${name}" server? Hosted websites will go DOWN immediately.`)) return;
  const res = await fetch(`/api/nodes/${nodeId}/shutdown`, { method: 'POST', headers: getAuthHeaders() });
  const json = await res.json();
  showToast(json.message || 'Phone server turned off.');
  await fetchNodes(currentView === 'nodes');
  await fetchProjects(currentView === 'projects' || currentView === 'dashboard');
}

async function deletePhoneNode(nodeId, name) {
  if (!confirm(`Remove "${name}"?`)) return;
  await fetch(`/api/nodes/${nodeId}`, { method: 'DELETE', headers: getAuthHeaders() });
  await fetchNodes(currentView === 'nodes');
}

function openPhoneTerminal(nodeId) {
  switchView('devtools');
  const sel = document.getElementById('terminalNodeSelect');
  if (sel) sel.value = nodeId;
}

async function toggleProjectPower(projectId, shouldStart) {
  const ep = shouldStart ? `/api/projects/${projectId}/start` : `/api/projects/${projectId}/stop`;
  const res = await fetch(ep, { method: 'POST', headers: getAuthHeaders() });
  const json = await res.json();
  if (!json.success) showToast(json.error);
  else showToast(shouldStart ? 'Website started & live!' : 'Website stopped.');
  await fetchProjects(currentView === 'projects' || currentView === 'dashboard');
  if (currentView === 'project' && activeProjectId === projectId) await refreshActiveProjectDetail(false);
}

async function redeployProject(projectId) {
  const res = await fetch(`/api/projects/${projectId}/redeploy`, { method: 'POST', headers: getAuthHeaders() });
  const json = await res.json();
  if (!json.success) showToast(json.error);
  else showToast('Redeployed!');
  await fetchProjects(currentView === 'projects' || currentView === 'dashboard');
  if (currentView === 'project' && activeProjectId === projectId) await refreshActiveProjectDetail(false);
}

async function rollbackProject(projectId, deploymentId) {
  if (!confirm('Roll back files & config to this snapshot?')) return;
  const res = await fetch(`/api/projects/${projectId}/rollback`, {
    method: 'POST',
    headers: getAuthHeaders({ 'Content-Type': 'application/json' }),
    body: JSON.stringify({ deploymentId })
  });
  const json = await res.json();
  if (json.success) {
    showToast(`Rolled back to ${json.data.version}!`);
    if (currentView === 'project') await refreshActiveProjectDetail(true);
  } else showToast(json.error);
}

async function deleteProject(projectId, name) {
  if (!confirm(`Delete "${name}" permanently?`)) return;
  await fetch(`/api/projects/${projectId}`, { method: 'DELETE', headers: getAuthHeaders() });
  showToast(`Deleted "${name}".`);
  await fetchProjects(currentView === 'projects' || currentView === 'dashboard');
}

async function handleMasterSleep() {
  if (!confirm('Put ALL running websites to sleep to preserve phone battery?')) return;
  const res = await fetch('/api/actions/sleep-all', { method: 'POST', headers: getAuthHeaders() });
  const json = await res.json();
  showToast(json.message);
  await fetchProjects(currentView === 'projects' || currentView === 'dashboard');
}

function selectTunnelMode(mode) {
  tunnelMode = mode;
  document.getElementById('btnTunnelQuickMode').classList.toggle('active', mode === 'quick');
  document.getElementById('btnTunnelTokenMode').classList.toggle('active', mode === 'token');
  document.getElementById('tunnelTokenInputWrap').style.display = mode === 'token' ? 'block' : 'none';
}

async function toggleTunnelAction() {
  const st = await fetch('/api/tunnel').then((r) => r.json());
  if (st.data.active) {
    await fetch('/api/tunnel/stop', { method: 'POST', headers: getAuthHeaders() });
    showToast('Cloudflare tunnel stopped.');
  } else {
    const token = tunnelMode === 'token' ? (document.getElementById('tunnelTokenInput')?.value.trim() || '') : '';
    const r = await fetch('/api/tunnel/start', {
      method: 'POST',
      headers: getAuthHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify({ token })
    }).then((x) => x.json());
    if (!r.success) showToast(r.error || 'Could not start Cloudflare tunnel.');
    else showToast(`Public Tunnel Active: ${r.data.url}`);
  }
  fetchTelemetry();
  fetchNetworking();
  fetchProjects(currentView === 'projects' || currentView === 'dashboard');
}

async function executeTerminalCommand(cmd) {
  const screen = document.getElementById('devTerminalOutput');
  const nodeId = document.getElementById('terminalNodeSelect')?.value || 'local';
  screen.innerText += `\n\n$ ${cmd}`;
  screen.scrollTop = screen.scrollHeight;
  const res = await fetch('/api/tools/terminal/exec', {
    method: 'POST',
    headers: getAuthHeaders({ 'Content-Type': 'application/json' }),
    body: JSON.stringify({ command: cmd, nodeId })
  });
  const json = await res.json();
  if (!json.success) screen.innerText += `\nError: ${json.error}`;
  else {
    screen.innerText += `\n${json.data.stdout || json.data.stderr || '(No output)'}`;
    document.getElementById('termExecDuration').innerText = `${json.data.durationMs}ms · Exit ${json.data.code}`;
  }
  screen.scrollTop = screen.scrollHeight;
}

function runPresetCommand(cmd) {
  document.getElementById('devTerminalInput').value = cmd;
  executeTerminalCommand(cmd);
}

async function testWebhookPing(projectId) {
  const json = await fetch(`/api/tools/webhooks/${projectId}/test`, { method: 'POST', headers: getAuthHeaders() }).then((r) => r.json());
  showToast(json.message);
}

async function handleAddDomainSubmit(e) {
  e.preventDefault();
  const domain = document.getElementById('newDomainName').value.trim();
  const [projectId, port] = document.getElementById('newDomainService').value.split(':');
  const json = await fetch('/api/networking/domains', {
    method: 'POST',
    headers: getAuthHeaders({ 'Content-Type': 'application/json' }),
    body: JSON.stringify({ domain, projectId, port })
  }).then((r) => r.json());
  if (json.success) { document.getElementById('addDomainForm').reset(); fetchNetworking(); showToast('Domain added!'); }
  else showToast(json.error);
}

async function deleteDomain(id) {
  await fetch(`/api/networking/domains/${id}`, { method: 'DELETE', headers: getAuthHeaders() });
  fetchNetworking();
}

async function toggleWakeLockAction(enable) {
  const json = await fetch('/api/infrastructure/wakelock', {
    method: 'POST',
    headers: getAuthHeaders({ 'Content-Type': 'application/json' }),
    body: JSON.stringify({ enable })
  }).then((r) => r.json());
  if (json.success) showToast(json.data.wakeLock ? 'WakeLock enabled.' : 'WakeLock disabled.');
}

async function changeAccountPassword() {
  const currentPassword = document.getElementById('curPasswordInput').value;
  const newPassword = document.getElementById('newPasswordInput').value;
  const json = await fetch('/api/auth/change-password', {
    method: 'POST',
    headers: getAuthHeaders({ 'Content-Type': 'application/json' }),
    body: JSON.stringify({ currentPassword, newPassword })
  }).then((r) => r.json());
  if (json.success) {
    document.getElementById('curPasswordInput').value = '';
    document.getElementById('newPasswordInput').value = '';
    showToast('Password updated!');
  } else showToast(json.error);
}

async function handleImportBackup(file) {
  if (!file) return;
  try {
    const backup = JSON.parse(await file.text());
    const json = await fetch('/api/backup/import', {
      method: 'POST',
      headers: getAuthHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify({ backup })
    }).then((r) => r.json());
    if (json.success) { showToast('Backup restored!'); location.reload(); }
    else showToast(json.error);
  } catch { showToast('Invalid backup JSON'); }
}

async function handleFactoryReset() {
  if (!confirm('Reset all projects, domains, and settings to factory default?')) return;
  const json = await fetch('/api/settings/reset', { method: 'POST', headers: getAuthHeaders() }).then((r) => r.json());
  if (json.success) location.reload();
}

// ----------------------------------------------------
// NEW PROJECT MODAL
// ----------------------------------------------------
function openNewProjectModal(preselectNodeId = null) {
  pendingUploadFiles = [];
  pendingUploadZipBase64 = null;
  document.getElementById('selectedFilesSummary').innerText = 'No files selected yet.';
  setDeploySourceMode('git');
  openModal('newProjectModal');
  if (preselectNodeId) document.getElementById('projectNodeId').value = preselectNodeId;
}

function setDeploySourceMode(mode) {
  deploySourceMode = mode;
  ['git', 'upload', 'template'].forEach((m) => {
    document.getElementById(`srcTab${m.charAt(0).toUpperCase() + m.slice(1)}`)?.classList.toggle('active', m === mode);
  });
  document.getElementById('deploySourceGitWrap').style.display = mode === 'git' ? 'grid' : 'none';
  document.getElementById('deploySourceUploadWrap').style.display = mode === 'upload' ? 'block' : 'none';
}

function applyFrameworkPreset(preset) {
  const b = document.getElementById('buildCmd');
  const s = document.getElementById('startCmd');
  const c = document.getElementById('projectCategory');
  if (preset === 'static') { b.value = ''; s.value = '__static__:.'; c.value = 'static-site'; }
  else if (preset === 'node') { b.value = 'npm install'; s.value = 'node server.js'; c.value = 'web-service'; }
  else if (preset === 'vite') { b.value = 'npm install && npm run build'; s.value = '__static__:dist'; c.value = 'static-site'; }
  else if (preset === 'python') { b.value = 'pip install -r requirements.txt'; s.value = 'python app.py'; c.value = 'api'; }
}

function arrayBufferToBase64(buffer) {
  const bytes = new Uint8Array(buffer);
  let binary = '';
  for (let i = 0; i < bytes.length; i += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  }
  return btoa(binary);
}

async function readFilesForUpload(fileList) {
  const files = Array.from(fileList || []).filter((f) => {
    const rel = f.webkitRelativePath || f.name;
    return !rel.includes('node_modules/') && !rel.includes('.git/');
  });
  if (files.length === 1 && files[0].name.toLowerCase().endsWith('.zip')) {
    const buf = await files[0].arrayBuffer();
    return { zipBase64: arrayBufferToBase64(buf), files: [], label: `ZIP: ${files[0].name} (${(buf.byteLength / 1024).toFixed(1)} KB)` };
  }
  const out = [];
  let total = 0;
  for (const f of files) {
    const buf = await f.arrayBuffer();
    total += buf.byteLength;
    out.push({ path: f.webkitRelativePath || f.name, contentBase64: arrayBufferToBase64(buf) });
  }
  return { zipBase64: null, files: out, label: `${out.length} file(s) ready (${(total / 1024).toFixed(1)} KB)` };
}

async function handleProjectFilesSelected(fileList) {
  const res = await readFilesForUpload(fileList);
  pendingUploadFiles = res.files;
  pendingUploadZipBase64 = res.zipBase64;
  document.getElementById('selectedFilesSummary').innerText = res.label;
}

async function loadEnvFileIntoInput(file, targetId) {
  if (!file) return;
  document.getElementById(targetId).value = await file.text();
  showToast(`Loaded ${file.name}`);
}

async function handleNewProjectSubmit(e) {
  e.preventDefault();
  const btn = document.getElementById('btnSubmitProject');
  btn.disabled = true;
  btn.innerText = 'Deploying...';

  const payload = {
    name: document.getElementById('projectName').value.trim(),
    nodeId: document.getElementById('projectNodeId').value || 'local',
    category: document.getElementById('projectCategory').value,
    gitUrl: deploySourceMode === 'git' ? document.getElementById('gitUrl').value.trim() : '',
    branch: document.getElementById('gitBranch').value.trim() || 'main',
    rootDir: document.getElementById('projectRootDir').value.trim(),
    port: document.getElementById('projectPort').value.trim(),
    buildCmd: document.getElementById('buildCmd').value.trim(),
    startCmd: document.getElementById('startCmd').value.trim(),
    envText: document.getElementById('projectEnvText').value,
    files: deploySourceMode === 'upload' ? pendingUploadFiles : null,
    zipBase64: deploySourceMode === 'upload' ? pendingUploadZipBase64 : null,
    autoStart: document.getElementById('projectAutoStart').checked
  };

  try {
    const res = await fetch('/api/projects', {
      method: 'POST',
      headers: getAuthHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify(payload)
    });
    const json = await res.json();
    if (!json.success) { showToast(json.error || 'Deploy failed'); return; }

    closeModal('newProjectModal');
    document.getElementById('newProjectForm').reset();
    pendingUploadFiles = [];
    pendingUploadZipBase64 = null;
    await fetchProjects(true);
    showToast(`Deployed "${json.data.name}"!`);
    openProjectDetail(json.data.id);
  } catch (err) {
    showToast(err.message);
  } finally {
    btn.disabled = false;
    btn.innerText = 'Deploy Website →';
  }
}

// ----------------------------------------------------
// HELPERS
// ----------------------------------------------------
function parseEnvTextClient(rawText) {
  const out = {};
  for (let line of String(rawText || '').split(/\r?\n/)) {
    line = line.trim();
    if (!line || line.startsWith('#')) continue;
    if (line.startsWith('export ')) line = line.slice(7).trim();
    const idx = line.indexOf('=');
    if (idx <= 0) continue;
    const k = line.slice(0, idx).trim();
    let v = line.slice(idx + 1).trim();
    if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) v = v.slice(1, -1);
    if (k) out[k] = v;
  }
  return out;
}

function serializeEnvObjClient(env) {
  return Object.entries(env || {}).map(([k, v]) => `${k}=${v}`).join('\n');
}

let toastTimer = null;
function showToast(msg) {
  const toast = document.getElementById('deploymentSuccessToast');
  document.getElementById('deploymentSuccessToastMsg').innerText = msg;
  toast.classList.remove('translate-y-20', 'opacity-0', 'pointer-events-none');
  if (toastTimer) clearTimeout(toastTimer);
  toastTimer = setTimeout(() => toast.classList.add('translate-y-20', 'opacity-0', 'pointer-events-none'), 3800);
}

function openModal(id) { document.getElementById(id)?.classList.add('open'); }
function closeModal(id) { document.getElementById(id)?.classList.remove('open'); }

function copyText(str) {
  if (navigator.clipboard?.writeText) navigator.clipboard.writeText(str).then(() => showToast('Copied to clipboard!')).catch(() => prompt('Copy:', str));
  else prompt('Copy:', str);
}

function escapeHtml(str) {
  return String(str ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

function escapeJs(str) {
  return String(str ?? '').replace(/\\/g, '\\\\').replace(/'/g, "\\'");
}
