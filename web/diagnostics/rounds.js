// 候选轮次台账：把每一次候选出现（通常对应一次 compositionupdate）
// 记录为独立轮次。轮次身份来自单调递增的 round id 与事件 serial，
// 因此连续两轮候选文字相同也能分别复查。
//
// 状态口径：
// - pending：已出现，但还没有任何一帧真正写入候选校样；
// - presented：该轮候选被某一帧的候选区实际渲染（按轮次身份对账，不按文字）；
// - superseded：在自己落帧之前被更新的候选轮次顶替（同一帧合并写入时只渲染最新一轮）；
// - canceled：候选在落帧前被取消/清空（空 compositionupdate 或空 compositionend）；
// - committed：末轮在落帧前直接被确认（compositionend 带文字），进入正式校样。

export const RoundState = Object.freeze({
  PENDING: 'pending',
  PRESENTED: 'presented',
  SUPERSEDED: 'superseded',
  CANCELED: 'canceled',
  COMMITTED: 'committed'
});

export const RoundStateLabel = Object.freeze({
  pending: '待呈现',
  presented: '真正呈现',
  superseded: '呈现前被替换',
  canceled: '已取消',
  committed: '已确认'
});

const CLOSE_REASONS = new Set(['cancel', 'empty-update', 'commit', 'clear']);

function cloneRound(round) {
  return { ...round };
}

export class CandidateRoundLedger {
  #rounds = [];
  #bySerial = new Map();
  #byId = new Map();
  #seq = 0;

  /**
   * 从一条已记录的输入事件登记候选轮次。
   * 只有带非空文字的 compositionstart/compositionupdate 才算一轮候选；
   * 空文字是清空/取消信号，由帧对账处理。
   * 返回内部轮次记录（调用方不要持有后修改）。
   */
  registerEvent(row) {
    if (!row || (row.type !== 'compositionupdate' && row.type !== 'compositionstart')) return null;
    const text = typeof row.value === 'string' ? row.value : '';
    if (!text) return null;
    const id = 'round-' + (++this.#seq);
    const round = {
      id,
      ordinal: this.#seq,
      serial: row.serial ?? null,
      session: row.session ?? null,
      section: row.section ?? null,
      origin: row.type,
      text,
      atMs: Number.isFinite(row.atMs) ? row.atMs : 0,
      state: RoundState.PENDING,
      statusLabel: RoundStateLabel.pending,
      presentedAtMs: null,
      frameEventSerial: null,
      fromEventMs: null,
      workMs: null,
      paragraphCount: null,
      replacedBy: null,
      replacedByText: null,
      canceledAtMs: null,
      cancelReason: null
    };
    this.#rounds.push(round);
    if (row.serial != null) this.#bySerial.set(row.serial, round);
    this.#byId.set(id, round);
    return round;
  }

  get size() {
    return this.#rounds.length;
  }

  getById(id) {
    return this.#byId.get(id) || null;
  }

  getBySerial(serial) {
    return this.#bySerial.get(serial) || null;
  }

  snapshot() {
    return this.#rounds.map(cloneRound);
  }

  counts() {
    const counts = { pending: 0, presented: 0, superseded: 0, canceled: 0, committed: 0 };
    for (const round of this.#rounds) counts[round.state] += 1;
    return counts;
  }

  clear() {
    this.#rounds.length = 0;
    this.#bySerial.clear();
    this.#byId.clear();
    this.#seq = 0;
  }

  #markPresented(round, atMs, frame) {
    round.state = RoundState.PRESENTED;
    round.statusLabel = RoundStateLabel.presented;
    round.presentedAtMs = atMs;
    round.frameEventSerial = frame?.eventSerial ?? round.serial;
    if (frame) {
      if (Number.isFinite(frame.fromEventMs)) round.fromEventMs = frame.fromEventMs;
      if (Number.isFinite(frame.workMs)) round.workMs = frame.workMs;
      if (Number.isFinite(frame.paragraphCount)) round.paragraphCount = frame.paragraphCount;
    }
  }

  #markSuperseded(round, newer, atMs) {
    if (round.state !== RoundState.PENDING) return;
    round.state = RoundState.SUPERSEDED;
    round.statusLabel = RoundStateLabel.superseded;
    round.replacedBy = newer ? newer.id : null;
    round.replacedByText = newer ? newer.text : null;
    round.canceledAtMs = atMs;
  }

  #markCanceled(round, atMs, reason) {
    if (round.state !== RoundState.PENDING) return;
    round.state = RoundState.CANCELED;
    round.statusLabel = RoundStateLabel.canceled;
    round.canceledAtMs = atMs;
    round.cancelReason = CLOSE_REASONS.has(reason) ? reason : 'cancel';
  }

  #markCommitted(round, atMs, reason) {
    if (round.state !== RoundState.PENDING) return;
    round.state = RoundState.COMMITTED;
    round.statusLabel = RoundStateLabel.committed;
    round.canceledAtMs = atMs;
    round.cancelReason = CLOSE_REASONS.has(reason) ? reason : 'commit';
  }

  /**
   * 用一次 rAF/即时落帧的实际渲染结果对账一批待关联事件。
   *
   * outcome:
   *   paintedId / paintedSerial：本次 DOM 写入实际渲染的候选轮次身份；
   *   paintedText：实际写入候选区的文字（空串表示候选区被收掉）；
   *   batch：本次帧关联携带的事件行（journal 行，含 serial）；
   *   atMs：对账时钟时刻；
   *   frame：帧计时信息；
   *   clearReason：空渲染时的清空原因（cancel / empty-update / commit ...）。
   *
   * 同一批里若只渲染最新一轮：更老的 pending 轮次记为被紧邻的下一轮顶替；
   * 若本次渲染为空（取消/清空），批次内轮次按顺序形成顶替链，
   * 最新一轮记为取消——这样被快速切换掉的候选也逐轮留有结论。
   */
  reconcileFlush(outcome) {
    const {
      paintedId = null,
      paintedSerial = null,
      paintedText = '',
      batch = [],
      atMs = 0,
      frame = null,
      clearReason = null
    } = outcome || {};

    const batchRounds = [];
    for (const row of batch) {
      const round = row && row.serial != null ? this.#bySerial.get(row.serial) : null;
      if (round && round.state === RoundState.PENDING) batchRounds.push(round);
    }

    let painted = paintedId ? this.#byId.get(paintedId) : null;
    if (!painted && paintedSerial != null) painted = this.#bySerial.get(paintedSerial);
    // 渲染身份缺失但文字已知时，按文字 + 批次顺序找回最新匹配轮次。
    if ((!painted || painted.state !== RoundState.PENDING) && paintedText) {
      for (let i = batchRounds.length - 1; i >= 0; i -= 1) {
        if (batchRounds[i].text === paintedText) {
          painted = batchRounds[i];
          break;
        }
      }
    }

    const summary = { presented: [], superseded: [], canceled: [], committed: [] };

    if (painted && painted.state === RoundState.PENDING && paintedText) {
      const paintedIndex = batchRounds.indexOf(painted);
      const frameInfo = { ...(frame || {}), eventSerial: frame?.eventSerial ?? painted.serial };
      this.#markPresented(painted, atMs, frameInfo);
      summary.presented.push(painted.id);

      if (paintedIndex >= 0) {
        for (let i = 0; i < paintedIndex; i += 1) {
          this.#markSuperseded(batchRounds[i], batchRounds[i + 1] || painted, atMs);
          summary.superseded.push(batchRounds[i].id);
        }
        // 防御：身份与批次顺序不一致时，晚于渲染轮的 pending 轮也按被顶替处理。
        for (let i = paintedIndex + 1; i < batchRounds.length; i += 1) {
          this.#markSuperseded(batchRounds[i], painted, atMs);
          summary.superseded.push(batchRounds[i].id);
        }
      } else {
        // 渲染轮不在本批（例如由当前会话快照触发的重绘）：其余批次轮次仍按顶替链结算。
        for (let i = 0; i < batchRounds.length; i += 1) {
          const newer = batchRounds[i + 1] || painted;
          this.#markSuperseded(batchRounds[i], newer, atMs);
          summary.superseded.push(batchRounds[i].id);
        }
      }
      return summary;
    }

    // 候选区被收掉：批次内未呈现的轮次形成“被下一轮顶替 → 最新一轮终局”的链。
    for (let i = 0; i < batchRounds.length; i += 1) {
      const round = batchRounds[i];
      if (i < batchRounds.length - 1) {
        this.#markSuperseded(round, batchRounds[i + 1], atMs);
        summary.superseded.push(round.id);
      } else if (clearReason === 'commit') {
        this.#markCommitted(round, atMs, clearReason);
        summary.committed.push(round.id);
      } else {
        this.#markCanceled(round, atMs, clearReason);
        summary.canceled.push(round.id);
      }
    }
    return summary;
  }
}
