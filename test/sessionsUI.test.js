const assert = require('node:assert/strict');
const { test } = require('node:test');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

for (const page of ['views\\admin\\sessions.ejs', 'public\\admin\\sessions.html']) {
  test(`${page}: recovers a missed QR event and keeps the selected session isolated`, async () => {
    const elements = new Map();
    function element(id) {
      if (!elements.has(id)) {
        const classes = new Set();
        elements.set(id, {
          id,
          value: '',
          innerHTML: '',
          textContent: '',
          classList: {
            add: name => classes.add(name),
            remove: name => classes.delete(name),
            contains: name => classes.has(name),
          },
          addEventListener() {},
          appendChild() {},
        });
      }
      return elements.get(id);
    }
    const handlers = {};
    let sessions = [{ sessionId: 'selected-session', status: 'initializing' }];
    const context = vm.createContext({
      document: {
        getElementById: element,
        querySelectorAll: () => [],
        createElement: () => ({ remove() {} }),
      },
      window: { location: {} },
      io: () => ({ on(event, handler) { handlers[event] = handler; } }),
      fetch: async (url, options) => ({
        ok: true,
        status: 200,
        async json() {
          if (url === '/api/admin/me') return { success: true };
          if (options?.method === 'POST') {
            return { success: true, data: { sessionId: 'selected-session' } };
          }
          return { success: true, data: sessions };
        },
      }),
      setTimeout() {},
      setInterval() {},
    });
    const html = fs.readFileSync(path.join(__dirname, '..', page), 'utf8');
    const script = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].at(-1)[1];
    vm.runInContext(script, context);
    element('ns-id').value = 'selected-session';
    await context.createSession();
    assert.equal(element('qr-modal').classList.contains('open'), true);
    assert.match(element('qr-wrap').innerHTML, /Waiting for QR/);

    sessions = [{ sessionId: 'selected-session', status: 'qr_pending', qrCode: 'data:image/png;base64,persisted' }];
    await context.loadSessions();
    assert.match(element('qr-wrap').innerHTML, /base64,persisted/);

    handlers.qr({ sessionId: 'other-session', qrCode: 'other-qr' });
    handlers.session_status({ sessionId: 'other-session', status: 'connected' });
    await context.loadSessions();
    assert.match(element('qr-wrap').innerHTML, /base64,persisted/);
    assert.equal(element('qr-modal').classList.contains('open'), true);

    sessions = [{ sessionId: 'selected-session', status: 'connected' }];
    await context.loadSessions();
    assert.equal(element('qr-modal').classList.contains('open'), false);
  });
}
