import assert from 'node:assert/strict';
import test from 'node:test';

import { LineGateway } from '../src/gateway.mjs';
import { DomainError } from '../src/service.mjs';

let counter = 0;
const idFactory = (prefix) => `${prefix}-${(counter += 1)}`;

// 可编排的假线路方：按 (method, path) 排队返回，支持断线与状态查询。
function fakeLine({ putReplies = [], getReplies = [], deleteStatus = 204 } = {}) {
  const calls = [];
  const putQueue = [...putReplies];
  const getQueue = [...getReplies];
  const fetchImpl = async (url, options = {}) => {
    const path = new URL(url).pathname;
    calls.push({ method: options.method ?? 'GET', path, body: options.body ?? null });
    if (options.method === 'PUT') {
      const reply = putQueue.shift() ?? { status: 202, body: { state: 'waiting' } };
      if (reply.drop) throw Object.assign(new Error('socket destroyed'), { cause: 'ECONNRESET' });
      return new Response(
        reply.body === undefined ? null : JSON.stringify(reply.body),
        { status: reply.status ?? 202, headers: { 'content-type': 'application/json' } });
    }
    if (options.method === 'DELETE') {
      return new Response(null, { status: deleteStatus });
    }
    const reply = getQueue.shift();
    if (!reply) throw new Error('假线路方缺少编排的 GET 回复');
    if (reply.status === 404) return new Response(null, { status: 404 });
    return new Response(JSON.stringify(reply.body), {
      status: reply.status ?? 200, headers: { 'content-type': 'application/json' },
    });
  };
  return { fetchImpl, calls };
}

test('PUT 断线后不假定没有呼出：登记为未明并可由查询澄清', async () => {
  const line = fakeLine({
    putReplies: [{ drop: true }],
    getReplies: [{ body: { number: 'cb', state: 'dialling' } }],
  });
  const gateway = new LineGateway({ baseUrl: 'http://line.local', idFactory, fetchImpl: line.fetchImpl });
  const result = await gateway.startCallback({
    ticketId: 'issue-1', contact: 'desk-11', shiftId: 'noon',
    at: '2027-02-01T12:01:00Z',
  });
  assert.equal(result.accepted, false);
  assert.equal(result.ambiguous, true);
  assert.equal(gateway.ambiguousCalls().length, 1);
  const probed = await gateway.queryCall(result.number);
  assert.deepEqual(probed, {
    number: result.number, exists: true, state: 'dialling', observed: 'confirmed',
  });
  assert.equal(gateway.ambiguousCalls().length, 0);
  assert.equal(line.calls[0].method, 'PUT');
});

test('线路方明确拒绝（非 202）时给出失败而不是伪装成功', async () => {
  const line = fakeLine({ putReplies: [{ status: 500, body: { message: 'busy' } }] });
  const gateway = new LineGateway({ baseUrl: 'http://line.local', idFactory, fetchImpl: line.fetchImpl });
  await assert.rejects(
    async () => gateway.startCallback({
      ticketId: 'issue-9', contact: 'desk-9', shiftId: 'noon', at: 'x',
    }),
    (error) => error instanceof DomainError && error.code === 'line_rejected');
});

test('异步事件可乱序到达：先接听后补拨号，状态不回退；重复事件去重', async () => {
  const line = fakeLine();
  const gateway = new LineGateway({ baseUrl: 'http://line.local', idFactory, fetchImpl: line.fetchImpl });
  const started = await gateway.startCallback({
    ticketId: 'issue-2', contact: 'desk-22', shiftId: 'noon',
    at: '2027-02-01T12:01:00Z',
  });
  const first = gateway.ingestEvent({
    event: 'e-answer', number: started.number, state: 'answered',
    occurredAt: '2027-02-01T12:01:10Z',
  });
  assert.equal(first.state, 'answered');
  gateway.ingestEvent({
    event: 'e-dial', number: started.number, state: 'dialling',
    occurredAt: '2027-02-01T12:01:00Z',
  });
  assert.equal(gateway.getCall(started.number).lineState, 'answered');
  const duplicate = gateway.ingestEvent({
    event: 'e-answer', number: started.number, state: 'answered',
    occurredAt: '2027-02-01T12:01:10Z',
  });
  assert.equal(duplicate.duplicated, true);
});

test('已被其他坐席接手的呼叫迟到接听：结束线路、不转接、不产生新承诺', async () => {
  const line = fakeLine({
    getReplies: [{ body: { state: 'answered' } }],
  });
  const gateway = new LineGateway({ baseUrl: 'http://line.local', idFactory, fetchImpl: line.fetchImpl });
  const started = await gateway.startCallback({
    ticketId: 'issue-3', contact: 'desk-33', shiftId: 'noon',
    at: '2027-02-01T12:01:00Z',
  });
  const decision = await gateway.reconcileCall(started.number, 'claimed');
  assert.equal(decision.decision, 'terminate');
  assert.equal(decision.reason, 'ticket-claimed');
  const call = gateway.getCall(started.number);
  assert.equal(call.lineState, 'ended');
  assert.equal(call.observed, 'ended');
  // 必须向线路方发出 DELETE，且没有第二次 PUT（不会新占承诺）。
  assert.deepEqual(line.calls.map((c) => c.method), ['PUT', 'GET', 'DELETE']);
});

test('取消后的迟到接听同样拆线；ended 终态不会被补送事件复活', async () => {
  const line = fakeLine({
    getReplies: [{ body: { state: 'answered' } }],
  });
  const gateway = new LineGateway({ baseUrl: 'http://line.local', idFactory, fetchImpl: line.fetchImpl });
  const started = await gateway.startCallback({
    ticketId: 'issue-1', contact: 'desk-11', shiftId: 'noon',
    at: '2027-02-01T12:01:00Z',
  });
  const cancelled = await gateway.reconcileCall(started.number, 'cancelled');
  assert.equal(cancelled.decision, 'terminate');
  gateway.ingestEvent({
    event: 'late-dial', number: started.number, state: 'dialling',
    occurredAt: '2027-02-01T12:02:00Z',
  });
  assert.equal(gateway.getCall(started.number).lineState, 'ended');
});

test('恢复对账：404 才是明确无呼出；接听中允许电话接手，未接听则继续等待', async () => {
  const line = fakeLine({
    getReplies: [
      { body: { state: 'answered' } },
      { status: 404 },
    ],
  });
  const gateway = new LineGateway({ baseUrl: 'http://line.local', idFactory, fetchImpl: line.fetchImpl });
  const waiting = await gateway.startCallback({
    ticketId: 'issue-2', contact: 'desk-22', shiftId: 'late',
    at: '2027-02-01T12:31:00Z',
  });
  const answered = await gateway.reconcileCall(waiting.number, 'promised');
  assert.equal(answered.decision, 'allow-phone-claim');
  assert.equal(answered.state, 'answered');

  gateway.calls.set('cb-ghost', {
    number: 'cb-ghost', ticketId: 'issue-x', contact: 'x', shiftId: 'late',
    startedAt: '2027-02-01T12:40:00Z', lineState: null,
    observed: 'unknown', requestFailures: 1, history: [],
  });
  const ghost = await gateway.reconcileCall('cb-ghost', 'waiting');
  assert.equal(ghost.decision, 'no-outbound');
  assert.equal(gateway.getCall('cb-ghost').observed, 'failed');

  // dialling 中的有效承诺外呼应继续等待，不拆线。
  const line2 = fakeLine({ getReplies: [{ body: { state: 'dialling' } }] });
  const gateway2 = new LineGateway({
    baseUrl: 'http://line.local', idFactory, fetchImpl: line2.fetchImpl,
  });
  const pending = await gateway2.startCallback({
    ticketId: 'issue-7', contact: 'desk-7', shiftId: 'late', at: 'x',
  });
  const wait = await gateway2.reconcileCall(pending.number, 'promised');
  assert.equal(wait.decision, 'wait');

  // 已回到排队（waiting，承诺已释放）的票据上，在途外呼属于陈旧呼叫，应拆线。
  const line3 = fakeLine({ getReplies: [{ body: { state: 'dialling' } }] });
  const gateway3 = new LineGateway({
    baseUrl: 'http://line.local', idFactory, fetchImpl: line3.fetchImpl,
  });
  const stale = await gateway3.startCallback({
    ticketId: 'issue-8', contact: 'desk-8', shiftId: 'late', at: 'x',
  });
  const staleDecision = await gateway3.reconcileCall(stale.number, 'waiting');
  assert.equal(staleDecision.decision, 'terminate');
  assert.equal(staleDecision.reason, 'ticket-waiting');
});

test('未知外呼编号的本地操作被拒绝', async () => {
  const gateway = new LineGateway({
    baseUrl: 'http://line.local', idFactory, fetchImpl: fakeLine().fetchImpl,
  });
  await assert.rejects(async () => gateway.queryCall('cb-nope'), DomainError);
  await assert.rejects(async () => gateway.terminateCall('cb-nope'), DomainError);
});
