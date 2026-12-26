const assert = require('assert');
const fs = require('fs');
const path = require('path');
const os = require('os');
const zlib = require('zlib');
const http = require('http');
const { spawn } = require('child_process');

const { server } = require('../server');
const { PhonixPhoneAgent } = require('../agent/phonix-agent');
const ws = require('../lib/ws');
const envUtils = require('../lib/env-utils');
const db = require('../lib/db');

function buildTestZipBuffer(files) {
  const localParts = [];
  const centralParts = [];
  let offset = 0;

  for (const file of files) {
    const nameBuf = Buffer.from(file.path, 'utf8');
    const rawBuf = Buffer.from(file.content, 'utf8');
    const deflated = zlib.deflateRawSync(rawBuf);

    const localHeader = Buffer.alloc(30);
    localHeader.writeUInt32LE(0x04034b50, 0);
    localHeader.writeUInt16LE(20, 4);
    localHeader.writeUInt16LE(0, 6);
    localHeader.writeUInt16LE(8, 8);
    localHeader.writeUInt16LE(0, 10);
    localHeader.writeUInt16LE(0, 12);
    localHeader.writeUInt32LE(0, 14);
    localHeader.writeUInt32LE(deflated.length, 18);
    localHeader.writeUInt32LE(rawBuf.length, 22);
    localHeader.writeUInt16LE(nameBuf.length, 26);
    localHeader.writeUInt16LE(0, 28);
    localParts.push(localHeader, nameBuf, deflated);

    const centralHeader = Buffer.alloc(46);
    centralHeader.writeUInt32LE(0x02014b50, 0);
    centralHeader.writeUInt16LE(20, 4);
    centralHeader.writeUInt16LE(20, 6);
    centralHeader.writeUInt16LE(0, 8);
    centralHeader.writeUInt16LE(8, 10);
    centralHeader.writeUInt16LE(0, 12);
    centralHeader.writeUInt16LE(0, 14);
    centralHeader.writeUInt32LE(0, 16);
    centralHeader.writeUInt32LE(deflated.length, 20);
    centralHeader.writeUInt32LE(rawBuf.length, 24);
    centralHeader.writeUInt16LE(nameBuf.length, 28);
    centralHeader.writeUInt16LE(0, 30);
    centralHeader.writeUInt16LE(0, 32);
    centralHeader.writeUInt16LE(0, 34);
    centralHeader.writeUInt16LE(0, 36);
    centralHeader.writeUInt32LE(0, 38);
    centralHeader.writeUInt32LE(offset, 42);
    centralParts.push(centralHeader, nameBuf);

    offset += localHeader.length + nameBuf.length + deflated.length;
  }

  const centralDirBuf = Buffer.concat(centralParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(files.length, 8);
  eocd.writeUInt16LE(files.length, 10);
  eocd.writeUInt32LE(centralDirBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);

  return Buffer.concat([...localParts, centralDirBuf, eocd]);
}

async function testFullFlow() {
  console.log('========================================================');
  console.log('🧪 Starting PhonixPaaS Full PaaS & Phone Server Tests');
  console.log('========================================================\n');

  let ownServer = null;
  let BASE_URL = process.env.TEST_BASE_URL || '';

  if (!BASE_URL) {
    await new Promise((resolve) => {
      ownServer = server.listen(0, '127.0.0.1', () => {
        BASE_URL = `http://127.0.0.1:${ownServer.address().port}`;
        resolve();
      });
    });
    console.log(`🚀 Started isolated test server at ${BASE_URL}\n`);
  }

  const tempPhoneDir = fs.mkdtempSync(path.join(os.tmpdir(), 'phonix-phone-node-'));
  const tempAgentConfig = path.join(tempPhoneDir, 'agent-config.json');
  let agent = null;
  let dashWsConn = null;
  let createdNodeId = null;
  let createdPhoneProjId = null;
  let createdLocalProjId = null;
  let createdEnvGroupId = null;
  let testEmail = null;

  try {
    // 1. Landing Page
    console.log('1️⃣ Testing Landing Page (GET /)...');
    const landingRes = await fetch(`${BASE_URL}/`);
    assert.strictEqual(landingRes.status, 200);
    const landingHtml = await landingRes.text();
    assert(landingHtml.includes('Phonix') && landingHtml.includes('deployFlowModal'));
    assert(landingHtml.includes('depNodeId') && landingHtml.includes('depEnvText'), 'Phone node & env fields should be in quick deploy modal');
    assert(landingHtml.includes('backgroundContainer') && landingHtml.includes('shiny-cta'), 'Original Red Noir UI should be preserved');
    console.log('   ✅ Landing page verified.\n');

    // 2. Auth Guard & Login Page
    console.log('2️⃣ Testing Dashboard Auth Guard & Login Page...');
    const dashNoAuthRes = await fetch(`${BASE_URL}/dashboard`, { headers: { accept: 'text/html' }, redirect: 'manual' });
    assert.strictEqual(dashNoAuthRes.status, 302);
    assert(dashNoAuthRes.headers.get('location').includes('/login?redirect='));

    const loginRes = await fetch(`${BASE_URL}/login`);
    assert.strictEqual(loginRes.status, 200);
    const loginHtml = await loginRes.text();
    assert(loginHtml.includes('signInEmail') && loginHtml.includes('signInPassword') && loginHtml.includes('togglePasswordVisibility'));
    console.log('   ✅ Auth redirect & login page verified.\n');

    // 3. Authentication & Env Groups
    console.log('3️⃣ Testing Auth API & Env Groups...');
    const badLogin = await fetch(`${BASE_URL}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'admin@phonixpaas.io', password: 'WrongPassword!' })
    });
    assert.strictEqual(badLogin.status, 401);

    const goodLogin = await fetch(`${BASE_URL}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'admin@phonixpaas.io', password: 'AdminPassword2026!' })
    });
    assert.strictEqual(goodLogin.status, 200);
    const goodJson = await goodLogin.json();
    const authCookie = goodLogin.headers.get('set-cookie');
    assert(goodJson.token && authCookie.includes('phonix_token'));

    testEmail = `dev-${Date.now()}@test.phonixpaas.io`;
    const regRes = await fetch(`${BASE_URL}/api/auth/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'Test Engineer', email: testEmail, password: 'SecurePassword123!' })
    });
    assert.strictEqual(regRes.status, 200);

    const envGrpRes = await fetch(`${BASE_URL}/api/env-groups`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', cookie: authCookie },
      body: JSON.stringify({ name: 'Shared Group', envText: 'SHARED_KEY=shared_val' })
    });
    assert.strictEqual(envGrpRes.status, 200);
    createdEnvGroupId = (await envGrpRes.json()).data.id;
    console.log('   ✅ Auth & Env Groups verified.\n');

    // 4. Dashboard Console & WebSocket Stream
    console.log('4️⃣ Testing Dashboard Console & Live /ws/dashboard Stream...');
    const dashAuthRes = await fetch(`${BASE_URL}/dashboard`, { headers: { cookie: authCookie, accept: 'text/html' }, redirect: 'manual' });
    assert.strictEqual(dashAuthRes.status, 200);
    const dashHtml = await dashAuthRes.text();
    assert(dashHtml.includes('Phonix') && dashHtml.includes('deploymentSuccessToast'));
    assert(dashHtml.includes('connectPhoneModal') && dashHtml.includes('view-nodes') && dashHtml.includes('view-project'));
    assert(dashHtml.includes('rd-nav-item') && dashHtml.includes('view-dashboard') && dashHtml.includes('glass-card'), 'Original Red Noir dashboard layout should be preserved');

    const wsBase = BASE_URL.replace(/^http/, 'ws');
    dashWsConn = await ws.connectWs(`${wsBase}/ws/dashboard?token=${encodeURIComponent(goodJson.token)}`);
    assert.strictEqual(dashWsConn.isOpen, true);
    console.log('   ✅ Dashboard UI & /ws/dashboard WebSocket verified.\n');

    // 5. Local Project Flow
    console.log('5️⃣ Testing Local Project Create / Start / Stop / Delete...');
    const unauthDeploy = await fetch(`${BASE_URL}/api/projects`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'unauthorized' })
    });
    assert.strictEqual(unauthDeploy.status, 401);

    const localCreate = await fetch(`${BASE_URL}/api/projects`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', cookie: authCookie },
      body: JSON.stringify({ name: `phonix-local-${Date.now() % 10000}`, nodeId: 'local', category: 'api', startCmd: 'node -v' })
    });
    assert.strictEqual(localCreate.status, 200);
    createdLocalProjId = (await localCreate.json()).data.id;
    assert.strictEqual((await (await fetch(`${BASE_URL}/api/projects/${createdLocalProjId}/start`, { method: 'POST', headers: { cookie: authCookie } })).json()).success, true);
    await fetch(`${BASE_URL}/api/projects/${createdLocalProjId}/stop`, { method: 'POST', headers: { cookie: authCookie } });
    await new Promise((r) => setTimeout(r, 200));
    await fetch(`${BASE_URL}/api/projects/${createdLocalProjId}`, { method: 'DELETE', headers: { cookie: authCookie } });
    createdLocalProjId = null;
    console.log('   ✅ Local project lifecycle verified.\n');

    // 6. Phone Agent Pairing & Bundle
    console.log('6️⃣ Testing Phone Pairing & Standalone Bundle...');
    const bundleRes = await fetch(`${BASE_URL}/agent/phonix-agent.js`);
    assert.strictEqual(bundleRes.status, 200);
    const bundleText = await bundleRes.text();
    assert(bundleText.includes('__phonixRequire.main = require.main'));
    const parsedEnv = envUtils.parseEnvText('export A="hello world"\nB=123');
    assert.strictEqual(parsedEnv.A, 'hello world');

    const pairRes = await fetch(`${BASE_URL}/api/nodes`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', cookie: authCookie },
      body: JSON.stringify({ name: 'Test Termux Phone' })
    });
    const node = (await pairRes.json()).data;
    createdNodeId = node.id;
    assert((await (await fetch(`${BASE_URL}/connect/${node.pairCode}`)).text()).includes(node.pairToken));

    const wsEvents = [];
    dashWsConn.on('message', (raw) => {
      try { wsEvents.push(JSON.parse(raw.toString())); } catch {}
    });

    agent = new PhonixPhoneAgent({
      hubUrl: BASE_URL,
      token: node.pairToken,
      projectsDir: path.join(tempPhoneDir, 'phonix-projects'),
      configFile: tempAgentConfig,
      uiPort: 0,
      noPrompt: true
    });
    await agent.start();

    for (let i = 0; i < 20; i++) {
      const nodesCheck = await (await fetch(`${BASE_URL}/api/nodes`, { headers: { cookie: authCookie } })).json();
      if (nodesCheck.data.find((n) => n.id === createdNodeId)?.online) break;
      await new Promise((r) => setTimeout(r, 100));
    }
    console.log('   ✅ Phone Agent paired & ONLINE.\n');

    // 7. Deploy Website Onto Phone + Files + Env + Metrics + PIN Gate + Rollback
    console.log('7️⃣ Testing Phone Deploy, File Browser/Editor, ZIP Upload, Rollback, PIN Gate & Metrics...');
    const appServerJs = `
const http = require('http');
const fs = require('fs');
const port = parseInt(process.env.PORT, 10);
http.createServer((req, res) => {
  if (req.url === '/env-check') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify({ secret: process.env.MY_FRIEND_SECRET, hasDotEnv: fs.existsSync('.env') }));
  }
  res.writeHead(200, { 'Content-Type': 'text/html' });
  res.end('<html><body><h1>V1 Original Phone Site</h1><a href="/env-check">Check Env</a></body></html>');
}).listen(port, '0.0.0.0', () => console.log('Phone app listening on ' + port));
`;

    const phoneDeployRes = await fetch(`${BASE_URL}/api/projects`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', cookie: authCookie },
      body: JSON.stringify({
        name: `friend-site-${Date.now() % 10000}`,
        nodeId: createdNodeId,
        category: 'web-service',
        startCmd: 'node server.js',
        envText: 'MY_FRIEND_SECRET=phonix_2026_secret\nNODE_ENV=production',
        files: [{ path: 'my-site/server.js', contentBase64: Buffer.from(appServerJs).toString('base64') }],
        autoStart: true
      })
    });
    assert.strictEqual(phoneDeployRes.status, 200);
    const phoneProj = (await phoneDeployRes.json()).data;
    createdPhoneProjId = phoneProj.id;
    const firstDepId = phoneProj.deployments[0].id;

    // Verify stored on phone only
    assert.strictEqual(fs.existsSync(path.join(tempPhoneDir, 'phonix-projects', createdPhoneProjId, '.env')), true);
    assert.strictEqual(fs.existsSync(path.join(__dirname, '..', 'projects', createdPhoneProjId)), false);

    // Live check & HTML link rewrite
    const liveRes = await fetch(`${BASE_URL}/site/${createdPhoneProjId}/`);
    assert.strictEqual(liveRes.status, 200);
    const liveHtml = await liveRes.text();
    assert(liveHtml.includes('V1 Original Phone Site'));
    assert(liveHtml.includes(`href="/site/${createdPhoneProjId}/env-check"`));

    // Subdomain routing
    const baseParsed = new URL(BASE_URL);
    const subResult = await new Promise((resolve, reject) => {
      const r = http.request({
        hostname: baseParsed.hostname,
        port: baseParsed.port,
        path: '/env-check',
        headers: { Host: `${createdPhoneProjId}.localhost:${baseParsed.port}` }
      }, (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => resolve({ status: res.statusCode, body: Buffer.concat(chunks).toString('utf8') }));
      });
      r.on('error', reject);
      r.end();
    });
    assert.strictEqual(subResult.status, 200);
    assert.strictEqual(JSON.parse(subResult.body).secret, 'phonix_2026_secret');

    // Env update with restart
    await fetch(`${BASE_URL}/api/projects/${createdPhoneProjId}/env`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', cookie: authCookie },
      body: JSON.stringify({ envText: 'MY_FRIEND_SECRET=updated_live_secret\nNODE_ENV=production', restart: true })
    });
    const envAfterRes = await fetch(`${BASE_URL}/site/${createdPhoneProjId}/env-check`);
    assert.strictEqual((await envAfterRes.json()).secret, 'updated_live_secret');

    // File Explorer + In-browser Edit on Phone
    const filesList = await (await fetch(`${BASE_URL}/api/projects/${createdPhoneProjId}/files`, { headers: { cookie: authCookie } })).json();
    assert(filesList.data.some((f) => f.name === 'server.js'));
    const readFileJson = await (await fetch(`${BASE_URL}/api/projects/${createdPhoneProjId}/file?path=server.js`, { headers: { cookie: authCookie } })).json();
    assert(readFileJson.data.content.includes('V1 Original Phone Site'));

    await fetch(`${BASE_URL}/api/projects/${createdPhoneProjId}/file`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', cookie: authCookie },
      body: JSON.stringify({
        path: 'server.js',
        content: readFileJson.data.content.replace('V1 Original Phone Site', 'V2 Edited In Browser'),
        restart: true
      })
    });
    assert((await (await fetch(`${BASE_URL}/site/${createdPhoneProjId}/`)).text()).includes('V2 Edited In Browser'));

    // ZIP Upload to Phone
    const zipWithServer = buildTestZipBuffer([
      { path: 'zip-root/server.js', content: `require('http').createServer((req,res)=>{res.writeHead(200,{'Content-Type':'text/html'});res.end('<h1>V3 ZIP Updated Site</h1>');}).listen(process.env.PORT,'0.0.0.0');` }
    ]);
    await fetch(`${BASE_URL}/api/projects/${createdPhoneProjId}/upload`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', cookie: authCookie },
      body: JSON.stringify({ zipBase64: zipWithServer.toString('base64'), restart: true })
    });
    assert((await (await fetch(`${BASE_URL}/site/${createdPhoneProjId}/`)).text()).includes('V3 ZIP Updated Site'));

    // Snapshot Rollback back to V1 Original!
    const rbRes = await fetch(`${BASE_URL}/api/projects/${createdPhoneProjId}/rollback`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', cookie: authCookie },
      body: JSON.stringify({ deploymentId: firstDepId })
    });
    assert.strictEqual(rbRes.status, 200);
    assert((await (await fetch(`${BASE_URL}/site/${createdPhoneProjId}/`)).text()).includes('V1 Original Phone Site'), 'Rollback should restore V1 files on phone');

    // Share Link PIN Gate Protection
    await fetch(`${BASE_URL}/api/projects/${createdPhoneProjId}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', cookie: authCookie },
      body: JSON.stringify({ sharePin: '4321' })
    });
    const gatedRes = await fetch(`${BASE_URL}/site/${createdPhoneProjId}/`);
    assert.strictEqual(gatedRes.status, 401, 'Share link should require PIN when sharePin is set');
    const unlockRes = await fetch(`${BASE_URL}/site/${createdPhoneProjId}/_phonix_unlock`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: 'pin=4321',
      redirect: 'manual'
    });
    assert.strictEqual(unlockRes.status, 302);
    const pinCookie = unlockRes.headers.get('set-cookie');
    assert.strictEqual((await fetch(`${BASE_URL}/site/${createdPhoneProjId}/`, { headers: { cookie: pinCookie } })).status, 200);

    // Clear PIN & Check Metrics
    await fetch(`${BASE_URL}/api/projects/${createdPhoneProjId}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', cookie: authCookie },
      body: JSON.stringify({ sharePin: '' })
    });
    const detailJson = await (await fetch(`${BASE_URL}/api/projects/${createdPhoneProjId}`, { headers: { cookie: authCookie } })).json();
    assert(detailJson.data.metrics.totalRequests >= 4, 'Proxy should record request metrics');
    assert(detailJson.data.metrics.status2xx >= 3);

    // Remote Termux Shell
    const execJson = await (await fetch(`${BASE_URL}/api/tools/terminal/exec`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', cookie: authCookie },
      body: JSON.stringify({ command: 'node -v', nodeId: createdNodeId })
    })).json();
    assert(execJson.data.stdout.trim().startsWith('v'));
    console.log('   ✅ Phone deploy, file explorer/editor, ZIP, real snapshot rollback, PIN gate, metrics & shell verified.\n');

    // 8. Phone Turn Off = Website Goes Down (503) & Reconnect Auto-Resume
    console.log('8️⃣ Testing Phone Turn Off (503 Offline) & Reconnect Auto-Resume...');
    await agent.shutdown('User turned off phone server');
    agent = null;
    await new Promise((r) => setTimeout(r, 200));

    const downRes = await fetch(`${BASE_URL}/site/${createdPhoneProjId}/`);
    assert.strictEqual(downRes.status, 503);
    assert((await downRes.text()).includes('Offline'));

    agent = new PhonixPhoneAgent({
      hubUrl: BASE_URL,
      token: node.pairToken,
      projectsDir: path.join(tempPhoneDir, 'phonix-projects'),
      configFile: tempAgentConfig,
      uiPort: 0,
      noPrompt: true
    });
    await agent.start();

    let backOnline = false;
    for (let i = 0; i < 25; i++) {
      if ((await fetch(`${BASE_URL}/site/${createdPhoneProjId}/`)).status === 200) {
        backOnline = true;
        break;
      }
      await new Promise((r) => setTimeout(r, 150));
    }
    assert.strictEqual(backOnline, true);
    assert(wsEvents.some((e) => e.type === 'node_status'), 'Dashboard WS should receive live node_status events');
    console.log('   ✅ Phone off -> 503, reconnect -> auto-resume 200, & WS broadcast verified.\n');

    // 9. Downloaded Standalone Bundle Subprocess Execution
    console.log('9️⃣ Testing Downloaded Standalone Phone Agent Subprocess...');
    await agent.shutdown('Switching to standalone bundle test');
    agent = null;

    const standaloneFile = path.join(tempPhoneDir, 'downloaded-phonix-agent.js');
    fs.writeFileSync(standaloneFile, bundleText, 'utf8');
    const subProc = spawn(process.execPath, [
      standaloneFile,
      '--hub', BASE_URL,
      '--token', node.pairToken,
      '--dir', path.join(tempPhoneDir, 'phonix-projects'),
      '--ui-port', '0',
      '--no-prompt'
    ], { cwd: tempPhoneDir, stdio: ['ignore', 'pipe', 'pipe'] });

    let bundleConnected = false;
    for (let i = 0; i < 30; i++) {
      const nJson = await (await fetch(`${BASE_URL}/api/nodes`, { headers: { cookie: authCookie } })).json();
      if (nJson.data.find((n) => n.id === createdNodeId)?.online) {
        bundleConnected = true;
        break;
      }
      await new Promise((r) => setTimeout(r, 150));
    }
    assert.strictEqual(bundleConnected, true);
    await fetch(`${BASE_URL}/api/nodes/${createdNodeId}/shutdown`, { method: 'POST', headers: { cookie: authCookie } });
    await new Promise((resolve) => {
      subProc.once('close', resolve);
      setTimeout(() => { try { subProc.kill(); } catch {} resolve(); }, 3000);
    });
    console.log('   ✅ Standalone downloaded agent subprocess verified.\n');

  } finally {
    console.log('🧹 Cleaning up test resources...');
    if (dashWsConn) try { dashWsConn.close(); } catch {}
    if (agent) await agent.shutdown('Test cleanup').catch(() => {});
    if (createdPhoneProjId) {
      try {
        const projDir = path.join(tempPhoneDir, 'phonix-projects', createdPhoneProjId);
        if (fs.existsSync(projDir)) fs.rmSync(projDir, { recursive: true, force: true });
        db.deleteProject(createdPhoneProjId);
      } catch {}
    }
    if (createdLocalProjId) try { db.deleteProject(createdLocalProjId); } catch {}
    if (createdEnvGroupId) try { db.deleteEnvGroup(createdEnvGroupId); } catch {}
    if (createdNodeId) try { db.deleteNode(createdNodeId); } catch {}
    if (testEmail) {
      try {
        const data = db.readDb();
        data.users = (data.users || []).filter((u) => u.email !== testEmail);
        db.writeDb(data);
      } catch {}
    }
    try { fs.rmSync(tempPhoneDir, { recursive: true, force: true }); } catch {}
    if (ownServer) await new Promise((resolve) => ownServer.close(() => resolve()));
  }

  console.log('========================================================');
  console.log('🎉 ALL FULL PAAS & PHONE SERVER TESTS PASSED (100%)!');
  console.log('========================================================');
}

testFullFlow().catch((err) => {
  console.error('\n❌ Test failed:', err);
  process.exit(1);
});
