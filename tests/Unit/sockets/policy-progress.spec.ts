import { strict as assert } from 'node:assert';
import { EventEmitter } from 'node:events';
import { Channel, PolicyProgress } from '../../../src/sockets/channels/channel';

describe('policy operation progress', () => {
  const operationId = '22a4669f-12f9-4c8c-8790-654a746cf581';

  function setup(id: string = operationId) {
    const socket = new EventEmitter();
    const messages: any[] = [];
    socket.on('channel', (message) => messages.push(message.payload));
    return { messages, progress: new PolicyProgress(new Channel('channel', socket), id) };
  }

  it('sends output in order and exactly one terminal event for the matching attempt', () => {
    const { messages, progress } = setup();
    progress.emit('message', { type: 'ssh_cmd_output', message: 'last output' });
    progress.emit('message', { type: 'end', message: 'legacy end' });
    progress.finish(true);
    progress.finish(true);
    progress.emit('message', { type: 'ssh_cmd_output', message: 'late output' });
    assert.equal(messages.length, 2);
    assert.equal(messages[0].message, 'last output');
    assert.equal(messages[0].operation_id, operationId);
    assert.deepEqual(messages[1], {
      type: 'policy_operation_end',
      operation_id: operationId,
      drain_status: 'confirmed',
    });
  });

  it('reports an unconfirmed stream without claiming that the operation failed', () => {
    const { messages, progress } = setup();
    progress.emit('policy_stream_unconfirmed');
    progress.finish();
    assert.equal(messages[0].drain_status, 'unconfirmed');
    assert.equal(messages[0].type, 'policy_operation_end');
  });

  it('sends node state events with the operation identifier and ignores late events', () => {
    const { messages, progress } = setup();
    progress.emit('policy_node_state', { firewall_id: 7, action: 'recovery', state: 'started' });
    progress.finish();
    progress.emit('policy_node_state', { firewall_id: 7, action: 'recovery', state: 'finished' });
    assert.deepEqual(messages[0], {
      type: 'policy_node_state',
      operation_id: operationId,
      firewall_id: 7,
      action: 'recovery',
      state: 'started',
    });
    assert.equal(messages.length, 2);
  });

  it('rejects an invalid correlation identifier', () => {
    assert.throws(() => setup('invalid'));
  });

  it('retains a legacy end event for callers without an operation identifier', () => {
    const socket = new EventEmitter();
    const messages: any[] = [];
    socket.on('channel', (message) => messages.push(message.payload));
    const progress = new PolicyProgress(new Channel('channel', socket));
    progress.finish(true);
    assert.deepEqual(
      messages.map((message) => message.type),
      ['end', 'policy_operation_end'],
    );
  });
});
