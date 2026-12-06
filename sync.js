'use strict';

// A separate clock per entry lets independent annotations merge across devices.
const BookSync = (() => {
  let session;
  let timer;
  let clock = 0;
  const device = crypto.randomUUID?.() || String(Math.random()).slice(2);
  const encoder = new TextEncoder();
  const salt = encoder.encode('bookroom-reader/sync/v1');

  function b64(bytes) {
    let value = '';
    for (let i = 0; i < bytes.length; i += 8192) value += String.fromCharCode(...bytes.subarray(i, i + 8192));
    return btoa(value).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  }
  function unb64(value) {
    return Uint8Array.from(atob(value.replace(/-/g, '+').replace(/_/g, '/')), c => c.charCodeAt(0));
  }
  function status(s, message) {
    if (session !== s) return;
    const label = document.getElementById('sync-state');
    if (label) {
      label.textContent = message;
      label.disabled = !s.cloud;
    }
  }
  function load(s) {
    try { return JSON.parse(localStorage.getItem(s.slot)) || {}; } catch { return {}; }
  }
  function persist(s) {
    try { localStorage.setItem(s.slot, JSON.stringify(s.entries)); }
    catch { status(s, '本机存储已满'); }
  }
  function newer(a, b) {
    return a && (!b || a.time > b.time || (a.time === b.time && a.device > b.device));
  }
  function merge(s, incoming, apply = true) {
    const changed = [];
    for (const [key, record] of Object.entries(incoming)) {
      if (!record || !Number.isSafeInteger(record.time) || typeof record.device !== 'string') continue;
      clock = Math.max(clock, record.time);
      if (!newer(record, s.entries[key])) continue;
      s.entries[key] = record;
      changed.push(key);
    }
    if (apply && changed.length) s.onChange(changed);
    return changed.length;
  }
  function open(key, onChange) {
    clearTimeout(timer);
    const s = { slot: 'bookroom:journal:1/' + key, entries: Object.create(null), onChange, pending: false };
    session = s;
    merge(s, load(s), false);
    status(s, '本机保存');
  }
  function queue(delay = 650) {
    clearTimeout(timer);
    if (session?.cloud) timer = setTimeout(() => sync(), delay);
  }
  function set(key, value) {
    const s = session;
    if (!s) return;
    merge(s, load(s));
    if (JSON.stringify(s.entries[key]?.value) === JSON.stringify(value)) return;
    clock = Math.max(Date.now(), clock + 1);
    s.entries[key] = { time: clock, device, value };
    persist(s);
    if (s.cloud) { s.pending = true; status(s, '等待同步'); queue(); }
  }
  function get(key) { return session?.entries[key]?.value; }
  function list(prefix) {
    return Object.entries(session?.entries || {}).filter(([k, e]) => k.startsWith(prefix) && e.value != null)
      .sort((a, b) => b[1].time - a[1].time).map(([, e]) => e.value);
  }
  async function enable(encoded, endpoint) {
    const s = session;
    if (!s || !endpoint) return;
    const secret = await crypto.subtle.importKey('raw', unb64(encoded), 'HKDF', false, ['deriveBits']);
    const derive = label => crypto.subtle.deriveBits({ name: 'HKDF', hash: 'SHA-256', salt, info: encoder.encode(label) }, secret, 256);
    const [auth, cipher] = await Promise.all([derive('authorization'), derive('encryption')]);
    if (s !== session) return;
    s.cloud = {
      endpoint, token: b64(new Uint8Array(auth)),
      key: await crypto.subtle.importKey('raw', cipher, 'AES-GCM', false, ['encrypt', 'decrypt'])
    };
    await sync();
  }
  async function pack(s) {
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const data = encoder.encode(JSON.stringify({ version: 1, entries: s.entries }));
    const body = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData: salt }, s.cloud.key, data));
    const packet = new Uint8Array(iv.length + body.length);
    packet.set(iv); packet.set(body, iv.length);
    return b64(packet);
  }
  async function unpack(s, data) {
    if (data === null) return {};
    const packet = unb64(data);
    const clear = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: packet.slice(0, 12), additionalData: salt }, s.cloud.key, packet.slice(12));
    const snapshot = JSON.parse(new TextDecoder().decode(clear));
    if (snapshot.version !== 1 || !snapshot.entries || typeof snapshot.entries !== 'object') throw new Error('Invalid snapshot');
    return snapshot.entries;
  }
  async function request(s, body) {
    const aborter = new AbortController();
    const deadline = setTimeout(() => aborter.abort(), 9000);
    try {
      const response = await fetch(s.cloud.endpoint, {
        method: body ? 'PUT' : 'GET',
        headers: { Authorization: 'Bearer ' + s.cloud.token, ...(body ? { 'Content-Type': 'application/json' } : {}) },
        body: body ? JSON.stringify(body) : undefined,
        signal: aborter.signal, cache: 'no-store', credentials: 'omit', referrerPolicy: 'no-referrer'
      });
      if (response.status === 409) return null;
      if (!response.ok) throw new Error('Sync HTTP ' + response.status);
      return await response.json();
    } finally { clearTimeout(deadline); }
  }
  async function sync() {
    const s = session;
    if (!s?.cloud) return;
    if (s.running) { s.pending = true; return s.running; }
    s.running = (async () => {
      status(s, '同步中');
      try {
        for (let attempt = 0; attempt < 5; attempt++) {
          s.pending = false;
          const snapshot = await request(s);
          if (s !== session) return;
          const remote = await unpack(s, snapshot.data);
          if (s !== session) return;
          merge(s, load(s));
          if (merge(s, remote)) persist(s);
          if (!Object.entries(s.entries).some(([k, v]) => newer(v, remote[k]))) {
            status(s, '已同步'); return;
          }
          const data = await pack(s);
          if (s !== session) return;
          const result = await request(s, { expected: snapshot.version, data });
          if (result && !s.pending) { status(s, '已同步'); return; }
        }
        status(s, '等待同步'); queue(1800);
      } catch {
        status(s, '待同步，点击重试');
      } finally { s.running = null; }
    })();
    return s.running;
  }
  window.addEventListener('storage', event => {
    const s = session;
    if (s && event.key === s.slot) merge(s, load(s));
  });
  window.addEventListener('online', () => sync());
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible' || session?.pending) sync();
  });
  setInterval(() => { if (document.visibilityState === 'visible') sync(); }, 25000);
  return { open, enable, set, get, list, sync };
})();
