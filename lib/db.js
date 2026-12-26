const fs = require('fs');
const path = require('path');

const DATA_DIR = path.join(__dirname, '..', 'data');
const DB_FILE = path.join(DATA_DIR, 'projects.json');

if (!fs.existsSync(DATA_DIR)) {
  fs.mkdirSync(DATA_DIR, { recursive: true });
}

const DEFAULT_STATE = {
  users: [],
  nodes: [],
  projects: [],
  envGroups: [],
  domains: [],
  activity: [
    {
      id: 'act-init-1',
      timestamp: new Date().toISOString(),
      type: 'SYSTEM',
      title: 'Control Plane Initialized',
      message: 'PhonixPaaS engine booted on POSIX runtime.',
      status: 'SUCCESS'
    }
  ],
  settings: {
    workspaceName: 'My Workspace',
    dashboardPort: 4000,
    cloudflareToken: '',
    wakeLock: false,
    masterSleep: false,
    autoSleepBattery: 20,
    autoSleepTemp: 43,
    adminApiKey: '',
    theme: 'dark'
  }
};

function readDb() {
  try {
    if (!fs.existsSync(DB_FILE)) {
      writeDb(DEFAULT_STATE);
      return JSON.parse(JSON.stringify(DEFAULT_STATE));
    }
    const content = fs.readFileSync(DB_FILE, 'utf-8');
    const parsed = JSON.parse(content);
    return {
      users: parsed.users || [],
      nodes: parsed.nodes || [],
      projects: parsed.projects || [],
      envGroups: parsed.envGroups || [],
      domains: parsed.domains || [],
      activity: parsed.activity || [],
      settings: { ...DEFAULT_STATE.settings, ...(parsed.settings || {}) }
    };
  } catch (err) {
    console.error('[DB] Failed to read database, falling back to default:', err.message);
    return JSON.parse(JSON.stringify(DEFAULT_STATE));
  }
}

function writeDb(data) {
  try {
    const tempFile = `${DB_FILE}.tmp`;
    fs.writeFileSync(tempFile, JSON.stringify(data, null, 2), 'utf-8');
    fs.renameSync(tempFile, DB_FILE);
  } catch (err) {
    console.error('[DB] Failed to write database:', err.message);
  }
}

// ----------------------------------------------------
// PHONE NODE HELPERS
// ----------------------------------------------------
function getNodes() {
  return readDb().nodes || [];
}

function getNodeById(id) {
  if (!id) return null;
  return getNodes().find((n) => n.id === id) || null;
}

function getNodeByToken(token) {
  if (!token) return null;
  return getNodes().find((n) => n.pairToken === token) || null;
}

function getNodeByPairCode(code) {
  if (!code) return null;
  const normalized = String(code).trim().toUpperCase();
  return getNodes().find((n) => (n.pairCode || '').toUpperCase() === normalized) || null;
}

function saveNode(nodeData) {
  const db = readDb();
  if (!db.nodes) db.nodes = [];
  const index = db.nodes.findIndex((n) => n.id === nodeData.id);
  if (index >= 0) {
    db.nodes[index] = {
      ...db.nodes[index],
      ...nodeData,
      updatedAt: new Date().toISOString()
    };
  } else {
    db.nodes.push({
      ...nodeData,
      createdAt: nodeData.createdAt || new Date().toISOString(),
      updatedAt: new Date().toISOString()
    });
  }
  writeDb(db);
  return nodeData;
}

function deleteNode(id) {
  const db = readDb();
  db.nodes = (db.nodes || []).filter((n) => n.id !== id);
  writeDb(db);
  logActivity({
    type: 'SYSTEM',
    title: 'Phone Node Removed',
    message: `Phone server node ${id} was unpaired and removed.`,
    status: 'WARN'
  });
}

// ----------------------------------------------------
// PROJECT HELPERS
// ----------------------------------------------------
function getProjects() {
  return readDb().projects || [];
}

function getProjectById(id) {
  return getProjects().find((p) => p.id === id);
}

function saveProject(projectData) {
  const db = readDb();
  const index = db.projects.findIndex((p) => p.id === projectData.id);
  if (index >= 0) {
    db.projects[index] = {
      ...db.projects[index],
      ...projectData,
      updatedAt: new Date().toISOString()
    };
  } else {
    const newProj = {
      ...projectData,
      category: projectData.category || 'web-service',
      nodeId: projectData.nodeId || 'local',
      rootDir: projectData.rootDir || '',
      healthCheckPath: projectData.healthCheckPath || '/',
      autoResume: projectData.autoResume !== false,
      autoRestart: Boolean(projectData.autoRestart),
      sharePin: projectData.sharePin || '',
      sourceType: projectData.sourceType || (projectData.gitUrl ? 'git' : 'template'),
      desiredState: projectData.desiredState || 'STOPPED',
      deployments: projectData.deployments || [],
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString()
    };
    db.projects.push(newProj);
  }
  writeDb(db);
  return getProjectById(projectData.id);
}

function deleteProject(id) {
  const db = readDb();
  db.projects = db.projects.filter((p) => p.id !== id);
  db.domains = db.domains.filter((d) => d.projectId !== id);
  writeDb(db);
  logActivity({
    type: 'SYSTEM',
    title: 'Project Deleted',
    message: `Project ${id} was permanently removed.`,
    status: 'WARN'
  });
}

// ----------------------------------------------------
// ENVIRONMENT GROUPS HELPERS
// ----------------------------------------------------
function getEnvGroups() {
  return readDb().envGroups || [];
}

function saveEnvGroup(groupData) {
  const db = readDb();
  if (!db.envGroups) db.envGroups = [];
  const id = groupData.id || `envg-${Date.now()}`;
  const index = db.envGroups.findIndex((g) => g.id === id);
  const record = {
    id,
    name: (groupData.name || 'Shared Group').trim(),
    env: groupData.env || {},
    updatedAt: new Date().toISOString()
  };
  if (index >= 0) {
    db.envGroups[index] = { ...db.envGroups[index], ...record };
  } else {
    db.envGroups.push({ ...record, createdAt: new Date().toISOString() });
  }
  writeDb(db);
  return record;
}

function deleteEnvGroup(id) {
  const db = readDb();
  db.envGroups = (db.envGroups || []).filter((g) => g.id !== id);
  writeDb(db);
}

// ----------------------------------------------------
// DEPLOYMENT HELPERS
// ----------------------------------------------------
function getDeployments(projectId = null) {
  const db = readDb();
  if (projectId) {
    const proj = db.projects.find((p) => p.id === projectId);
    return proj ? (proj.deployments || []) : [];
  }
  const all = [];
  for (const p of db.projects) {
    for (const d of (p.deployments || [])) {
      all.push({
        ...d,
        projectId: p.id,
        projectName: p.name,
        nodeId: p.nodeId || 'local',
        port: p.port
      });
    }
  }
  return all.sort((a, b) => new Date(b.deployedAt) - new Date(a.deployedAt));
}

function addDeployment(projectId, depData) {
  const db = readDb();
  const proj = db.projects.find((p) => p.id === projectId);
  if (!proj) return null;

  if (!proj.deployments) proj.deployments = [];
  const versionNum = proj.deployments.length + 1;
  const deployment = {
    id: depData.id || `dep-${Date.now()}-${Math.floor(Math.random() * 1000)}`,
    version: depData.version || `v1.0.${versionNum}`,
    status: depData.status || 'SUCCESS',
    trigger: depData.trigger || 'Manual Deploy',
    commit: depData.commit || {
      hash: 'local',
      message: 'Deployment triggered from console',
      author: 'Admin',
      date: new Date().toISOString()
    },
    duration: depData.duration || '1.4s',
    deployedAt: new Date().toISOString(),
    snapshotId: depData.snapshotId || null,
    envSnapshot: depData.envSnapshot || proj.env || {},
    buildCmd: depData.buildCmd ?? proj.buildCmd,
    startCmd: depData.startCmd ?? proj.startCmd,
    logs: depData.logs || []
  };

  proj.deployments.unshift(deployment);
  if (proj.deployments.length > 20) {
    proj.deployments = proj.deployments.slice(0, 20);
  }
  proj.lastDeployedAt = deployment.deployedAt;

  writeDb(db);
  logActivity({
    type: 'DEPLOY',
    title: `Deployed ${proj.name}`,
    message: `Version ${deployment.version} (${deployment.status}).`,
    status: deployment.status === 'SUCCESS' ? 'SUCCESS' : 'ERROR'
  });
  return deployment;
}

// ----------------------------------------------------
// DOMAINS HELPERS
// ----------------------------------------------------
function getDomains() {
  return readDb().domains || [];
}

function saveDomain(domainData) {
  const db = readDb();
  const index = db.domains.findIndex((d) => d.id === domainData.id);
  const record = {
    id: domainData.id || `dom-${Date.now()}`,
    domain: domainData.domain.trim().toLowerCase(),
    projectId: domainData.projectId,
    port: domainData.port,
    sslStatus: domainData.sslStatus || 'ACTIVE',
    createdAt: domainData.createdAt || new Date().toISOString()
  };
  if (index >= 0) {
    db.domains[index] = { ...db.domains[index], ...record };
  } else {
    db.domains.push(record);
  }
  writeDb(db);
  logActivity({
    type: 'NETWORK',
    title: 'Domain Binding Configured',
    message: `Domain ${record.domain} mapped to port ${record.port}.`,
    status: 'SUCCESS'
  });
  return record;
}

function deleteDomain(id) {
  const db = readDb();
  db.domains = db.domains.filter((d) => d.id !== id);
  writeDb(db);
}

// ----------------------------------------------------
// ACTIVITY LOG HELPERS
// ----------------------------------------------------
function getActivities(limit = 50) {
  return (readDb().activity || []).slice(0, limit);
}

function logActivity({ type = 'SYSTEM', title, message, status = 'SUCCESS' }) {
  const db = readDb();
  if (!db.activity) db.activity = [];
  const event = {
    id: `act-${Date.now()}-${Math.floor(Math.random() * 1000)}`,
    timestamp: new Date().toISOString(),
    type,
    title,
    message,
    status
  };
  db.activity.unshift(event);
  if (db.activity.length > 200) {
    db.activity = db.activity.slice(0, 200);
  }
  writeDb(db);
  return event;
}

// ----------------------------------------------------
// SETTINGS & BACKUP HELPERS
// ----------------------------------------------------
function getSettings() {
  return readDb().settings || DEFAULT_STATE.settings;
}

function updateSettings(newSettings) {
  const db = readDb();
  db.settings = { ...db.settings, ...newSettings };
  writeDb(db);
  logActivity({
    type: 'SYSTEM',
    title: 'System Settings Updated',
    message: 'Platform preferences updated successfully.',
    status: 'SUCCESS'
  });
  return db.settings;
}

function exportBackup() {
  return readDb();
}

function importBackup(data) {
  if (!data || !data.projects || !data.settings) {
    throw new Error('Invalid backup schema.');
  }
  writeDb(data);
  logActivity({
    type: 'SYSTEM',
    title: 'Database Restored',
    message: `Restored ${data.projects.length} projects and configurations from backup.`,
    status: 'SUCCESS'
  });
  return { success: true };
}

function resetDatabase() {
  const currentUsers = readDb().users || [];
  const next = JSON.parse(JSON.stringify(DEFAULT_STATE));
  next.users = currentUsers;
  writeDb(next);
  return next;
}

module.exports = {
  getNodes,
  getNodeById,
  getNodeByToken,
  getNodeByPairCode,
  saveNode,
  deleteNode,
  getProjects,
  getProjectById,
  saveProject,
  deleteProject,
  getEnvGroups,
  saveEnvGroup,
  deleteEnvGroup,
  getDeployments,
  addDeployment,
  getDomains,
  saveDomain,
  deleteDomain,
  getActivities,
  logActivity,
  getSettings,
  updateSettings,
  exportBackup,
  importBackup,
  resetDatabase,
  readDb,
  writeDb,
  DEFAULT_STATE
};
