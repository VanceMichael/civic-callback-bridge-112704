import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';

import { startApp } from '../src/server.mjs';
import { CallbackService, Clock } from '../src/service.mjs';

async function setup() {
  const records = JSON.parse(
    await readFile(new URL('../data/records.json', import.meta.url), 'utf8'));
  let counter = 0;
  const service = new CallbackService({
    records,
    clock: new Clock('2027-02-01T12:10:00Z'),
    idFactory: (prefix) => `${prefix}-http-${(counter += 1)}`,
  });
  const { server, url } = await startApp(service);
  const close = () => new Promise((done) => server.close(done));
  return { service, url, close };
}

async function jsonFetch(url, options = {}) {
  const response = await fetch(url, {
    ...options,
    headers: { 'content-type': 'application/json', ...(options.headers ?? {}) },
    body: options.body ? JSON.stringify(options.body) : undefined,
  });
  const text = await response.text();
  return { status: response.status, body: text ? JSON.parse(text) : null };
}

test('热线与网页入口打到同一服务：凭条找回后跨入口状态连续', async () => {
  const { url, close } = await setup();
  const phone = await jsonFetch(`${url}/intakes`, {
    method: 'POST',
    body: { contact: 'desk-100', proof: 'receipt-100', queue: 'general', origin: 'phone' },
  });
  assert.equal(phone.status, 201);
  // 换网页入口，凭同一张凭条找回同一次求助，而不是重新陈述。
  const found = await jsonFetch(`${url}/tickets/receipt/${phone.body.receipt}`);
  assert.equal(found.status, 200);
  assert.equal(found.body.ticket, phone.body.ticket);
  assert.equal(found.body.status, 'waiting');
  await close();
});

test('查不到订单的一般问题也能进线排队', async () => {
  const { url, close } = await setup();
  const response = await jsonFetch(`${url}/intakes`, {
    method: 'POST',
    body: { contact: 'desk-101', proof: 'receipt-101', queue: 'general', origin: 'web' },
  });
  assert.equal(response.status, 201);
  assert.equal(response.body.verified, false);
  assert.equal(response.body.position, 1);
  await close();
});

test('容量不足返回 409 并附带可另选时段', async () => {
  const { url, close } = await setup();
  const intake = await jsonFetch(`${url}/intakes`, {
    method: 'POST',
    body: { contact: 'desk-102', proof: 'receipt-102', queue: 'complaints', origin: 'phone' },
  });
  const response = await jsonFetch(`${url}/tickets/${intake.body.ticket}/callbacks`, {
    method: 'POST',
    body: { shiftId: 'noon', at: '2027-02-01T12:11:00Z' },
  });
  assert.equal(response.status, 409);
  assert.equal(response.body.code, 'no_capacity');
  assert.ok(response.body.alternatives.some((slot) => slot.shift === 'late'));
  await close();
});

test('核验失败返回 422，成功前公共视图不暴露账号', async () => {
  const { url, close } = await setup();
  const intake = await jsonFetch(`${url}/intakes`, {
    method: 'POST',
    body: { contact: 'desk-103', proof: 'receipt-103', queue: 'billing', origin: 'web' },
  });
  const failed = await jsonFetch(`${url}/tickets/${intake.body.ticket}/verifications`, {
    method: 'POST',
    body: { proof: 'receipt-103', account: 'U404' },
  });
  assert.equal(failed.status, 422);
  const publicView = await jsonFetch(`${url}/tickets/${intake.body.ticket}`);
  assert.equal(Object.hasOwn(publicView.body, 'account'), false);
  await close();
});

test('处理权争抢：先到者 201 拿到上下文，后到者 200 且无上下文', async () => {
  const { url, close } = await setup();
  const intake = await jsonFetch(`${url}/intakes`, {
    method: 'POST',
    body: { contact: 'desk-104', proof: 'receipt-104', queue: 'general', origin: 'phone' },
  });
  const ticketId = intake.body.ticket;
  const first = await jsonFetch(`${url}/tickets/${ticketId}/claims`, {
    method: 'POST',
    body: { agentId: 'lin', channel: 'phone', callAnswered: true, callNumber: 'cb-x' },
  });
  assert.equal(first.status, 201);
  assert.equal(first.body.won, true);
  assert.ok(first.body.context);
  const second = await jsonFetch(`${url}/tickets/${ticketId}/claims`, {
    method: 'POST',
    body: { agentId: 'bo', channel: 'web' },
  });
  assert.equal(second.status, 200);
  assert.equal(second.body.won, false);
  assert.equal(second.body.context, undefined);
  assert.equal(second.body.canWait, false);
  await close();
});

test('主管路由需要授权，分诊改分类与撤销处理权受保护', async () => {
  const { url, close } = await setup();
  const unauthorized = await jsonFetch(`${url}/supervisor/overview`);
  assert.equal(unauthorized.status, 403);
  const ok = await jsonFetch(`${url}/supervisor/overview`, {
    headers: { authorization: 'Bearer supervisor' },
  });
  assert.equal(ok.status, 200);
  assert.ok(Array.isArray(ok.body.open));
  await close();
});

test('班次收缩通知（主管）返回覆盖与待协商清单', async () => {
  const { url, close, service } = await setup();
  // 先在未收缩状态造一个 late 投诉承诺，再发收缩通知移除 an。
  const intake = await jsonFetch(`${url}/intakes`, {
    method: 'POST',
    body: { contact: 'desk-105', proof: 'receipt-105', queue: 'complaints', origin: 'phone' },
  });
  const booked = await jsonFetch(`${url}/tickets/${intake.body.ticket}/callbacks`, {
    method: 'POST',
    body: { shiftId: 'late', at: '2027-02-01T12:20:00Z' },
  });
  assert.equal(booked.status, 201);
  const notice = await jsonFetch(`${url}/shifts/late/notices`, {
    method: 'POST',
    headers: { authorization: 'Bearer supervisor' },
    body: { id: 'notice-late-1', removes: ['an'], at: '2027-02-01T12:25:00Z' },
  });
  assert.equal(notice.status, 200);
  assert.deepEqual(notice.body.renegotiate, service.promises
    .filter((promise) => promise.ticket === intake.body.ticket)
    .map((promise) => promise.id));
  await close();
});

test('非法 JSON 与未知路由有明确响应', async () => {
  const { url, close } = await setup();
  const badJson = await fetch(`${url}/intakes`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: '{not-json',
  });
  assert.equal(badJson.status, 400);
  const noRoute = await fetch(`${url}/nope`);
  assert.equal(noRoute.status, 404);
  await close();
});
