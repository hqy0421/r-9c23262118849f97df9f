export class FrameConductor {
  #clock;
  #journal;
  #render;
  #pending = [];
  #frame = 0;
  #read = () => null;
  #meta = {};

  constructor(clock, journal, render) {
    this.#clock = clock;
    this.#journal = journal;
    this.#render = render;
  }

  request(readCandidate, event, meta = {}) {
    this.#read = readCandidate;
    this.#meta = meta || {};
    if (event) this.#pending.push(event);
    if (!this.#frame) this.#frame = requestAnimationFrame((stamp) => this.flush(stamp));
  }

  flush(frameStamp = performance.now()) {
    if (this.#frame) cancelAnimationFrame(this.#frame);
    this.#frame = 0;
    const renderedAt = performance.now();
    const pending = this.#pending.splice(0);
    const meta = this.#meta;
    this.#meta = {};
    const result = this.#render(this.#read());
    this.#journal.claimFrame(pending, result, this.#clock.frame(renderedAt, frameStamp, result.workMs), meta);
    return result;
  }

  // 取消/清空候选时不等下一帧：立刻把当前批次与候选区写入并完成轮次对账，
  // 保证待确认文字在取消当刻收掉、被合并掉的轮次也有结论。
  flushNow() {
    return this.flush(performance.now());
  }

  reset(readCandidate) {
    if (this.#frame) cancelAnimationFrame(this.#frame);
    this.#frame = 0;
    this.#pending.length = 0;
    this.#meta = {};
    this.#read = readCandidate;
  }
}
