(function (root) {
  'use strict';

  function escHtml(str) {
    return String(str == null ? '' : str)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  function isSafeUrl(url) {
    const trimmed = String(url || '').trim().toLowerCase();
    return trimmed.startsWith('https://') || trimmed.startsWith('http://') || trimmed.startsWith('mailto:');
  }

  function renderInline(escapedLine) {
    // 1. Protect inline code spans first
    const codeTokens = [];
    let s = escapedLine.replace(/`([^`\n]+)`/g, function (_m, inner) {
      const idx = codeTokens.length;
      codeTokens.push('<code>' + inner + '</code>');
      return '\u0000IC' + idx + '\u0000';
    });

    // 2. Markdown links [label](url) — protect into link tokens so bare-URL matcher never double-links
    const linkTokens = [];
    s = s.replace(/\[([^\]]+)\]\(([^)\s]+)\)/g, function (_m, label, rawUrl) {
      const unescapedUrl = rawUrl.replace(/&amp;/g, '&');
      if (!isSafeUrl(unescapedUrl)) {
        return label + ' (' + rawUrl + ')';
      }
      const idx = linkTokens.length;
      linkTokens.push('<a href="' + rawUrl + '" target="_blank" rel="noopener noreferrer">' + label + '</a>');
      return '\u0000LK' + idx + '\u0000';
    });

    // 3. Auto-link bare http(s):// URLs
    s = s.replace(/(https?:\/\/[^\s<>"'`\u0000]+)/g, function (match) {
      // Strip trailing punctuation like .,;:)
      let url = match;
      let trailing = '';
      while (/[.,;:!?)]$/.test(url)) {
        trailing = url.slice(-1) + trailing;
        url = url.slice(0, -1);
      }
      if (!url) return match;
      const idx = linkTokens.length;
      linkTokens.push('<a href="' + url + '" target="_blank" rel="noopener noreferrer">' + url + '</a>');
      return '\u0000LK' + idx + '\u0000' + trailing;
    });

    // 4. Bold, italic, strikethrough
    s = s.replace(/\*\*([^*\n]+)\*\*/g, '<strong>$1</strong>');
    s = s.replace(/~~([^~\n]+)~~/g, '<del>$1</del>');
    s = s.replace(/(^|[^*])\*([^*\n]+)\*(?!\*)/g, '$1<em>$2</em>');

    // 5. Restore link and inline-code tokens
    s = s.replace(/\u0000LK(\d+)\u0000/g, function (_m, idx) { return linkTokens[Number(idx)]; });
    s = s.replace(/\u0000IC(\d+)\u0000/g, function (_m, idx) { return codeTokens[Number(idx)]; });
    return s;
  }

  function render(rawText) {
    const src = String(rawText == null ? '' : rawText).replace(/\r\n/g, '\n');
    if (!src.trim()) return '';

    // Extract fenced code blocks into placeholders before escaping/parsing
    const blocks = [];
    const withPlaceholders = src.replace(/```([a-zA-Z0-9_-]*)\n([\s\S]*?)```/g, function (_m, _lang, code) {
      const idx = blocks.length;
      const trimmedCode = code.replace(/\n$/, '');
      blocks.push(
        '<div class="md-code-wrap">' +
          '<button type="button" class="md-code-copy" title="复制代码块">复制</button>' +
          '<pre><code>' + escHtml(trimmedCode) + '</code></pre>' +
        '</div>'
      );
      return '\n\u0000CB' + idx + '\u0000\n';
    });

    const lines = withPlaceholders.split('\n');
    const out = [];
    let listType = null; // 'ul' | 'ol'

    function closeList() {
      if (listType) {
        out.push('</' + listType + '>');
        listType = null;
      }
    }

    for (let i = 0; i < lines.length; i++) {
      const rawLine = lines[i];
      const trimmed = rawLine.trim();

      // Code block placeholder
      const cbMatch = trimmed.match(/^\u0000CB(\d+)\u0000$/);
      if (cbMatch) {
        closeList();
        out.push(blocks[Number(cbMatch[1])]);
        continue;
      }

      if (!trimmed) {
        closeList();
        continue;
      }

      // Horizontal rule
      if (/^([-*_])\1{2,}$/.test(trimmed)) {
        closeList();
        out.push('<hr class="md-hr" />');
        continue;
      }

      // Headings (# / ## / ###)
      const hMatch = rawLine.match(/^\s*(#{1,3})\s+(.+)$/);
      if (hMatch) {
        closeList();
        const level = hMatch[1].length;
        out.push('<h' + (level + 2) + ' class="md-h' + level + '">' + renderInline(escHtml(hMatch[2].trim())) + '</h' + (level + 2) + '>');
        continue;
      }

      // Blockquote
      const bqMatch = rawLine.match(/^\s*>\s?(.*)$/);
      if (bqMatch) {
        closeList();
        out.push('<blockquote class="md-quote">' + renderInline(escHtml(bqMatch[1])) + '</blockquote>');
        continue;
      }

      // Task list item (- [ ] / - [x])
      const taskMatch = rawLine.match(/^\s*[-*]\s+\[([ xX])\]\s+(.+)$/);
      if (taskMatch) {
        if (listType !== 'ul') {
          closeList();
          out.push('<ul class="md-list md-task-list">');
          listType = 'ul';
        }
        const checked = taskMatch[1].toLowerCase() === 'x';
        out.push('<li class="md-task"><span class="md-check">' + (checked ? '☑' : '☐') + '</span><span>' + renderInline(escHtml(taskMatch[2])) + '</span></li>');
        continue;
      }

      // Unordered list
      const ulMatch = rawLine.match(/^\s*[-*]\s+(.+)$/);
      if (ulMatch) {
        if (listType !== 'ul') {
          closeList();
          out.push('<ul class="md-list">');
          listType = 'ul';
        }
        out.push('<li>' + renderInline(escHtml(ulMatch[1])) + '</li>');
        continue;
      }

      // Ordered list
      const olMatch = rawLine.match(/^\s*\d+\.\s+(.+)$/);
      if (olMatch) {
        if (listType !== 'ol') {
          closeList();
          out.push('<ol class="md-list">');
          listType = 'ol';
        }
        out.push('<li>' + renderInline(escHtml(olMatch[1])) + '</li>');
        continue;
      }

      closeList();
      out.push('<p class="md-p">' + renderInline(escHtml(rawLine)) + '</p>');
    }

    closeList();
    return out.join('');
  }

  const api = {
    render: render
  };

  root.Arkive = root.Arkive || {};
  root.Arkive.markdown = api;
  if (typeof module !== 'undefined' && module.exports) {
    module.exports = api;
  }
})(typeof window !== 'undefined' ? window : globalThis);
