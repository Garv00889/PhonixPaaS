const { spawn, exec } = require('child_process');
const path = require('path');
const fs = require('fs');
const db = require('./db');
const tunnel = require('./tunnel');
const envUtils = require('./env-utils');
const staticRunner = require('./static-runner');
const archive = require('./archive');
const phoneHub = require('./phone-hub');

const PROJECTS_ROOT = path.join(__dirname, '..', 'projects');

if (!fs.existsSync(PROJECTS_ROOT)) {
  fs.mkdirSync(PROJECTS_ROOT, { recursive: true });
}

const activeProcesses = new Map();
const logBuffers = new Map(); // id -> { all: string[], build: string[], runtime: string[] }
const crashTimestamps = new Map();

function ensureBucket(projectId) {
  if (!logBuffers.has(projectId)) {
    logBuffers.set(projectId, { all: [], build: [], runtime: [] });
  }
  return logBuffers.get(projectId);
}

function appendLog(projectId, text, stream = 'runtime') {
  const bucket = ensureBucket(projectId);
  const lines = text.toString().split('\n');
  const added = [];
  for (const raw of lines) {
    const line = raw.replace(/\r$/, '');
    if (line.trim()) {
      const formatted = `[${new Date().toLocaleTimeString()}] ${line}`;
      bucket.all.push(formatted);
      if (stream === 'build') bucket.build.push(formatted);
      else bucket.runtime.push(formatted);
      added.push(formatted);
    }
  }
  for (const k of ['all', 'build', 'runtime']) {
    if (bucket[k].length > 350) bucket[k].splice(0, bucket[k].length - 350);
  }
  if (added.length > 0 && typeof phoneHub.emitDashboardEvent === 'function') {
    phoneHub.emitDashboardEvent({ type: 'project_log', projectId, stream, lines: added });
  }
}

function getLogs(projectId, type = 'all') {
  const bucket = logBuffers.get(projectId);
  if (!bucket) return [];
  if (type === 'build') return bucket.build;
  if (type === 'runtime') return bucket.runtime;
  return bucket.all;
}

function clearLogs(projectId) {
  logBuffers.set(projectId, { all: [], build: [], runtime: [] });
}

function writeEnvFile(projectDir, envVars = {}) {
  fs.writeFileSync(path.join(projectDir, '.env'), envUtils.serializeEnvMap(envVars), 'utf8');
}

function resolveWorkDir(projectDir, rootDir = '') {
  if (!rootDir || !rootDir.trim()) return projectDir;
  const safeSub = archive.sanitizeRelativePath(rootDir);
  if (!safeSub) return projectDir;
  const target = path.resolve(projectDir, safeSub);
  return fs.existsSync(target) && fs.statSync(target).isDirectory() ? target : projectDir;
}

function runBuild(projectId, workDir, buildCmd) {
  return new Promise((resolve, reject) => {
    if (!buildCmd || !buildCmd.trim()) return resolve();
    appendLog(projectId, `[Phonix Build] $ ${buildCmd}`, 'build');

    const buildProcess = spawn(buildCmd, {
      cwd: workDir,
      shell: true,
      env: { ...process.env, CI: 'true' }
    });

    buildProcess.stdout.on('data', (d) => appendLog(projectId, d, 'build'));
    buildProcess.stderr.on('data', (d) => appendLog(projectId, d, 'build'));

    buildProcess.on('close', (code) => {
      if (code === 0) {
        appendLog(projectId, '[Phonix Build] Completed successfully.', 'build');
        resolve();
      } else {
        appendLog(projectId, `[Phonix Build] Failed with exit code ${code}`, 'build');
        reject(new Error(`Build failed with code ${code}`));
      }
    });

    buildProcess.on('error', (err) => {
      appendLog(projectId, `[Phonix Build] Error: ${err.message}`, 'build');
      reject(err);
    });
  });
}

async function startProject(projectId, { skipBuild = false, trigger = 'Manual Deploy' } = {}) {
  const project = db.getProjectById(projectId);
  if (!project) throw new Error(`Project ${projectId} not found.`);

  const startTime = Date.now();
  if (activeProcesses.has(projectId)) {
    await stopProject(projectId);
  }

  const projectDir = path.join(PROJECTS_ROOT, project.id);
  if (!fs.existsSync(projectDir)) {
    fs.mkdirSync(projectDir, { recursive: true });
    fs.writeFileSync(path.join(projectDir, 'index.html'), `<h1>${project.name}</h1>`, 'utf8');
  }

  const workDir = resolveWorkDir(projectDir, project.rootDir);
  clearLogs(projectId);
  appendLog(projectId, `[Phonix] Deploying "${project.name}" on port ${project.port}...`, 'build');

  writeEnvFile(workDir, { ...project.env, PORT: project.port });

  if (!skipBuild && project.buildCmd) {
    db.saveProject({ ...project, status: 'BUILDING' });
    try {
      await runBuild(projectId, workDir, project.buildCmd);
    } catch (err) {
      db.saveProject({ ...project, status: 'ERROR' });
      db.addDeployment(projectId, {
        status: 'FAILED',
        trigger,
        duration: `${((Date.now() - startTime) / 1000).toFixed(1)}s`,
        logs: getLogs(projectId, 'build').slice(-40)
      });
      throw err;
    }
  }

  const snapshotId = `snap-${Date.now()}`;
  archive.createDirectorySnapshot(projectDir, snapshotId);

  const startCmd = (project.startCmd || '__static__:.').trim();

  if (startCmd.startsWith('__static__:')) {
    const sub = startCmd.slice('__static__:'.length) || '.';
    const serveDir = path.resolve(workDir, sub);
    const staticServer = await staticRunner.startStaticServer(serveDir, project.port, {
      logger: (m) => appendLog(projectId, m, 'runtime')
    });
    activeProcesses.set(projectId, { staticServer, process: null, startTime: Date.now() });
    db.saveProject({ ...project, status: 'RUNNING', desiredState: 'RUNNING', pid: process.pid });
    const durationSec = ((Date.now() - startTime) / 1000).toFixed(1);
    db.addDeployment(projectId, {
      status: 'SUCCESS',
      trigger,
      snapshotId,
      duration: `${durationSec}s`,
      logs: getLogs(projectId).slice(-35)
    });
    const tResult = await tunnel.startProjectTunnel(projectId, project.port).catch(() => null);
    return { success: true, pid: process.pid, publicUrl: tResult?.url || null };
  }

  appendLog(projectId, `[Phonix Runtime] Executing: ${startCmd}`, 'runtime');

  const child = spawn(startCmd, {
    cwd: workDir,
    shell: true,
    env: {
      ...process.env,
      ...project.env,
      PORT: project.port.toString()
    }
  });

  activeProcesses.set(projectId, { process: child, staticServer: null, startTime: Date.now() });
  db.saveProject({ ...project, status: 'RUNNING', desiredState: 'RUNNING', pid: child.pid });

  child.stdout.on('data', (data) => appendLog(projectId, data, 'runtime'));
  child.stderr.on('data', (data) => appendLog(projectId, data, 'runtime'));

  child.on('close', (code) => {
    appendLog(projectId, `[Phonix Runtime] Process exited with code ${code}`, 'runtime');
    const entry = activeProcesses.get(projectId);
    if (entry && entry.process === child) {
      activeProcesses.delete(projectId);
      const curr = db.getProjectById(projectId);
      if (curr && curr.status === 'RUNNING') {
        db.saveProject({ ...curr, status: code === 0 ? 'STOPPED' : 'ERROR', pid: null });
        if (code !== 0 && curr.autoRestart && curr.desiredState === 'RUNNING') {
          const now = Date.now();
          const recent = (crashTimestamps.get(projectId) || []).filter((t) => now - t < 60000);
          recent.push(now);
          crashTimestamps.set(projectId, recent);
          if (recent.length <= 3) {
            appendLog(projectId, `[Phonix Runtime] Auto-restarting after crash (${recent.length}/3)...`, 'runtime');
            setTimeout(() => {
              const latest = db.getProjectById(projectId);
              if (latest && latest.desiredState === 'RUNNING') {
                startProject(projectId, { skipBuild: true, trigger: 'Auto-Restart' }).catch(() => {});
              }
            }, 1500);
          }
        }
      }
    }
  });

  child.on('error', (err) => {
    appendLog(projectId, `[Phonix Runtime] Process error: ${err.message}`, 'runtime');
    const entry = activeProcesses.get(projectId);
    if (entry && entry.process === child) {
      activeProcesses.delete(projectId);
      db.saveProject({ ...project, status: 'ERROR', pid: null });
    }
  });

  const durationSec = ((Date.now() - startTime) / 1000).toFixed(1);
  db.addDeployment(projectId, {
    status: 'SUCCESS',
    trigger,
    snapshotId,
    duration: `${durationSec}s`,
    logs: getLogs(projectId).slice(-35)
  });

  let publicUrl = null;
  try {
    const tResult = await tunnel.startProjectTunnel(projectId, project.port);
    if (tResult && tResult.url) {
      publicUrl = tResult.url;
      appendLog(projectId, `[Phonix] Live Cloudflare Tunnel: ${publicUrl}`, 'runtime');
    }
  } catch (tErr) {
    appendLog(projectId, `[Phonix] Tunnel notice: ${tErr.message}`, 'runtime');
  }

  await staticRunner.waitForPortOrExit(project.port, child, 2000);
  return { success: true, pid: child.pid, publicUrl };
}

async function stopProject(projectId) {
  const project = db.getProjectById(projectId);
  const entry = activeProcesses.get(projectId);

  tunnel.stopProjectTunnel(projectId);

  if (entry) {
    activeProcesses.delete(projectId);
    if (entry.staticServer) {
      await new Promise((resolve) => {
        try { entry.staticServer.close(() => resolve()); } catch { resolve(); }
      });
    }
    if (entry.process) {
      const child = entry.process;
      appendLog(projectId, `[Phonix Runtime] Stopping process (PID: ${child.pid})...`, 'runtime');
      await new Promise((resolve) => {
        let done = false;
        const finish = () => {
          if (!done) {
            done = true;
            resolve();
          }
        };
        child.once('close', finish);
        try {
          if (process.platform === 'win32') {
            exec(`taskkill /pid ${child.pid} /T /F`, () => finish());
          } else {
            child.kill('SIGTERM');
            setTimeout(() => {
              try { child.kill('SIGKILL'); } catch {}
              finish();
            }, 1500);
          }
        } catch {
          finish();
        }
        setTimeout(finish, 2500);
      });
    }
  }

  if (project) {
    db.saveProject({ ...project, status: 'STOPPED', desiredState: 'STOPPED', pid: null, publicUrl: null });
    db.logActivity({
      type: 'POWER',
      title: `${project.name} Stopped`,
      message: `Process transitioned to standby. Port ${project.port} released.`,
      status: 'SUCCESS'
    });
  }

  return { success: true };
}

async function rollbackProject(projectId, deploymentId) {
  const project = db.getProjectById(projectId);
  if (!project) throw new Error('Project not found.');

  const dep = (project.deployments || []).find((d) => d.id === deploymentId);
  if (!dep) throw new Error('Deployment record not found.');

  const projectDir = path.join(PROJECTS_ROOT, projectId);
  if (dep.snapshotId && fs.existsSync(path.join(projectDir, '.phonix-snapshots', dep.snapshotId))) {
    await stopProject(projectId);
    archive.restoreDirectorySnapshot(projectDir, dep.snapshotId);
    if (dep.envSnapshot) project.env = dep.envSnapshot;
    if (dep.buildCmd !== undefined) project.buildCmd = dep.buildCmd;
    if (dep.startCmd) project.startCmd = dep.startCmd;
    db.saveProject(project);
  }

  appendLog(projectId, `[Phonix] Rolling back to version ${dep.version}...`, 'build');
  await startProject(projectId, { skipBuild: true, trigger: `Rollback to ${dep.version}` });

  db.logActivity({
    type: 'DEPLOY',
    title: `Rolled Back ${project.name}`,
    message: `Restored to ${dep.version} (Commit: ${dep.commit?.hash || 'N/A'}).`,
    status: 'SUCCESS'
  });

  return { success: true, version: dep.version };
}

async function sleepAll() {
  tunnel.stopAllTunnels();
  const projects = db.getProjects();
  for (const p of projects) {
    if (activeProcesses.has(p.id)) {
      await stopProject(p.id);
    }
  }
  db.updateSettings({ masterSleep: true });
  db.logActivity({
    type: 'POWER',
    title: 'Master Battery Saver Engaged',
    message: 'All running processes stopped to preserve phone battery.',
    status: 'WARN'
  });
  return { success: true };
}

function getProjectProcessStatus(projectId) {
  const entry = activeProcesses.get(projectId);
  const running = Boolean(entry && (entry.process || entry.staticServer));
  return {
    isRunning: running,
    pid: entry ? (entry.process ? entry.process.pid : process.pid) : null,
    uptimeSeconds: entry ? Math.floor((Date.now() - entry.startTime) / 1000) : 0
  };
}

function getRunningProcesses() {
  const projects = db.getProjects();
  const list = [];
  for (const p of projects) {
    const entry = activeProcesses.get(p.id);
    if (entry && (entry.process || entry.staticServer)) {
      list.push({
        projectId: p.id,
        name: p.name,
        pid: entry.process ? entry.process.pid : process.pid,
        port: p.port,
        uptimeSeconds: Math.floor((Date.now() - entry.startTime) / 1000),
        status: 'RUNNING'
      });
    }
  }
  return list;
}

function executeCommand(command, workingDir = PROJECTS_ROOT) {
  return new Promise((resolve) => {
    if (!command || !command.trim()) {
      return resolve({ stdout: '', stderr: 'Error: Command is empty.', code: 1, durationMs: 0 });
    }
    const startTime = Date.now();
    exec(command.trim(), {
      cwd: workingDir,
      timeout: 10000,
      maxBuffer: 1024 * 512,
      shell: true
    }, (error, stdout, stderr) => {
      resolve({
        stdout: stdout ? stdout.toString() : '',
        stderr: stderr ? stderr.toString() : (error ? error.message : ''),
        code: error ? (error.code || 1) : 0,
        durationMs: Date.now() - startTime
      });
    });
  });
}

module.exports = {
  startProject,
  stopProject,
  rollbackProject,
  sleepAll,
  getLogs,
  clearLogs,
  writeEnvFile,
  resolveWorkDir,
  getProjectProcessStatus,
  getRunningProcesses,
  executeCommand,
  PROJECTS_ROOT
};
