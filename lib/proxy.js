const http = require('http');
const crypto = require('crypto');
const db = require('./db');
const auth = require('./auth');
const processManager = require('./process-manager');
const phoneHub = require('./phone-hub');

const PIN_SECRET = process.env.AUTH_SECRET || 'phonix-paas-pin-gate-2026';

const CONTROL_PLANE_PREFIXES = [
  '/login',
  '/dashboard',
  '/api/',
  '/agent/',
  '/connect/',
  '/site/',
  '/ws/',
  '/css/tailwind.min.css',
  '/js/app.js',
  '/js/icons.js'
];

// Live per-project request metrics
const projectMetrics = new Map();

function recordMetric(projectId, statusCode, latencyMs) {
  const m = projectMetrics.get(projectId) || {
    totalRequests: 0,
    status2xx: 0,
    status4xx: 0,
    status5xx: 0,
    totalLatencyMs: 0,
    lastStatusCode: null,
    lastRequestAt: null
  };
  m.totalRequests++;
  if (statusCode >= 200 && statusCode < 400) m.status2xx++;
  else if (statusCode >= 400 && statusCode < 500) m.status4xx++;
  else if (statusCode >= 500) m.status5xx++;
  m.totalLatencyMs += latencyMs;
  m.lastStatusCode = statusCode;
  m.lastRequestAt = new Date().toISOString();
  projectMetrics.set(projectId, m);
}

function getProjectMetrics(projectId) {
  const m = projectMetrics.get(projectId);
  if (!m) {
    return {
      totalRequests: 0,
      status2xx: 0,
      status4xx: 0,
      status5xx: 0,
      avgLatencyMs: 0,
      lastStatusCode: null,
      lastRequestAt: null
    };
  }
  return {
    totalRequests: m.totalRequests,
    status2xx: m.status2xx,
    status4xx: m.status4xx,
    status5xx: m.status5xx,
    avgLatencyMs: m.totalRequests > 0 ? Math.round(m.totalLatencyMs / m.totalRequests) : 0,
    lastStatusCode: m.lastStatusCode,
    lastRequestAt: m.lastRequestAt
  };
}

function signSitePin(projectId, pin) {
  return crypto.createHmac('sha256', PIN_SECRET).update(`${projectId}:${pin}`).digest('base64url');
}

function isControlPlanePath(reqPath) {
  if (reqPath === '/' || reqPath === '/index.html' || reqPath === '/landing' || reqPath === '/landing.html') {
    return true;
  }
  return CONTROL_PLANE_PREFIXES.some((p) => reqPath.startsWith(p));
}

function escapeHtml(str) {
  return String(str || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function renderOfflinePage({ project, nodeName, title, message, statusLabel }) {
  const safeProj = escapeHtml(project?.name || 'Hosted Service');
  const safeNode = escapeHtml(nodeName || 'Personal Mobile Server');
  const safeTitle = escapeHtml(title || 'Personal Server Offline');
  const safeMsg = escapeHtml(message || 'This website is hosted on a personal phone server that is currently turned off or disconnected.');
  const safeBadge = escapeHtml(statusLabel || 'MOBILE SERVER OFF');

  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>${safeProj} — Offline | PhonixPaaS</title>
  <style>
    * { box-sizing: border-box; }
    body {
      margin: 0; min-height: 100vh;
      font-family: system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
      background: radial-gradient(circle at 50% 0%, rgba(239, 35, 60, 0.16), transparent 55%), #050507;
      color: #f4f4f5; display: flex; align-items: center; justify-content: center; padding: 24px;
    }
    .card {
      max-width: 520px; width: 100%;
      background: linear-gradient(180deg, rgba(20, 20, 24, 0.96), rgba(9, 9, 11, 0.98));
      border: 1px solid rgba(239, 35, 60, 0.35); border-radius: 20px; padding: 32px;
      box-shadow: 0 24px 60px rgba(0, 0, 0, 0.75); text-align: center;
    }
    .badge {
      display: inline-flex; align-items: center; gap: 8px;
      font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
      font-size: 11px; font-weight: 700; letter-spacing: 0.08em; text-transform: uppercase;
      padding: 6px 14px; border-radius: 999px;
      background: rgba(239, 35, 60, 0.14); color: #ff4d6d; border: 1px solid rgba(239, 35, 60, 0.35);
      margin-bottom: 18px;
    }
    .dot { width: 8px; height: 8px; border-radius: 50%; background: #ef233c; }
    h1 { margin: 0 0 10px; font-size: 26px; line-height: 1.2; color: #ffffff; }
    p { margin: 0 0 20px; font-size: 14px; line-height: 1.6; color: #a1a1aa; }
    .meta {
      background: rgba(0, 0, 0, 0.5); border: 1px solid rgba(255, 255, 255, 0.08);
      border-radius: 12px; padding: 14px 16px;
      font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
      font-size: 12px; color: #d4d4d8; text-align: left; margin-bottom: 22px;
    }
    .meta div { display: flex; justify-content: space-between; padding: 4px 0; gap: 12px; }
    .meta span:first-child { color: #71717a; }
    .actions { display: flex; gap: 10px; justify-content: center; flex-wrap: wrap; }
    .btn {
      padding: 10px 18px; border-radius: 999px; font-size: 12px; font-weight: 700;
      text-decoration: none; cursor: pointer;
      border: 1px solid rgba(255, 255, 255, 0.14); background: rgba(255, 255, 255, 0.05); color: #ffffff;
    }
    .btn-primary { background: #ef233c; border-color: #ef233c; }
  </style>
</head>
<body>
  <div class="card">
    <div class="badge"><span class="dot"></span> 503 · ${safeBadge}</div>
    <h1>${safeTitle}</h1>
    <p>${safeMsg}</p>
    <div class="meta">
      <div><span>Website</span><span>${safeProj}</span></div>
      <div><span>Host Node</span><span>${safeNode}</span></div>
      <div><span>Status</span><span style="color:#ff4d6d">DOWN / UNREACHABLE</span></div>
    </div>
    <div class="actions">
      <button class="btn btn-primary" onclick="location.reload()">Retry Connection</button>
      <a class="btn" href="/">PhonixPaaS Home</a>
    </div>
  </div>
</body>
</html>`;
}

function renderPinGatePage(project, sitePrefix, errorMsg = '') {
  const safeProj = escapeHtml(project.name);
  const actionUrl = `${sitePrefix}/_phonix_unlock`;
  return `<!DOCTYPE html>
<html lang="en"><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Protected — ${safeProj}</title>
<style>body{margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;background:#09090b;color:#fff;font-family:system-ui,sans-serif;padding:24px}.card{max-width:400px;width:100%;background:#111114;border:1px solid #27272a;border-radius:16px;padding:28px;text-align:center}input{width:100%;padding:10px 14px;border-radius:10px;border:1px solid #27272a;background:#050507;color:#fff;margin:14px 0;font-size:14px;box-sizing:border-box}button{width:100%;padding:10px;border-radius:10px;border:none;background:#ef233c;color:#fff;font-weight:700;cursor:pointer}.err{color:#ff4d6d;font-size:12px;margin-bottom:8px}</style>
</head><body><div class="card"><h2>🔒 ${safeProj}</h2><p style="color:#a1a1aa;font-size:13px">Deployment protection enabled. Enter access PIN to view this site.</p>
${errorMsg ? `<div class="err">${escapeHtml(errorMsg)}</div>` : ''}
<form method="POST" action="${actionUrl}"><input type="password" name="pin" placeholder="Enter Access PIN" required autofocus><button type="submit">Unlock Site</button></form></div></body></html>`;
}

function sendOffline(req, res, info) {
  res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate');
  res.setHeader('X-Phonix-Status', 'OFFLINE');
  const acceptsJson = req.headers.accept && req.headers.accept.includes('application/json') && !req.headers.accept.includes('text/html');
  if (acceptsJson) {
    return res.status(503).json({
      success: false,
      offline: true,
      error: info.message,
      project: info.project?.id,
      node: info.nodeName
    });
  }
  return res.status(503).type('html').send(renderOfflinePage(info));
}

function rewriteHtmlPaths(html, sitePrefix) {
  if (!sitePrefix) return html;
  const escapedPrefix = sitePrefix.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return html.replace(
    /(\b(?:href|src|action)\s*=\s*["'])\/(?!\/)/gi,
    (match, attrStart, offset, fullStr) => {
      const rest = fullStr.slice(offset + match.length);
      if (new RegExp(`^${escapedPrefix.slice(1)}/`).test(rest)) {
        return match;
      }
      return `${attrStart}${sitePrefix}/`;
    }
  );
}

function readRawRequestBody(req) {
  return new Promise((resolve, reject) => {
    if (req.method === 'GET' || req.method === 'HEAD') return resolve(Buffer.alloc(0));
    if (req.body && Buffer.isBuffer(req.body)) return resolve(req.body);
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

function proxyLocalHttp(port, forwardPath, method, headers, bodyBuf) {
  return new Promise((resolve, reject) => {
    const cleanHeaders = { ...headers };
    delete cleanHeaders.host;
    delete cleanHeaders['content-length'];
    cleanHeaders['accept-encoding'] = 'identity';
    if (bodyBuf && bodyBuf.length > 0) cleanHeaders['content-length'] = String(bodyBuf.length);

    const reqOut = http.request({
      hostname: '127.0.0.1',
      port,
      path: forwardPath,
      method,
      headers: cleanHeaders,
      timeout: 25000
    }, (upstreamRes) => {
      const chunks = [];
      upstreamRes.on('data', (c) => chunks.push(c));
      upstreamRes.on('end', () => {
        resolve({
          statusCode: upstreamRes.statusCode || 200,
          headers: upstreamRes.headers || {},
          bodyBuffer: Buffer.concat(chunks)
        });
      });
    });

    reqOut.on('timeout', () => reqOut.destroy(new Error('Upstream local service timed out')));
    reqOut.on('error', reject);
    if (bodyBuf && bodyBuf.length > 0) reqOut.write(bodyBuf);
    reqOut.end();
  });
}

function resolveProjectTarget(req) {
  const siteMatch = req.path.match(/^\/site\/([^/]+)(\/.*)?$/);
  if (siteMatch) {
    return {
      projectId: decodeURIComponent(siteMatch[1]),
      forwardPath: (siteMatch[2] || '/') + (req.url.includes('?') ? req.url.slice(req.url.indexOf('?')) : ''),
      sitePrefix: `/site/${encodeURIComponent(decodeURIComponent(siteMatch[1]))}`,
      needsTrailingSlashRedirect: !siteMatch[2] && (req.method === 'GET' || req.method === 'HEAD')
    };
  }

  const rawHost = (req.headers.host || '').split(':')[0].toLowerCase().trim();
  if (rawHost) {
    const domains = db.getDomains();
    const matchedDomain = domains.find((d) => d.domain.toLowerCase() === rawHost && d.projectId);
    if (matchedDomain) {
      return {
        projectId: matchedDomain.projectId,
        forwardPath: req.originalUrl || req.url || '/',
        sitePrefix: '',
        needsTrailingSlashRedirect: false
      };
    }

    if (rawHost.endsWith('.localhost') && rawHost !== 'localhost') {
      const subId = rawHost.slice(0, -'.localhost'.length);
      const proj = db.getProjectById(subId);
      if (proj) {
        return {
          projectId: proj.id,
          forwardPath: req.originalUrl || req.url || '/',
          sitePrefix: '',
          needsTrailingSlashRedirect: false
        };
      }
    }
  }

  if (!isControlPlanePath(req.path) && req.headers.referer) {
    try {
      const refUrl = new URL(req.headers.referer);
      const refMatch = refUrl.pathname.match(/^\/site\/([^/]+)/);
      if (refMatch) {
        const refProjId = decodeURIComponent(refMatch[1]);
        return {
          projectId: refProjId,
          forwardPath: req.originalUrl || req.url || '/',
          sitePrefix: `/site/${encodeURIComponent(refProjId)}`,
          needsTrailingSlashRedirect: false
        };
      }
    } catch {}
  }

  return null;
}

async function handleProxyRequest(req, res, next) {
  const target = resolveProjectTarget(req);
  if (!target) return next();

  if (target.needsTrailingSlashRedirect) {
    return res.redirect(302, `${target.sitePrefix}/`);
  }

  const startedAt = Date.now();
  const project = db.getProjectById(target.projectId);
  if (!project) {
    return res.status(404).type('html').send(renderOfflinePage({
      project: { name: target.projectId },
      nodeName: 'Unknown',
      title: 'Website Not Found',
      message: `No deployed website with ID "${target.projectId}" was found on PhonixPaaS.`,
      statusLabel: '404 NOT FOUND'
    }));
  }

  const nodeId = project.nodeId || 'local';
  const isRemotePhone = nodeId !== 'local';
  const node = isRemotePhone ? db.getNodeById(nodeId) : null;
  const nodeName = isRemotePhone ? (node?.name || nodeId) : 'Local Host Server';

  if (isRemotePhone && !phoneHub.isNodeOnline(nodeId)) {
    recordMetric(project.id, 503, Date.now() - startedAt);
    return sendOffline(req, res, {
      project,
      nodeName,
      title: 'Personal Phone Server Offline',
      message: `"${project.name}" is hosted on "${nodeName}". The phone is currently turned off, disconnected, or Termux agent is stopped.`,
      statusLabel: 'PHONE OFFLINE'
    });
  }

  const isRunning = isRemotePhone
    ? phoneHub.getRemoteProjectState(project.id).isRunning
    : processManager.getProjectProcessStatus(project.id).isRunning;

  if (!isRunning) {
    recordMetric(project.id, 503, Date.now() - startedAt);
    return sendOffline(req, res, {
      project,
      nodeName,
      title: 'Website Turned Off / Standby',
      message: `"${project.name}" is currently stopped on "${nodeName}". Turn it back on from the phone or PhonixPaaS dashboard.`,
      statusLabel: 'SERVICE STOPPED'
    });
  }

  // Optional Deployment PIN Gate
  if (project.sharePin && project.sharePin.trim()) {
    const cookieName = `phonix_pin_${project.id.replace(/[^a-z0-9_]/gi, '_')}`;
    const expectedSig = signSitePin(project.id, project.sharePin.trim());
    if (target.forwardPath.split('?')[0] === '/_phonix_unlock' && req.method === 'POST') {
      const rawBody = (await readRawRequestBody(req)).toString('utf8');
      const params = new URLSearchParams(rawBody);
      const entered = (params.get('pin') || '').trim();
      if (entered === project.sharePin.trim()) {
        res.setHeader('Set-Cookie', `${cookieName}=${expectedSig}; Path=/; HttpOnly; SameSite=Lax; Max-Age=86400`);
        return res.redirect(302, `${target.sitePrefix || ''}/`);
      }
      return res.status(401).type('html').send(renderPinGatePage(project, target.sitePrefix, 'Incorrect PIN.'));
    }
    const cookies = auth.parseCookies(req);
    if (cookies[cookieName] !== expectedSig) {
      return res.status(401).type('html').send(renderPinGatePage(project, target.sitePrefix));
    }
  }

  try {
    const bodyBuf = await readRawRequestBody(req);
    let upstream;

    if (isRemotePhone) {
      const cleanHeaders = { ...req.headers };
      delete cleanHeaders.host;
      delete cleanHeaders['content-length'];
      cleanHeaders['accept-encoding'] = 'identity';

      const proxied = await phoneHub.proxyHttp(nodeId, {
        port: project.port,
        method: req.method,
        path: target.forwardPath,
        headers: cleanHeaders,
        bodyBase64: bodyBuf.length ? bodyBuf.toString('base64') : ''
      });
      upstream = {
        statusCode: proxied.statusCode || 200,
        headers: proxied.headers || {},
        bodyBuffer: proxied.bodyBase64 ? Buffer.from(proxied.bodyBase64, 'base64') : Buffer.alloc(0)
      };
    } else {
      upstream = await proxyLocalHttp(project.port, target.forwardPath, req.method, req.headers, bodyBuf);
    }

    const outHeaders = {};
    for (const [k, v] of Object.entries(upstream.headers || {})) {
      const lower = k.toLowerCase();
      if (['connection', 'keep-alive', 'transfer-encoding', 'content-length'].includes(lower)) continue;
      if (lower === 'location' && target.sitePrefix && typeof v === 'string' && v.startsWith('/') && !v.startsWith(target.sitePrefix + '/')) {
        outHeaders[k] = `${target.sitePrefix}${v}`;
      } else {
        outHeaders[k] = v;
      }
    }

    outHeaders['x-phonix-node'] = nodeName;
    outHeaders['x-phonix-project'] = project.id;

    let finalBody = upstream.bodyBuffer;
    const contentType = String(outHeaders['content-type'] || outHeaders['Content-Type'] || '').toLowerCase();
    if (target.sitePrefix && contentType.includes('text/html')) {
      finalBody = Buffer.from(rewriteHtmlPaths(finalBody.toString('utf8'), target.sitePrefix), 'utf8');
    }

    outHeaders['content-length'] = String(finalBody.length);
    recordMetric(project.id, upstream.statusCode, Date.now() - startedAt);
    res.writeHead(upstream.statusCode, outHeaders);
    return res.end(finalBody);
  } catch (err) {
    recordMetric(project.id, 503, Date.now() - startedAt);
    return sendOffline(req, res, {
      project,
      nodeName,
      title: 'Website Temporarily Unreachable',
      message: `Connected to "${nodeName}", but "${project.name}" is not responding on port ${project.port} (${err.message}).`,
      statusLabel: 'UPSTREAM OFFLINE'
    });
  }
}

module.exports = {
  handleProxyRequest,
  renderOfflinePage,
  rewriteHtmlPaths,
  getProjectMetrics
};
