const assert = require('node:assert/strict');
const { test, mock, beforeEach, afterEach } = require('node:test');
const { EventEmitter, once } = require('node:events');
const path = require('node:path');

const records = new Map();
const sockets = [];
const removals = [];
const events = [];
let loadAuth;
let saveCreds;
let deleteError;

const Session = {
  async findOne({ sessionId }) {
    const record = records.get(sessionId);
    return record ? { ...record, toObject: () => ({ ...record }) } : null;
  },
  async findOneAndUpdate({ sessionId }, update, options = {}) {
    const current = records.get(sessionId);
    if (!current && !options.upsert) return null;
    const record = { ...current, ...update };
    records.set(sessionId, record);
    return { ...record };
  },
  async deleteOne({ sessionId }) {
    if (deleteError) throw deleteError;
    return { deletedCount: records.delete(sessionId) ? 1 : 0 };
  },
  async find() {
    return [...records.values()];
  },
};

mock.module('../src/models/Session.js', { defaultExport: Session });
mock.module('../src/models/Message.js', { defaultExport: { async create() {} } });
mock.module('../src/middleware/apiKey.js', {
  defaultExport: { requireApiKeyOrAdmin(req, res, next) { next(); } },
});
mock.module('../src/config/index.js', {
  defaultExport: { whatsapp: { maxReconnectRetries: 2, reconnectIntervalMs: 5000 } },
});
mock.module('../src/utils/logger.js', {
  defaultExport: { info() {}, warn() {}, error() {} },
});
mock.module('fs', {
  defaultExport: {
    rmSync(dir) { removals.push(dir); },
  },
});
mock.module('@whiskeysockets/baileys', {
  defaultExport(options) {
    const sock = {
      ev: new EventEmitter(),
      user: { id: '1234567890:1@s.whatsapp.net', name: 'Test' },
      ws: { url: 'wss://web.whatsapp.com/ws/chat' },
      options,
      async sendMessage(jid, message) {
        return { key: { id: 'test-message', remoteJid: jid, fromMe: true }, message };
      },
      async end() {
        sock.ev.emit('connection.update', { connection: 'close' });
      },
      async logout() {
        sock.ev.emit('connection.update', {
          connection: 'close',
          lastDisconnect: { error: { output: { statusCode: 401 } } },
        });
      },
    };
    sockets.push(sock);
    return sock;
  },
  namedExports: {
    async useMultiFileAuthState(dir) {
      await loadAuth(dir);
      return { state: { creds: { registered: false }, keys: {} }, saveCreds };
    },
    async fetchLatestBaileysVersion() {
      throw new Error('Do not fetch an unrelated protocol version');
    },
    DisconnectReason: { loggedOut: 401, restartRequired: 515 },
    Browsers: { macOS: (browser) => ['Mac OS', browser, 'test'] },
  },
});

const wa = require('../src/services/whatsappService');
const io = new EventEmitter();
const originalEmit = io.emit;
io.emit = function (event, data) {
  events.push({ event, data });
  return originalEmit.call(this, event, data);
};
wa.setIO(io);

async function flush() {
  for (let i = 0; i < 4; i++) await new Promise(setImmediate);
}

function close(sock, statusCode) {
  sock.ev.emit('connection.update', {
    connection: 'close',
    lastDisconnect: { error: { output: { statusCode } } },
  });
}

beforeEach(() => {
  records.clear();
  sockets.length = removals.length = events.length = 0;
  deleteError = null;
  loadAuth = async () => {};
  saveCreds = async () => {};
});

afterEach(async () => {
  deleteError = null;
  for (const sessionId of records.keys()) await wa.deleteSession(sessionId);
});

test('persists and delivers a scannable QR using the bundled protocol', async () => {
  await wa.createSession('qr-session');
  assert.equal(wa.getSessionInfo('qr-session').connected, false);
  const delivered = once(io, 'qr');
  sockets[0].ev.emit('connection.update', { qr: 'test-pairing-code' });
  const [data] = await delivered;
  assert.match(data.qrCode, /^data:image\/png;base64,/);
  assert.equal(records.get('qr-session').qrCode, data.qrCode);
  assert.equal(records.get('qr-session').status, 'qr_pending');

  const connected = once(io, 'session_status');
  sockets[0].ev.emit('connection.update', { connection: 'open' });
  await connected;
  assert.equal(records.get('qr-session').status, 'connected');
  assert.equal(records.get('qr-session').phoneNumber, '1234567890');
  assert.equal(records.get('qr-session').qrCode, '');
  assert.equal(wa.getSessionInfo('qr-session').connected, true);
});

test('pairing restart waits for credentials and does not consume reconnect retries', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let finishSave;
  saveCreds = () => new Promise(resolve => { finishSave = resolve; });
  await wa.createSession('pairing-session');
  sockets[0].ev.emit('creds.update', {});
  close(sockets[0], 515);
  await flush();
  t.mock.timers.tick(0);
  await flush();
  assert.equal(sockets.length, 1);
  assert.equal(records.get('pairing-session').retryCount, 0);
  finishSave();
  await flush();
  assert.equal(sockets.length, 2);
});

test('plain logged-out errors clear invalid auth and allow a fresh session', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  await wa.createSession('logged-out-session');
  close(sockets[0], 401);
  await flush();
  assert.equal(records.get('logged-out-session').status, 'logged_out');
  assert.equal(removals.length, 1);
  assert.deepEqual(wa.getAllSessionIds(), []);
  t.mock.timers.tick(5000);
  await flush();
  assert.equal(sockets.length, 1);
  await wa.createSession('logged-out-session');
  assert.equal(sockets.length, 2);
});

test('deletion removes MongoDB metadata and auth, cancels retries, and ignores stale QR events', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  await wa.createSession('deleted-session');
  close(sockets[0], 408);
  await flush();
  await wa.deleteSession('deleted-session');
  const count = events.length;
  sockets[0].ev.emit('connection.update', { qr: 'stale-qr' });
  close(sockets[0], 408);
  t.mock.timers.tick(10000);
  await flush();
  assert.equal(sockets.length, 1);
  assert.equal(records.has('deleted-session'), false);
  assert.equal(events.length, count);
  assert.equal(events.at(-1).event, 'session_deleted');
  assert.equal(removals[0], path.join(__dirname, '..', '.sessions', 'deleted-session'));
});

test('deletion during startup waits for auth initialization and prevents creating a socket', async () => {
  let finishLoad;
  loadAuth = () => new Promise(resolve => { finishLoad = resolve; });
  const creating = wa.createSession('starting-session');
  await flush();
  const deleting = wa.deleteSession('starting-session');
  await flush();
  assert.equal(removals.length, 0);
  await assert.rejects(wa.createSession('starting-session'), /already exists/);
  finishLoad();
  await Promise.all([creating, deleting]);
  assert.equal(sockets.length, 0);
  assert.equal(records.has('starting-session'), false);
  assert.equal(removals.length, 1);
});

test('deletion drains credential writes before removing auth files', async () => {
  let finishSave;
  saveCreds = () => new Promise(resolve => { finishSave = resolve; });
  await wa.createSession('writing-session');
  sockets[0].ev.emit('creds.update', {});
  await flush();
  const deleting = wa.deleteSession('writing-session');
  await flush();
  assert.equal(removals.length, 0);
  finishSave();
  await deleting;
  assert.equal(removals.length, 1);
  assert.equal(records.has('writing-session'), false);
});

test('logout retains metadata, removes auth, and cancels a pending reconnect', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  await wa.createSession('logout-session');
  close(sockets[0], 408);
  await flush();
  await wa.logoutSession('logout-session');
  t.mock.timers.tick(10000);
  await flush();
  assert.equal(sockets.length, 1);
  assert.equal(records.get('logout-session').status, 'logged_out');
  assert.equal(removals.length, 1);
  assert.deepEqual(wa.getAllSessionIds(), []);
});

test('failed MongoDB deletion is reported and can be retried', async () => {
  await wa.createSession('failed-delete-session');
  deleteError = new Error('MongoDB unavailable');
  await assert.rejects(wa.deleteSession('failed-delete-session'), /MongoDB unavailable/);
  assert.equal(records.has('failed-delete-session'), true);
  assert.equal(events.some(({ event }) => event === 'session_deleted'), false);
  deleteError = null;
  await wa.deleteSession('failed-delete-session');
  assert.equal(records.has('failed-delete-session'), false);
});

test('deletion of an inactive session blocks recreation until MongoDB deletion completes', async (t) => {
  records.set('inactive-session', { sessionId: 'inactive-session', status: 'logged_out' });
  let finishDelete;
  t.mock.method(Session, 'deleteOne', () => new Promise(resolve => {
    finishDelete = () => {
      records.delete('inactive-session');
      resolve({ deletedCount: 1 });
    };
  }));
  const deleting = wa.deleteSession('inactive-session');
  await flush();
  await assert.rejects(wa.createSession('inactive-session'), /already exists/);
  finishDelete();
  await deleting;
  assert.equal(records.has('inactive-session'), false);
});

test('reconnect startup errors leave a disconnected record and notify the UI', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  await wa.createSession('reconnect-error-session');
  loadAuth = async () => { throw new Error('Auth initialization failed'); };
  close(sockets[0], 408);
  await flush();
  t.mock.timers.tick(5000);
  await flush();
  assert.equal(records.get('reconnect-error-session').status, 'disconnected');
  assert.deepEqual(wa.getAllSessionIds(), []);
  assert.equal(events.at(-1).event, 'session_error');
});

test('rejects path-like IDs before accessing MongoDB or removing directories', async () => {
  await assert.rejects(wa.createSession('../outside'), { statusCode: 400 });
  await assert.rejects(wa.deleteSession('..'), { statusCode: 400 });
  assert.equal(records.size, 0);
  assert.equal(removals.length, 0);
});

async function serveRoutes(t) {
  const express = require('express');
  const router = require('../src/routes/whatsapp');
  const app = express();
  app.use(express.json());
  app.use('/api/whatsapp', router);
  const server = app.listen(0, '127.0.0.1');
  t.after(() => new Promise((resolve, reject) => {
    server.close(err => err ? reject(err) : resolve());
  }));
  await once(server, 'listening');
  return `http://127.0.0.1:${server.address().port}/api/whatsapp`;
}

test('DELETE API removes the session and reports MongoDB failures instead of success', async (t) => {
  const baseUrl = await serveRoutes(t);
  await wa.createSession('api-session');
  deleteError = new Error('MongoDB unavailable');
  const failed = await fetch(`${baseUrl}/sessions/api-session`, { method: 'DELETE' });
  assert.equal(failed.status, 500);
  assert.equal((await failed.json()).success, false);
  deleteError = null;
  const deleted = await fetch(`${baseUrl}/sessions/api-session`, { method: 'DELETE' });
  assert.equal(deleted.status, 200);
  assert.equal((await deleted.json()).success, true);
  const missing = await fetch(`${baseUrl}/sessions/api-session`);
  assert.equal(missing.status, 404);
});

test('upgraded Multer preserves the existing multipart image upload endpoint', async (t) => {
  const baseUrl = await serveRoutes(t);
  await wa.createSession('upload-session');
  sockets[0].ev.emit('connection.update', { connection: 'open' });
  await flush();
  const form = new FormData();
  form.set('jid', '1234567890');
  form.set('caption', 'test image');
  form.set('file', new Blob(['test-image'], { type: 'image/png' }), 'test.png');
  const response = await fetch(`${baseUrl}/sessions/upload-session/messages/image`, {
    method: 'POST',
    body: form,
  });
  assert.equal(response.status, 200);
  const data = await response.json();
  assert.equal(data.success, true);
  assert.equal(data.data.message.image.type, 'Buffer');
  assert.equal(data.data.message.caption, 'test image');
});
