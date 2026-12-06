import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const chatJsPath = path.join(__dirname, '..', 'chat.js');
const chatJsSource = fs.readFileSync(chatJsPath, 'utf8');

class MiniNode {
  constructor(tag) {
    this.tagName = tag.toUpperCase();
    this.children = [];
    this.attributes = {};
    this.listeners = {};
    this.className = '';
    this.hidden = false;
    this.disabled = false;
    this.value = '';
    this.scrollTop = 0;
    this.scrollHeight = 100;
    this.parentNode = null;
    this._text = '';
  }

  get textContent() {
    if (this.children.length === 0) return this._text;
    return this.children.map((c) => (typeof c === 'string' ? c : c.textContent)).join('');
  }

  set textContent(val) {
    this.children = [];
    this._text = String(val ?? '');
  }

  append(...items) {
    for (const item of items) {
      if (item && typeof item === 'object') item.parentNode = this;
      this.children.push(item);
    }
  }

  appendChild(item) {
    this.append(item);
    return item;
  }

  replaceChildren(...items) {
    this.children = [];
    this._text = '';
    this.append(...items);
  }

  remove() {
    if (!this.parentNode) return;
    const idx = this.parentNode.children.indexOf(this);
    if (idx >= 0) this.parentNode.children.splice(idx, 1);
    this.parentNode = null;
  }

  setAttribute(k, v) {
    this.attributes[k] = String(v);
  }

  addEventListener(type, fn) {
    (this.listeners[type] ||= []).push(fn);
  }

  dispatchEvent(ev) {
    const fns = this.listeners[ev.type] || [];
    for (const fn of fns) fn(ev);
  }

  focus() {}
}

function createHarness({ fetchImpl, locationObj, contextFn }) {
  const elements = {};
  const ids = [
    'chatMsgs', 'chatForm', 'chatInput', 'chatSend', 'chatNew',
    'chatContext', 'chatStatus', 'chatActivity', 'chatActivityText',
    'chatElapsed', 'chatCancel'
  ];
  for (const id of ids) {
    elements[id] = new MiniNode(id === 'chatForm' ? 'form' : id === 'chatInput' ? 'textarea' : 'div');
  }

  const docListeners = {};
  const doc = {
    createElement: (tag) => new MiniNode(tag),
    createTextNode: (val) => String(val ?? ''),
    getElementById: (id) => elements[id] || null,
    addEventListener: (type, fn) => { (docListeners[type] ||= []).push(fn); }
  };

  const sandbox = {
    document: doc,
    location: locationObj || { hostname: 'earlyprototype.github.io', search: '' },
    fetch: fetchImpl,
    AbortController,
    URL,
    URLSearchParams,
    Intl,
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    Date
  };
  sandbox.window = sandbox;
  sandbox.globalThis = sandbox;

  vm.runInNewContext(chatJsSource, sandbox, { filename: 'chat.js' });
  const mounted = sandbox.FXCChat.mountChat(contextFn);
  return { FXCChat: sandbox.FXCChat, elements, mounted, doc };
}

test('trimChatHistory always starts on a user turn even after odd slicing', () => {
  const { FXCChat } = createHarness({ fetchImpl: async () => ({}), contextFn: () => ({ focus_ids: [] }) });
  const oddHistory = [
    { role: 'assistant', text: 'stale' },
    { role: 'user', text: 'u1' },
    { role: 'assistant', text: 'a1' },
    { role: 'user', text: 'u2' },
    { role: 'assistant', text: 'a2' },
    { role: 'user', text: 'u3' }
  ];
  const trimmed = FXCChat.trimChatHistory(oddHistory, 4);
  assert.equal(trimmed[0].role, 'user');
  assert.equal(trimmed[0].text, 'u2');
  assert.equal(trimmed.at(-1).text, 'u3');
});

test('markdown renderer preserves formatting across < > inequalities and pads short tables', () => {
  const { FXCChat, doc } = createHarness({ fetchImpl: async () => ({}), contextFn: () => ({ focus_ids: [] }) });
  const render = FXCChat.createMarkdownRenderer(doc);

  const ineq = render('Cost < 5000 EUR and **fully funded** > 50% with `in-stock` tag <script>alert(1)</script>');
  const p = ineq.children[0];
  assert.equal(p.tagName, 'P');
  const strong = p.children.find((c) => typeof c === 'object' && c.tagName === 'STRONG');
  const code = p.children.find((c) => typeof c === 'object' && c.tagName === 'CODE');
  assert.ok(strong, 'Expected <strong> after < inequality');
  assert.equal(strong.textContent, 'fully funded');
  assert.ok(code, 'Expected <code> after > inequality');
  assert.equal(code.textContent, 'in-stock');
  assert.ok(p.textContent.includes('<script>alert(1)</script>'), 'Raw HTML stays escaped plain text');
  assert.equal(p.children.some((c) => typeof c === 'object' && c.tagName === 'SCRIPT'), false);

  const tblRoot = render('| Service | Stock | Partner |\n| --- | --- | --- |\n| Vision Pilot | InStock |\n');
  const table = tblRoot.children[0].children[0];
  const tbodyRow = table.children[1].children[0];
  assert.equal(tbodyRow.children.length, 3, 'Short table row should pad to 3 header columns');
  assert.equal(tbodyRow.children[2].textContent, '');
});

test('limited Worker responses do not enter chatHistory and render as error bubbles', async () => {
  const sentBodies = [];
  let callCount = 0;
  const { elements } = createHarness({
    contextFn: () => ({
      focus_ids: ['svc-a', 'svc-b'],
      selected_id: 'svc-a',
      hide_out_of_stock: true,
      filtered: true,
      label: '2 visible services · Filtered view'
    }),
    fetchImpl: async (_url, init) => {
      sentBodies.push(JSON.parse(init.body));
      callCount++;
      if (callCount === 1) {
        return {
          ok: true,
          status: 200,
          json: async () => ({ reply: 'Daily limit reached.', limited: true })
        };
      }
      return {
        ok: true,
        status: 200,
        json: async () => ({ reply: 'Try **Service A**.' })
      };
    }
  });

  // Turn 1 returns limited: true
  elements.chatInput.value = 'Need NIS2 help';
  await elements.chatForm.listeners.submit[0]({ preventDefault() {} });
  const bubblesAfterLimited = elements.chatMsgs.children;
  assert.equal(bubblesAfterLimited.at(-1).className, 'msg error');

  // Turn 2 should NOT contain Turn 1 or the limited apology in history
  elements.chatInput.value = 'Need vision inspection';
  await elements.chatForm.listeners.submit[0]({ preventDefault() {} });
  assert.equal(sentBodies.length, 2);
  assert.deepEqual(sentBodies[1].messages, [{ role: 'user', text: 'Need vision inspection' }]);
  assert.equal(sentBodies[1].selected_id, 'svc-a');
  assert.equal(sentBodies[1].hide_out_of_stock, true);
  assert.deepEqual(sentBodies[1].focus, ['svc-a', 'svc-b']);
});

test('cancelling an in-flight request removes the user bubble and restores input cleanly', async () => {
  let abortReject;
  const { elements } = createHarness({
    contextFn: () => ({ focus_ids: ['svc-a'], selected_id: 'svc-a', filtered: true, label: '1 service' }),
    fetchImpl: (_url, init) => new Promise((_resolve, reject) => {
      abortReject = reject;
      init.signal.addEventListener('abort', () => {
        const err = new Error('Aborted');
        err.name = 'AbortError';
        abortReject(err);
      });
    })
  });

  const beforeCount = elements.chatMsgs.children.length;
  elements.chatInput.value = 'Check automation options';
  const submitPromise = elements.chatForm.listeners.submit[0]({ preventDefault() {} });
  assert.equal(elements.chatMsgs.children.length, beforeCount + 1);

  // Trigger user cancel
  elements.chatCancel.listeners.click[0]();
  await submitPromise;

  assert.equal(elements.chatMsgs.children.length, beforeCount, 'Cancelled user bubble must be removed');
  assert.equal(elements.chatInput.value, 'Check automation options', 'Cancelled input should be restored');
  assert.equal(elements.chatStatus.textContent, 'Request cancelled.');
});

test('resolveEndpoint supports local override and warns when filtered focus exceeds 12', () => {
  const manyIds = Array.from({ length: 20 }, (_, i) => `svc-${i}`);
  const { FXCChat, elements } = createHarness({
    locationObj: { hostname: '127.0.0.1', search: '?chat=local' },
    contextFn: () => ({ focus_ids: manyIds, filtered: true, label: '20 visible services · Filtered view' }),
    fetchImpl: async () => ({})
  });

  assert.equal(FXCChat.resolveEndpoint({ hostname: '127.0.0.1', search: '?chat=local' }), '/api/chat');
  assert.equal(FXCChat.resolveEndpoint({ hostname: 'earlyprototype.github.io', search: '' }), FXCChat.CHAT_WORKER_URL);
  assert.match(elements.chatContext.textContent, /top 12 sent in full detail/i);
});

test('cancelling during res.json() body read rethrows AbortError and cleans up bubble', async () => {
  let markBodyStarted;
  const bodyStarted = new Promise((resolve) => { markBodyStarted = resolve; });
  const { elements } = createHarness({
    contextFn: () => ({ focus_ids: ['svc-a'], selected_id: 'svc-a', filtered: true, label: '1 service' }),
    fetchImpl: async (_url, init) => ({
      ok: true,
      status: 200,
      json: () => new Promise((_resolve, reject) => {
        const failAbort = () => {
          const err = new Error('Body aborted');
          err.name = 'AbortError';
          reject(err);
        };
        if (init.signal.aborted) { failAbort(); return; }
        init.signal.addEventListener('abort', failAbort, { once: true });
        markBodyStarted();
      })
    })
  });

  const beforeCount = elements.chatMsgs.children.length;
  elements.chatInput.value = 'Body abort test';
  const submitPromise = elements.chatForm.listeners.submit[0]({ preventDefault() {} });
  await bodyStarted;

  elements.chatCancel.listeners.click[0]();
  await submitPromise;

  assert.equal(elements.chatMsgs.children.length, beforeCount, 'User bubble must be removed on body-read cancel');
  assert.equal(elements.chatInput.value, 'Body abort test', 'Draft text must be restored on body-read cancel');
  assert.equal(elements.chatStatus.textContent, 'Request cancelled.');
});

test('every partner delivering services in entities.json has sells: true', () => {
  const entitiesPath = path.join(__dirname, '..', '_data', 'entities.json');
  const entities = JSON.parse(fs.readFileSync(entitiesPath, 'utf8'));
  const deliveringPartners = new Set(entities.services.map((s) => s.partner));
  for (const partner of entities.partners) {
    if (deliveringPartners.has(partner.id)) {
      assert.equal(partner.sells, true, `Partner ${partner.id} delivers services but has sells: false`);
    }
  }
});
