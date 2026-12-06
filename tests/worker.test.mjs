import test from 'node:test';
import assert from 'node:assert/strict';
import worker, {
  buildSystemInstruction,
  normaliseFocus,
  trimHistory,
} from '../chat-worker/worker.js';
import {
  CATALOGUE_ENTRIES,
  SERVICE_COUNT,
  SERVICE_DETAIL,
} from '../chat-worker/fxc-context.generated.mjs';

test('generated context matches live 69-service catalogue and excludes price', () => {
  assert.equal(SERVICE_COUNT, CATALOGUE_ENTRIES.length);
  assert.equal(SERVICE_COUNT, 69);
  for (const detail of Object.values(SERVICE_DETAIL)) {
    assert.equal('price' in detail, false);
    assert.equal('client_charge_eur' in detail, false);
  }
});

test('every partner delivering services in entities.json has sells: true', async () => {
  const fs = await import('node:fs');
  const path = await import('node:path');
  const { fileURLToPath } = await import('node:url');
  const dir = path.dirname(fileURLToPath(import.meta.url));
  const entities = JSON.parse(fs.readFileSync(path.join(dir, '..', '_data', 'entities.json'), 'utf8'));
  const delivering = new Set(entities.services.map((s) => s.partner));
  for (const partner of entities.partners) {
    if (delivering.has(partner.id)) {
      assert.equal(partner.sells, true, `Partner ${partner.id} delivers services but has sells: false`);
    }
  }
});

test('normaliseFocus prioritises selectedId first and filters OutOfStock when requested', () => {
  const inStock = CATALOGUE_ENTRIES.filter((e) => e.availability === 'InStock').map((e) => e.id);
  const outStock = CATALOGUE_ENTRIES.filter((e) => e.availability === 'OutOfStock').map((e) => e.id);
  assert.ok(inStock.length > 15);
  assert.ok(outStock.length > 0);

  const chosenSelected = inStock[14];
  const res = normaliseFocus([...outStock.slice(0, 3), ...inStock.slice(0, 15)], {
    selectedId: chosenSelected,
    hideOutOfStock: true,
  });
  assert.equal(res.ids[0], chosenSelected, 'selectedId must be placed first even past index 12');
  assert.equal(res.ids.length, 12);
  assert.equal(res.truncated, true);
  for (const id of res.ids) {
    assert.notEqual(SERVICE_DETAIL[id].availability, 'OutOfStock');
  }
});

test('buildSystemInstruction removes OutOfStock services from catalogue when hidden', () => {
  const outEntry = CATALOGUE_ENTRIES.find((e) => e.availability === 'OutOfStock');
  const full = buildSystemInstruction([], { hideOutOfStock: false });
  const filtered = buildSystemInstruction([], { hideOutOfStock: true });

  assert.match(full.text, new RegExp(`CATALOGUE \\(${SERVICE_COUNT} live services\\)`));
  assert.ok(full.text.includes(SERVICE_DETAIL[outEntry.id].label));
  assert.equal(filtered.text.includes(SERVICE_DETAIL[outEntry.id].label), false);
  assert.match(filtered.text, /out-of-stock services excluded per user filter/i);
});

test('trimHistory always starts on a user turn', () => {
  const trimmed = trimHistory([
    { role: 'assistant', text: 'old' },
    { role: 'user', text: 'q1' },
    { role: 'assistant', text: 'a1' },
    { role: 'user', text: 'q2' },
  ], 3);
  assert.equal(trimmed[0].role, 'user');
  assert.equal(trimmed[0].text, 'q1');
});

test('worker returns 413 on oversized body and limited: true when API key is missing', async () => {
  const bigReq = new Request('https://fxc-service-chat.earlyprototype.workers.dev', {
    method: 'POST',
    headers: { Origin: 'https://earlyprototype.github.io', 'Content-Type': 'application/json' },
    body: JSON.stringify({ messages: [{ role: 'user', text: 'x'.repeat(70000) }] }),
  });
  const bigRes = await worker.fetch(bigReq, {});
  assert.equal(bigRes.status, 413);

  const noKeyReq = new Request('https://fxc-service-chat.earlyprototype.workers.dev', {
    method: 'POST',
    headers: { Origin: 'https://earlyprototype.github.io', 'Content-Type': 'application/json' },
    body: JSON.stringify({ messages: [{ role: 'user', text: 'Need help with AI vision' }] }),
  });
  const noKeyRes = await worker.fetch(noKeyReq, {});
  assert.equal(noKeyRes.status, 200);
  const body = await noKeyRes.json();
  assert.equal(body.limited, true);
  assert.ok(body.reply.length > 0);
});
