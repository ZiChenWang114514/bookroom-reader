'use strict';

(() => {
  let pendingAnchor = null;
  let editingAnnotation = null;
  let selectionTimer;
  let painting = false;
  let repaintTimer;

  const content = () => byId('reading-content');
  const selectionButton = () => byId('selection-annotate');
  const activeRecords = () => {
    try {
      return typeof readAnnotations === 'function' ? readAnnotations().filter(record => !record.deleted) : [];
    } catch {
      return [];
    }
  };
  const saveRecord = record => {
    if (typeof writeAnnotation !== 'function') {
      announce('笔记保存功能尚未准备好。');
      return false;
    }
    writeAnnotation(record);
    return true;
  };
  const paragraphFor = node => {
    const element = node.nodeType === Node.ELEMENT_NODE ? node : node.parentElement;
    const paragraph = element?.closest?.('[data-paragraph]');
    return paragraph && content().contains(paragraph) ? paragraph : null;
  };
  const offsetIn = (paragraph, node, offset) => {
    const range = document.createRange();
    range.selectNodeContents(paragraph);
    try {
      range.setEnd(node, offset);
      return range.toString().length;
    } catch {
      return 0;
    }
  };
  const quoteFor = anchor => {
    const fragments = [];
    for (let index = anchor.start.paragraph; index <= anchor.end.paragraph; index++) {
      const element = content().querySelector('[data-paragraph="' + index + '"]');
      if (!element) continue;
      const text = element.textContent;
      const start = index === anchor.start.paragraph ? anchor.start.offset : 0;
      const end = index === anchor.end.paragraph ? anchor.end.offset : text.length;
      fragments.push(text.slice(start, end));
    }
    return fragments.join('\n').trim();
  };
  const selectionAnchor = () => {
    const selection = window.getSelection();
    if (!selection || selection.rangeCount !== 1 || selection.isCollapsed) return null;
    const range = selection.getRangeAt(0);
    const root = content();
    if (!root || !root.contains(range.commonAncestorContainer)) return null;
    const startElement = paragraphFor(range.startContainer);
    const endElement = paragraphFor(range.endContainer);
    if (!startElement || !endElement) return null;
    const start = { paragraph: Number(startElement.dataset.paragraph), offset: offsetIn(startElement, range.startContainer, range.startOffset) };
    const end = { paragraph: Number(endElement.dataset.paragraph), offset: offsetIn(endElement, range.endContainer, range.endOffset) };
    if (end.paragraph < start.paragraph || (end.paragraph === start.paragraph && end.offset <= start.offset)) return null;
    const anchor = { chapter: state.chapter, start, end };
    const quote = quoteFor(anchor);
    return quote ? { ...anchor, quote } : null;
  };
  const hideSelectionButton = () => { selectionButton().hidden = true; };
  const placeSelectionButton = () => {
    if (!state.reading || document.querySelector('dialog[open]')) return hideSelectionButton();
    const anchor = selectionAnchor();
    if (!anchor) return hideSelectionButton();
    pendingAnchor = anchor;
    const range = window.getSelection().getRangeAt(0);
    const rect = range.getBoundingClientRect();
    if (!rect.width && !rect.height) return hideSelectionButton();
    const button = selectionButton();
    button.hidden = false;
    const left = Math.min(Math.max(8, rect.left), window.innerWidth - button.offsetWidth - 8);
    const top = Math.max(8, rect.bottom + 8);
    button.style.left = left + 'px';
    button.style.top = Math.min(top, window.innerHeight - button.offsetHeight - 8) + 'px';
  };
  const clearAnnotationMarks = () => {
    content().querySelectorAll('mark.annotation-highlight').forEach(mark => {
      mark.replaceWith(document.createTextNode(mark.textContent));
      mark.parentElement?.normalize();
    });
  };
  const rangesFor = (paragraph, annotations) => {
    const index = Number(paragraph.dataset.paragraph);
    const length = paragraph.textContent.length;
    return annotations.flatMap(annotation => {
      if (index < annotation.start.paragraph || index > annotation.end.paragraph) return [];
      const start = index === annotation.start.paragraph ? annotation.start.offset : 0;
      const end = index === annotation.end.paragraph ? annotation.end.offset : length;
      return end > start ? [{ start: Math.max(0, Math.min(start, length)), end: Math.max(0, Math.min(end, length)), id: annotation.id }] : [];
    }).filter(range => range.end > range.start);
  };
  const paintParagraph = (paragraph, ranges) => {
    if (!ranges.length) return;
    const walker = document.createTreeWalker(paragraph, NodeFilter.SHOW_TEXT);
    const nodes = [];
    let node;
    let offset = 0;
    while ((node = walker.nextNode())) {
      nodes.push({ node, start: offset, end: offset + node.data.length });
      offset += node.data.length;
    }
    for (const entry of nodes) {
      const localRanges = ranges.filter(range => range.start < entry.end && range.end > entry.start);
      if (!localRanges.length) continue;
      const cuts = new Set([0, entry.node.data.length]);
      localRanges.forEach(range => {
        cuts.add(Math.max(0, range.start - entry.start));
        cuts.add(Math.min(entry.node.data.length, range.end - entry.start));
      });
      const positions = [...cuts].sort((a, b) => a - b);
      const fragment = document.createDocumentFragment();
      for (let index = 0; index < positions.length - 1; index++) {
        const start = positions[index];
        const end = positions[index + 1];
        const text = entry.node.data.slice(start, end);
        const ids = localRanges.filter(range => range.start < entry.start + end && range.end > entry.start + start).map(range => range.id);
        if (!ids.length) fragment.append(text);
        else {
          const mark = document.createElement('mark');
          mark.className = 'annotation-highlight';
          mark.dataset.annotationIds = ids.join(' ');
          mark.textContent = text;
          fragment.append(mark);
        }
      }
      entry.node.replaceWith(fragment);
    }
  };
  const displayQuote = quote => quote.length > 100 ? quote.slice(0, 100) + '…' : quote;
  const makeId = () => globalThis.crypto?.randomUUID?.() || 'annotation-' + Date.now() + '-' + Math.random().toString(16).slice(2);
  const currentParagraphAnchor = () => {
    const headerBottom = byId('reader-title').closest('header')?.getBoundingClientRect().bottom || 0;
    const candidate = document.elementsFromPoint(window.innerWidth / 2, Math.min(window.innerHeight - 20, headerBottom + 24))
      .map(paragraphFor).find(Boolean) || content().querySelector('[data-paragraph]');
    if (!candidate) return null;
    const text = candidate.textContent;
    const paragraph = Number(candidate.dataset.paragraph);
    return { chapter: state.chapter, start: { paragraph, offset: 0 }, end: { paragraph, offset: 0 }, quote: text.slice(0, 160) };
  };
  const openEditor = (anchor, existing = null) => {
    if (!anchor) return;
    pendingAnchor = anchor;
    editingAnnotation = existing;
    const dialog = byId('annotation-editor-dialog');
    byId('annotation-editor-title').textContent = existing ? '编辑笔记' : '添加笔记';
    byId('annotation-context').textContent = displayQuote(anchor.quote || quoteFor(anchor)) || '当前段落';
    byId('annotation-note').value = existing?.note || '';
    byId('annotation-delete').hidden = !existing;
    if (!dialog.open) openReadingDialog(dialog);
    byId('annotation-note').focus();
  };
  const drawAnnotations = () => {
    const list = byId('annotations-list');
    if (!list) return;
    list.replaceChildren();
    const annotations = activeRecords().sort((a, b) => (b.updatedAt || b.createdAt || 0) - (a.updatedAt || a.createdAt || 0));
    if (!annotations.length) {
      const empty = document.createElement('li');
      empty.className = 'annotation-empty';
      empty.textContent = '选中文本后添加笔记，或为当前段落留下附注。';
      list.append(empty);
      return;
    }
    annotations.forEach(annotation => {
      const item = document.createElement('li');
      item.className = 'annotation-row';
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'annotation-link';
      const chapter = state.book?.chapters?.[annotation.chapter]?.title || '已记录位置';
      const title = document.createElement('span');
      title.className = 'annotation-chapter';
      title.textContent = chapter;
      const quote = document.createElement('strong');
      quote.textContent = displayQuote(annotation.quote || '当前段落');
      button.append(title, quote);
      if (annotation.note) {
        const note = document.createElement('span');
        note.className = 'annotation-note-text';
        note.textContent = annotation.note;
        button.append(note);
      }
      button.addEventListener('click', () => {
        byId('annotations-dialog').close();
        jump(annotation.chapter, annotation.start.paragraph, 0);
        requestAnimationFrame(() => content().querySelector('[data-paragraph="' + annotation.start.paragraph + '"]')?.scrollIntoView({ block: 'center' }));
      });
      item.append(button);
      const edit = document.createElement('button');
      edit.type = 'button';
      edit.className = 'annotation-edit';
      edit.textContent = '编辑';
      edit.setAttribute('aria-label', '编辑笔记 ' + displayQuote(annotation.quote || '当前段落'));
      edit.addEventListener('click', () => openEditor(annotation, annotation));
      item.append(edit);
      list.append(item);
    });
  };
  const saveEditor = () => {
    if (!pendingAnchor) return;
    const now = Date.now();
    const record = {
      ...(editingAnnotation || {}),
      id: editingAnnotation?.id || makeId(),
      chapter: pendingAnchor.chapter,
      start: pendingAnchor.start,
      end: pendingAnchor.end,
      quote: pendingAnchor.quote || quoteFor(pendingAnchor),
      note: byId('annotation-note').value.trim(),
      createdAt: editingAnnotation?.createdAt || now,
      updatedAt: now
    };
    if (!saveRecord(record)) return;
    byId('annotation-editor-dialog').close();
    editingAnnotation = null;
    renderAnnotations();
    drawAnnotations();
    announce(record.note ? '笔记已保存。' : '划线已保存。');
  };
  const deleteEditor = () => {
    if (!editingAnnotation || !saveRecord({ ...editingAnnotation, deleted: true, updatedAt: Date.now() })) return;
    byId('annotation-editor-dialog').close();
    editingAnnotation = null;
    renderAnnotations();
    drawAnnotations();
    announce('笔记已删除。');
  };

  window.renderAnnotations = () => {
    if (!state.reading || !state.book || !content()) return;
    painting = true;
    clearAnnotationMarks();
    const annotations = activeRecords().filter(annotation => annotation.chapter === state.chapter && annotation.start && annotation.end);
    content().querySelectorAll('[data-paragraph]').forEach(paragraph => paintParagraph(paragraph, rangesFor(paragraph, annotations)));
    if (byId('annotations-dialog').open) drawAnnotations();
    setTimeout(() => { painting = false; }, 0);
  };

  new MutationObserver(() => {
    if (painting || !state.reading) return;
    clearTimeout(repaintTimer);
    repaintTimer = setTimeout(() => window.renderAnnotations(), 0);
  }).observe(content(), { childList: true, subtree: true, characterData: true });

  document.addEventListener('selectionchange', () => {
    clearTimeout(selectionTimer);
    selectionTimer = setTimeout(placeSelectionButton, 40);
  });
  document.addEventListener('pointerdown', event => {
    if (!selectionButton().contains(event.target)) hideSelectionButton();
  });
  selectionButton().addEventListener('pointerdown', event => event.preventDefault());
  selectionButton().addEventListener('click', () => openEditor(pendingAnchor));
  byId('annotations-button').addEventListener('click', () => {
    hideSelectionButton();
    drawAnnotations();
    openReadingDialog(byId('annotations-dialog'));
  });
  byId('note-current-paragraph').addEventListener('click', () => openEditor(currentParagraphAnchor()));
  byId('annotation-save').addEventListener('click', saveEditor);
  byId('annotation-delete').addEventListener('click', deleteEditor);
  byId('annotation-editor-dialog').addEventListener('close', () => { pendingAnchor = null; editingAnnotation = null; });
  window.addEventListener('resize', placeSelectionButton, { passive: true });
})();
