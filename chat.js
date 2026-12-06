(function (root) {
  'use strict';

  const CHAT_WORKER_URL = 'https://fxc-service-chat.earlyprototype.workers.dev';
  const REQUEST_TIMEOUT_MS = 90000;
  const MAX_HISTORY_MESSAGES = 8;
  const MAX_FOCUS_DETAIL = 12;

  function resolveEndpoint(loc) {
    if (typeof root.FXC_CHAT_ENDPOINT === 'string' && root.FXC_CHAT_ENDPOINT.trim()) {
      return root.FXC_CHAT_ENDPOINT.trim();
    }
    try {
      const host = loc && loc.hostname;
      const isLocal = host === 'localhost' || host === '127.0.0.1';
      if (isLocal && loc.search && new URLSearchParams(loc.search).get('chat') === 'local') {
        return '/api/chat';
      }
    } catch (_err) {
      // Ignore malformed location state and fall through to default Worker URL.
    }
    return CHAT_WORKER_URL || '/api/chat';
  }

  function trimChatHistory(history, maxMessages = MAX_HISTORY_MESSAGES) {
    const sliced = Array.isArray(history) ? history.slice(-maxMessages) : [];
    while (sliced.length > 0 && sliced[0].role !== 'user') {
      sliced.shift();
    }
    return sliced;
  }

  function marketPrice(service) {
    const value = service.price;
    if (value == null || String(value).trim() === '') return null;
    const number = Number(String(value).replace(/,/g, ''));
    return Number.isFinite(number)
      ? new Intl.NumberFormat('en-IE', { style: 'currency', currency: 'EUR' }).format(number)
      : `${String(value)} EUR`;
  }

  function serviceFacts(service, { compactStock = false } = {}) {
    const facts = [];
    const inventory = String(service.inventory ?? '').trim();
    if (!compactStock) {
      if (service.availability === 'OutOfStock') facts.push('Out of stock');
      else if (service.availability === 'InStock') facts.push('In stock');
      else facts.push('Stock status unknown');
      if (service.availability_as_of) facts.push(`Stock checked ${service.availability_as_of}`);
      else if (inventory) facts.push('Workbook snapshot with no recorded date.');
    }
    if (inventory || compactStock) facts.push(`Stock: ${inventory || '—'}`);
    if (service.booking_status) facts.push(service.booking_status);
    if (Number.isFinite(service.client_charge_eur)) {
      const charge = new Intl.NumberFormat('en-IE', {
        style: 'currency', currency: 'EUR', minimumFractionDigits: 0
      }).format(service.client_charge_eur);
      const funding = service.funding_discount_percent === 100 ? ' (fully funded)' : '';
      facts.push(`Cost for eligible clients · ${charge}${funding}`);
    }
    const price = marketPrice(service);
    if (price !== null) facts.push(`Market value · ${price}`);
    return facts;
  }

  function createMarkdownRenderer(document) {
    const node = (tag, text) => {
      const result = document.createElement(tag);
      if (text !== undefined) result.textContent = text;
      return result;
    };
    const text = (parent, value) => parent.append(document.createTextNode(value));
    const escaped = (value, index) => {
      let count = 0;
      while (index > 0 && value[--index] === '\\') count++;
      return count % 2 === 1;
    };
    const run = (value, index, char) => {
      let end = index;
      while (value[end] === char) end++;
      return end - index;
    };
    function closing(value, start, marker) {
      for (let i = start; i < value.length; i++) {
        if (escaped(value, i)) continue;
        if (value[i] === '`') {
          const ticks = '`'.repeat(run(value, i, '`'));
          const end = value.indexOf(ticks, i + ticks.length);
          if (end >= 0) { i = end + ticks.length - 1; continue; }
        }
        if (value[i] !== marker[0]) continue;
        const count = run(value, i, marker[0]);
        const eligible = marker.length === 1 ? count === 1 || count === 3 : count >= marker.length && count <= 3;
        if (eligible && i > start && !/\s/.test(value[i - 1])) {
          const at = i + count - marker.length;
          if (marker[0] !== '_' || !/[\p{L}\p{N}_]/u.test(value[at + marker.length] || '')) return at;
        }
        i += count - 1;
      }
      return -1;
    }
    function linkAt(value, start) {
      let close = start + 1;
      for (; close < value.length; close++) {
        if (value[close] === ']' && !escaped(value, close)) break;
        if (value[close] === '[' && !escaped(value, close)) return null;
      }
      if (value[close + 1] !== '(') return null;
      let depth = 1, end = close + 2;
      for (; end < value.length; end++) {
        if (escaped(value, end)) continue;
        if (value[end] === '(') depth++;
        if (value[end] === ')' && --depth === 0) break;
      }
      if (end >= value.length) return null;
      return { label: value.slice(start + 1, close), href: value.slice(close + 2, end), end: end + 1 };
    }
    function safeLink(href) {
      if (!/^https?:\/\//i.test(href) || /[\s\u0000-\u001f\u007f]/.test(href)) return null;
      try {
        const url = new URL(href);
        return ['http:', 'https:'].includes(url.protocol) ? url.href : null;
      } catch { return null; }
    }
    function link(href) {
      const anchor = node('a');
      anchor.href = href;
      anchor.target = '_blank';
      anchor.rel = 'noopener noreferrer';
      return anchor;
    }
    function inline(parent, value, depth = 0, links = true) {
      if (depth > 10 || value.length > 20000) { text(parent, value); return; }
      let plain = '';
      const flush = () => { if (plain) { text(parent, plain); plain = ''; } };
      for (let i = 0; i < value.length;) {
        const char = value[i];
        if (char === '\\' && /[\\`*_{}\[\]()#+.!>|\-]/.test(value[i + 1] || '')) {
          plain += value[i + 1]; i += 2; continue;
        }
        // Note: `<` is rendered safely via createTextNode, so keep it as ordinary text
        // instead of swallowing text up to `>` (which broke inequalities like `p < 0.05`
        // followed by bold or code spans).
        if (char === '`') {
          const marker = '`'.repeat(run(value, i, '`'));
          let end = value.indexOf(marker, i + marker.length);
          while (end >= 0 && (value[end - 1] === '`' || value[end + marker.length] === '`')) end = value.indexOf(marker, end + marker.length);
          if (end >= 0) {
            flush(); parent.append(node('code', value.slice(i + marker.length, end))); i = end + marker.length; continue;
          }
        }
        const image = char === '!' && value[i + 1] === '[';
        if (image || (links && char === '[')) {
          const found = linkAt(value, i + (image ? 1 : 0));
          if (found) {
            if (image) plain += value.slice(i, found.end);
            else {
              flush();
              const href = safeLink(found.href);
              if (href) {
                const anchor = link(href);
                inline(anchor, found.label, depth + 1, false); parent.append(anchor);
              } else inline(parent, found.label, depth + 1, false);
            }
            i = found.end; continue;
          }
        }
        if (links && (char === 'h' || char === 'H') && !/[\w]/.test(value[i - 1] || '')) {
          const match = /^https?:\/\/[^\s<>"'`]+/i.exec(value.slice(i));
          if (match) {
            let url = match[0].replace(/[.,;:!?]+$/, '');
            if (url.endsWith(')') && url.split(')').length > url.split('(').length) url = url.slice(0, -1);
            const href = safeLink(url);
            if (href) {
              flush();
              const anchor = link(href);
              anchor.textContent = url;
              parent.append(anchor);
              i += url.length;
              continue;
            }
          }
        }
        if (char === '*' || char === '_') {
          const count = run(value, i, char);
          const marker = char.repeat(count);
          const intraword = char === '_' && /[\p{L}\p{N}_]/u.test(value[i - 1] || '');
          if (count <= 3 && !intraword && value[i + count] && !/\s/.test(value[i + count])) {
            const end = closing(value, i + count, marker);
            if (end >= 0) {
              flush();
              const formatted = node(count === 1 ? 'em' : 'strong');
              const content = count === 3 ? node('em') : formatted;
              inline(content, value.slice(i + count, end), depth + 1, links);
              if (count === 3) formatted.append(content);
              parent.append(formatted); i = end + count; continue;
            }
          }
          plain += marker; i += count; continue;
        }
        plain += char; i++;
      }
      flush();
    }
    const fence = line => /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
    const heading = line => /^ {0,3}(#{1,6})[ \t]+(.+?)(?:[ \t]+#+[ \t]*)?$/.exec(line);
    const listItem = line => /^( *)([-+*]|\d+[.)])[ \t]+(.*)$/.exec(line);
    const quote = line => /^ {0,3}> ?(.*)$/.exec(line);
    const rule = line => /^ {0,3}([-*_])(?:[ \t]*\1){2,}[ \t]*$/.test(line);
    const startsBlock = line => fence(line) || heading(line) || listItem(line) || quote(line) || rule(line);
    function tableCells(line) {
      if (!line?.includes('|')) return null;
      let row = line.trim();
      if (row.startsWith('|')) row = row.slice(1);
      if (row.endsWith('|') && !escaped(row, row.length - 1)) row = row.slice(0, -1);
      const cells = [];
      let start = 0;
      for (let i = 0; i < row.length; i++) {
        if (row[i] === '|' && !escaped(row, i)) {
          cells.push(row.slice(start, i).trim());
          start = i + 1;
        }
      }
      cells.push(row.slice(start).trim());
      return cells;
    }
    function tableHeader(lines, index) {
      const header = tableCells(lines[index]);
      if (!header) return null;
      const divider = tableCells(lines[index + 1]);
      return divider?.length === header.length && divider.every(cell => /^:?-+:?$/.test(cell)) ? header : null;
    }
    function tableRow(section, tag, cells, colCount) {
      const row = node('tr');
      const total = typeof colCount === 'number' ? colCount : cells.length;
      for (let c = 0; c < total; c++) {
        const cell = node(tag);
        if (tag === 'th') cell.scope = 'col';
        inline(cell, cells[c] !== undefined ? cells[c] : '');
        row.append(cell);
      }
      section.append(row);
    }
    function blocks(parent, lines, depth = 0) {
      if (depth > 10) { parent.append(node('p', lines.join('\n'))); return; }
      for (let i = 0; i < lines.length;) {
        if (!lines[i].trim()) { i++; continue; }
        let match = fence(lines[i]);
        if (match) {
          const marker = match[1], content = []; i++;
          const end = new RegExp('^ {0,3}' + marker[0] + '{' + marker.length + ',}[ \\t]*$');
          while (i < lines.length && !end.test(lines[i])) content.push(lines[i++]);
          if (i < lines.length) i++;
          const pre = node('pre'); pre.append(node('code', content.join('\n'))); parent.append(pre); continue;
        }
        match = heading(lines[i]);
        if (match) {
          const title = node('h' + Math.min(6, match[1].length + 3)); inline(title, match[2]); parent.append(title); i++; continue;
        }
        if (rule(lines[i])) { parent.append(node('hr')); i++; continue; }
        if (quote(lines[i])) {
          const content = [];
          while (i < lines.length && (match = quote(lines[i]))) { content.push(match[1]); i++; }
          const quoted = node('blockquote'); blocks(quoted, content, depth + 1); parent.append(quoted); continue;
        }
        match = listItem(lines[i]);
        if (match) {
          const indent = match[1].length, ordered = /^\d/.test(match[2]), list = node(ordered ? 'ol' : 'ul');
          if (ordered && parseInt(match[2], 10) !== 1) list.start = parseInt(match[2], 10);
          while (i < lines.length) {
            match = listItem(lines[i]);
            if (!match || match[1].length !== indent || /^\d/.test(match[2]) !== ordered) break;
            const content = [match[3]], bodyIndent = lines[i].length - match[3].length; i++;
            while (i < lines.length) {
              if (!lines[i].trim()) {
                let next = i + 1; while (next < lines.length && !lines[next].trim()) next++;
                if (next >= lines.length || lines[next].search(/\S/) <= indent) { i = next; break; }
                content.push(''); i++; continue;
              }
              const leading = lines[i].search(/\S/);
              if (leading <= indent) break;
              content.push(lines[i].slice(Math.min(leading, bodyIndent))); i++;
            }
            const item = node('li'); blocks(item, content, depth + 1); list.append(item);
          }
          parent.append(list); continue;
        }
        const header = tableHeader(lines, i);
        if (header) {
          const region = node('div'), table = node('table'), head = node('thead'), body = node('tbody');
          region.className = 'markdown-table';
          region.tabIndex = 0;
          region.setAttribute('role', 'region');
          region.setAttribute('aria-label', 'Reply table');
          tableRow(head, 'th', header, header.length);
          i += 2;
          while (i < lines.length && !startsBlock(lines[i])) {
            const cells = tableCells(lines[i]);
            if (!cells) break;
            tableRow(body, 'td', cells, header.length);
            i++;
          }
          table.append(head, body);
          region.append(table);
          parent.append(region);
          continue;
        }
        const content = [lines[i++]];
        while (i < lines.length && lines[i].trim() && !startsBlock(lines[i]) && !tableHeader(lines, i)) content.push(lines[i++]);
        const paragraph = node('p'); inline(paragraph, content.join('\n')); parent.append(paragraph);
      }
    }
    return function render(value) {
      const rootEl = node('div'); rootEl.className = 'message-text assistant-markdown';
      blocks(rootEl, String(value ?? '').replace(/\r\n?/g, '\n').split('\n'));
      return rootEl;
    };
  }

  function mountChat(getContext) {
    const doc = root.document;
    const msgsEl = doc.getElementById('chatMsgs');
    const formEl = doc.getElementById('chatForm');
    const inputEl = doc.getElementById('chatInput');
    const sendBtn = doc.getElementById('chatSend');
    const newBtn = doc.getElementById('chatNew');
    const contextEl = doc.getElementById('chatContext');
    const statusEl = doc.getElementById('chatStatus');
    const activityEl = doc.getElementById('chatActivity');
    const activityTextEl = doc.getElementById('chatActivityText');
    const elapsedEl = doc.getElementById('chatElapsed');
    const cancelBtn = doc.getElementById('chatCancel');
    const markdown = createMarkdownRenderer(doc);

    let chatHistory = [];
    let busy = false;
    let timer = null;
    let startedAt = 0;
    let activeController = null;
    let cancelReason = null;

    function addBubble(role, text, scopeLabel) {
      const item = doc.createElement('div');
      item.className = role === 'user' ? 'msg user' : role === 'error' ? 'msg error' : 'msg ai';
      if (role === 'user' || role === 'error') {
        const div = doc.createElement('div');
        div.className = 'message-text';
        div.textContent = text;
        item.appendChild(div);
      } else {
        item.appendChild(markdown(text));
      }
      if (scopeLabel) {
        const meta = doc.createElement('div');
        meta.className = 'msg-scope';
        meta.textContent = scopeLabel;
        item.appendChild(meta);
      }
      msgsEl.appendChild(item);
      msgsEl.scrollTop = msgsEl.scrollHeight;
      return item;
    }

    function seedGreeting() {
      msgsEl.replaceChildren();
      addBubble(
        'ai',
        'Welcome to the FactoryXChange 2.0 Service Map.\n\nYou can search, explore the graph by domain or pillar, or share a client challenge or Digital Maturity Assessment (DMA) focus and we can navigate capability-development options together.'
      );
    }

    function setBusy(active) {
      busy = active;
      sendBtn.disabled = active;
      inputEl.disabled = active;
      if (newBtn) newBtn.disabled = active;
      if (cancelBtn) cancelBtn.disabled = !active;
      msgsEl.setAttribute('aria-busy', String(active));
      if (activityEl) activityEl.hidden = !active;
      if (timer) { clearInterval(timer); timer = null; }
      if (active) {
        startedAt = Date.now();
        if (activityTextEl) activityTextEl.textContent = 'Navigating the service map…';
        if (elapsedEl) elapsedEl.textContent = '0s';
        timer = setInterval(() => {
          const secs = Math.floor((Date.now() - startedAt) / 1000);
          if (elapsedEl) elapsedEl.textContent = `${secs}s`;
          if (activityTextEl) {
            if (secs >= 45) activityTextEl.textContent = 'Taking longer than usual — keep waiting or cancel…';
            else if (secs >= 15) activityTextEl.textContent = 'Still waiting on the AI service…';
          }
        }, 1000);
      } else {
        if (activityTextEl) activityTextEl.textContent = '';
        if (elapsedEl) elapsedEl.textContent = '';
      }
    }

    function updateContext() {
      const ctx = getContext ? getContext() : null;
      if (contextEl) {
        let label = ctx?.label || '';
        const focusCount = Array.isArray(ctx?.focus_ids) ? ctx.focus_ids.length : 0;
        if (ctx?.filtered && focusCount > MAX_FOCUS_DETAIL) {
          label += ` (top ${MAX_FOCUS_DETAIL} sent in full detail; filter further or click a service to prioritise)`;
        }
        contextEl.textContent = label;
      }
      if (!busy && sendBtn) {
        sendBtn.disabled = Boolean(ctx?.unavailable || ctx?.loading);
      }
    }

    async function handleSubmit(event) {
      event.preventDefault();
      if (busy) return;
      const q = inputEl.value.trim();
      if (!q) return;

      const ctx = getContext ? getContext() : { focus_ids: [] };
      if (ctx?.unavailable || ctx?.loading) {
        statusEl.textContent = ctx.unavailable
          ? 'Service catalogue is unavailable. Reload the map before asking.'
          : 'Waiting for the service catalogue to finish loading.';
        return;
      }

      statusEl.textContent = '';
      const userBubble = addBubble('user', q, ctx?.label || '');
      inputEl.value = '';
      chatHistory.push({ role: 'user', text: q });
      setBusy(true);

      const controller = new AbortController();
      activeController = controller;
      cancelReason = null;
      const timeoutId = setTimeout(() => {
        cancelReason = 'timeout';
        controller.abort();
      }, REQUEST_TIMEOUT_MS);

      try {
        const endpoint = resolveEndpoint(root.location);
        const focusList = Array.isArray(ctx?.focus_ids) ? ctx.focus_ids : [];
        const payload = {
          messages: trimChatHistory(chatHistory, MAX_HISTORY_MESSAGES),
          focus: ctx?.filtered || ctx?.selected_id ? focusList : []
        };
        if (ctx?.selected_id) payload.selected_id = ctx.selected_id;
        if (typeof ctx?.hide_out_of_stock === 'boolean') payload.hide_out_of_stock = ctx.hide_out_of_stock;
        if (typeof ctx?.filtered === 'boolean') payload.filtered = ctx.filtered;
        if (ctx?.search_query) payload.search_query = ctx.search_query;

        const res = await fetch(endpoint, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          signal: controller.signal,
          body: JSON.stringify(payload)
        });

        let data = null;
        try {
          data = await res.json();
        } catch (_jsonErr) {
          if (_jsonErr && _jsonErr.name === 'AbortError') throw _jsonErr;
          data = null;
        }

        if (!res.ok) {
          chatHistory.pop();
          const detail = data?.error ? ` (${data.error})` : '';
          statusEl.textContent = `Last request failed (HTTP ${res.status}).`;
          addBubble('error', `AI service returned an error (HTTP ${res.status})${detail}. Please try again in a moment.`);
          return;
        }

        if (data && data.limited) {
          chatHistory.pop();
          statusEl.textContent = 'AI service is temporarily unavailable.';
          addBubble('error', data.reply || 'The AI service is temporarily unavailable. Please try again shortly.');
          return;
        }

        if (data && typeof data.reply === 'string' && data.reply.trim()) {
          chatHistory.push({ role: 'assistant', text: data.reply });
          statusEl.textContent = '';
          addBubble('ai', data.reply);
        } else {
          chatHistory.pop();
          const detail = data?.error ? ` (${data.error})` : '';
          statusEl.textContent = 'AI service returned an empty response.';
          addBubble('error', `No reply received from the AI service${detail}. Please try again.`);
        }
      } catch (err) {
        chatHistory.pop();
        if (err && err.name === 'AbortError') {
          if (cancelReason === 'user') {
            userBubble.remove();
            statusEl.textContent = 'Request cancelled.';
            inputEl.value = q;
          } else {
            const timeoutSecs = Math.round(REQUEST_TIMEOUT_MS / 1000);
            statusEl.textContent = `Last request timed out after ${timeoutSecs}s.`;
            addBubble('error', `Request timed out after ${timeoutSecs} seconds. The AI service did not respond in time; please try again.`);
          }
        } else {
          statusEl.textContent = 'Connection to AI service failed.';
          addBubble('error', 'Could not reach the AI service. Check your connection or try again in a moment.');
        }
      } finally {
        clearTimeout(timeoutId);
        activeController = null;
        cancelReason = null;
        setBusy(false);
        updateContext();
        msgsEl.scrollTop = msgsEl.scrollHeight;
        inputEl.focus();
      }
    }

    if (cancelBtn) {
      cancelBtn.addEventListener('click', () => {
        if (!busy || !activeController) return;
        cancelReason = 'user';
        activeController.abort();
      });
    }

    if (formEl) formEl.addEventListener('submit', handleSubmit);
    if (inputEl) {
      inputEl.addEventListener('keydown', event => {
        if (event.key === 'Enter' && !event.shiftKey) {
          event.preventDefault();
          formEl.requestSubmit();
        }
      });
    }
    if (newBtn) {
      newBtn.addEventListener('click', () => {
        if (busy) return;
        chatHistory = [];
        statusEl.textContent = '';
        seedGreeting();
        inputEl.focus();
      });
    }

    doc.addEventListener('fxc-context-change', updateContext);
    seedGreeting();
    updateContext();

    return {
      update: updateContext,
      poll: () => {}
    };
  }

  root.FXCChat = {
    CHAT_WORKER_URL,
    MAX_HISTORY_MESSAGES,
    MAX_FOCUS_DETAIL,
    resolveEndpoint,
    trimChatHistory,
    marketPrice,
    serviceFacts,
    createMarkdownRenderer,
    mountChat
  };
})(typeof window !== 'undefined' ? window : globalThis);
