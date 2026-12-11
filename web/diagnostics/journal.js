import { relativeTime } from './clock.js';
import { CandidateRoundLedger } from './rounds.js';

function trim(buffer, limit) {
  const overflow = buffer.length - limit;
  if (overflow > 0) buffer.splice(0, overflow);
}

export class InputJournal {
  #clock;
  #events = [];
  #frames = [];
  #markers = [];
  #listeners = new Set();
  #serial = 0;
  #limit;
  #windowStarted;
  #rounds = new CandidateRoundLedger();

  constructor(clock, limit = 600) {
    this.#clock = clock;
    this.#limit = limit;
    this.#windowStarted = clock.now();
  }

  get changes() {
    return this.#events.length;
  }

  get frames() {
    return this.#frames.length;
  }

  get roundLedger() {
    return this.#rounds;
  }

  subscribe(listener) {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }

  signal(kind, item) {
    for (const listener of this.#listeners) listener(kind, item);
  }

  record(event) {
    const row = {
      ...event,
      serial: ++this.#serial,
      atMs: this.#clock.now(),
      browserMs: relativeTime(this.#clock.origin, event.browserStamp)
    };
    const round = this.#rounds.registerEvent(row);
    if (round) row.roundId = round.id;
    const frozen = Object.freeze(row);
    this.#events.push(frozen);
    trim(this.#events, this.#limit);
    this.signal('event', frozen);
    return frozen;
  }

  claimFrame(pending, layout, times, meta = {}) {
    if (pending.length === 0) return;
    const atMs = this.#clock.now();
    this.#rounds.reconcileFlush({
      paintedId: layout?.roundId ?? null,
      paintedSerial: layout?.roundSerial ?? null,
      paintedText: layout?.text || '',
      batch: pending,
      atMs,
      frame: times,
      clearReason: meta.reason || null
    });
    for (const row of pending) {
      const round = row.roundId ? this.#rounds.getById(row.roundId) : this.#rounds.getBySerial(row.serial);
      const frame = Object.freeze({
        event: row.serial,
        section: row.section,
        session: row.session,
        roundId: row.roundId || round?.id || null,
        candidate: row.value,
        rendered: layout.text,
        status: round ? round.statusLabel : '已呈现',
        roundState: round ? round.state : null,
        paragraphs: layout.paragraphCount,
        fromEventMs: Math.max(0, Math.round((times.callbackMs - row.atMs) * 100) / 100),
        ...times
      });
      this.#frames.push(frame);
      this.signal('frame', frame);
    }
    trim(this.#frames, this.#limit);
  }

  mark(section, label, range) {
    const marker = Object.freeze({
      section: section.id,
      revision: section.revision,
      label: String(label).trim(),
      range: { ...range },
      atMs: this.#clock.now()
    });
    this.#markers.push(marker);
    trim(this.#markers, 80);
    this.signal('marker', marker);
    return marker;
  }

  latestCandidate() {
    return this.#events.findLast((entry) => entry.type === 'compositionupdate' && entry.value);
  }

  recent(limit = 40) {
    return this.#events.slice(-limit).reverse();
  }

  allEvents() {
    return this.#events.slice();
  }

  rounds() {
    return this.#rounds.snapshot();
  }

  roundCounts() {
    return this.#rounds.counts();
  }

  roundForSerial(serial) {
    return this.#rounds.snapshot().find((round) => round.serial === serial) || null;
  }

  clear() {
    this.#events.length = 0;
    this.#frames.length = 0;
    this.#markers.length = 0;
    this.#rounds.clear();
    this.#clock.reset();
    this.#windowStarted = this.#clock.now();
    this.signal('clear', null);
  }

  recording() {
    return {
      schema: 1,
      windows: [{
        fromMs: this.#windowStarted,
        throughMs: this.#clock.now(),
        markers: this.#markers.slice()
      }],
      events: this.allEvents(),
      frames: this.#frames.slice(),
      rounds: this.#rounds.snapshot(),
      roundCounts: this.#rounds.counts(),
      browserEntries: this.#clock.list()
    };
  }

  sectionHandoff(manuscript) {
    const active = manuscript.active;
    const events = this.#events.filter((entry) => entry.session !== null);
    return {
      document: manuscript.id,
      sections: [{
        section: active.id,
        title: active.title,
        changes: events.map((row) => ({
          phase: row.type,
          text: row.value,
          session: row.session,
          roundId: row.roundId || null,
          atMs: row.atMs
        }))
      }]
    };
  }
}
