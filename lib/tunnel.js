const { spawn, exec } = require('child_process');
const db = require('./db');

let mainTunnelProcess = null;
let currentPublicUrl = null;
let tunnelType = 'OFF';

// Map of active project tunnels: projectId -> { process, url, port }
const projectTunnels = new Map();

function checkCloudflaredInstalled() {
  return new Promise((resolve) => {
    exec('cloudflared --version', (err, stdout) => {
      if (err || !stdout) {
        resolve({ installed: false, version: null });
      } else {
        resolve({ installed: true, version: stdout.trim() });
      }
    });
  });
}

// ----------------------------------------------------
// MAIN CONTROL PLANE TUNNEL (PORT 4000)
// ----------------------------------------------------
function startQuickTunnel(targetPort = 4000) {
  return new Promise(async (resolve) => {
    const check = await checkCloudflaredInstalled();
    if (!check.installed) {
      db.logActivity({
        type: 'NETWORK',
        title: 'Cloudflare Binary Missing',
        message: 'cloudflared is not installed on this machine. Install cloudflared for *.trycloudflare.com HTTPS links, or use your local/LAN proxy share links.',
        status: 'WARN'
      });
      return resolve({
        active: false,
        url: null,
        cloudflaredInstalled: false,
        mode: 'unavailable',
        error: 'cloudflared binary not found in PATH. Install cloudflared for public *.trycloudflare.com HTTPS URLs.'
      });
    }

    if (mainTunnelProcess) {
      stopTunnel();
    }

    tunnelType = 'QUICK';
    mainTunnelProcess = spawn('cloudflared', ['tunnel', '--url', `http://localhost:${targetPort}`]);
    let resolved = false;

    mainTunnelProcess.stderr.on('data', (data) => {
      const output = data.toString();
      const match = output.match(/https:\/\/[a-zA-Z0-9-]+\.trycloudflare\.com/);
      if (match && !resolved) {
        resolved = true;
        currentPublicUrl = match[0];
        db.logActivity({
          type: 'NETWORK',
          title: 'Cloudflare Quick Tunnel Online',
          message: `Public ingress active: ${currentPublicUrl}`,
          status: 'SUCCESS'
        });
        resolve({ active: true, url: currentPublicUrl, cloudflaredInstalled: true, mode: 'live' });
      }
    });

    mainTunnelProcess.on('close', () => {
      mainTunnelProcess = null;
      currentPublicUrl = null;
      tunnelType = 'OFF';
    });

    mainTunnelProcess.on('error', (err) => {
      mainTunnelProcess = null;
      currentPublicUrl = null;
      tunnelType = 'OFF';
      if (!resolved) {
        resolved = true;
        resolve({ active: false, url: null, cloudflaredInstalled: false, error: err.message });
      }
    });

    setTimeout(() => {
      if (!resolved) {
        resolved = true;
        resolve({ active: false, url: null, cloudflaredInstalled: true, error: 'Tunnel initialization timed out.' });
      }
    }, 15000);
  });
}

function startTokenTunnel(token) {
  return new Promise(async (resolve) => {
    const check = await checkCloudflaredInstalled();
    if (!check.installed) {
      return resolve({
        active: false,
        url: null,
        cloudflaredInstalled: false,
        mode: 'unavailable',
        error: 'cloudflared binary not found in PATH.'
      });
    }

    if (mainTunnelProcess) {
      stopTunnel();
    }

    tunnelType = 'TOKEN';
    mainTunnelProcess = spawn('cloudflared', ['tunnel', 'run', '--token', token.trim()]);
    currentPublicUrl = 'https://configured-in-cloudflare.com';

    db.logActivity({
      type: 'NETWORK',
      title: 'Cloudflare Named Tunnel Started',
      message: 'Running persistent tunnel service with token.',
      status: 'SUCCESS'
    });

    resolve({ active: true, url: currentPublicUrl, cloudflaredInstalled: true, mode: 'live' });
  });
}

function stopTunnel() {
  if (mainTunnelProcess) {
    try {
      mainTunnelProcess.kill();
    } catch {}
    mainTunnelProcess = null;
  }
  currentPublicUrl = null;
  tunnelType = 'OFF';
  db.logActivity({
    type: 'NETWORK',
    title: 'Cloudflare Tunnel Stopped',
    message: 'Public Cloudflare tunnel closed.',
    status: 'WARN'
  });
}

function getTunnelStatus() {
  return {
    active: Boolean(currentPublicUrl && mainTunnelProcess),
    url: currentPublicUrl,
    type: tunnelType
  };
}

// ----------------------------------------------------
// PER-PROJECT DIRECT CLOUDFLARED TUNNEL (ONLY WHEN INSTALLED)
// ----------------------------------------------------
async function startProjectTunnel(projectId, targetPort) {
  const check = await checkCloudflaredInstalled();
  if (!check.installed) {
    const proj = db.getProjectById(projectId);
    if (proj && proj.publicUrl) {
      db.saveProject({ ...proj, publicUrl: null });
    }
    return {
      active: false,
      url: null,
      cloudflaredInstalled: false,
      mode: 'proxy-only',
      notice: 'cloudflared not installed; using built-in PhonixPaaS reverse proxy link.'
    };
  }

  stopProjectTunnel(projectId);

  return new Promise((resolve) => {
    const child = spawn('cloudflared', ['tunnel', '--url', `http://localhost:${targetPort}`]);
    let resolved = false;

    child.stderr.on('data', (data) => {
      const output = data.toString();
      const match = output.match(/https:\/\/[a-zA-Z0-9-]+\.trycloudflare\.com/);
      if (match && !resolved) {
        resolved = true;
        const publicUrl = match[0];
        projectTunnels.set(projectId, { process: child, url: publicUrl, port: targetPort });

        const proj = db.getProjectById(projectId);
        if (proj) {
          db.saveProject({ ...proj, publicUrl });
        }

        db.logActivity({
          type: 'NETWORK',
          title: `Direct Public Tunnel: ${proj ? proj.name : projectId}`,
          message: `Direct Cloudflare link: ${publicUrl}`,
          status: 'SUCCESS'
        });

        resolve({ active: true, url: publicUrl, cloudflaredInstalled: true, mode: 'live' });
      }
    });

    child.on('close', () => {
      projectTunnels.delete(projectId);
      const proj = db.getProjectById(projectId);
      if (proj && proj.publicUrl) {
        db.saveProject({ ...proj, publicUrl: null });
      }
    });

    child.on('error', (err) => {
      projectTunnels.delete(projectId);
      if (!resolved) {
        resolved = true;
        resolve({ active: false, url: null, error: err.message });
      }
    });

    setTimeout(() => {
      if (!resolved) {
        resolved = true;
        resolve({ active: false, url: null, error: 'Tunnel initialization timed out.' });
      }
    }, 15000);
  });
}

function stopProjectTunnel(projectId) {
  const entry = projectTunnels.get(projectId);
  if (entry && entry.process) {
    try {
      entry.process.kill();
    } catch {}
    projectTunnels.delete(projectId);
  }
  const proj = db.getProjectById(projectId);
  if (proj && proj.publicUrl) {
    db.saveProject({ ...proj, publicUrl: null });
  }
}

function getProjectTunnel(projectId) {
  const entry = projectTunnels.get(projectId);
  if (entry) {
    return { active: true, url: entry.url, port: entry.port };
  }
  return { active: false, url: null, port: null };
}

function stopAllTunnels() {
  stopTunnel();
  for (const [id, entry] of projectTunnels.entries()) {
    try {
      entry.process.kill();
    } catch {}
    const proj = db.getProjectById(id);
    if (proj && proj.publicUrl) {
      db.saveProject({ ...proj, publicUrl: null });
    }
  }
  projectTunnels.clear();
}

module.exports = {
  checkCloudflaredInstalled,
  startQuickTunnel,
  startTokenTunnel,
  stopTunnel,
  getTunnelStatus,
  startProjectTunnel,
  stopProjectTunnel,
  getProjectTunnel,
  stopAllTunnels
};
