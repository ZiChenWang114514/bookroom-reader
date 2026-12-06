'use strict';

const byId = id => document.getElementById(id);
const cleanText = value => value.replace(/\u00b7/g, ' ');
const storagePrefix = 'bookroom:v1:';
const state = { book: null, key: '', chapter: 0, reading: false, ready: false, restoring: false };
let notes = [];
let progress = { chapter: 0, paragraph: -1, fraction: 0 };
let scrollTimer;
let noticeTimer;
let renderVersion = 0;
let lastPositionScrollY = null;

function announce(message) {
  const box = byId('notice');
  clearTimeout(noticeTimer);
  box.hidden = false;
  box.textContent = message;
  noticeTimer = setTimeout(() => { box.textContent = ''; }, 6500);
}

function readSaved(key, fallback) {
  try {
    return JSON.parse(localStorage.getItem(storagePrefix + key)) ?? fallback;
  } catch {
    return fallback;
  }
}

function save(key, value) {
  try {
    localStorage.setItem(storagePrefix + key, JSON.stringify(value));
  } catch {
    if (!state.storageWarning) {
      state.storageWarning = true;
      announce('当前浏览器无法保存记录，关闭页面前请记下阅读位置。');
    }
  }
}

function cachedBook(mode, book) {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open('bookroom-library-v1', 1);
    request.onupgradeneeded = () => request.result.createObjectStore('books');
    request.onerror = () => reject(request.error);
    request.onsuccess = () => {
      const db = request.result;
      const transaction = db.transaction('books', mode);
      const store = transaction.objectStore('books');
      const op = mode === 'readwrite' ? store.put(book, 'current') : store.get('current');
      transaction.oncomplete = () => { db.close(); resolve(op.result); };
      transaction.onabort = () => { db.close(); reject(transaction.error); };
    };
  });
}

function normalizeBook(raw) {
  if (!raw || typeof raw.title !== 'string' || !raw.title.trim() || !Array.isArray(raw.chapters) || !raw.chapters.length) {
    throw new Error('书稿需要包含书名、目录和正文。');
  }
  const chapters = raw.chapters.map((chapter, index) => {
    if (!chapter || typeof chapter.title !== 'string' || !chapter.title.trim() ||
        !Array.isArray(chapter.paragraphs) || !chapter.paragraphs.every(p => typeof p === 'string')) {
      throw new Error('第 ' + (index + 1) + ' 个目录条目格式有误。');
    }
    return { title: cleanText(chapter.title.trim()), paragraphs: chapter.paragraphs.map(p => cleanText(p.trim())).filter(Boolean) };
  });
  if (!chapters.some(c => c.paragraphs.length)) throw new Error('这本书没有可读正文。');
  return { title: cleanText(raw.title.trim()), author: typeof raw.author === 'string' ? cleanText(raw.author.trim()) : '', chapters };
}

function parseText(raw, name) {
  const lines = raw.replace(/^\uFEFF/, '').split(/\r?\n/).map(s => s.trim()).filter(Boolean);
  if (!lines.length) throw new Error('文本文件为空。');
  const firstMarked = lines.findIndex(line => /^#\s+/.test(line));
  const header = firstMarked >= 0 && firstMarked <= 2 ? lines.splice(0, firstMarked) : [];
  const book = { title: header[0] || name.replace(/\.txt$/i, ''), author: header[1] || '', chapters: [] };
  let current = null;
  for (const line of lines) {
    const marked = /^#\s+(.+)$/.exec(line);
    const numbered = firstMarked === -1 && /^第[一二三四五六七八九十百千零〇两\d]+[章部篇卷回节](?:\s|$|[：:、])/.test(line) && line.length < 64;
    if (marked || numbered || !current) {
      current = { title: marked ? marked[1] : numbered ? line : '正文', paragraphs: [] };
      book.chapters.push(current);
    }
    if (!marked && !numbered) current.paragraphs.push(line);
  }
  return book;
}

function bookKey(book) {
  // Include the text so different editions with the same title keep separate notes.
  const content = JSON.stringify(book);
  let hash = 2166136261;
  for (let i = 0; i < content.length; i++) hash = Math.imul(hash ^ content.charCodeAt(i), 16777619);
  return (hash >>> 0).toString(16) + '-' + content.length;
}

function setBook(raw) {
  const book = normalizeBook(raw);
  const key = bookKey(book);
  let count = 0;
  state.starts = book.chapters.map(ch => {
    const start = count;
    count += ch.paragraphs.reduce((sum, p) => sum + p.length, 0);
    return start;
  });
  state.characters = count;
  state.book = book;
  state.key = key;
  const saved = readSaved('position/' + key, {});
  progress = {
    chapter: Math.max(0, Math.min(book.chapters.length - 1, Number(saved.chapter) || 0)),
    paragraph: Number.isInteger(saved.paragraph) ? saved.paragraph : -1,
    fraction: Math.min(1, Math.max(0, Number(saved.fraction) || 0)),
    end: saved.end === true
  };
  state.started = Number.isInteger(saved.chapter);
  const storedNotes = readSaved('notes/' + key, []);
  notes = Array.isArray(storedNotes) ? storedNotes.filter(n => book.chapters[n?.chapter] && Number.isInteger(n.paragraph)) : [];
  BookSync.open(key, applyRemoteChanges);
  if (BookSync.get('position')) {
    progress = BookSync.get('position');
    state.started = true;
  } else if (state.started) BookSync.set('position', progress);
  for (const note of notes) {
    if (BookSync.get(bookmarkKey(note)) === undefined) BookSync.set(bookmarkKey(note), note);
  }
  notes = BookSync.list('bookmark/');
  const display = BookSync.get('display');
  if (display) { Object.assign(prefs, display); applyDisplay(); }
  updateShelf();
  buildDirectory();
}

function bookmarkKey(pos) { return 'bookmark/' + pos.chapter + '/' + pos.paragraph; }
function readAnnotations() { return BookSync.list('annotation/'); }
function writeAnnotation(record) {
  BookSync.set('annotation/' + record.id, record.deleted ? null : record);
}
function storePosition(pos) {
  const normalized = { ...pos, fraction: Math.round((pos.fraction || 0) * 100) / 100, end: Boolean(pos.end) };
  BookSync.set('position', normalized);
}
function applyRemoteChanges(keys) {
  if (keys.includes('display')) {
    Object.assign(prefs, BookSync.get('display'));
    applyDisplay();
    save('display', prefs);
  }
  if (keys.some(k => k.startsWith('bookmark/'))) {
    notes = BookSync.list('bookmark/');
    save('notes/' + state.key, notes);
    if (byId('bookmarks-dialog').open) drawBookmarks();
  }
  if (keys.includes('position')) {
    const pos = BookSync.get('position');
    if (pos && state.book?.chapters[pos.chapter]) {
      progress = pos;
      state.started = true;
      save('position/' + state.key, pos);
      if (state.reading && (document.querySelector('dialog[open]') || !window.getSelection()?.isCollapsed)) {
        // Keep an open editor and its selection intact while another device is reading.
        state.deferredPosition = pos;
      } else if (state.reading) jump(pos.chapter, pos.paragraph, pos.fraction, pos.end, false);
      else updateShelf();
    }
  }
  if (keys.some(k => k.startsWith('annotation/'))) window.renderAnnotations?.();
}

function positionPercent(pos) {
  const chapter = state.book.chapters[pos.chapter];
  if (pos.end && pos.chapter === state.book.chapters.length - 1) return 100;
  let chars = state.starts[pos.chapter];
  for (let i = 0; i < Math.min(pos.paragraph, chapter.paragraphs.length); i++) chars += chapter.paragraphs[i].length;
  chars += (chapter.paragraphs[pos.paragraph]?.length || 0) * pos.fraction;
  return Math.min(99, Math.floor(100 * chars / Math.max(1, state.characters)));
}

function updateShelf() {
  const { book } = state;
  byId('open-reader').disabled = !state.ready;
  byId('import-book').hidden = !book;
  byId('open-reader').textContent = !book ? '导入书稿' : state.started ? '继续阅读' : '开始阅读';
  if (!book) return;
  for (const id of ['book-title', 'reader-title']) byId(id).textContent = book.title;
  for (const id of ['book-author', 'reader-author']) byId(id).textContent = book.author;
  const coverTitle = document.querySelector('.cover-type');
  const coverAuthor = document.querySelector('.book-cover small');
  if (book.title !== '经营未来' && coverTitle) coverTitle.textContent = book.title;
  if (book.title === '经营未来' && coverTitle && !coverTitle.querySelector('strong')) {
    const top = document.createElement('span'), bottom = document.createElement('strong');
    top.textContent = '经营'; bottom.textContent = '未来';
    coverTitle.replaceChildren(top, bottom);
  }
  if (coverAuthor) coverAuthor.textContent = book.author;
  byId('book-meta').textContent = book.chapters.length + ' 个目录条目';
  byId('book-progress').textContent = state.started ? '已读 ' + positionPercent(progress) + '%　' + book.chapters[progress.chapter].title : '未开始阅读';
}

function buildDirectory() {
  for (const id of ['chapter-list', 'mobile-chapter-list']) {
    const list = byId(id);
    list.replaceChildren();
    state.book.chapters.forEach((chapter, index) => {
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'chapter-link';
      button.dataset.chapter = index;
      button.textContent = chapter.title;
      button.addEventListener('click', () => jump(index));
      const li = document.createElement('li');
      li.append(button);
      const sections = document.createElement('ol');
      sections.className = 'subsections';
      sections.hidden = true;
      chapter.paragraphs.forEach((text, paragraph) => {
        if (!text.startsWith('## ')) return;
        const sub = document.createElement('button');
        sub.type = 'button';
        sub.className = 'section-link';
        sub.textContent = text.slice(3);
        sub.addEventListener('click', () => jump(index, paragraph));
        const row = document.createElement('li');
        row.append(sub);
        sections.append(row);
      });
      if (sections.childElementCount) li.append(sections);
      list.append(li);
    });
  }
}

function closePanels() {
  document.querySelectorAll('dialog[open]').forEach(dialog => dialog.close());
}

function openReadingDialog(dialog) {
  if (state.reading && !state.panelPosition) {
    // Focusing a sticky toolbar button can scroll the document before the
    // dialog opens. Keep the last reading anchor across nested panels.
    clearTimeout(scrollTimer);
    state.panelPosition = progress;
  }
  dialog.showModal();
}

function capture() {
  if (state.panelPosition) return state.panelPosition;
  if (!state.reading || state.restoring) return progress;
  const children = byId('reading-content').children;
  const top = readingTop();
  let lo = 0, hi = children.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (children[mid].getBoundingClientRect().top <= top + 1) lo = mid + 1;
    else hi = mid;
  }
  const index = lo - 1;
  const box = index >= 0 ? children[index].getBoundingClientRect() : null;
  const atEnd = window.scrollY > 0 && window.scrollY + window.innerHeight >= document.documentElement.scrollHeight - 3;
  return {
    chapter: state.chapter, paragraph: index,
    fraction: box ? Math.max(0, Math.min(1, (top - box.top) / Math.max(1, box.height))) : 0,
    end: atEnd
  };
}

function readingTop() {
  const header = byId('reader-title').closest('header');
  return header && ['fixed', 'sticky'].includes(getComputedStyle(header).position) ? Math.max(0, header.getBoundingClientRect().bottom) + 12 : 22;
}

function persistPosition() {
  if (!state.reading || state.restoring || state.panelPosition) return;
  // Restoring the same paragraph on a different screen can clamp or round the
  // pixel offset. The resulting scroll event is not a new reading position.
  if (window.scrollY === lastPositionScrollY) return;
  lastPositionScrollY = window.scrollY;
  const captured = capture();
  if (captured.chapter === progress.chapter && captured.paragraph === progress.paragraph &&
      Math.abs(captured.fraction - progress.fraction) < 0.012 && !!captured.end === !!progress.end) return;
  progress = captured;
  save('position/' + state.key, progress);
  storePosition(progress);
  paintProgress();
}

function paintProgress() {
  const percent = positionPercent(progress);
  byId('reading-progress').value = percent;
  byId('progress-label').textContent = '已读 ' + percent + '%';
  if (byId('sidebar-progress')) byId('sidebar-progress').textContent = percent + '%';
}

function place(pos) {
  const p = byId('reading-content').children[pos.paragraph];
  if (!p) { window.scrollTo(0, 0); return; }
  if (pos.end) { window.scrollTo(0, document.documentElement.scrollHeight); return; }
  const rect = p.getBoundingClientRect();
  window.scrollBy(0, rect.top - readingTop() + rect.height * (pos.fraction || 0));
}

function jump(index, paragraph = -1, fraction = 0, end = false, recordPosition = true) {
  if (!state.book?.chapters[index]) return;
  state.panelPosition = null;
  state.deferredPosition = null;
  clearTimeout(scrollTimer);
  const version = ++renderVersion;
  state.restoring = true;
  state.chapter = index;
  state.started = true;
  state.reading = true;
  closePanels();
  byId('library-view').hidden = true;
  byId('reader-view').hidden = false;
  const chapter = state.book.chapters[index];
  document.title = chapter.title + ' / ' + state.book.title;
  byId('content-heading').textContent = chapter.title;
  if (byId('chapter-index')) byId('chapter-index').textContent = String(index + 1).padStart(2, '0') + ' / ' + String(state.book.chapters.length).padStart(2, '0');
  byId('reading-content').replaceChildren(...chapter.paragraphs.map((text, i) => {
    const section = text.startsWith('## ');
    const p = document.createElement(section ? 'h3' : 'p');
    p.dataset.paragraph = i;
    p.textContent = section ? text.slice(3) : text;
    return p;
  }));
  window.renderAnnotations?.();
  for (const button of document.querySelectorAll('.chapter-link')) {
    if (+button.dataset.chapter === index) button.setAttribute('aria-current', 'location');
    else button.removeAttribute('aria-current');
    if (button.nextElementSibling) button.nextElementSibling.hidden = +button.dataset.chapter !== index;
  }
  byId('prev-chapter').disabled = index === 0;
  byId('next-chapter').disabled = index === state.book.chapters.length - 1;
  progress = { chapter: index, paragraph, fraction, end };
  paintProgress();
  if (recordPosition) {
    save('position/' + state.key, progress);
    storePosition(progress);
  }
  byId('content-heading').focus({ preventScroll: true });
  requestAnimationFrame(() => {
    if (version !== renderVersion) return;
    place(progress);
    const selected = byId('chapter-list').querySelector('[aria-current]');
    if (selected) {
      const scroller = selected.closest('.chapter-sidebar') || byId('chapter-list');
      const bounds = scroller.getBoundingClientRect();
      const row = selected.getBoundingClientRect();
      if (row.top < bounds.top || row.bottom > bounds.bottom) scroller.scrollTop += row.top - bounds.top - bounds.height / 3;
    }
    lastPositionScrollY = window.scrollY;
    state.restoring = false;
  });
}

function resume() {
  if (!state.book) { byId('book-file').click(); return; }
  jump(progress.chapter, progress.paragraph, progress.fraction, progress.end, false);
}

function shelf() {
  persistPosition();
  state.panelPosition = null;
  ++renderVersion;
  state.restoring = false;
  state.reading = false;
  closePanels();
  byId('library-view').hidden = false;
  byId('reader-view').hidden = true;
  document.title = state.book ? state.book.title + ' / 我的书架' : '我的书架';
  updateShelf();
  window.scrollTo(0, 0);
  byId('open-reader').focus({ preventScroll: true });
}

const styleDefaults = { size: 19, line: 1.9, theme: 'light' };
const prefs = { ...styleDefaults, ...readSaved('display', {}) };
function applyDisplay() {
  const size = byId('font-size');
  const line = byId('line-height');
  size.value = Number(prefs.size) || styleDefaults.size;
  line.value = Number(prefs.line) || styleDefaults.line;
  const root = document.documentElement;
  root.style.setProperty('--reader-size', size.value + 'px');
  root.style.setProperty('--reader-leading', line.value);
  root.dataset.theme = ['light', 'paper', 'night'].includes(prefs.theme) ? prefs.theme : 'light';
  byId('font-value').textContent = size.value + ' px';
  byId('line-value').textContent = line.value + ' 倍';
  for (const theme of ['light', 'paper', 'night']) {
    byId('theme-' + theme).setAttribute('aria-pressed', String(theme === root.dataset.theme));
  }
}

function showPanel(id) {
  const panel = byId(id);
  if (id === 'bookmarks-dialog') drawBookmarks();
  if (id === 'find-dialog') drawSearch();
  openReadingDialog(panel);
  if (id === 'toc-dialog') {
    const active = byId('mobile-chapter-list').querySelector('[aria-current]');
    active?.focus({ preventScroll: true });
    active?.scrollIntoView({ block: 'nearest' });
  }
}

function textItem(list, message) {
  const item = document.createElement('li');
  item.className = 'empty-message';
  item.textContent = message;
  list.append(item);
}

function resultRow(title, excerpt, onClick, match = '') {
  const item = document.createElement('li');
  item.className = 'result-row';
  const button = document.createElement('button');
  button.type = 'button';
  button.className = 'result-link';
  const label = document.createElement('strong');
  label.textContent = title;
  const snippet = document.createElement('span');
  const start = match ? excerpt.toLocaleLowerCase().indexOf(match.toLocaleLowerCase()) : -1;
  if (start >= 0) {
    const highlighted = document.createElement('mark');
    highlighted.textContent = excerpt.slice(start, start + match.length);
    snippet.append(excerpt.slice(0, start), highlighted, excerpt.slice(start + match.length));
  } else {
    snippet.textContent = excerpt;
  }
  button.append(label, snippet);
  button.addEventListener('click', onClick);
  item.append(button);
  return item;
}

function drawSearch(limit = 40) {
  const list = byId('find-results');
  list.replaceChildren();
  const query = byId('find-input').value.trim();
  const lower = query.toLocaleLowerCase();
  if (!query) { textItem(list, '输入关键词，查找书中的段落或标题。'); return; }
  let count = 0;
  function add(chapter, index, paragraph, text, offset) {
    count++;
    if (count > limit) return;
    const left = Math.max(0, offset - 18);
    const right = Math.min(text.length, offset + query.length + 38);
    const snippet = (left > 0 ? '…' : '') + text.slice(left, right) + (right < text.length ? '…' : '');
    list.append(resultRow(chapter.title, snippet, () => {
      jump(index, paragraph);
      const target = paragraph < 0 ? byId('content-heading') : byId('reading-content').children[paragraph];
      const highlight = document.createElement('mark');
      highlight.textContent = text.slice(offset, offset + query.length);
      target.replaceChildren(text.slice(0, offset), highlight, text.slice(offset + query.length));
      window.renderAnnotations?.();
    }, query));
  }
  state.book.chapters.forEach((chapter, i) => {
    const titleOffset = chapter.title.toLocaleLowerCase().indexOf(lower);
    if (titleOffset >= 0) add(chapter, i, -1, chapter.title, titleOffset);
    chapter.paragraphs.forEach((original, j) => {
      const text = original.startsWith('## ') ? original.slice(3) : original;
      const offset = text.toLocaleLowerCase().indexOf(lower);
      if (offset >= 0) add(chapter, i, j, text, offset);
    });
  });
  if (!count) textItem(list, '没有找到匹配的段落或标题。');
  if (count > limit) {
    const more = document.createElement('button');
    more.type = 'button';
    more.textContent = '再显示 ' + Math.min(40, count - limit) + ' 条（共 ' + count + ' 条）';
    more.addEventListener('click', () => drawSearch(limit + 40));
    const li = document.createElement('li');
    li.append(more);
    list.append(li);
  }
}

function drawBookmarks() {
  const list = byId('bookmarks-list');
  list.replaceChildren();
  if (!notes.length) textItem(list, '还没有书签。可以在这里标记当前阅读位置。');
  notes.forEach((note, i) => {
    const chapter = state.book.chapters[note.chapter];
    const excerpt = (chapter.paragraphs[note.paragraph] || '章节开头').replace(/^## /, '');
    const item = resultRow(chapter.title, excerpt.slice(0, 66), () => jump(note.chapter, note.paragraph, note.fraction, note.end));
    const remove = document.createElement('button');
    remove.type = 'button';
    remove.className = 'remove-bookmark';
    remove.textContent = '移除';
    remove.setAttribute('aria-label', '移除书签 ' + chapter.title + ' ' + excerpt.slice(0, 12));
    remove.addEventListener('click', () => {
      notes.splice(i, 1);
      BookSync.set(bookmarkKey(note), null);
      save('notes/' + state.key, notes);
      drawBookmarks();
      byId('add-bookmark').focus();
    });
    item.append(remove);
    list.append(item);
  });
}

function addBookmark() {
  const pos = capture();
  if (notes.some(n => n.chapter === pos.chapter && n.paragraph === pos.paragraph)) {
    byId('add-bookmark').textContent = '此处已有书签';
    return;
  }
  notes.unshift(pos);
  BookSync.set(bookmarkKey(pos), pos);
  save('notes/' + state.key, notes);
  drawBookmarks();
  byId('add-bookmark').textContent = '已添加当前位置';
}

async function importFile() {
  const input = byId('book-file');
  const file = input.files[0];
  if (!file) return;
  try {
    const text = await file.text();
    const raw = /\.json$/i.test(file.name) ? JSON.parse(text.replace(/^\uFEFF/, '')) : parseText(text, file.name);
    setBook(raw);
    try { await cachedBook('readwrite', state.book); }
    catch { announce('书稿已打开。当前浏览器无法缓存书稿，下次可再次导入。'); }
    resume();
  } catch (err) {
    announce(err instanceof SyntaxError ? 'JSON 格式有误，请选择转换完成的书稿。' : err.message);
  } finally {
    input.value = '';
  }
}

byId('open-reader').addEventListener('click', resume);
byId('import-book').addEventListener('click', () => byId('book-file').click());
byId('book-file').addEventListener('change', importFile);
document.querySelector('.skip-link').addEventListener('click', event => {
  event.preventDefault();
  (state.reading ? byId('reading-content') : byId('open-reader')).focus();
});
window.addEventListener('hashchange', event => {
  const previous = new URLSearchParams(new URL(event.oldURL).hash.slice(1));
  const next = new URLSearchParams(location.hash.slice(1));
  if (next.get('read') !== previous.get('read')) location.reload();
});
byId('back-library').addEventListener('click', shelf);
byId('prev-chapter').addEventListener('click', () => jump(state.chapter - 1));
byId('next-chapter').addEventListener('click', () => jump(state.chapter + 1));
for (const [button, panel] of Object.entries({
  'settings-button': 'settings-dialog', 'find-button': 'find-dialog',
  'bookmark-button': 'bookmarks-dialog', 'toc-button': 'toc-dialog', 'mobile-toc-button': 'toc-dialog'
})) {
  byId(button)?.addEventListener('click', () => {
    byId('add-bookmark').textContent = '添加当前位置';
    showPanel(panel);
  });
}
byId('find-input').addEventListener('input', () => drawSearch());
byId('add-bookmark').addEventListener('click', addBookmark);
function resumeDeferred() {
  const pos = state.deferredPosition;
  if (pos && state.reading && !document.querySelector('dialog[open]') && window.getSelection()?.isCollapsed) {
    jump(pos.chapter, pos.paragraph, pos.fraction, pos.end, false);
  }
}
document.addEventListener('close', () => requestAnimationFrame(() => {
  if (document.querySelector('dialog[open]')) return;
  if (state.panelPosition) {
    place(state.panelPosition);
    lastPositionScrollY = window.scrollY;
    state.panelPosition = null;
  }
  resumeDeferred();
}), true);
document.addEventListener('selectionchange', resumeDeferred);
byId('sync-state').addEventListener('click', () => BookSync.sync());

for (const [id, key] of [['font-size', 'size'], ['line-height', 'line']]) {
  byId(id).addEventListener('input', event => {
    const pos = capture();
    prefs[key] = +event.target.value;
    applyDisplay();
    place(pos);
    save('display', prefs);
    BookSync.set('display', { ...prefs });
  });
}
for (const theme of ['light', 'paper', 'night']) {
  byId('theme-' + theme).addEventListener('click', () => {
    prefs.theme = theme;
    applyDisplay();
    save('display', prefs);
    BookSync.set('display', { ...prefs });
  });
}
window.addEventListener('scroll', () => {
  clearTimeout(scrollTimer);
  if (state.reading && !state.restoring) scrollTimer = setTimeout(persistPosition, 140);
}, { passive: true });
window.addEventListener('pagehide', persistPosition);
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'hidden') persistPosition();
});
window.addEventListener('keydown', event => {
  if (!state.reading || document.querySelector('dialog[open]') || event.altKey || event.metaKey || event.ctrlKey ||
      /INPUT|TEXTAREA|SELECT/.test(event.target.tagName)) return;
  if (event.key === 'ArrowRight' || event.key === 'ArrowLeft') {
    event.preventDefault();
    jump(state.chapter + (event.key === 'ArrowRight' ? 1 : -1));
  }
});

async function start() {
  applyDisplay();
  const fragment = new URLSearchParams(location.hash.slice(1));
  const personal = fragment.has('read');
  try {
    const embedded = byId('embedded-book');
    let book;
    if (personal) {
      byId('open-reader').disabled = true;
      byId('open-reader').textContent = '正在打开书稿';
      book = await unlockBook(fragment.get('read'));
    } else {
      book = embedded ? JSON.parse(embedded.textContent) : await cachedBook('readonly');
    }
    if (book) setBook(book);
    if (personal && book) {
      const endpoint = document.querySelector('meta[name="bookroom-sync"]')?.content;
      await BookSync.enable(fragment.get('read'), endpoint);
    }
  } catch (err) {
    if (personal) {
      byId('book-meta').textContent = err.message;
      announce(err.message);
    } else if (byId('embedded-book')) announce('内嵌书稿未能读取，请重新导入。');
  }
  state.ready = true;
  updateShelf();
  if (personal && state.book) resume();
}

async function unlockBook(encoded) {
  if (!/^[A-Za-z0-9_-]{43}$/.test(encoded)) throw new Error('个人链接不完整，请复制包含井号在内的完整地址。');
  const bytes = Uint8Array.from(atob(encoded.replace(/-/g, '+').replace(/_/g, '/') + '='), c => c.charCodeAt(0));
  if (!globalThis.crypto?.subtle) throw new Error('请通过 HTTPS 在浏览器中打开个人阅读链接。');
  const key = await crypto.subtle.importKey('raw', bytes, 'AES-GCM', false, ['decrypt']);
  let response;
  try { response = await fetch('./book.enc', { referrerPolicy: 'no-referrer' }); } catch {}
  if (!response?.ok) throw new Error('未能下载加密书稿，请检查网络后刷新。');
  const packet = new Uint8Array(await response.arrayBuffer());
  if (new TextDecoder().decode(packet.slice(0, 4)) !== 'BR01') throw new Error('加密书稿格式有误，请重新载入页面。');
  try {
    const clear = await crypto.subtle.decrypt({
      name: 'AES-GCM', iv: packet.slice(4, 16), additionalData: new TextEncoder().encode('bookroom-reader/v1')
    }, key, packet.slice(16));
    return JSON.parse(new TextDecoder().decode(clear));
  } catch {
    throw new Error('这条链接未能解锁书稿，请重新复制完整的个人链接。');
  }
}
start();
