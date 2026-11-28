import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';

import { CallbackService, Clock, DomainError } from '../src/service.mjs';

const recordsPath = new URL('../data/records.json', import.meta.url);

async function makeService() {
  const records = JSON.parse(await readFile(recordsPath, 'utf8'));
  const clock = new Clock('2027-02-01T11:50:00Z');
  let counter = 0;
  const service = new CallbackService({
    records,
    clock,
    idFactory: (prefix) => `${prefix}-new-${(counter += 1)}`,
  });
  return { service, clock, records };
}

test('同一联系电话、不同凭条是两个顾客，求助不合并', async () => {
  const { service } = await makeService();
  const first = service.intake({
    contact: 'desk-11', proof: 'receipt-k4', queue: 'general', origin: 'phone',
    at: '2027-02-01T12:10:00Z',
  });
  const second = service.intake({
    contact: 'desk-11', proof: 'receipt-m9', queue: 'billing', origin: 'web',
    at: '2027-02-01T12:11:00Z',
  });
  assert.notEqual(first.ticket, second.ticket);
  // 只能凭各自凭条找回，不提供按联系电话反查。
  assert.equal(service.findByReceipt(first.receipt).ticket, first.ticket);
  assert.equal(service.findByReceipt(second.receipt).ticket, second.ticket);
  await assert.rejects(async () => service.findByReceipt('desk-11'), DomainError);
});

test('查不到订单也能排一般问题', async () => {
  const { service } = await makeService();
  const view = service.intake({
    contact: 'desk-99', proof: 'receipt-x', queue: 'general', origin: 'phone',
    at: '2027-02-01T12:10:00Z',
  });
  assert.equal(view.status, 'waiting');
  assert.equal(view.verified, false);
  assert.equal(view.position, 1);
});

test('回拨保留原排队时间，顾客可选时段并取消，取消释放容量', async () => {
  const { service, clock } = await makeService();
  clock.set('2027-02-01T12:05:00Z');
  const ticket = service.intake({
    contact: 'desk-33', proof: 'receipt-33', queue: 'billing', origin: 'phone',
    at: '2027-02-01T12:05:00Z',
  });
  const slots = service.availableSlots('billing');
  // noon 已被旧承诺占满，late 仍可承接 billing（lin 在岗且具备 billing 技能）。
  const late = slots.find((slot) => slot.shift === 'late');
  assert.equal(late.bookable, true);
  const { promise } = service.bookCallback({
    ticketId: ticket.ticket, shiftId: 'late', at: '2027-02-01T12:06:00Z',
  });
  assert.equal(promise.shift, 'late');
  // 原排队时间不变。
  assert.equal(service.getTicket(ticket.ticket).queuedAt, '2027-02-01T12:05:00Z');
  const cancelled = service.cancel({
    ticketId: ticket.ticket, at: '2027-02-01T12:07:00Z',
  });
  assert.equal(cancelled.status, 'waiting');
  const released = service.promises.find((item) => item.ticket === ticket.ticket);
  assert.equal(released.status, 'cancelled');
  assert.ok(service.audit.some((event) => event.type === 'promise-released'));
});

test('容量不足时拒绝空头承诺并给出可另选的时段', async () => {
  const { service } = await makeService();
  // 资料导入后 noon 已收缩（qiu 被移除），在岗 lin、bo，保底 billing/general 各 1。
  const ticket = service.intake({
    contact: 'desk-44', proof: 'receipt-44', queue: 'complaints', origin: 'phone',
    at: '2027-02-01T12:08:00Z',
  });
  let error;
  assert.throws(() => service.bookCallback({
    ticketId: ticket.ticket, shiftId: 'noon', at: '2027-02-01T12:09:00Z',
  }), (caught) => {
    error = caught;
    return caught instanceof DomainError && caught.code === 'no_capacity';
  });
  assert.ok(error.alternatives.some((slot) => slot.shift === 'late'));
});

test('班表收缩后：仍覆盖与待协商分开，待协商保持原排队先后', async () => {
  const { service } = await makeService();
  // 资料重放已应用 shift-down-1。promise-1(general)/promise-2(billing) 覆盖，
  // promise-3(complaints) 无合格空闲坐席，进入待协商。
  const issue3 = service.getTicket('issue-3');
  assert.equal(issue3.status, 'renegotiating');
  const view = service.publicView(issue3);
  assert.equal(view.renegotiating.shift, 'noon');
  assert.equal(typeof view.renegotiating.keptOrder, 'number');
  const broken = service.audit.filter((event) => event.type === 'promise-broken');
  assert.deepEqual(broken.map((event) => event.detail.promise), ['promise-3']);
  // 已有时段还能兑现的承诺保持不变。
  assert.equal(service.getTicket('issue-1').status, 'promised');
  assert.equal(service.getTicket('issue-2').status, 'promised');
});

test('改约成功后离开待协商；新时段兑现不了时让顾客另选且不丢排队顺序', async () => {
  const { service } = await makeService();
  // issue-3 改约到 late：an 可承接 complaints 保底。预约动作在时段开始前也允许。
  const result = service.bookCallback({
    ticketId: 'issue-3', shiftId: 'late', at: '2027-02-01T12:10:00Z',
  });
  assert.equal(result.promise.shift, 'late');
  assert.equal(service.getTicket('issue-3').status, 'promised');
  const old = service.promises.find((promise) => promise.id === 'promise-3');
  assert.equal(old.status, 'rescheduled');

  // 再制造一个待协商票据并尝试约进已满的 noon，应被拒绝且队列位置保留。
  const extra = service.intake({
    contact: 'desk-55', proof: 'receipt-55', queue: 'complaints', origin: 'phone',
    at: '2027-02-01T12:12:00Z',
  });
  assert.throws(() => service.bookCallback({
    ticketId: extra.ticket, shiftId: 'noon', at: '2027-02-01T12:13:00Z',
  }), DomainError);
  assert.equal(service.getTicket(extra.ticket).status, 'waiting');
  assert.equal(service.getTicket(extra.ticket).queuedAt, '2027-02-01T12:12:00Z');
});

test('网页补做核验：凭条与账号同时确认才通过，成功前只见公共进度', async () => {
  const { service } = await makeService();
  // 资料重放已用 billingProofs 核验 member-09/issue-2。
  const issue2 = service.getTicket('issue-2');
  assert.equal(issue2.verified, true);
  // 非处理人拿 ownerView 被拒。
  assert.throws(() => service.ownerView(issue2, 'lin'), DomainError);
  // 新票据先失败：凭条与账号不匹配。
  const fresh = service.intake({
    contact: 'desk-66', proof: 'receipt-66', queue: 'billing', origin: 'web',
    at: '2027-02-01T12:14:00Z',
  });
  assert.throws(() => service.verifyIdentity({
    ticketId: fresh.ticket, proof: 'receipt-66', account: 'U999',
    at: '2027-02-01T12:15:00Z',
  }), DomainError);
  assert.equal(service.getTicket(fresh.ticket).verified, false);
  // 公共视图不暴露账号。
  assert.equal(Object.hasOwn(service.publicView(service.getTicket(fresh.ticket)), 'account'), false);
});

test('坐席重复联系不会提前获得订单详情，拿到处理权后才可见', async () => {
  const { service } = await makeService();
  const claim = service.claim({
    ticketId: 'issue-2', agentId: 'lin', channel: 'web',
    at: '2027-02-01T12:16:00Z',
  });
  assert.equal(claim.won, true);
  assert.equal(claim.context.orderVisible, true);
  assert.equal(claim.context.account, 'U019');
  // 未核验票据即使被接手也看不到订单。
  const fresh = service.intake({
    contact: 'desk-77', proof: 'receipt-77', queue: 'general', origin: 'phone',
    at: '2027-02-01T12:17:00Z',
  });
  const second = service.claim({
    ticketId: fresh.ticket, agentId: 'bo', channel: 'phone', callAnswered: true,
    at: '2027-02-01T12:18:00Z',
  });
  assert.equal(second.won, true);
  assert.equal(second.context.orderVisible, false);
  assert.equal(second.context.account, null);
});

test('热线与网页同时申请：只有一位拿到处理权，另一位知道能否等待', async () => {
  const { service } = await makeService();
  const ticket = service.intake({
    contact: 'desk-88', proof: 'receipt-88', queue: 'general', origin: 'phone',
    at: '2027-02-01T12:20:00Z',
  });
  const phone = service.claim({
    ticketId: ticket.ticket, agentId: 'lin', channel: 'phone',
    callNumber: 'cb-line-9', callAnswered: true,
    at: '2027-02-01T12:21:00Z',
  });
  const web = service.claim({
    ticketId: ticket.ticket, agentId: 'bo', channel: 'web',
    at: '2027-02-01T12:21:05Z',
  });
  assert.equal(phone.won, true);
  assert.equal(web.won, false);
  assert.equal(web.reason, 'owner_active');
  assert.equal(web.canWait, false);
  // 失败者拿不到上下文。
  assert.equal(web.context, undefined);
});

test('电话侧未接听不能接手；离线坐席的处理权须交接或主管撤销后才能接手', async () => {
  const { service } = await makeService();
  const ticket = service.intake({
    contact: 'desk-90', proof: 'receipt-90', queue: 'general', origin: 'phone',
    at: '2027-02-01T12:22:00Z',
  });
  assert.throws(() => service.claim({
    ticketId: ticket.ticket, agentId: 'lin', channel: 'phone', callAnswered: false,
  }), DomainError);
  const won = service.claim({
    ticketId: ticket.ticket, agentId: 'lin', channel: 'phone', callAnswered: true,
    at: '2027-02-01T12:23:00Z',
  });
  assert.equal(won.won, true);
  service.markAgentOffline('lin', '2027-02-01T12:24:00Z');
  const retry = service.claim({
    ticketId: ticket.ticket, agentId: 'bo', channel: 'web',
    at: '2027-02-01T12:25:00Z',
  });
  assert.equal(retry.won, false);
  assert.equal(retry.canWait, true);
  // 交接转移可以接手。
  service.markAgentOnline('lin', '2027-02-01T12:26:00Z');
  const transfer = service.transfer({
    ticketId: ticket.ticket, fromAgentId: 'lin', toAgentId: 'bo',
    at: '2027-02-01T12:27:00Z',
  });
  assert.equal(transfer.won, true);
  assert.equal(service.getTicket(ticket.ticket).owner, 'bo');
  // 主管撤销路径。
  service.supervisorRevoke({
    ticketId: ticket.ticket, supervisor: 'sup-1',
    at: '2027-02-01T12:28:00Z',
  });
  assert.equal(service.getTicket(ticket.ticket).owner, null);
});

test('分诊员只能改未接手诉求的分类，改分类释放原承诺', async () => {
  const { service } = await makeService();
  // issue-1 有 noon 的 general 承诺且未接手：改到 complaints 后原承诺释放、重新排队。
  const reclassified = service.reclassify({
    ticketId: 'issue-1', queue: 'complaints', triager: 'tri-1',
    at: '2027-02-01T12:29:00Z',
  });
  assert.equal(reclassified.queue, 'complaints');
  assert.equal(reclassified.status, 'waiting');
  const oldPromise = service.promises.find((promise) => promise.id === 'promise-1');
  assert.equal(oldPromise.status, 'rescheduled');
  assert.equal(oldPromise.releasedAt, '2027-02-01T12:29:00Z');
  assert.equal(service.getTicket('issue-1').queuedAt, '2027-02-01T11:45:00Z');
  // 已接手的诉求拒绝分诊改动。
  service.claim({
    ticketId: 'issue-2', agentId: 'qiu', channel: 'web',
    at: '2027-02-01T12:29:30Z',
  });
  assert.throws(() => service.reclassify({
    ticketId: 'issue-2', queue: 'general', triager: 'tri-1',
    at: '2027-02-01T12:29:45Z',
  }), DomainError);
});

test('时段结束：未有效接手的承诺按原队列时间回流并核对容量', async () => {
  const { service } = await makeService();
  const result = service.expireShift('noon', '2027-02-01T12:30:00Z');
  // issue-1/issue-2 未接手、issue-3 已不在 noon（待协商），回流的是仍有效的 noon 承诺。
  assert.ok(result.returned.includes('issue-1'));
  assert.ok(result.returned.includes('issue-2'));
  assert.equal(result.capacityFeasible, true);
  const issue1 = service.getTicket('issue-1');
  assert.equal(issue1.status, 'waiting');
  assert.equal(issue1.queuedAt, '2027-02-01T11:45:00Z'); // 原队列时间
  const events = service.audit.filter((event) => event.type === 'capacity-reconciled');
  assert.ok(events.length >= 2); // 收缩核对 + 时段结束核对
});

test('主管可追溯承诺、落空变化、接手渠道与释放名额；顾客只见自身状态', async () => {
  const { service } = await makeService();
  const report = service.supervisorTicket('issue-3');
  assert.deepEqual(report.promises.map((promise) => promise.id), ['promise-3']);
  assert.equal(report.promises[0].status, 'renegotiating');
  assert.ok(report.events.some((event) => event.type === 'promise-broken'));
  const publicView = service.publicView(service.getTicket('issue-3'));
  // 顾客视图不含账号字段，也看不到坐席接手明细。
  assert.equal(Object.hasOwn(publicView, 'account'), false);
  assert.equal(Object.hasOwn(publicView, 'claims'), false);
});

test('中断恢复后主管能分辨未明外呼与已有坐席负责的顾客', async () => {
  const { service } = await makeService();
  service.claim({
    ticketId: 'issue-1', agentId: 'bo', channel: 'phone',
    callNumber: 'cb-line-1', callAnswered: true,
    at: '2027-02-01T12:31:00Z',
  });
  const overview = service.supervisorOverview();
  assert.deepEqual(overview.owned.map((item) => item.ticket), ['issue-1']);
  assert.equal(overview.owned[0].callNumber, 'cb-line-1');
  assert.ok(overview.open.some((item) => item.ticket === 'issue-2'));
  assert.ok(overview.capacityEvents.length >= 1);
});

test('换班后照常接收新求助并可在新时段预约', async () => {
  const { service } = await makeService();
  const ticket = service.intake({
    contact: 'desk-95', proof: 'receipt-95', queue: 'complaints', origin: 'phone',
    at: '2027-02-01T12:31:00Z',
  });
  const booked = service.bookCallback({
    ticketId: ticket.ticket, shiftId: 'late', at: '2027-02-01T12:32:00Z',
  });
  assert.equal(booked.promise.shift, 'late');
});

test('已接手票据不能只取消回拨；整单取消会同时释放处理权与容量', async () => {
  const { service } = await makeService();
  const ticket = service.intake({
    contact: 'desk-96', proof: 'receipt-96', queue: 'general', origin: 'phone',
    at: '2027-02-01T12:33:00Z',
  });
  service.bookCallback({
    ticketId: ticket.ticket, shiftId: 'late', at: '2027-02-01T12:34:00Z',
  });
  service.claim({
    ticketId: ticket.ticket, agentId: 'lin', channel: 'phone', callAnswered: true,
    at: '2027-02-01T12:35:00Z',
  });
  assert.throws(() => service.cancel({
    ticketId: ticket.ticket, at: '2027-02-01T12:36:00Z',
  }), DomainError);
  const cancelled = service.cancel({
    ticketId: ticket.ticket, cancelTicket: true, at: '2027-02-01T12:37:00Z',
  });
  assert.equal(cancelled.status, 'cancelled');
  const stored = service.getTicket(ticket.ticket);
  assert.equal(stored.owner, null);
  const openClaim = service.claims.find(
    (claim) => claim.ticket === ticket.ticket && claim.endedAt === null);
  assert.equal(openClaim, undefined);
  // 已取消的票据不能再被接手或预约。
  assert.throws(() => service.claim({
    ticketId: ticket.ticket, agentId: 'bo', channel: 'web',
  }), DomainError);
});
