/**
 * src/server/ws-lite.js
 * Zero-dependency RFC 6455 WebSocket server helper built on Node.js `node:http`
 * upgrade sockets and `node:crypto`. Designed for low-latency binary viewport
 * streaming + bidirectional input relay without external dependencies.
 */

import { createHash } from 'node:crypto';
import { EventEmitter } from 'node:events';

const WS_MAGIC_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
const DEFAULT_MAX_PAYLOAD_BYTES = 256 * 1024;
const DEFAULT_PING_INTERVAL_MS = 15000;

const OPCODE_CONTINUATION = 0x0;
const OPCODE_TEXT = 0x1;
const OPCODE_BINARY = 0x2;
const OPCODE_CLOSE = 0x8;
const OPCODE_PING = 0x9;
const OPCODE_PONG = 0xa;

const HTTP_STATUS_TEXT = Object.freeze({
  400: 'Bad Request',
  403: 'Forbidden',
  404: 'Not Found',
  409: 'Conflict',
  501: 'Not Implemented'
});

/**
 * Computes RFC 6455 Sec-WebSocket-Accept digest for a client key.
 * @param {string} key
 * @returns {string}
 */
export function computeWebSocketAcceptKey(key) {
  return createHash('sha1')
    .update(String(key || '').trim() + WS_MAGIC_GUID)
    .digest('base64');
}

/**
 * Encodes a single unmasked server-to-client WebSocket frame.
 * @param {number} opcode
 * @param {Buffer} payload
 * @returns {Buffer}
 */
export function encodeWsFrame(opcode, payload) {
  const data = Buffer.isBuffer(payload) ? payload : Buffer.from(payload || '');
  const len = data.length;
  let headerLen = 2;
  if (len >= 126 && len <= 65535) {
    headerLen = 4;
  } else if (len > 65535) {
    headerLen = 10;
  }
  const frame = Buffer.allocUnsafe(headerLen + len);
  frame[0] = 0x80 | (opcode & 0x0f);
  if (len < 126) {
    frame[1] = len;
  } else if (len <= 65535) {
    frame[1] = 126;
    frame.writeUInt16BE(len, 2);
  } else {
    frame[1] = 127;
    frame.writeBigUInt64BE(BigInt(len), 2);
  }
  if (len > 0) {
    data.copy(frame, headerLen);
  }
  return frame;
}

/**
 * Rejects an HTTP Upgrade request cleanly with an HTTP status response.
 * @param {import('node:stream').Duplex} socket
 * @param {number} statusCode
 * @param {string} [message]
 * @param {any} [logger]
 */
export function rejectWebSocketUpgrade(socket, statusCode, message = '', logger = null) {
  if (!socket || socket.destroyed) return;
  const code = Number(statusCode) || 400;
  const reason = HTTP_STATUS_TEXT[code] || 'Error';
  const body = JSON.stringify({ ok: false, error: message || reason });
  const bodyBuf = Buffer.from(body, 'utf8');
  const raw =
    `HTTP/1.1 ${code} ${reason}\r\n` +
    `Content-Type: application/json; charset=utf-8\r\n` +
    `Content-Length: ${bodyBuf.length}\r\n` +
    `Connection: close\r\n\r\n`;
  try {
    socket.write(raw);
    socket.end(bodyBuf);
  } catch (err) {
    logger?.debug?.('ws-lite', 'upgrade_reject_write_failed', { error: err?.message || String(err) });
    try {
      socket.destroy();
    } catch (destroyErr) {
      logger?.debug?.('ws-lite', 'upgrade_reject_destroy_failed', { error: destroyErr?.message || String(destroyErr) });
    }
  }
}

/**
 * Accepts an HTTP Upgrade request as an RFC 6455 WebSocket connection.
 *
 * @param {import('node:http').IncomingMessage} req
 * @param {import('node:net').Socket} socket
 * @param {Buffer} [head]
 * @param {{ logger?: any, maxPayloadBytes?: number, pingIntervalMs?: number }} [opts]
 */
export function acceptWebSocketUpgrade(req, socket, head = Buffer.alloc(0), opts = {}) {
  const logger = opts?.logger || null;
  const maxPayloadBytes = Number(opts?.maxPayloadBytes) > 0
    ? Math.round(Number(opts.maxPayloadBytes))
    : DEFAULT_MAX_PAYLOAD_BYTES;
  const pingIntervalMs = opts?.pingIntervalMs === 0
    ? 0
    : (Number(opts?.pingIntervalMs) > 0 ? Math.round(Number(opts.pingIntervalMs)) : DEFAULT_PING_INTERVAL_MS);

  const upgradeHdr = String(req?.headers?.upgrade || '').toLowerCase();
  const wsKey = String(req?.headers?.['sec-websocket-key'] || '').trim();
  if (upgradeHdr !== 'websocket' || !wsKey) {
    rejectWebSocketUpgrade(socket, 400, 'Invalid WebSocket upgrade headers', logger);
    return null;
  }

  const acceptKey = computeWebSocketAcceptKey(wsKey);
  if (typeof socket.setNoDelay === 'function') {
    socket.setNoDelay(true);
  }
  if (typeof socket.setKeepAlive === 'function') {
    socket.setKeepAlive(true, 15000);
  }

  const handshake =
    'HTTP/1.1 101 Switching Protocols\r\n' +
    'Upgrade: websocket\r\n' +
    'Connection: Upgrade\r\n' +
    `Sec-WebSocket-Accept: ${acceptKey}\r\n\r\n`;

  try {
    socket.write(handshake);
  } catch (err) {
    logger?.debug?.('ws-lite', 'handshake_write_failed', { error: err?.message || String(err) });
    socket.destroy();
    return null;
  }

  const emitter = new EventEmitter();
  let open = true;
  let closedEmitted = false;
  /** @type {Buffer} */
  let recvBuf = Buffer.alloc(0);
  /** @type {number | null} */
  let fragOpcode = null;
  /** @type {Buffer[]} */
  let fragChunks = [];
  let fragBytes = 0;
  /** @type {ReturnType<typeof setInterval> | null} */
  let pingTimer = null;

  function emitClosed(code = 1000, reason = '') {
    if (closedEmitted) return;
    closedEmitted = true;
    open = false;
    if (pingTimer) {
      clearInterval(pingTimer);
      pingTimer = null;
    }
    recvBuf = Buffer.alloc(0);
    fragChunks = [];
    fragBytes = 0;
    emitter.emit('close', code, reason);
  }

  function writeRaw(buf) {
    if (!open || !socket || socket.destroyed || socket.writableEnded) return false;
    try {
      socket.write(buf);
      return true;
    } catch (err) {
      logger?.debug?.('ws-lite', 'socket_write_failed', { error: err?.message || String(err) });
      emitClosed(1006, 'write_error');
      return false;
    }
  }

  /**
   * @param {string} text
   */
  function sendText(text) {
    const payload = Buffer.from(String(text ?? ''), 'utf8');
    return writeRaw(encodeWsFrame(OPCODE_TEXT, payload));
  }

  /**
   * @param {Buffer | Uint8Array} data
   */
  function sendBinary(data) {
    const payload = Buffer.isBuffer(data)
      ? data
      : Buffer.from(data.buffer, data.byteOffset, data.byteLength);
    return writeRaw(encodeWsFrame(OPCODE_BINARY, payload));
  }

  /**
   * @param {Buffer} [payload]
   */
  function sendPing(payload = Buffer.alloc(0)) {
    return writeRaw(encodeWsFrame(OPCODE_PING, payload));
  }

  /**
   * @param {Buffer} [payload]
   */
  function sendPong(payload = Buffer.alloc(0)) {
    return writeRaw(encodeWsFrame(OPCODE_PONG, payload));
  }

  /**
   * @param {number} [code]
   * @param {string} [reason]
   */
  function close(code = 1000, reason = '') {
    if (!open) return;
    const reasonBuf = Buffer.from(String(reason || ''), 'utf8').subarray(0, 120);
    const payload = Buffer.allocUnsafe(2 + reasonBuf.length);
    payload.writeUInt16BE(code, 0);
    if (reasonBuf.length > 0) {
      reasonBuf.copy(payload, 2);
    }
    writeRaw(encodeWsFrame(OPCODE_CLOSE, payload));
    open = false;
    try {
      socket.end(() => {
        if (!socket.destroyed) socket.destroy();
      });
    } catch (err) {
      logger?.debug?.('ws-lite', 'socket_end_failed', { error: err?.message || String(err) });
    }
    emitClosed(code, reason);
  }

  function processBuffer() {
    while (open && recvBuf.length >= 2) {
      const b0 = recvBuf[0];
      const b1 = recvBuf[1];
      const fin = (b0 & 0x80) !== 0;
      const opcode = b0 & 0x0f;
      const masked = (b1 & 0x80) !== 0;
      let payloadLen = b1 & 0x7f;
      let offset = 2;

      if (payloadLen === 126) {
        if (recvBuf.length < 4) return;
        payloadLen = recvBuf.readUInt16BE(2);
        offset = 4;
      } else if (payloadLen === 127) {
        if (recvBuf.length < 10) return;
        const bigLen = recvBuf.readBigUInt64BE(2);
        if (bigLen > BigInt(maxPayloadBytes)) {
          close(1009, 'payload_too_large');
          return;
        }
        payloadLen = Number(bigLen);
        offset = 10;
      }

      if (payloadLen > maxPayloadBytes) {
        close(1009, 'payload_too_large');
        return;
      }

      const maskLen = masked ? 4 : 0;
      const frameEnd = offset + maskLen + payloadLen;
      if (recvBuf.length < frameEnd) return;

      let payload = Buffer.allocUnsafe(payloadLen);
      if (masked) {
        const m0 = recvBuf[offset];
        const m1 = recvBuf[offset + 1];
        const m2 = recvBuf[offset + 2];
        const m3 = recvBuf[offset + 3];
        const dataStart = offset + 4;
        for (let i = 0; i < payloadLen; i++) {
          const maskByte = (i & 3) === 0 ? m0 : ((i & 3) === 1 ? m1 : ((i & 3) === 2 ? m2 : m3));
          payload[i] = recvBuf[dataStart + i] ^ maskByte;
        }
      } else {
        recvBuf.copy(payload, 0, offset, frameEnd);
      }

      recvBuf = frameEnd === recvBuf.length ? Buffer.alloc(0) : recvBuf.subarray(frameEnd);

      if (opcode === OPCODE_CLOSE) {
        const closeCode = payload.length >= 2 ? payload.readUInt16BE(0) : 1000;
        const closeReason = payload.length > 2 ? payload.subarray(2).toString('utf8') : '';
        close(closeCode, closeReason);
        return;
      }
      if (opcode === OPCODE_PING) {
        sendPong(payload);
        continue;
      }
      if (opcode === OPCODE_PONG) {
        emitter.emit('pong', payload);
        continue;
      }

      if (opcode === OPCODE_TEXT || opcode === OPCODE_BINARY) {
        if (fin && fragOpcode === null) {
          if (opcode === OPCODE_TEXT) {
            emitter.emit('message', payload.toString('utf8'), false);
          } else {
            emitter.emit('message', payload, true);
          }
        } else {
          fragOpcode = opcode;
          fragChunks = [payload];
          fragBytes = payload.length;
        }
      } else if (opcode === OPCODE_CONTINUATION && fragOpcode !== null) {
        fragBytes += payload.length;
        if (fragBytes > maxPayloadBytes) {
          close(1009, 'payload_too_large');
          return;
        }
        fragChunks.push(payload);
        if (fin) {
          const full = Buffer.concat(fragChunks, fragBytes);
          const resolvedOp = fragOpcode;
          fragOpcode = null;
          fragChunks = [];
          fragBytes = 0;
          if (resolvedOp === OPCODE_TEXT) {
            emitter.emit('message', full.toString('utf8'), false);
          } else {
            emitter.emit('message', full, true);
          }
        }
      }
    }
  }

  socket.on('data', (chunk) => {
    if (!open || !chunk || chunk.length === 0) return;
    recvBuf = recvBuf.length === 0 ? Buffer.from(chunk) : Buffer.concat([recvBuf, chunk]);
    processBuffer();
  });

  socket.on('end', () => emitClosed(1000, 'eof'));
  socket.on('close', () => emitClosed(1006, 'socket_closed'));
  socket.on('error', (err) => {
    logger?.debug?.('ws-lite', 'socket_error', { error: err?.message || String(err) });
    emitter.emit('error', err);
    emitClosed(1006, 'socket_error');
  });

  if (pingIntervalMs > 0) {
    pingTimer = setInterval(() => {
      if (!open) return;
      sendPing();
    }, pingIntervalMs);
    if (typeof pingTimer.unref === 'function') {
      pingTimer.unref();
    }
  }

  if (head && head.length > 0) {
    recvBuf = Buffer.from(head);
    processBuffer();
  }

  return {
    sendText,
    sendBinary,
    sendPing,
    close,
    isOpen: () => open && !socket.destroyed && !socket.writableEnded,
    getBufferedAmount: () => Number(socket?.writableLength) || 0,
    on: (evt, fn) => {
      emitter.on(evt, fn);
    },
    off: (evt, fn) => {
      emitter.off(evt, fn);
    }
  };
}

export default {
  computeWebSocketAcceptKey,
  encodeWsFrame,
  rejectWebSocketUpgrade,
  acceptWebSocketUpgrade
};
