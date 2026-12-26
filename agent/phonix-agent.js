#!/usr/bin/env node
const fs = require('fs');
const path = require('path');
const os = require('os');
const http = require('http');
const { spawn, exec } = require('child_process');

const ws = require('../lib/ws');
const archive = require('../lib/archive');
const envUtils = require('../lib/env-utils');
const staticRunner = require('../lib/static-runner');

const IS_TERMUX = (() => {
  try {
    return fs.existsSync('/data/data/com.termux') || Boolean(process.env.TERMUX_VERSION);
  } catch {
    return false;
  }
})();

function parseCliArgs(argv) {
  const args = {};
  for (let i = 2; i < argv.length; i++) {
    const cur = argv[i];
    if (!cur.startsWith('--')) continue;
    const key = cur.slice(2);
    if (key === 'no-prompt' || key === 'save') {
      args[key] = true;
    } else if (i + 1 < argv.length && !argv[i + 1].startsWith('--')) {
      args[key] = argv[++i];
    }
  }
  return args;
}

class PhonixPhoneAgent {
  constructor(options = {}) {
    this.hubUrl = options.hubUrl || process.env.PHONIX_HUB || '';
    this.token = options.token || process.env.PHONIX_TOKEN || '';
    this.projectsDir = path.resolve(
      options.projectsDir ||
      process.env.PHONIX_PROJECTS_DIR ||
      path.join(os.homedir(), 'phonix-projects')
    );
    this.configFile = options.configFile || path.join(os.homedir(), '.phonix-agent', 'config.json');
    this.uiPort = options.uiPort !== undefined ? parseInt(options.uiPort, 10) : 4550;
    this.noPrompt = Boolean(options.noPrompt);

    this.conn = null;
    this.nodeId = null;
    this.nodeName = 'Phone Server';
    this.shuttingDown = false;
    this.reconnectTimer = null;
    this.telemetryTimer = null;
    this.reconnectAttempt = 0;
    this.wakeLockActive = false;

    this.activeProcesses = new Map();
    this.projectLogs = new Map(); // id -> { all: [], build: [], runtime: [] }
    this.projectConfigs = new Map();
    this.crashTimestamps = new Map();
    this.uiServer = null;
    this.rl = null;
  }

  loadSavedConfig() {
    try {
      if (fs.existsSync(this.configFile)) {
        const saved = JSON.parse(fs.readFileSync(this.configFile, 'utf8'));
        if (!this.hubUrl && saved.hubUrl) this.hubUrl = saved.hubUrl;
        if (!this.token && saved.token) this.token = saved.token;
        if (saved.projectsDir && !process.env.PHONIX_PROJECTS_DIR) {
          this.projectsDir = path.resolve(saved.projectsDir);
        }
      }
    } catch {}
  }

  saveConfig() {
    try {
      fs.mkdirSync(path.dirname(this.configFile), { recursive: true });
      fs.writeFileSync(this.configFile, JSON.stringify({
        hubUrl: this.hubUrl,
        token: this.token,
        projectsDir: this.projectsDir,
        updatedAt: new Date().toISOString()
      }, null, 2), 'utf8');
    } catch {}
  }

  getStateFile() {
    return path.join(this.projectsDir, '.phonix-agent-projects.json');
  }

  loadLocalProjectsCache() {
    try {
      const f = this.getStateFile();
      if (fs.existsSync(f)) {
        const arr = JSON.parse(fs.readFileSync(f, 'utf8'));
        if (Array.isArray(arr)) {
          for (const p of arr) this.projectConfigs.set(p.id, p);
        }
      }
    } catch {}
  }

  saveLocalProjectsCache() {
    try {
      fs.mkdirSync(this.projectsDir, { recursive: true });
      fs.writeFileSync(
        this.getStateFile(),
        JSON.stringify([...this.projectConfigs.values()], null, 2),
        'utf8'
      );
    } catch {}
  }

  ensureLogBucket(projectId) {
    if (!this.projectLogs.has(projectId)) {
      this.projectLogs.set(projectId, { all: [], build: [], runtime: [] });
    }
    return this.projectLogs.get(projectId);
  }

  appendLog(projectId, chunk, stream = 'runtime') {
    const bucket = this.ensureLogBucket(projectId);
    const lines = String(chunk).split('\n');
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
    if (added.length > 0 && this.conn && this.conn.isOpen) {
      this.conn.sendJson({ type: 'project_log', projectId, stream, lines: added });
    }
  }

  getDeviceInfo() {
    const cpus = os.cpus();
    const nets = os.networkInterfaces();
    const ips = [];
    for (const name of Object.keys(nets)) {
      for (const net of nets[name] || []) {
        if (net.family === 'IPv4' && !net.internal) ips.push(net.address);
      }
    }
    return {
      isTermux: IS_TERMUX,
      platform: IS_TERMUX ? 'Android (Termux)' : `${os.type()} (${os.platform()})`,
      arch: os.arch(),
      hostname: os.hostname(),
      cpuModel: cpus.length ? cpus[0].model : 'ARM64 Mobile SoC',
      cpuCores: cpus.length,
      nodeVersion: process.version,
      ip: ips[0] || '127.0.0.1',
      projectsDir: this.projectsDir
    };
  }

  readBatterySysfs() {
    let percentage = 0;
    let status = 'CHARGING';
    let temp = 31.0;
    try {
      if (fs.existsSync('/sys/class/power_supply/battery/capacity')) {
        percentage = parseInt(fs.readFileSync('/sys/class/power_supply/battery/capacity', 'utf8').trim(), 10);
      }
      if (fs.existsSync('/sys/class/power_supply/battery/status')) {
        status = fs.readFileSync('/sys/class/power_supply/battery/status', 'utf8').trim();
      }
      if (fs.existsSync('/sys/class/power_supply/battery/temp')) {
        temp = parseInt(fs.readFileSync('/sys/class/power_supply/battery/temp', 'utf8').trim(), 10) / 10;
      }
    } catch {}
    return {
      isDevice: IS_TERMUX,
      percentage: percentage || 90,
      plugged: status.toLowerCase().includes('charg') ? 'PLUGGED_AC' : 'UNPLUGGED',
      status: status || 'CHARGING',
      health: 'GOOD',
      temperature: temp || 31.0,
      voltage: '4.10V',
      simulated: !IS_TERMUX || percentage === 0
    };
  }

  getBatteryStats() {
    if (!IS_TERMUX) {
      return Promise.resolve({
        isDevice: false,
        percentage: 92,
        plugged: 'PLUGGED_AC',
        status: 'CHARGING',
        health: 'GOOD',
        temperature: 31.5,
        voltage: '4.15V',
        simulated: true
      });
    }
    return new Promise((resolve) => {
      exec('termux-battery-status', { timeout: 2500 }, (err, stdout) => {
        if (err || !stdout) return resolve(this.readBatterySysfs());
        try {
          const data = JSON.parse(stdout);
          resolve({
            isDevice: true,
            percentage: data.percentage ?? 0,
            plugged: data.plugged ?? 'UNKNOWN',
            status: data.status ?? 'UNKNOWN',
            health: data.health ?? 'GOOD',
            temperature: data.temperature ?? 31.0,
            voltage: data.voltage ? `${(data.voltage / 1000).toFixed(2)}V` : '3.90V',
            simulated: false
          });
        } catch {
          resolve(this.readBatterySysfs());
        }
      });
    });
  }

  getStorageStats() {
    try {
      if (typeof fs.statfsSync === 'function') {
        const st = fs.statfsSync(this.projectsDir);
        const bsize = st.bsize || 4096;
        const total = Number(st.blocks) * bsize;
        const free = Number(st.bavail || st.bfree) * bsize;
        const used = total - free;
        return {
          totalGB: parseFloat((total / (1024 ** 3)).toFixed(1)),
          freeGB: parseFloat((free / (1024 ** 3)).toFixed(1)),
          usedGB: parseFloat((used / (1024 ** 3)).toFixed(1)),
          percentage: total > 0 ? Math.round((used / total) * 100) : 0
        };
      }
    } catch {}
    return { totalGB: 64.0, freeGB: 40.0, usedGB: 24.0, percentage: 38 };
  }

  async collectTelemetry() {
    const battery = await this.getBatteryStats();
    const storage = this.getStorageStats();
    const totalMem = os.totalmem();
    const freeMem = os.freemem();
    const usedMem = totalMem - freeMem;
    const cpus = os.cpus();

    return {
      platform: IS_TERMUX ? 'Android (Termux)' : `${os.type()} (${os.arch()})`,
      hostname: os.hostname(),
      uptime: Math.floor(os.uptime()),
      battery,
      storage,
      wakeLock: this.wakeLockActive,
      memory: {
        total: Math.round(totalMem / (1024 * 1024)),
        used: Math.round(usedMem / (1024 * 1024)),
        free: Math.round(freeMem / (1024 * 1024)),
        percentage: Math.round((usedMem / totalMem) * 100)
      },
      cpu: {
        model: cpus.length ? cpus[0].model : 'ARM64 Mobile SoC',
        cores: cpus.length,
        loadAvg: os.loadavg()
      }
    };
  }

  getRunningProcessesSummary() {
    const list = [];
    for (const [id, entry] of this.activeProcesses.entries()) {
      list.push({
        projectId: id,
        name: entry.name || id,
        pid: entry.process ? entry.process.pid : process.pid,
        port: entry.port,
        uptimeSeconds: Math.floor((Date.now() - entry.startTime) / 1000),
        status: 'RUNNING'
      });
    }
    return list;
  }

  resolveWorkDir(projectDir, rootDir = '') {
    if (!rootDir || !rootDir.trim()) return projectDir;
    const safeSub = archive.sanitizeRelativePath(rootDir);
    if (!safeSub) return projectDir;
    const target = path.resolve(projectDir, safeSub);
    return fs.existsSync(target) && fs.statSync(target).isDirectory() ? target : projectDir;
  }

  runShell(cmd, cwd, timeoutMs = 120000) {
    return new Promise((resolve, reject) => {
      exec(cmd, { cwd, timeout: timeoutMs, maxBuffer: 2 * 1024 * 1024 }, (err, stdout, stderr) => {
        if (err) return reject(new Error(stderr || stdout || err.message));
        resolve({ stdout: String(stdout || ''), stderr: String(stderr || '') });
      });
    });
  }

  runBuild(projectId, workDir, buildCmd) {
    return new Promise((resolve, reject) => {
      if (!buildCmd || !buildCmd.trim()) return resolve();
      this.appendLog(projectId, `[Phone Build] $ ${buildCmd}`, 'build');
      const proc = spawn(buildCmd, {
        cwd: workDir,
        shell: true,
        env: { ...process.env, CI: 'true' }
      });
      proc.stdout.on('data', (d) => this.appendLog(projectId, d, 'build'));
      proc.stderr.on('data', (d) => this.appendLog(projectId, d, 'build'));
      proc.on('close', (code) => {
        if (code === 0) {
          this.appendLog(projectId, '[Phone Build] Completed successfully.', 'build');
          resolve();
        } else {
          reject(new Error(`Build failed with exit code ${code}`));
        }
      });
      proc.on('error', reject);
    });
  }

  writeEnv(workDir, envVars = {}, port) {
    const merged = { ...envVars };
    if (port) merged.PORT = String(port);
    fs.writeFileSync(path.join(workDir, '.env'), envUtils.serializeEnvMap(merged), 'utf8');
  }

  emitProjectStatus(projectId, status, pid = null) {
    if (this.conn && this.conn.isOpen) {
      this.conn.sendJson({ type: 'project_status', projectId, status, pid, uptimeSeconds: 0 });
    }
  }

  async deployProject(payload) {
    const {
      id,
      name,
      gitUrl,
      branch = 'main',
      rootDir = '',
      buildCmd = '',
      startCmd = '',
      port,
      env = {},
      files = null,
      zipBase64 = null,
      snapshotId = null,
      autoRestart = false,
      autoStart = true
    } = payload;

    const projectDir = path.join(this.projectsDir, id);
    await this.stopProject(id, false);
    fs.mkdirSync(projectDir, { recursive: true });
    this.projectLogs.set(id, { all: [], build: [], runtime: [] });
    this.appendLog(id, `[Phone Deploy] Storing "${name}" on phone at ${projectDir}`, 'build');

    let commit = null;
    if (zipBase64) {
      const zipBuf = Buffer.from(zipBase64, 'base64');
      const info = archive.extractZipBuffer(zipBuf, projectDir);
      this.appendLog(id, `[Phone Deploy] Extracted ZIP (${info.fileCount} files, ${(info.totalBytes / 1024).toFixed(1)} KB).`, 'build');
    } else if (Array.isArray(files) && files.length > 0) {
      const info = archive.writeUploadedFiles(files, projectDir);
      this.appendLog(id, `[Phone Deploy] Saved ${info.fileCount} uploaded file(s) (${(info.totalBytes / 1024).toFixed(1)} KB).`, 'build');
    } else if (gitUrl && gitUrl.trim()) {
      if (fs.existsSync(path.join(projectDir, '.git'))) {
        this.appendLog(id, `[Phone Deploy] Pulling ${branch}...`, 'build');
        await this.runShell('git pull', projectDir, 120000);
      } else {
        for (const item of fs.readdirSync(projectDir)) {
          if (item === '.phonix-snapshots') continue;
          fs.rmSync(path.join(projectDir, item), { recursive: true, force: true });
        }
        this.appendLog(id, `[Phone Deploy] Cloning ${gitUrl} (${branch})...`, 'build');
        await this.runShell(`git clone --branch ${branch} --single-branch ${gitUrl.trim()} "${projectDir}"`, this.projectsDir, 120000);
      }
      try {
        const { stdout } = await this.runShell('git log -1 --pretty=format:"%H|%s|%an|%cI"', projectDir, 10000);
        const [hash, message, author, date] = stdout.split('|');
        commit = { hash: (hash || '').slice(0, 7) || 'git', message: message || 'Git deploy', author: author || 'git', date: date || new Date().toISOString() };
      } catch {}
    } else if (!fs.existsSync(path.join(projectDir, 'index.html')) && !fs.existsSync(path.join(projectDir, 'package.json'))) {
      fs.writeFileSync(path.join(projectDir, 'index.html'), `<!DOCTYPE html><html><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${name}</title><style>body{font-family:system-ui,sans-serif;background:#08080a;color:#fff;display:flex;min-height:100vh;align-items:center;justify-content:center;margin:0}main{text-align:center;padding:2rem;border:1px solid #27272a;border-radius:1rem;background:#111114}h1{color:#ef233c;margin-top:0}</style></head><body><main><h1>${name}</h1><p>Stored & served live from personal phone server (${os.hostname()}).</p></main></body></html>`, 'utf8');
    }

    const workDir = this.resolveWorkDir(projectDir, rootDir);
    const detected = archive.detectProjectDefaults(workDir);
    const resolvedBuild = buildCmd !== undefined && buildCmd !== '' ? buildCmd : detected.buildCmd;
    const resolvedStart = startCmd && startCmd.trim() ? startCmd.trim() : (detected.startCmd || '__static__:.');

    const projMeta = {
      id,
      name,
      gitUrl: gitUrl || '',
      branch,
      rootDir,
      buildCmd: resolvedBuild,
      startCmd: resolvedStart,
      port: parseInt(port, 10),
      env: env || {},
      autoRestart: Boolean(autoRestart),
      desiredState: autoStart ? 'RUNNING' : 'STOPPED'
    };
    this.projectConfigs.set(id, projMeta);
    this.saveLocalProjectsCache();
    this.writeEnv(workDir, env, projMeta.port);

    if (resolvedBuild && resolvedBuild.trim()) {
      this.emitProjectStatus(id, 'BUILDING', null);
      try {
        await this.runBuild(id, workDir, resolvedBuild);
      } catch (err) {
        this.emitProjectStatus(id, 'ERROR', null);
        throw err;
      }
    }

    const snapId = snapshotId || `snap-${Date.now()}`;
    archive.createDirectorySnapshot(projectDir, snapId);

    let startResult = { success: true };
    if (autoStart) {
      startResult = await this.startProject(projMeta, { skipBuild: true });
    }
    return {
      ...startResult,
      buildCmd: resolvedBuild,
      startCmd: resolvedStart,
      commit,
      snapshotId: snapId,
      buildLogs: this.ensureLogBucket(id).build.slice(-40),
      projectDir
    };
  }

  async startProject(proj, { skipBuild = false } = {}) {
    const id = proj.id;
    const existingCfg = this.projectConfigs.get(id) || {};
    const cfg = { ...existingCfg, ...proj, desiredState: 'RUNNING' };
    this.projectConfigs.set(id, cfg);
    this.saveLocalProjectsCache();

    await this.stopProject(id, false);

    const projectDir = path.join(this.projectsDir, id);
    if (!fs.existsSync(projectDir)) {
      fs.mkdirSync(projectDir, { recursive: true });
      if (cfg.gitUrl) {
        await this.runShell(`git clone --branch ${cfg.branch || 'main'} --single-branch ${cfg.gitUrl} "${projectDir}"`, this.projectsDir, 120000);
      } else {
        fs.writeFileSync(path.join(projectDir, 'index.html'), `<h1>${cfg.name || id}</h1><p>Hosted on Phone Server</p>`, 'utf8');
      }
    }

    const workDir = this.resolveWorkDir(projectDir, cfg.rootDir);
    this.writeEnv(workDir, cfg.env || {}, cfg.port);

    if (!skipBuild && cfg.buildCmd && cfg.buildCmd.trim()) {
      this.emitProjectStatus(id, 'BUILDING', null);
      try {
        await this.runBuild(id, workDir, cfg.buildCmd);
      } catch (err) {
        this.emitProjectStatus(id, 'ERROR', null);
        throw err;
      }
    }

    const startCmd = (cfg.startCmd || '__static__:.').trim();
    if (startCmd.startsWith('__static__:')) {
      const sub = startCmd.slice('__static__:'.length) || '.';
      const serveDir = path.resolve(workDir, sub);
      const staticServer = await staticRunner.startStaticServer(serveDir, cfg.port, {
        logger: (m) => this.appendLog(id, m, 'runtime')
      });
      this.activeProcesses.set(id, {
        staticServer,
        process: null,
        startTime: Date.now(),
        port: cfg.port,
        name: cfg.name || id
      });
      this.emitProjectStatus(id, 'RUNNING', process.pid);
      return { success: true, pid: process.pid, port: cfg.port };
    }

    this.appendLog(id, `[Phone Runtime] Starting: ${startCmd} (PORT=${cfg.port})`, 'runtime');
    const child = spawn(startCmd, {
      cwd: workDir,
      shell: true,
      env: {
        ...process.env,
        ...(cfg.env || {}),
        PORT: String(cfg.port)
      }
    });

    this.activeProcesses.set(id, {
      process: child,
      staticServer: null,
      startTime: Date.now(),
      port: cfg.port,
      name: cfg.name || id
    });

    child.stdout.on('data', (d) => this.appendLog(id, d, 'runtime'));
    child.stderr.on('data', (d) => this.appendLog(id, d, 'runtime'));

    child.on('close', (code) => {
      const entry = this.activeProcesses.get(id);
      if (entry && entry.process === child) {
        this.activeProcesses.delete(id);
        this.appendLog(id, `[Phone Runtime] Process exited with code ${code}`, 'runtime');
        this.emitProjectStatus(id, code === 0 ? 'STOPPED' : 'ERROR', null);

        const latestCfg = this.projectConfigs.get(id);
        if (!this.shuttingDown && code !== 0 && latestCfg && latestCfg.autoRestart && latestCfg.desiredState === 'RUNNING') {
          const now = Date.now();
          const recent = (this.crashTimestamps.get(id) || []).filter((t) => now - t < 60000);
          recent.push(now);
          this.crashTimestamps.set(id, recent);
          if (recent.length <= 3) {
            this.appendLog(id, `[Phone Runtime] Auto-restarting after crash (${recent.length}/3)...`, 'runtime');
            setTimeout(() => {
              if (!this.shuttingDown && this.projectConfigs.get(id)?.desiredState === 'RUNNING') {
                this.startProject(latestCfg, { skipBuild: true }).catch(() => {});
              }
            }, 1500);
          }
        }
      }
    });

    child.on('error', (err) => {
      const entry = this.activeProcesses.get(id);
      if (entry && entry.process === child) {
        this.activeProcesses.delete(id);
        this.appendLog(id, `[Phone Runtime] Process error: ${err.message}`, 'runtime');
        this.emitProjectStatus(id, 'ERROR', null);
      }
    });

    this.emitProjectStatus(id, 'RUNNING', child.pid);
    await staticRunner.waitForPortOrExit(cfg.port, child, 2500);
    return { success: true, pid: child.pid, port: cfg.port };
  }

  async stopProject(projectId, updateDesiredState = true) {
    const entry = this.activeProcesses.get(projectId);
    if (updateDesiredState && this.projectConfigs.has(projectId)) {
      const cfg = this.projectConfigs.get(projectId);
      cfg.desiredState = 'STOPPED';
      this.saveLocalProjectsCache();
    }

    if (entry) {
      this.activeProcesses.delete(projectId);
      if (entry.staticServer) {
        await new Promise((resolve) => {
          try { entry.staticServer.close(() => resolve()); } catch { resolve(); }
        });
      }
      if (entry.process) {
        const child = entry.process;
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
      this.appendLog(projectId, '[Phone Runtime] Service stopped.', 'runtime');
    }

    this.emitProjectStatus(projectId, 'STOPPED', null);
    return { success: true };
  }

  async rollbackProject(payload) {
    const { id, snapshotId, env, buildCmd, startCmd } = payload;
    const projectDir = path.join(this.projectsDir, id);
    await this.stopProject(id, false);
    if (snapshotId) {
      archive.restoreDirectorySnapshot(projectDir, snapshotId);
      this.appendLog(id, `[Phone Rollback] Restored snapshot ${snapshotId}`, 'build');
    }
    const cfg = this.projectConfigs.get(id) || { id };
    if (env) cfg.env = env;
    if (buildCmd !== undefined) cfg.buildCmd = buildCmd;
    if (startCmd) cfg.startCmd = startCmd;
    this.projectConfigs.set(id, cfg);
    this.saveLocalProjectsCache();
    return await this.startProject(cfg, { skipBuild: true });
  }

  async deleteProject(projectId) {
    await this.stopProject(projectId);
    this.projectConfigs.delete(projectId);
    this.projectLogs.delete(projectId);
    this.saveLocalProjectsCache();
    const projectDir = path.join(this.projectsDir, projectId);
    if (fs.existsSync(projectDir)) {
      fs.rmSync(projectDir, { recursive: true, force: true });
    }
    return { success: true };
  }

  async stopAllProjects(markDesiredStopped = false) {
    for (const id of [...this.activeProcesses.keys()]) {
      await this.stopProject(id, markDesiredStopped);
    }
    return { success: true };
  }

  proxyLocalRequest({ port, method = 'GET', path: reqPath = '/', headers = {}, bodyBase64 = '' }) {
    return new Promise((resolve, reject) => {
      const bodyBuf = bodyBase64 ? Buffer.from(bodyBase64, 'base64') : Buffer.alloc(0);
      const cleanHeaders = { ...headers };
      delete cleanHeaders.host;
      delete cleanHeaders['content-length'];
      cleanHeaders['accept-encoding'] = 'identity';
      if (bodyBuf.length > 0) cleanHeaders['content-length'] = String(bodyBuf.length);

      const req = http.request({
        hostname: '127.0.0.1',
        port: parseInt(port, 10),
        path: reqPath,
        method,
        headers: cleanHeaders,
        timeout: 25000
      }, (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          resolve({
            statusCode: res.statusCode || 200,
            headers: res.headers || {},
            bodyBase64: Buffer.concat(chunks).toString('base64')
          });
        });
      });

      req.on('timeout', () => req.destroy(new Error('Local app timed out')));
      req.on('error', reject);
      if (bodyBuf.length > 0) req.write(bodyBuf);
      req.end();
    });
  }

  async handleRpc(action, payload) {
    switch (action) {
      case 'deploy_project':
        return await this.deployProject(payload);
      case 'start_project':
        return await this.startProject(payload);
      case 'stop_project':
        return await this.stopProject(payload.id, true);
      case 'rollback_project':
        return await this.rollbackProject(payload);
      case 'delete_project':
        return await this.deleteProject(payload.id);
      case 'update_env': {
        const projectDir = path.join(this.projectsDir, payload.id);
        const cfg = this.projectConfigs.get(payload.id) || { id: payload.id };
        const workDir = this.resolveWorkDir(projectDir, cfg.rootDir);
        fs.mkdirSync(workDir, { recursive: true });
        cfg.env = payload.env || {};
        this.projectConfigs.set(payload.id, cfg);
        this.saveLocalProjectsCache();
        this.writeEnv(workDir, cfg.env, cfg.port);
        this.appendLog(payload.id, '[Phone Runtime] .env updated on phone storage.', 'runtime');
        if (payload.restart && this.activeProcesses.has(payload.id)) {
          await this.startProject(cfg, { skipBuild: true });
        }
        return { success: true };
      }
      case 'get_logs': {
        const bucket = this.ensureLogBucket(payload.id);
        const t = payload.type || 'all';
        return { logs: t === 'build' ? bucket.build : (t === 'runtime' ? bucket.runtime : bucket.all) };
      }
      case 'list_files': {
        const projectDir = path.join(this.projectsDir, payload.id);
        return { files: archive.listDirectoryFiles(projectDir, payload.dir || '') };
      }
      case 'read_file': {
        const projectDir = path.join(this.projectsDir, payload.id);
        return archive.readProjectFile(projectDir, payload.path);
      }
      case 'write_file': {
        const projectDir = path.join(this.projectsDir, payload.id);
        const written = archive.writeProjectFile(projectDir, payload.path, payload.content);
        this.appendLog(payload.id, `[Phone] Updated file ${written.path}`, 'runtime');
        const cfg = this.projectConfigs.get(payload.id);
        if (payload.restart && cfg && this.activeProcesses.has(payload.id)) {
          await this.startProject(cfg, { skipBuild: true });
        }
        return written;
      }
      case 'exec_command': {
        const start = Date.now();
        return await new Promise((resolve) => {
          exec(payload.command, { cwd: this.projectsDir, timeout: 15000, maxBuffer: 512 * 1024 }, (err, stdout, stderr) => {
            resolve({
              stdout: String(stdout || ''),
              stderr: String(stderr || (err ? err.message : '')),
              code: err ? (err.code || 1) : 0,
              durationMs: Date.now() - start
            });
          });
        });
      }
      case 'toggle_wakelock': {
        this.wakeLockActive = Boolean(payload.enable);
        if (IS_TERMUX) {
          exec(this.wakeLockActive ? 'termux-wake-lock' : 'termux-wake-unlock', () => {});
        }
        return { wakeLock: this.wakeLockActive };
      }
      case 'sleep_all':
        await this.stopAllProjects(true);
        return { success: true };
      case 'shutdown_agent':
        setImmediate(() => this.shutdown('Turned off remotely from dashboard'));
        return { success: true };
      case 'proxy_http':
        return await this.proxyLocalRequest(payload);
      default:
        throw new Error(`Unknown RPC action: ${action}`);
    }
  }

  async syncProjectsFromHub(projects, autoResume) {
    for (const p of projects) {
      const existing = this.projectConfigs.get(p.id) || {};
      const merged = { ...existing, ...p };
      this.projectConfigs.set(p.id, merged);
      const projectDir = path.join(this.projectsDir, p.id);
      if (fs.existsSync(projectDir)) {
        const workDir = this.resolveWorkDir(projectDir, merged.rootDir);
        this.writeEnv(workDir, p.env || {}, p.port);
      }
      if (autoResume && p.desiredState === 'RUNNING' && !this.activeProcesses.has(p.id)) {
        try {
          await this.startProject(merged, { skipBuild: true });
        } catch (err) {
          this.appendLog(p.id, `[Phone] Auto-resume failed: ${err.message}`, 'runtime');
        }
      }
    }
    this.saveLocalProjectsCache();
  }

  buildWsUrl() {
    const u = new URL(this.hubUrl);
    const wsProto = u.protocol === 'https:' || u.protocol === 'wss:' ? 'wss:' : 'ws:';
    return `${wsProto}//${u.host}/ws/phone-agent`;
  }

  async connect() {
    if (this.shuttingDown) return;
    const wsUrl = this.buildWsUrl();
    console.log(`[Phonix Phone] Connecting to Hub: ${wsUrl}`);

    try {
      const conn = await ws.connectWs(wsUrl, {}, 15000);
      this.conn = conn;
      this.reconnectAttempt = 0;

      const telemetry = await this.collectTelemetry();
      conn.sendJson({
        type: 'auth',
        token: this.token,
        deviceInfo: this.getDeviceInfo(),
        telemetry
      });

      conn.on('message', async (raw) => {
        let msg;
        try { msg = JSON.parse(raw.toString()); } catch { return; }

        if (msg.type === 'auth_ok') {
          this.nodeId = msg.nodeId;
          this.nodeName = msg.nodeName;
          console.log(`\n✅ Connected as "${this.nodeName}" (${this.nodeId})`);
          console.log(`📁 Storing hosted websites in: ${this.projectsDir}`);
          console.log(`🛑 Press Ctrl+C or type "off" to shut down & take websites OFFLINE.\n`);
          await this.syncProjectsFromHub(msg.projects || [], msg.autoResume !== false);
          return;
        }

        if (msg.type === 'auth_error') {
          console.error(`❌ Pairing authentication failed: ${msg.error}`);
          await this.shutdown('Invalid pairing token');
          return;
        }

        if (msg.type === 'rpc_request' && msg.reqId) {
          try {
            const data = await this.handleRpc(msg.action, msg.payload || {});
            conn.sendJson({ type: 'rpc_response', reqId: msg.reqId, data });
          } catch (err) {
            conn.sendJson({ type: 'rpc_response', reqId: msg.reqId, error: err.message });
          }
        }
      });

      conn.on('close', () => {
        if (this.conn === conn) this.conn = null;
        if (!this.shuttingDown) this.scheduleReconnect();
      });

      conn.on('error', (err) => {
        console.error(`[Phonix Phone] Socket error: ${err.message}`);
      });

      if (this.telemetryTimer) clearInterval(this.telemetryTimer);
      this.telemetryTimer = setInterval(async () => {
        if (this.conn && this.conn.isOpen) {
          const tel = await this.collectTelemetry();
          this.conn.sendJson({
            type: 'telemetry',
            telemetry: tel,
            deviceInfo: this.getDeviceInfo(),
            processes: this.getRunningProcessesSummary()
          });
        }
      }, 5000);
      if (this.telemetryTimer.unref) this.telemetryTimer.unref();

    } catch (err) {
      console.error(`[Phonix Phone] Failed to connect: ${err.message}`);
      this.scheduleReconnect();
    }
  }

  scheduleReconnect() {
    if (this.shuttingDown || this.reconnectTimer) return;
    this.reconnectAttempt++;
    const delayMs = Math.min(15000, 2000 * Math.pow(1.5, Math.min(this.reconnectAttempt - 1, 5)));
    console.log(`[Phonix Phone] Reconnecting in ${(delayMs / 1000).toFixed(1)}s...`);
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      this.connect();
    }, delayMs);
  }

  startLocalPhoneUi() {
    if (!this.uiPort || this.uiPort <= 0) return Promise.resolve();
    this.uiServer = http.createServer(async (req, res) => {
      if (req.method === 'POST' && req.url === '/off') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true }));
        setImmediate(() => this.shutdown('Turned off from local phone UI'));
        return;
      }
      if (req.method === 'POST' && req.url.startsWith('/stop/')) {
        const id = decodeURIComponent(req.url.slice('/stop/'.length));
        await this.stopProject(id, true);
        res.writeHead(302, { Location: '/' });
        return res.end();
      }
      if (req.method === 'POST' && req.url.startsWith('/start/')) {
        const id = decodeURIComponent(req.url.slice('/start/'.length));
        const cfg = this.projectConfigs.get(id);
        if (cfg) await this.startProject(cfg, { skipBuild: true });
        res.writeHead(302, { Location: '/' });
        return res.end();
      }

      const procs = this.getRunningProcessesSummary();
      const rows = [...this.projectConfigs.values()].map((p) => {
        const live = procs.find((x) => x.projectId === p.id);
        return `<li>
          <div><strong>${p.name || p.id}</strong> <small>:${p.port}</small></div>
          <form method="POST" action="/${live ? 'stop' : 'start'}/${encodeURIComponent(p.id)}">
            <button type="submit">${live ? '🟢 LIVE (Stop)' : '⏸ STOPPED (Start)'}</button>
          </form>
        </li>`;
      }).join('') || '<li>No websites deployed to this phone yet.</li>';

      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(`<!DOCTYPE html><html><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Phone Server — PhonixPaaS</title>
<style>body{font-family:system-ui,sans-serif;background:#08080a;color:#fff;margin:0;padding:20px;max-width:520px;margin:auto}h1{color:#ef233c;font-size:22px}.card{background:#121216;border:1px solid #27272a;border-radius:14px;padding:16px;margin-bottom:14px}ul{list-style:none;padding:0;margin:0}li{display:flex;justify-content:space-between;align-items:center;padding:10px 0;border-bottom:1px solid #27272a}li:last-child{border:none}button{background:#27272a;color:#fff;border:none;padding:8px 12px;border-radius:8px;cursor:pointer}.off{width:100%;background:#ef233c;padding:14px;font-weight:700;font-size:15px}</style></head>
<body><h1>📱 ${this.nodeName}</h1>
<div class="card"><div>Status: ${this.conn && this.conn.isOpen ? '🟢 Connected to Hub' : '🔴 Disconnected'}</div><div>Storage: <code>${this.projectsDir}</code></div></div>
<div class="card"><h3>Hosted Websites</h3><ul>${rows}</ul></div>
<button class="off" onclick="fetch('/off',{method:'POST'}).then(()=>document.body.innerHTML='<h1>Server Turned Off</h1><p>All hosted websites are now DOWN.</p>')">🛑 Turn Off Phone Server (Websites Down)</button></body></html>`);
    });

    return new Promise((resolve) => {
      this.uiServer.on('error', () => resolve());
      this.uiServer.listen(this.uiPort, '127.0.0.1', () => {
        console.log(`📱 Local Phone Control UI: http://127.0.0.1:${this.uiPort}`);
        resolve();
      });
    });
  }

  startCliPrompt() {
    if (this.noPrompt || !process.stdin.isTTY) return;
    const readline = require('readline');
    this.rl = readline.createInterface({ input: process.stdin, output: process.stdout, prompt: 'phonix-phone> ' });
    this.rl.prompt();
    this.rl.on('line', async (line) => {
      const [cmd, arg] = line.trim().split(/\s+/);
      if (cmd === 'status' || cmd === 'list') {
        console.log('Connected:', Boolean(this.conn && this.conn.isOpen));
        console.log('Running projects:', this.getRunningProcessesSummary());
      } else if (cmd === 'stop' && arg) {
        await this.stopProject(arg, true);
      } else if (cmd === 'start' && arg && this.projectConfigs.has(arg)) {
        await this.startProject(this.projectConfigs.get(arg), { skipBuild: true });
      } else if (cmd === 'sleep') {
        await this.stopAllProjects(true);
      } else if (cmd === 'off' || cmd === 'exit' || cmd === 'quit') {
        await this.shutdown('Turned off via phone terminal');
        return;
      } else if (cmd === 'help') {
        console.log('Commands: status | list | start <id> | stop <id> | sleep | off');
      }
      if (!this.shuttingDown && this.rl) this.rl.prompt();
    });
  }

  async start() {
    this.loadSavedConfig();
    if (!this.hubUrl || !this.token) {
      throw new Error('Missing --hub URL or --token. Run the pairing command from PhonixPaaS Dashboard.');
    }
    this.saveConfig();
    fs.mkdirSync(this.projectsDir, { recursive: true });
    this.loadLocalProjectsCache();
    await this.startLocalPhoneUi();
    await this.connect();
    this.startCliPrompt();
  }

  async shutdown(reason = 'Phone server stopped') {
    if (this.shuttingDown) return;
    this.shuttingDown = true;
    console.log(`\n🛑 [Phonix Phone] Shutting down (${reason})...`);

    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    if (this.telemetryTimer) clearInterval(this.telemetryTimer);

    await this.stopAllProjects(false);

    if (this.conn && this.conn.isOpen) {
      try {
        this.conn.sendJson({ type: 'phone_shutdown', reason });
        this.conn.close(1000, reason);
      } catch {}
    }

    if (this.uiServer) {
      try { this.uiServer.close(); } catch {}
    }
    if (this.rl) {
      try { this.rl.close(); } catch {}
    }
    if (require.main === module) {
      process.exit(0);
    }
  }
}

if (require.main === module) {
  const args = parseCliArgs(process.argv);
  const agent = new PhonixPhoneAgent({
    hubUrl: args.hub,
    token: args.token,
    projectsDir: args.dir,
    uiPort: args['ui-port'],
    noPrompt: args['no-prompt']
  });

  process.on('SIGINT', () => agent.shutdown('Ctrl+C on phone'));
  process.on('SIGTERM', () => agent.shutdown('SIGTERM on phone'));

  agent.start().catch((err) => {
    console.error('❌ Phonix Phone Agent failed:', err.message);
    process.exit(1);
  });
}

module.exports = { PhonixPhoneAgent };
