import assert from 'node:assert/strict';
import test from 'node:test';
import { MAX_QUEUED, createPromptQueue, queuedPromptOf } from '../src/prompt-queue.js';

const prompt = (text) => ({ prompt: [{ type: 'text', text }], text, title: text, editable: true });

test('prompts go one per turn, in order, after end_turn', () => {
  const changes = [];
  const queue = createPromptQueue({ onChange: (sessionId) => changes.push(sessionId) });
  queue.add('s', prompt('one'));
  queue.add('s', { ...prompt('two'), editable: false, action: { id: 'checkpoint', title: 'Checkpoint' } });
  assert.deepEqual(queue.snapshot('s'), {
    items: [
      { id: 'q-1', title: 'one', editable: true },
      { id: 'q-2', title: 'two', action: { id: 'checkpoint', title: 'Checkpoint' } }
    ]
  });
  assert.equal(queue.ready('s'), true);
  assert.equal(queue.next('s').text, 'one');
  assert.equal(queue.turnEnded('s', 'end_turn'), true);
  assert.equal(queue.next('s').text, 'two');
  assert.equal(queue.ready('s'), false);
  // An empty queue forgets the chat.
  assert.equal(queue.turnEnded('s', 'end_turn'), false);
  assert.deepEqual(queue.sessions(), []);
  assert.deepEqual(changes, ['s', 's', 's', 's']);
});

test('any other end of a turn pauses the queue until it is resumed', () => {
  const queue = createPromptQueue();
  queue.add('s', prompt('one'));
  assert.equal(queue.turnEnded('s', 'refusal'), false);
  assert.deepEqual(queue.snapshot('s').paused, { stopReason: 'refusal' });
  assert.equal(queue.ready('s'), false);
  // Paused, later turns do not send either.
  assert.equal(queue.turnEnded('s', 'end_turn'), false);
  queue.resume('s');
  assert.equal(queue.ready('s'), true);
  assert.equal(queue.snapshot('s').paused, undefined);
});

test('a cancel the queue asked for goes on with the next prompt', () => {
  const queue = createPromptQueue();
  queue.add('s', prompt('one'));
  queue.add('s', prompt('two'));
  assert.equal(queue.sendFirst('s', 'q-2', { afterCancel: true }).text, 'two');
  assert.equal(queue.turnEnded('s', 'cancelled'), true);
  assert.equal(queue.next('s').text, 'two');
  // The next cancel was not asked for.
  assert.equal(queue.turnEnded('s', 'cancelled'), false);
  assert.deepEqual(queue.snapshot('s').paused, { stopReason: 'cancelled' });
  // Send now unpauses.
  queue.sendFirst('s', 'q-1');
  assert.equal(queue.ready('s'), true);
});

test('a prompt queued after the user stopped the turn goes once it ended', () => {
  const queue = createPromptQueue();
  // Nothing waited at the Stop; the message comes while the turn winds down.
  queue.stopped('s');
  queue.add('s', prompt('after'));
  assert.equal(queue.turnEnded('s', 'cancelled'), true);
  assert.equal(queue.snapshot('s').paused, undefined);
  assert.equal(queue.next('s').text, 'after');
  // The Stop counted once: the next cancel pauses again.
  queue.add('s', prompt('later'));
  assert.equal(queue.turnEnded('s', 'cancelled'), false);
  assert.deepEqual(queue.snapshot('s').paused, { stopReason: 'cancelled' });
});

test('what waited before the Stop pauses, with what came after it', () => {
  const queue = createPromptQueue();
  queue.add('s', { ...prompt('feedback'), editable: false });
  queue.stopped('s');
  queue.add('s', prompt('after'));
  assert.equal(queue.turnEnded('s', 'cancelled'), false);
  assert.deepEqual(queue.snapshot('s').paused, { stopReason: 'cancelled' });
  // Gone before the turn ended (taken back, removed): nothing from before is left.
  const other = createPromptQueue();
  other.add('s', prompt('mine'));
  other.stopped('s');
  other.take('s', { editable: true });
  other.add('s', prompt('after'));
  assert.equal(other.turnEnded('s', 'cancelled'), true);
});

test('replace empties the queue and goes on after the cancel', () => {
  const queue = createPromptQueue();
  queue.add('s', prompt('one'));
  queue.pause('s', 'error');
  queue.add('s', { ...prompt('wrap up'), editable: false }, { replace: true });
  assert.deepEqual(queue.snapshot('s'), { items: [{ id: 'q-2', title: 'wrap up' }] });
  assert.equal(queue.turnEnded('s', 'cancelled'), true);
});

test('takes the user’s own prompts, or one, back to a window', () => {
  const queue = createPromptQueue();
  queue.add('s', prompt('mine'));
  queue.add('s', { ...prompt('feedback'), editable: false });
  queue.add('s', prompt('also mine'));
  assert.deepEqual(queue.take('s', { id: 'q-2' }).map((item) => item.text), ['feedback']);
  assert.deepEqual(queue.take('s', { editable: true }).map((item) => item.text), ['mine', 'also mine']);
  assert.deepEqual(queue.take('s', { id: 'q-9' }), []);
  assert.equal(queue.remove('s', 'q-1'), false);
  queue.putFirst('s', [{ id: 'q-1', text: 'back', title: 'back', prompt: [] }]);
  assert.deepEqual(queue.snapshot('s').items, [{ id: 'q-1', title: 'back' }]);
  queue.clear('s');
  assert.deepEqual(queue.snapshot('s'), { items: [] });
});

test('together sends all the waiting prompts as one, and a second prompt resets it', () => {
  const queue = createPromptQueue();
  queue.add('s', prompt('one'));
  queue.setTogether('s', true);
  // The second prompt: one per turn again.
  queue.add('s', prompt('two'));
  assert.equal(queue.snapshot('s').together, undefined);
  queue.setTogether('s', true);
  assert.equal(queue.snapshot('s').together, true);
  // A third keeps the choice.
  queue.add('s', { ...prompt('three'), prompt: [{ type: 'text', text: 'three' }, { type: 'image', data: 'x', mimeType: 'image/png' }] });
  queue.add('s', { ...prompt('four'), editable: false });
  assert.equal(queue.snapshot('s').together, true);
  const next = queue.next('s');
  assert.deepEqual(next.prompt, [
    { type: 'text', text: 'one\n\ntwo\n\nthree' },
    { type: 'image', data: 'x', mimeType: 'image/png' },
    { type: 'text', text: 'four' }
  ]);
  assert.equal(next.text, 'one\n\ntwo\n\nthree\n\nfour');
  assert.equal(next.editable, undefined);
  assert.deepEqual(queue.snapshot('s'), { items: [] });
  // A new queue starts one per turn.
  queue.add('s', prompt('five'));
  queue.add('s', prompt('six'));
  assert.equal(queue.next('s').text, 'five');
});

test('chats have queues of their own, of a limited length', () => {
  const queue = createPromptQueue();
  queue.add('a', prompt('one'));
  assert.equal(queue.ready('b'), false);
  for (let index = 1; index < MAX_QUEUED; index++) queue.add('a', prompt(`${index}`));
  assert.throws(() => queue.add('a', prompt('too many')), RangeError);
});

test('checks a queued prompt from a window', () => {
  assert.deepEqual(queuedPromptOf({ prompt: [{ type: 'text', text: 'hi' }], editable: true }), {
    prompt: [{ type: 'text', text: 'hi' }],
    text: 'hi',
    title: 'hi',
    editable: true
  });
  assert.deepEqual(queuedPromptOf({ prompt: [{ type: 'text', text: 'x' }], text: 'shown', title: 'Feedback', action: { id: 'a' } }), {
    prompt: [{ type: 'text', text: 'x' }],
    text: 'shown',
    title: 'Feedback',
    editable: false,
    action: { id: 'a', title: 'a' }
  });
  assert.deepEqual(queuedPromptOf({ prompt: [{ type: 'text', text: 'x' }], steer: [{ type: 'text', text: 'y' }] }).steer, [{ type: 'text', text: 'y' }]);
  assert.throws(() => queuedPromptOf({ prompt: [{ type: 'text', text: 'x' }], steer: [] }), TypeError);
  assert.throws(() => queuedPromptOf({ prompt: [] }), TypeError);
  assert.throws(() => queuedPromptOf({ prompt: 'hi' }), TypeError);
  assert.throws(() => queuedPromptOf({ prompt: [{ type: 'text', text: 'x'.repeat(1_000_001) }] }), RangeError);
});

test("another chat's held message waits for the next prompt and never goes on its own", () => {
  const queue = createPromptQueue();
  const from = { key: 'codex-1', title: 'Refactor', agent: 'codex' };
  queue.hold('s', { prompt: [{ type: 'text', text: 'hi' }], text: 'hi', title: 'From ‘Refactor’: hi', from });
  assert.deepEqual(queue.snapshot('s'), { items: [{ id: 'q-1', title: 'From ‘Refactor’: hi', held: true, from }] });
  assert.equal(queue.ready('s'), false);
  assert.equal(queue.next('s'), undefined);
  // A turn that ends with only held messages neither goes on nor pauses.
  assert.equal(queue.turnEnded('s', 'cancelled'), false);
  assert.equal(queue.snapshot('s').paused, undefined);

  queue.add('s', prompt('one'));
  queue.add('s', prompt('two'));
  queue.setTogether('s', true);
  const next = queue.next('s');
  assert.equal(next.text, 'one\n\ntwo');
  assert.deepEqual(queue.snapshot('s').items.map((item) => item.id), ['q-1']);
  const held = queue.takeHeld('s');
  assert.deepEqual(held.map((item) => item.text), ['hi']);
  assert.deepEqual(queue.snapshot('s'), { items: [] });
  assert.deepEqual(queue.takeHeld('s'), []);
});

test('a held message can be removed, and a Stop counts only the prompts that go', () => {
  const queue = createPromptQueue();
  const held = queue.hold('s', { prompt: [{ type: 'text', text: 'hi' }], text: 'hi', title: 'hi' });
  queue.stopped('s');
  queue.add('s', prompt('after the stop'));
  // Nothing of the user's waited from before the Stop: what was queued after it goes.
  assert.equal(queue.turnEnded('s', 'cancelled'), true);
  assert.equal(queue.remove('s', held.id), true);
  assert.deepEqual(queue.snapshot('s').items.map((item) => item.title), ['after the stop']);
});
