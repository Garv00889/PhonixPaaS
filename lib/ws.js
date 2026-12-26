const crypto = require('crypto');
const EventEmitter = require('events');
const net = require('net');
const tls = require('tls');

const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
const MAX_PAYLOAD_BYTES = 64 * 1024 * 1024; // 64 MB safety cap

function isWebSocketUpgrade(req) {
  const upgrade = req.headers && req.headers.upgrade;
  return typeof upgrade === 'string' && upgrade.toLowerCase() === 'websocket';
}

function buildFrame(opcode, payloadBuf, mask = false) {
  const data = Buffer.isBuffer(payloadBuf) ? payloadBuf : Buffer.from(payloadBuf || '');
  const len = data.length;

  let headerLen = 2;
  if (len >= 126 && len <= 65535) headerLen += 2;
  else if (len > 65535) headerLen += 8;
  if (mask) headerLen += 4;

  const frame = Buffer.allocUnsafe(headerLen + len);
  frame[0] = 0x80 | (opcode & 0x0f); // FIN=1

  let offset = 2;
  const maskBit = mask ? 0x80 : 0x00;

  if (len < 126) {
    frame[1] = maskBit | len;
  } else if (len <= 65535) {
    frame[1] = maskBit | 126;
    frame.writeUInt16BE(len, 2);
    offset = 4;
  } else {
    frame[1] = maskBit | 127;
    frame.writeBigUInt64BE(BigInt(len), 2);
    offset = 10;
  }

  if (mask) {
    const maskKey = crypto.randomBytes(4);
    maskKey.copy(frame, offset);
    offset += 4;
    for (let i = 0; i < len; i++) {
      frame[offset + i] = data[i] ^ maskKey[i & 3];
    }
  } else if (len > 0) {
    data.copy(frame, offset);
  }

  return frame;
}

class WsConnection extends EventEmitter {
  constructor(socket, { isClient = false, initialBuffer = null } = {}) {
    super();
    this.socket = socket;
    this.isClient = isClient;
    this.closed = false;
    this.buffer = initialBuffer && initialBuffer.length ? Buffer.from(initialBuffer) : Buffer.alloc(0);
    this.fragmentOpcode = null;
    this.fragmentChunks = [];
    this.fragmentTotalBytes = 0;

    try {
      this.socket.setNoDelay(true);
    } catch {}

    this.socket.on('data', (chunk) => this._onData(chunk));
    this.socket.on('error', (err) => {
      if (!this.closed) {
        this.emit('error', err);
      }
      this._cleanup(1006, err.message);
    });
    this.socket.on('close', () => {
      this._cleanup(1000, 'Socket closed');
    });

    if (this.buffer.length > 0) {
      setImmediate(() => this._processBuffer());
    }
  }

  get isOpen() {
    return !this.closed && !this.socket.destroyed && this.socket.writable;
  }

  sendText(text) {
    if (!this.isOpen) return false;
    const buf = Buffer.from(String(text), 'utf8');
    this.socket.write(buildFrame(0x1, buf, this.isClient));
    return true;
  }

  sendJson(obj) {
    return this.sendText(JSON.stringify(obj));
  }

  sendBinary(buf) {
    if (!this.isOpen) return false;
    this.socket.write(buildFrame(0x2, buf, this.isClient));
    return true;
  }

  ping(payload = '') {
    if (!this.isOpen) return false;
    const buf = Buffer.isBuffer(payload) ? payload : Buffer.from(String(payload));
    this.socket.write(buildFrame(0x9, buf.subarray(0, 125), this.isClient));
    return true;
  }

  pong(payload = '') {
    if (!this.isOpen) return false;
    const buf = Buffer.isBuffer(payload) ? payload : Buffer.from(String(payload));
    this.socket.write(buildFrame(0xA, buf.subarray(0, 125), this.isClient));
    return true;
  }

  close(code = 1000, reason = '') {
    if (this.closed) return;
    const reasonBuf = Buffer.from(String(reason || ''), 'utf8').subarray(0, 120);
    const payload = Buffer.allocUnsafe(2 + reasonBuf.length);
    payload.writeUInt16BE(code, 0);
    reasonBuf.copy(payload, 2);
    try {
      if (this.socket.writable && !this.socket.destroyed) {
        this.socket.write(buildFrame(0x8, payload, this.isClient));
      }
    } catch {}
    try {
      this.socket.end();
    } catch {}
    this._cleanup(code, reason);
  }

  _cleanup(code, reason) {
    if (this.closed) return;
    this.closed = true;
    this.buffer = Buffer.alloc(0);
    this.fragmentChunks = [];
    this.emit('close', code, reason);
  }

  _onData(chunk) {
    if (this.closed) return;
    this.buffer = this.buffer.length ? Buffer.concat([this.buffer, chunk]) : chunk;
    this._processBuffer();
  }

  _processBuffer() {
    while (!this.closed && this.buffer.length >= 2) {
      const b0 = this.buffer[0];
      const b1 = this.buffer[1];
      const fin = (b0 & 0x80) !== 0;
      const opcode = b0 & 0x0f;
      const masked = (b1 & 0x80) !== 0;
      let payloadLen = b1 & 0x7f;
      let offset = 2;

      if (payloadLen === 126) {
        if (this.buffer.length < 4) return;
        payloadLen = this.buffer.readUInt16BE(2);
        offset = 4;
      } else if (payloadLen === 127) {
        if (this.buffer.length < 10) return;
        const bigLen = this.buffer.readBigUInt64BE(2);
        if (bigLen > BigInt(MAX_PAYLOAD_BYTES)) {
          this.close(1009, 'Message too big');
          return;
        }
        payloadLen = Number(bigLen);
        offset = 10;
      }

      if (payloadLen > MAX_PAYLOAD_BYTES) {
        this.close(1009, 'Message too big');
        return;
      }

      const maskLen = masked ? 4 : 0;
      const totalFrameLen = offset + maskLen + payloadLen;
      if (this.buffer.length < totalFrameLen) return;

      let payload;
      if (masked) {
        const maskKey = this.buffer.subarray(offset, offset + 4);
        const raw = this.buffer.subarray(offset + 4, totalFrameLen);
        payload = Buffer.allocUnsafe(payloadLen);
        for (let i = 0; i < payloadLen; i++) {
          payload[i] = raw[i] ^ maskKey[i & 3];
        }
      } else {
        payload = Buffer.from(this.buffer.subarray(offset, totalFrameLen));
      }

      this.buffer = this.buffer.subarray(totalFrameLen);
      this._handleFrame(fin, opcode, payload);
    }
  }

  _handleFrame(fin, opcode, payload) {
    // Control frames can appear in the middle of fragmented messages
    if (opcode === 0x8) {
      let code = 1000;
      let reason = '';
      if (payload.length >= 2) {
        code = payload.readUInt16BE(0);
        reason = payload.subarray(2).toString('utf8');
      }
      this.close(code, reason);
      return;
    }
    if (opcode === 0x9) {
      this.pong(payload);
      this.emit('ping', payload);
      return;
    }
    if (opcode === 0xA) {
      this.emit('pong', payload);
      return;
    }

    // Data frames (0x0 continuation, 0x1 text, 0x2 binary)
    if (opcode !== 0x0) {
      if (this.fragmentOpcode !== null) {
        this.close(1002, 'Unexpected new frame before continuation finished');
        return;
      }
      if (fin) {
        this._dispatchMessage(opcode, payload);
      } else {
        this.fragmentOpcode = opcode;
        this.fragmentChunks = [payload];
        this.fragmentTotalBytes = payload.length;
      }
      return;
    }

    // Continuation frame (0x0)
    if (this.fragmentOpcode === null) {
      this.close(1002, 'Unexpected continuation frame');
      return;
    }
    this.fragmentTotalBytes += payload.length;
    if (this.fragmentTotalBytes > MAX_PAYLOAD_BYTES) {
      this.close(1009, 'Fragmented message too big');
      return;
    }
    this.fragmentChunks.push(payload);
    if (fin) {
      const fullPayload = Buffer.concat(this.fragmentChunks, this.fragmentTotalBytes);
      const msgOpcode = this.fragmentOpcode;
      this.fragmentOpcode = null;
      this.fragmentChunks = [];
      this.fragmentTotalBytes = 0;
      this._dispatchMessage(msgOpcode, fullPayload);
    }
  }

  _dispatchMessage(opcode, payload) {
    if (opcode === 0x1) {
      this.emit('message', payload.toString('utf8'), false);
    } else if (opcode === 0x2) {
      this.emit('message', payload, true);
    }
  }
}

function acceptUpgrade(req, socket, head = null) {
  const key = req.headers['sec-websocket-key'];
  if (!key) {
    socket.write('HTTP/1.1 400 Bad Request\r\n\r\n');
    socket.destroy();
    return null;
  }

  const accept = crypto.createHash('sha1').update(key + WS_GUID).digest('base64');
  const headers = [
    'HTTP/1.1 101 Switching Protocols',
    'Upgrade: websocket',
    'Connection: Upgrade',
    `Sec-WebSocket-Accept: ${accept}`,
    '',
    ''
  ].join('\r\n');

  socket.write(headers);
  return new WsConnection(socket, { isClient: false, initialBuffer: head });
}

function connectWs(urlStr, extraHeaders = {}, timeoutMs = 15000) {
  return new Promise((resolve, reject) => {
    let parsed;
    try {
      parsed = new URL(urlStr);
    } catch (err) {
      return reject(new Error(`Invalid WebSocket URL: ${urlStr}`));
    }

    const isTls = parsed.protocol === 'wss:' || parsed.protocol === 'https:';
    const port = parsed.port ? parseInt(parsed.port, 10) : (isTls ? 443 : 80);
    const host = parsed.hostname;
    const reqPath = `${parsed.pathname || '/'}${parsed.search || ''}`;
    const wsKey = crypto.randomBytes(16).toString('base64');

    const socket = isTls
      ? tls.connect({ host, port, servername: host })
      : net.connect({ host, port });

    let settled = false;
    let rawBuf = Buffer.alloc(0);

    const timer = setTimeout(() => {
      if (!settled) {
        settled = true;
        socket.destroy();
        reject(new Error('WebSocket connection timed out'));
      }
    }, timeoutMs);

    const fail = (err) => {
      clearTimeout(timer);
      if (!settled) {
        settled = true;
        try { socket.destroy(); } catch {}
        reject(err);
      }
    };

    socket.once('error', fail);

    const connectEvent = isTls ? 'secureConnect' : 'connect';
    socket.once(connectEvent, () => {
      const hostHeader = parsed.port ? `${host}:${port}` : host;
      const headerLines = [
        `GET ${reqPath} HTTP/1.1`,
        `Host: ${hostHeader}`,
        'Upgrade: websocket',
        'Connection: Upgrade',
        `Sec-WebSocket-Key: ${wsKey}`,
        'Sec-WebSocket-Version: 13'
      ];
      for (const [k, v] of Object.entries(extraHeaders || {})) {
        headerLines.push(`${k}: ${v}`);
      }
      headerLines.push('', '');
      socket.write(headerLines.join('\r\n'));
    });

    const onHandshakeData = (chunk) => {
      rawBuf = Buffer.concat([rawBuf, chunk]);
      const headerEnd = rawBuf.indexOf('\r\n\r\n');
      if (headerEnd === -1) {
        if (rawBuf.length > 16384) {
          fail(new Error('WebSocket handshake response too large'));
        }
        return;
      }

      socket.removeListener('data', onHandshakeData);
      const headerStr = rawBuf.subarray(0, headerEnd).toString('utf8');
      const remainder = rawBuf.subarray(headerEnd + 4);
      const lines = headerStr.split('\r\n');
      const statusLine = lines[0] || '';

      if (!statusLine.includes('101')) {
        fail(new Error(`WebSocket handshake failed: ${statusLine}`));
        return;
      }

      const expectedAccept = crypto.createHash('sha1').update(wsKey + WS_GUID).digest('base64');
      const acceptLine = lines.find((l) => l.toLowerCase().startsWith('sec-websocket-accept:'));
      const actualAccept = acceptLine ? acceptLine.split(':').slice(1).join(':').trim() : '';
      if (actualAccept !== expectedAccept) {
        fail(new Error('Invalid Sec-WebSocket-Accept from server'));
        return;
      }

      clearTimeout(timer);
      settled = true;
      socket.removeListener('error', fail);
      const conn = new WsConnection(socket, { isClient: true, initialBuffer: remainder });
      resolve(conn);
    };

    socket.on('data', onHandshakeData);
  });
}

module.exports = {
  isWebSocketUpgrade,
  acceptUpgrade,
  connectWs,
  WsConnection
};
