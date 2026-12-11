import { node, replaceList } from '../app/dom.js';
import { RoundStateLabel } from './rounds.js';

const REASON_LABELS = {
  cancel: '合成取消',
  'empty-update': '空候选清空',
  commit: '确认收尾',
  clear: '清空'
};

function timing(value) {
  return value == null ? '' : value.toFixed(2) + ' ms';
}

function roundRow(round) {
  const metaParts = [
    '第 ' + round.ordinal + ' 轮',
    round.section || '未知小节',
    '事件 #' + (round.serial ?? '—'),
    '合成会话 ' + (round.session ?? '—'),
    round.atMs.toFixed(1) + ' ms'
  ];
  const outcomeParts = [RoundStateLabel[round.state] || round.state];
  if (round.state === 'presented') {
    if (round.fromEventMs != null) outcomeParts.push('候选到帧 ' + timing(round.fromEventMs));
    if (round.workMs != null) outcomeParts.push('DOM 写入 ' + timing(round.workMs));
    if (round.frameEventSerial != null) outcomeParts.push('帧关联 #' + round.frameEventSerial);
  } else if (round.state === 'superseded') {
    outcomeParts.push(round.replacedBy ? '被 ' + round.replacedBy + '（' + (round.replacedByText || '新候选') + '）顶替' : '被更新候选顶替');
  } else if (round.state === 'canceled') {
    outcomeParts.push(REASON_LABELS[round.cancelReason] || '取消');
  } else if (round.state === 'committed') {
    outcomeParts.push(REASON_LABELS[round.cancelReason] || '已确认并进入正式校样');
  } else {
    outcomeParts.push('等待下一帧写入候选区');
  }
  return node('li', {
    className: 'round-row',
    attrs: {
      'data-round-id': round.id,
      'data-round-state': round.state,
      'data-round-serial': String(round.serial ?? '')
    }
  }, [
    node('div', { className: 'round-row-head' }, [
      node('strong', { className: 'round-text', text: round.text || '—' }),
      node('span', { className: 'round-state round-state-' + round.state, text: round.statusLabel || RoundStateLabel[round.state] || round.state })
    ]),
    node('small', { className: 'round-meta', text: metaParts.join(' · ') }),
    node('small', { className: 'round-outcome', text: outcomeParts.join(' · ') })
  ]);
}

export class RoundLedgerPanel {
  #journal;
  #ui;
  #frame = 0;

  constructor(journal, ui) {
    this.#journal = journal;
    this.#ui = ui;
    journal.subscribe((kind) => {
      if (kind === 'clear' || kind === 'event' || kind === 'frame') this.request();
    });
    this.render();
  }

  request() {
    if (this.#frame) return;
    this.#frame = requestAnimationFrame(() => {
      this.#frame = 0;
      this.render();
    });
  }

  render() {
    const rounds = this.#journal.rounds();
    const counts = this.#journal.roundCounts();
    this.#ui.roundSummary.textContent = rounds.length
      ? '共 ' + rounds.length + ' 轮候选 · 真正呈现 ' + counts.presented
        + ' · 呈现前被替换 ' + counts.superseded
        + ' · 已取消 ' + counts.canceled
        + (counts.committed ? ' · 已确认 ' + counts.committed : '')
        + (counts.pending ? ' · 待呈现 ' + counts.pending : '')
      : '连续换候选后，这里逐轮列出真正呈现、被替换或取消的候选；同字轮次按轮次编号分开。';
    replaceList(this.#ui.rounds, rounds.slice().reverse(), roundRow,
      '在长卷校本正文连续切换候选后，逐轮台账会出现在这里。');
  }
}
