import { node, setPressed, sizeLabel } from '../app/dom.js';
import { candidateAtEnd, layoutDocument, summaryFor } from './projection.js';

function renderLine(line) {
  return node('p', {
    className: 'proof-line',
    text: line.value || ' ',
    attrs: {
      'data-line': line.index + 1,
      'data-from': line.from,
      'data-to': line.to
    }
  });
}

// 小节正文骨架：只包含正式正文行，候选待确认行由候选区定点维护。
// 候选连续切换时这些 article 与 .proof-line 节点保持同一引用，
// 因而其他正文节点、读者选区和滚动位置都不会被整组替换带走。
function renderPageSkeleton(page) {
  const body = node('div', { className: 'proof-body' }, page.lines.map(renderLine));
  return node('article', {
    className: 'proof-page',
    attrs: { 'data-section': page.id, 'data-revision': page.revision }
  }, [
    node('header', { className: 'proof-page-heading' }, [
      node('h3', { text: page.title }),
      node('span', { className: 'proof-revision', text: '修订 ' + page.revision })
    ]),
    body
  ]);
}

function jumpIn(host, id, line) {
  const page = [...host.children].find((entry) => entry.dataset.section === id);
  if (!page) return false;
  const target = line ? page.querySelector('[data-line="' + line + '"]') : page;
  if (!target) return false;
  host.scrollTop = target.offsetTop - host.offsetTop;
  return true;
}

function pressStatus(pinned, summary) {
  const revision = Math.max(...Object.values(summary.revisions));
  return (pinned ? '已固定' : '跟随编辑') + ' · 修订 ' + revision + ' · '
    + sizeLabel(summary.pageCount, '页') + ' · ' + sizeLabel(summary.glyphs, '字');
}

export class ProofPanes {
  #draftHost;
  #formalHost;
  #indicator;
  #pin;
  #pinned = null;

  constructor({ draft, formal, indicator, pin }) {
    this.#draftHost = draft;
    this.#formalHost = formal;
    this.#indicator = indicator;
    this.#pin = pin;
    this.reset();
  }

  reset() {
    this.#pinned = null;
    setPressed(this.#pin, false);
    this.#pin.textContent = '固定定稿校样';
  }

  // 仅在首次渲染或小节集合/顺序变化时重建全部页面骨架；
  // 同一长卷内连续换候选始终走节点复用路径。
  #syncSkeletons(layout) {
    const host = this.#draftHost;
    const children = [...host.children];
    const sameShape = children.length === layout.length
      && layout.every((page, index) => children[index]?.getAttribute('data-section') === page.id);
    if (!sameShape) {
      host.replaceChildren(...layout.map(renderPageSkeleton));
      return;
    }
    layout.forEach((page, index) => {
      const article = children[index];
      const revision = String(page.revision);
      if (article.getAttribute('data-revision') !== revision) {
        article.setAttribute('data-revision', revision);
        const revisionTag = article.querySelector('.proof-revision');
        if (revisionTag) revisionTag.textContent = '修订 ' + page.revision;
      }
      const title = article.querySelector('.proof-page-heading h3');
      if (title && title.textContent !== page.title) title.textContent = page.title;
    });
  }

  // 只刷新当前候选所属小节页内的候选区域；返回实际写入的轮次身份。
  #paintCandidate(id, candidate) {
    const text = candidate?.text ? String(candidate.text) : '';
    const currentLine = this.#draftHost.querySelector('.proof-candidate-line');
    if (!text) {
      if (currentLine) currentLine.remove();
      return { painted: false, roundId: null, roundSerial: null };
    }

    const page = [...this.#draftHost.children].find((entry) => entry.dataset.section === id);
    if (!page) return { painted: false, roundId: candidate?.roundId ?? null, roundSerial: candidate?.roundSerial ?? null };

    let line = page.querySelector('.proof-candidate-line');
    let mark;
    if (!line) {
      mark = node('mark', { className: 'proof-candidate', attrs: { 'data-candidate-mark': '1' } });
      line = node('p', {
        className: 'proof-candidate-line',
        attrs: { 'data-candidate-region': '1' }
      }, [
        node('span', { text: '待确认 ' }),
        mark
      ]);
      page.querySelector('.proof-body').append(line);
    } else {
      mark = line.querySelector('.proof-candidate');
    }

    if (mark.textContent !== text) mark.textContent = text;
    const roundId = candidate.roundId ? String(candidate.roundId) : '';
    const roundSerial = candidate.roundSerial == null ? '' : String(candidate.roundSerial);
    mark.setAttribute('data-round-id', roundId);
    mark.setAttribute('data-round-serial', roundSerial);
    line.setAttribute('data-section', id);
    line.setAttribute('data-round-id', roundId);
    line.setAttribute('data-round-state', 'presented');

    // 候选同一时刻只属于一个小节：收掉可能残留在其他页面的候选行。
    for (const other of this.#draftHost.querySelectorAll('.proof-candidate-line')) {
      if (other !== line) other.remove();
    }

    return {
      painted: true,
      roundId: candidate.roundId ?? null,
      roundSerial: candidate.roundSerial ?? null
    };
  }

  renderCandidate(sections, id, candidate) {
    const startedAt = performance.now();
    const layout = candidateAtEnd(sections, id, candidate);
    this.#syncSkeletons(layout);
    const paint = this.#paintCandidate(id, candidate);
    const text = this.#draftHost.querySelector('.proof-candidate')?.textContent || '';
    const paragraphCount = this.#draftHost.querySelectorAll('.proof-line').length;
    return {
      workMs: performance.now() - startedAt,
      text,
      paragraphCount,
      roundId: paint.roundId,
      roundSerial: paint.roundSerial
    };
  }

  renderFormal(sections) {
    const layout = layoutDocument(sections);
    const current = summaryFor(sections, layout);
    if (!this.#pinned) {
      const fragment = document.createDocumentFragment();
      for (const page of layout) fragment.append(renderPageSkeleton(page));
      this.#formalHost.replaceChildren(fragment);
    }
    this.#indicator.textContent = pressStatus(Boolean(this.#pinned), current);
  }

  togglePin(sections) {
    this.#pinned = this.#pinned ? null : sections;
    setPressed(this.#pin, Boolean(this.#pinned));
    this.#pin.textContent = this.#pinned ? '恢复跟随' : '固定定稿校样';
    this.renderFormal(sections);
    return Boolean(this.#pinned);
  }

  jumpFormal(id, line) {
    return jumpIn(this.#formalHost, id, line);
  }

  jumpCandidate(id, line) {
    return jumpIn(this.#draftHost, id, line);
  }
}
