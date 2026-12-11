import test from 'node:test';
import assert from 'node:assert/strict';
import { CandidateRoundLedger, RoundState } from '../web/diagnostics/rounds.js';
import { InputJournal } from '../web/diagnostics/journal.js';

const fakeClock = {
  origin: 0,
  now: (() => { let t = 100; return () => { t += 10; return t; }; })(),
  reset() {},
  list: () => [],
  frame: (renderedAt, frameStamp, workMs) => ({
    callbackMs: 12, frameMs: 11, renderMs: renderedAt, workMs
  })
};

function updateRow(serial, value, session = 1, section = 'long') {
  return {
    serial, type: 'compositionupdate', inputType: '', value, native: true,
    browserStamp: 0, composing: true, session, section, revision: 0,
    range: { start: 4, end: 4, direction: 'none' }
  };
}

test('identical candidate text in consecutive rounds keeps distinct round identities', () => {
  const ledger = new CandidateRoundLedger();
  const first = ledger.registerEvent(updateRow(1, '山'));
  const second = ledger.registerEvent(updateRow(2, '山'));
  assert.notEqual(first.id, second.id);
  assert.equal(first.ordinal, 1);
  assert.equal(second.ordinal, 2);
  assert.deepEqual(ledger.snapshot().map((round) => [round.id, round.serial, round.text]), [
    ['round-1', 1, '山'],
    ['round-2', 2, '山']
  ]);
});

test('coalesced updates paint only the newest round and older rounds are superseded', () => {
  const ledger = new CandidateRoundLedger();
  const a = ledger.registerEvent(updateRow(1, '山'));
  const b = ledger.registerEvent(updateRow(2, '河'));
  const c = ledger.registerEvent(updateRow(3, '川'));
  const batch = [updateRow(1, '山'), updateRow(2, '河'), updateRow(3, '川')];
  const summary = ledger.reconcileFlush({
    paintedId: c.id, paintedSerial: 3, paintedText: '川', batch, atMs: 50,
    frame: { eventSerial: 3, fromEventMs: 2.4, workMs: 0.2, paragraphCount: 353 }
  });
  assert.deepEqual(summary.presented, ['round-3']);
  assert.deepEqual(summary.superseded, ['round-1', 'round-2']);
  const view = Object.fromEntries(ledger.snapshot().map((round) => [round.id, round]));
  assert.equal(view[a.id].state, RoundState.SUPERSEDED);
  assert.equal(view[a.id].replacedBy, b.id);
  assert.equal(view[b.id].state, RoundState.SUPERSEDED);
  assert.equal(view[b.id].replacedBy, c.id);
  assert.equal(view[c.id].state, RoundState.PRESENTED);
  assert.equal(view[c.id].frameEventSerial, 3);
  assert.equal(view[c.id].paragraphCount, 353);
  assert.deepEqual(ledger.counts(), { pending: 0, presented: 1, superseded: 2, canceled: 0, committed: 0 });
});

test('cancel before any frame settles the chain: older replaced, newest canceled', () => {
  const ledger = new CandidateRoundLedger();
  const a = ledger.registerEvent(updateRow(1, '山'));
  const b = ledger.registerEvent(updateRow(2, '河'));
  const c = ledger.registerEvent(updateRow(3, '川'));
  const batch = [updateRow(1, '山'), updateRow(2, '河'), updateRow(3, '川')];
  const summary = ledger.reconcileFlush({
    paintedText: '', batch, atMs: 60, clearReason: 'cancel'
  });
  assert.deepEqual(summary.superseded, ['round-1', 'round-2']);
  assert.deepEqual(summary.canceled, ['round-3']);
  const view = Object.fromEntries(ledger.snapshot().map((round) => [round.id, round]));
  assert.equal(view[a.id].state, 'superseded');
  assert.equal(view[b.id].replacedBy, c.id);
  assert.equal(view[c.id].state, 'canceled');
  assert.equal(view[c.id].cancelReason, 'cancel');
  assert.ok(view[c.id].canceledAtMs != null);
});

test('empty update is a clear signal and marks pending rounds canceled with that reason', () => {
  const ledger = new CandidateRoundLedger();
  const round = ledger.registerEvent(updateRow(7, '岳'));
  const emptyRow = updateRow(8, '');
  const summary = ledger.reconcileFlush({
    paintedText: '', batch: [updateRow(7, '岳'), emptyRow], atMs: 70, clearReason: 'empty-update'
  });
  assert.deepEqual(summary.canceled, [round.id]);
  assert.equal(ledger.getById(round.id).cancelReason, 'empty-update');
  // 空文字事件本身不登记为候选轮次
  assert.equal(ledger.size, 1);
});

test('InputJournal recording carries per-round outcomes and frames link round ids', () => {
  const journal = new InputJournal(fakeClock);
  const first = journal.record(updateRow(1, '山'));
  const second = journal.record(updateRow(2, '山'));
  assert.equal(first.roundId, 'round-1');
  assert.equal(second.roundId, 'round-2');

  // 第一轮单独落帧：真正呈现
  journal.claimFrame([first], {
    text: '山', paragraphCount: 353, workMs: 0.4, roundId: first.roundId, roundSerial: first.serial
  }, { callbackMs: 5, frameMs: 4, renderMs: 3, workMs: 0.4 });

  // 第二轮被随后的取消清掉（同一批次只有第二轮在 pending）
  journal.claimFrame([second], {
    text: '', paragraphCount: 353, workMs: 0.1, roundId: null, roundSerial: null
  }, { callbackMs: 9, frameMs: 8, renderMs: 8, workMs: 0.1 }, { reason: 'cancel' });

  const recording = journal.recording();
  assert.equal(recording.rounds.length, 2);
  assert.equal(recording.rounds[0].id, 'round-1');
  assert.equal(recording.rounds[0].state, 'presented');
  assert.equal(recording.rounds[0].text, '山');
  assert.equal(recording.rounds[1].id, 'round-2');
  assert.equal(recording.rounds[1].state, 'canceled');
  // 同字两轮 id 与 serial 均不同，可各自复查
  assert.notEqual(recording.rounds[0].id, recording.rounds[1].id);
  assert.notEqual(recording.rounds[0].serial, recording.rounds[1].serial);
  assert.equal(recording.frames[0].roundId, 'round-1');
  assert.equal(recording.frames[0].roundState, 'presented');
  assert.equal(recording.frames[1].roundState, 'canceled');

  journal.clear();
  assert.equal(journal.rounds().length, 0);
  assert.equal(journal.recording().rounds.length, 0);
  assert.equal(journal.allEvents().length, 0);
});

test('each slowly presented duplicate candidate round is independently presented', () => {
  const journal = new InputJournal(fakeClock);
  for (const serial of [1, 2]) {
    const row = journal.record(updateRow(serial, '同'));
    journal.claimFrame([row], {
      text: '同', paragraphCount: 12, workMs: 0.2, roundId: row.roundId, roundSerial: row.serial
    }, { callbackMs: 2, frameMs: 2, renderMs: 2, workMs: 0.2 });
  }
  const rounds = journal.rounds();
  assert.equal(rounds.length, 2);
  assert.deepEqual(rounds.map((round) => round.state), ['presented', 'presented']);
  assert.deepEqual(rounds.map((round) => round.serial), [1, 2]);
  assert.deepEqual(rounds.map((round) => round.text), ['同', '同']);
});
