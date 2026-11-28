// 接续服务领域核心（与传输方式无关，热线与网页入口共用同一实例）。
// 关键不变量：
// 1) 同一联系电话的不同凭条是不同的人，绝不按 contact 合并求助；
// 2) 处理权全局唯一，只有真正拿到处理权的坐席能看到核验后的上下文；
// 3) 回拨承诺受班表容量约束，保底不借出、共享容量借用需整体可行；
// 4) 一切状态变化都写入不可变审计流，容量变动同时记录票据与容量两侧。

import {
  canBookPromise,
  classifyAfterShrink,
  effectiveAgents,
  planShift,
} from './planning.mjs';

export class DomainError extends Error {
  constructor(code, message, extra = {}) {
    super(message);
    this.name = 'DomainError';
    this.code = code;
    Object.assign(this, extra);
  }
}

export class Clock {
  constructor(initial = new Date().toISOString()) {
    this.now = initial;
  }
  set(at) {
    this.now = at;
  }
  toString() {
    return this.now;
  }
}

const TICKET_STATUSES = new Set([
  'waiting', // 排队待联系（含未约成、重约中、时段结束回流）
  'promised', // 已承诺回拨时段
  'renegotiating', // 原承诺无法兑现，等待顾客另选时段，保持原排队先后
  'claimed', // 已有坐席取得处理权
  'cancelled', // 顾客取消
]);

let seq = 0;
function localId(prefix) {
  seq += 1;
  return `${prefix}-${Date.now().toString(36)}-${seq}`;
}

export class CallbackService {
  constructor({ records, clock = new Clock(), idFactory = localId } = {}) {
    this.clock = clock;
    this.idFactory = idFactory;
    this.queues = records?.queues ?? [];
    this.agents = records?.agents ?? [];
    this.shifts = records?.shifts ?? [];
    this.customers = records?.customers ?? [];
    this.tickets = [];
    this.promises = [];
    this.claims = [];
    this.verifications = [];
    this.shiftNotices = [];
    this.audit = [];
    this.receiptIndex = new Map();
    this.removedByShift = new Map();
    this._loadLegacy(records);
  }

  // ---------- 基础查询 ----------

  getAgent(agentId) {
    const agent = this.agents.find((candidate) => candidate.id === agentId);
    if (!agent) throw new DomainError('unknown_agent', `未知坐席：${agentId}`);
    return agent;
  }

  getTicket(ticketId) {
    const ticket = this.tickets.find((candidate) => candidate.id === ticketId);
    if (!ticket) throw new DomainError('unknown_ticket', `未知求助：${ticketId}`);
    return ticket;
  }

  getShift(shiftId) {
    const shift = this.shifts.find((candidate) => candidate.id === shiftId);
    if (!shift) throw new DomainError('unknown_shift', `未知时段：${shiftId}`);
    return shift;
  }

  getQueue(queueId) {
    const queue = this.queues.find((candidate) => candidate.id === queueId);
    if (!queue) throw new DomainError('unknown_queue', `未知技能组：${queueId}`);
    return queue;
  }

  activeAgentsFor(shift) {
    return effectiveAgents(shift, this.agents, this.removedByShift.get(shift.id) ?? []);
  }

  activePromisesFor(shiftId) {
    return this.promises.filter(
      (promise) => promise.shift === shiftId && promise.status === 'promised');
  }

  queuePosition(ticket) {
    const ahead = this.tickets.filter(
      (candidate) => candidate.queue === ticket.queue
        && (candidate.status === 'waiting' || candidate.status === 'renegotiating')
        && candidate.queuedAt <= ticket.queuedAt
        && candidate.id !== ticket.id);
    return ahead.length + 1;
  }

  record(type, detail) {
    const event = { id: this.idFactory('evt'), at: this.clock.now, type, detail };
    this.audit.push(event);
    return event;
  }

  // ---------- 进线与凭条 ----------

  /**
   * 新求助。查不到订单也能排一般问题；凭条与来电人一一对应，
   * 同一 contact 的不同凭条产生不同票据，绝不合并。
   */
  intake({ contact, proof, queue, origin, at = this.clock.now }) {
    this.getQueue(queue);
    if (!['phone', 'web'].includes(origin)) {
      throw new DomainError('bad_origin', '入口只能是 phone 或 web');
    }
    let customer = this.customers.find(
      (candidate) => candidate.contact === contact && candidate.proof === proof);
    if (!customer) {
      customer = { id: this.idFactory('cust'), contact, proof };
      this.customers.push(customer);
      this.record('customer-registered', { customer: customer.id, contact, proof });
    }
    const ticket = {
      id: this.idFactory('issue'),
      customer: customer.id,
      contact,
      proof,
      queue,
      origin,
      status: 'waiting',
      queuedAt: at,
      verified: false,
      account: null,
      owner: null,
      receipt: this.idFactory('receipt'),
      history: [{ at, status: 'waiting', reason: 'intake' }],
    };
    this.tickets.push(ticket);
    this.receiptIndex.set(ticket.receipt, ticket.id);
    this.record('ticket-intake', {
      ticket: ticket.id, contact, proof, queue, origin, queuedAt: at,
    });
    return this.publicView(ticket);
  }

  /** 凭回拨凭条找回同一次求助；不提供按联系电话反查，避免同人合并。 */
  findByReceipt(receipt) {
    const ticketId = this.receiptIndex.get(receipt);
    if (!ticketId) throw new DomainError('receipt_unknown', '凭条不存在或已失效');
    return this.publicView(this.getTicket(ticketId));
  }

  // ---------- 网页补做订单身份核验 ----------

  /**
   * 凭条与账号必须同时确认才通过（见 billingProofs 资料协议）。
   * 验证成功前票据只暴露公共进度；坐席不会因重复联系提前拿到订单详情。
   */
  verifyIdentity({ ticketId, proof, account, at = this.clock.now }) {
    const ticket = this.getTicket(ticketId);
    const passed = ticket.proof === proof
      && this.verifications.some(
        (recorded) => recorded.proof === proof && recorded.account === account)
      && this.customers.some(
        (customer) => customer.id === ticket.customer
          && customer.proof === proof
          && customer.account === account);
    this.verifications.push({
      id: this.idFactory('vf'), ticket: ticketId, proof, account, passed, at,
    });
    this.record('identity-verification', {
      ticket: ticketId, proof, account, passed,
    });
    if (!passed) {
      throw new DomainError('verification_failed', '凭条与账号无法同时确认');
    }
    ticket.verified = true;
    ticket.account = account;
    ticket.history.push({ at, status: ticket.status, reason: 'verified' });
    return this.publicView(ticket);
  }

  // ---------- 回拨承诺（容量约束在此收口） ----------

  /** 顾客可选的回拨时段及当前可约状态。 */
  availableSlots(queueId) {
    this.getQueue(queueId);
    return this.shifts
      .slice()
      .sort((a, b) => (a.from < b.from ? -1 : 1))
      .map((shift) => {
        const agents = this.activeAgentsFor(shift);
        const active = this.activePromisesFor(shift.id);
        const bookable = canBookPromise({
          shift, agents, activePromises: active, skill: queueId,
        });
        return {
          shift: shift.id,
          from: shift.from,
          to: shift.to,
          bookable,
          reservedFor: shift.reserved ?? {},
        };
      });
  }

  /**
   * 作出回拨承诺。已有可兑现承诺时保留原承诺；
   * 容量不足直接拒绝，不产生空头承诺。重约中的票据改约成功即离开待协商。
   */
  bookCallback({ ticketId, shiftId, at = this.clock.now }) {
    const ticket = this.getTicket(ticketId);
    const shift = this.getShift(shiftId);
    if (ticket.status === 'cancelled') {
      throw new DomainError('ticket_cancelled', '求助已取消，不能再预约');
    }
    if (ticket.status === 'claimed') {
      throw new DomainError('ticket_claimed', '坐席已接手，无需回拨预约');
    }
    // 时段结束后不能再约入该时段；时段开始前的提前预约是正常业务动作，允许。
    if (!(at < shift.to)) {
      throw new DomainError('outside_shift', '该时段已结束，不能再预约回拨');
    }
    const agents = this.activeAgentsFor(shift);
    const active = this.activePromisesFor(shiftId);
    if (!canBookPromise({
      shift, agents, activePromises: active, skill: ticket.queue,
    })) {
      this.record('callback-refused', {
        ticket: ticketId, shift: shiftId, reason: 'capacity',
      });
      throw new DomainError('no_capacity', '该时段无法再承诺回拨，请另选时段', {
        alternatives: this.availableSlots(ticket.queue).filter((slot) => slot.bookable),
      });
    }
    const previous = this.promises.find(
      (promise) => promise.ticket === ticketId
        && (promise.status === 'promised' || promise.status === 'renegotiating'));
    if (previous) {
      previous.status = 'rescheduled';
      previous.releasedAt = at;
      this.record('promise-replaced', {
        ticket: ticketId, from: previous.shift, to: shiftId, promise: previous.id,
      });
    }
    const promise = {
      id: this.idFactory('promise'),
      ticket: ticketId,
      shift: shiftId,
      skill: ticket.queue,
      status: 'promised',
      at,
      releasedAt: null,
    };
    this.promises.push(promise);
    ticket.status = 'promised';
    ticket.history.push({ at, status: 'promised', reason: 'booked', shift: shiftId });
    this.record('callback-promised', {
      ticket: ticketId, shift: shiftId, skill: ticket.queue, promise: promise.id,
    });
    return { promise: this._promiseView(promise), ticket: this.publicView(ticket) };
  }

  /** 顾客取消回拨（或整次求助）。取消会释放占用的容量名额与处理权。 */
  cancel({ ticketId, at = this.clock.now, cancelTicket = false }) {
    const ticket = this.getTicket(ticketId);
    if (ticket.status === 'claimed' && !cancelTicket) {
      throw new DomainError('ticket_claimed', '坐席已接手，请先释放或交接处理权再取消回拨');
    }
    const promise = this.promises.find(
      (candidate) => candidate.ticket === ticketId && candidate.status === 'promised');
    if (promise) {
      promise.status = 'cancelled';
      promise.releasedAt = at;
      this.record('promise-released', {
        ticket: ticketId, shift: promise.shift, promise: promise.id, reason: 'customer-cancel',
      });
    }
    if (cancelTicket) {
      if (ticket.owner) {
        const claim = this.claims.find(
          (candidate) => candidate.ticket === ticketId && candidate.endedAt === null);
        if (claim) {
          claim.endedAt = at;
          claim.endReason = 'ticket-cancelled';
        }
        this.record('claim-released', {
          ticket: ticketId, agent: ticket.owner, reason: 'ticket-cancelled',
        });
        ticket.owner = null;
      }
      ticket.status = 'cancelled';
      ticket.history.push({ at, status: 'cancelled', reason: 'cancelled' });
      this.record('ticket-cancelled', { ticket: ticketId });
    } else if (ticket.status === 'promised' || ticket.status === 'renegotiating') {
      ticket.status = 'waiting';
      ticket.history.push({ at, status: 'waiting', reason: 'cancel-callback' });
    }
    return this.publicView(ticket);
  }

  /** 尚无坐席接手的诉求，可由有权分诊员改分类；已接手的拒绝改动。 */
  reclassify({ ticketId, queue, triager, at = this.clock.now }) {
    this.getQueue(queue);
    const ticket = this.getTicket(ticketId);
    if (ticket.status === 'claimed') {
      throw new DomainError('ticket_claimed', '已接手的诉求不能由分诊员改分类');
    }
    if (ticket.status === 'cancelled') {
      throw new DomainError('ticket_cancelled', '已取消的诉求不能改分类');
    }
    const previous = ticket.queue;
    const promise = this.promises.find(
      (candidate) => candidate.ticket === ticketId
        && (candidate.status === 'promised' || candidate.status === 'renegotiating'));
    if (promise) {
      promise.status = 'rescheduled';
      promise.releasedAt = at;
      this.record('promise-released', {
        ticket: ticketId, shift: promise.shift, promise: promise.id, reason: 'reclassify',
      });
    }
    ticket.queue = queue;
    ticket.status = 'waiting';
    ticket.history.push({ at, status: 'waiting', reason: 'reclassified', from: previous, by: triager });
    this.record('ticket-reclassified', { ticket: ticketId, from: previous, to: queue, triager });
    return this.publicView(ticket);
  }

  // ---------- 班表收缩与时段结束 ----------

  /**
   * 主管发布班表收缩。输出仍有覆盖与待协商的承诺清单；
   * 待协商者保持原排队先后，不把“预计有空”当成已承诺。
   */
  applyShiftNotice({ notice, at = this.clock.now }) {
    const shift = this.getShift(notice.shift);
    const existing = this.removedByShift.get(shift.id) ?? [];
    this.removedByShift.set(shift.id, [...new Set([...existing, ...notice.removes])]);
    this.shiftNotices.push({ ...notice, appliedAt: at });
    this.record('shift-notice', {
      shift: shift.id, removes: notice.removes, notice: notice.id,
    });
    const agents = this.activeAgentsFor(shift);
    const active = this.activePromisesFor(shift.id);
    const { covered, renegotiate, reserveFeasible, assignment } =
      classifyAfterShrink({ shift, agents, activePromises: active });
    for (const promiseId of renegotiate) {
      const promise = this.promises.find((candidate) => candidate.id === promiseId);
      promise.status = 'renegotiating';
      const ticket = this.getTicket(promise.ticket);
      ticket.status = 'renegotiating';
      ticket.history.push({ at, status: 'renegotiating', reason: 'shrink', shift: shift.id });
      this.record('promise-broken', {
        ticket: ticket.id, shift: shift.id, promise: promiseId, notice: notice.id,
      });
    }
    this.record('capacity-reconciled', {
      shift: shift.id,
      covered,
      renegotiate,
      reserveFeasible,
      assignment: [...assignment.entries()].map(([key, agentIds]) => ({ key, agentIds })),
    });
    return { shift: shift.id, covered, renegotiate, reserveFeasible };
  }

  /**
   * 时段结束核对：仍没人有效接手的承诺按原队列时间回到待联系；
   * 票据状态与已用/可用容量同时核对，而不是只改一个工单状态。
   */
  expireShift(shiftId, at = this.clock.now) {
    const shift = this.getShift(shiftId);
    const returned = [];
    const stillOwned = [];
    for (const promise of this.activePromisesFor(shiftId)) {
      const ticket = this.getTicket(promise.ticket);
      if (ticket.status === 'claimed' && ticket.owner) {
        stillOwned.push(ticket.id);
        continue;
      }
      promise.status = 'expired';
      promise.releasedAt = at;
      ticket.status = 'waiting';
      ticket.history.push({ at, status: 'waiting', reason: 'shift-expired', shift: shiftId });
      returned.push(ticket.id);
      this.record('promise-released', {
        ticket: ticket.id, shift: shiftId, promise: promise.id, reason: 'shift-expired',
      });
    }
    const agents = this.activeAgentsFor(shift);
    const remaining = this.activePromisesFor(shiftId);
    const plan = planShift({ shift, agents, activePromises: remaining });
    this.record('capacity-reconciled', {
      shift: shiftId,
      returned,
      stillOwned,
      remainingPromises: remaining.map((promise) => promise.id),
      feasible: plan.feasible,
      reserveFeasible: plan.reserveFeasible,
      assignment: [...plan.assignment.entries()].map(([key, agentIds]) => ({ key, agentIds })),
    });
    return { shift: shiftId, returned, stillOwned, capacityFeasible: plan.feasible };
  }

  // ---------- 处理权（热线与网页同时争抢，全局唯一） ----------

  /**
   * 坐席申请接手。电话侧要求对应外呼已接听；网页侧无此外呼要求。
   * 只有胜出者拿到可见上下文；未胜出者得到是否还能等待的判断。
   */
  claim({ ticketId, agentId, channel, callNumber = null, callAnswered = false,
    at = this.clock.now }) {
    const ticket = this.getTicket(ticketId);
    const agent = this.getAgent(agentId);
    if (!['phone', 'web'].includes(channel)) {
      throw new DomainError('bad_channel', '渠道只能是 phone 或 web');
    }
    if (!agent.skills.includes(ticket.queue)) {
      throw new DomainError('skill_mismatch', '坐席技能组与诉求分类不符');
    }
    if (ticket.status === 'cancelled') {
      throw new DomainError('ticket_cancelled', '求助已取消');
    }
    if (channel === 'phone' && !callAnswered) {
      throw new DomainError('call_not_answered', '电话接手必须以外呼接听为前提');
    }
    if (ticket.owner) {
      const holder = this.getAgent(ticket.owner);
      const holderOnline = holder.online !== false;
      this.record('claim-lost', {
        ticket: ticketId, agent: agentId, channel, holder: ticket.owner, callNumber,
      });
      return {
        won: false,
        reason: holderOnline ? 'owner_active' : 'owner_offline_pending',
        canWait: holderOnline ? false : true,
        holder: ticket.owner,
        ticket: this.publicView(ticket),
      };
    }
    ticket.owner = agentId;
    ticket.status = 'claimed';
    ticket.history.push({ at, status: 'claimed', reason: 'claimed', agent: agentId, channel });
    const claim = {
      id: this.idFactory('claim'), ticket: ticketId, agent: agentId, channel,
      callNumber, at, endedAt: null, endReason: null,
    };
    this.claims.push(claim);
    this.record('claim-won', {
      ticket: ticketId, agent: agentId, channel, callNumber, claim: claim.id,
    });
    return { won: true, claim: claim.id, context: this.ownerView(ticket, agentId) };
  }

  /** 坐席释放处理权（通话正常结束等）。 */
  release({ ticketId, agentId, reason = 'released', at = this.clock.now }) {
    const ticket = this.getTicket(ticketId);
    if (ticket.owner !== agentId) {
      throw new DomainError('not_owner', '只有当前处理人可以释放');
    }
    const claim = this.claims.find(
      (candidate) => candidate.ticket === ticketId && candidate.endedAt === null);
    if (claim) {
      claim.endedAt = at;
      claim.endReason = reason;
    }
    ticket.owner = null;
    ticket.status = 'waiting';
    ticket.history.push({ at, status: 'waiting', reason: 'released', agent: agentId });
    this.record('claim-released', { ticket: ticketId, agent: agentId, reason });
    return this.publicView(ticket);
  }

  /** 正式接手后的交接转移：原处理人把处理权交给合格的后续坐席。 */
  transfer({ ticketId, fromAgentId, toAgentId, at = this.clock.now }) {
    const ticket = this.getTicket(ticketId);
    if (ticket.owner !== fromAgentId) {
      throw new DomainError('not_owner', '只有当前处理人可以发起交接');
    }
    const to = this.getAgent(toAgentId);
    if (!to.skills.includes(ticket.queue)) {
      throw new DomainError('skill_mismatch', '接收坐席技能不符');
    }
    const claim = this.claims.find(
      (candidate) => candidate.ticket === ticketId && candidate.endedAt === null);
    if (claim) {
      claim.endedAt = at;
      claim.endReason = 'transfer';
    }
    ticket.owner = toAgentId;
    this.claims.push({
      id: this.idFactory('claim'), ticket: ticketId, agent: toAgentId,
      channel: 'transfer', callNumber: claim?.callNumber ?? null, at,
      endedAt: null, endReason: null,
    });
    ticket.history.push({ at, status: 'claimed', reason: 'transferred', from: fromAgentId, to: toAgentId });
    this.record('claim-transferred', { ticket: ticketId, from: fromAgentId, to: toAgentId });
    return { won: true, agent: toAgentId, context: this.ownerView(ticket, toAgentId) };
  }

  /** 主管撤销原处理权（如原坐席临时离线且无法交接），之后后续坐席才能接手。 */
  supervisorRevoke({ ticketId, supervisor, at = this.clock.now }) {
    const ticket = this.getTicket(ticketId);
    if (!ticket.owner) throw new DomainError('no_owner', '该求助当前没有处理人');
    const previous = ticket.owner;
    const claim = this.claims.find(
      (candidate) => candidate.ticket === ticketId && candidate.endedAt === null);
    if (claim) {
      claim.endedAt = at;
      claim.endReason = 'supervisor-revoke';
    }
    ticket.owner = null;
    ticket.status = 'waiting';
    ticket.history.push({ at, status: 'waiting', reason: 'revoked', supervisor });
    this.record('claim-revoked', { ticket: ticketId, agent: previous, supervisor });
    return this.publicView(ticket);
  }

  markAgentOnline(agentId, at = this.clock.now) {
    const agent = this.getAgent(agentId);
    agent.online = true;
    this.record('agent-online', { agent: agentId, at });
  }

  markAgentOffline(agentId, at = this.clock.now) {
    const agent = this.getAgent(agentId);
    agent.online = false;
    this.record('agent-offline', { agent: agentId, at });
  }

  // ---------- 视图 ----------

  /** 顾客视图：只看自己的等待/已接手/改约/取消状态与排队先后。 */
  publicView(ticket) {
    const promise = this.promises.find(
      (candidate) => candidate.ticket === ticket.id
        && (candidate.status === 'promised' || candidate.status === 'renegotiating'));
    return {
      ticket: ticket.id,
      receipt: ticket.receipt,
      status: ticket.status,
      queue: ticket.queue,
      queuedAt: ticket.queuedAt,
      position: ['waiting', 'renegotiating'].includes(ticket.status)
        ? this.queuePosition(ticket) : null,
      scheduled: promise && promise.status === 'promised'
        ? { shift: promise.shift, from: this.getShift(promise.shift).from, to: this.getShift(promise.shift).to }
        : null,
      renegotiating: promise?.status === 'renegotiating'
        ? { shift: promise.shift, keptOrder: this.queuePosition(ticket) }
        : null,
      handled: ticket.status === 'claimed' ? { by: ticket.owner } : null,
      // 验证成功前不暴露 account；verified 本身只说明是否已通过核验。
      verified: ticket.verified,
    };
  }

  /** 处理权视图：只有当前处理人能取到核验后的订单上下文。 */
  ownerView(ticket, agentId) {
    if (ticket.owner !== agentId) {
      throw new DomainError('not_owner', '非处理人不能获取可见上下文');
    }
    return {
      ...this.publicView(ticket),
      contact: ticket.contact,
      proof: ticket.proof,
      account: ticket.verified ? ticket.account : null,
      orderVisible: ticket.verified,
      claims: this.claims
        .filter((claim) => claim.ticket === ticket.id)
        .map((claim) => ({
          agent: claim.agent, channel: claim.channel, at: claim.at,
          endedAt: claim.endedAt, endReason: claim.endReason,
        })),
    }
  }

  /** 主管审计：承诺时段、落空变化、每次接手渠道与释放的名额。 */
  supervisorTicket(ticketId) {
    const ticket = this.getTicket(ticketId);
    return {
      ticket: ticket.id,
      customer: ticket.customer,
      contact: ticket.contact,
      proof: ticket.proof,
      queue: ticket.queue,
      queuedAt: ticket.queuedAt,
      verified: ticket.verified,
      account: ticket.verified ? ticket.account : null,
      status: ticket.status,
      owner: ticket.owner,
      promises: this.promises
        .filter((promise) => promise.ticket === ticketId)
        .map((promise) => ({
          id: promise.id, shift: promise.shift, status: promise.status,
          at: promise.at, releasedAt: promise.releasedAt,
        })),
      claims: this.claims
        .filter((claim) => claim.ticket === ticketId)
        .map((claim) => ({
          id: claim.id, agent: claim.agent, channel: claim.channel,
          callNumber: claim.callNumber, at: claim.at,
          endedAt: claim.endedAt, endReason: claim.endReason,
        })),
      history: ticket.history,
      events: this.audit
        .filter((event) => event.detail.ticket === ticketId
          || event.detail.promise && this.promises.find(
            (promise) => promise.id === event.detail.promise)?.ticket === ticketId)
        .map((event) => ({ id: event.id, at: event.at, type: event.type, detail: event.detail })),
    };
  }

  /** 服务中断恢复后的主管总览：哪些外呼未明、哪些顾客已有坐席负责。 */
  supervisorOverview() {
    return {
      at: this.clock.now,
      owned: this.tickets
        .filter((ticket) => ticket.status === 'claimed')
        .map((ticket) => ({
          ticket: ticket.id, owner: ticket.owner,
          channel: this.claims.find(
            (claim) => claim.ticket === ticket.id && claim.endedAt === null)?.channel ?? null,
          callNumber: this.claims.find(
            (claim) => claim.ticket === ticket.id && claim.endedAt === null)?.callNumber ?? null,
        })),
      open: this.tickets
        .filter((ticket) => ticket.status !== 'cancelled')
        .map((ticket) => ({ ticket: ticket.id, status: ticket.status, queue: ticket.queue })),
      shiftNotices: this.shiftNotices.map((notice) => ({
        id: notice.id, shift: notice.shift, removes: notice.removes, appliedAt: notice.appliedAt,
      })),
      capacityEvents: this.audit
        .filter((event) => event.type === 'capacity-reconciled')
        .map((event) => ({ id: event.id, at: event.at, detail: event.detail })),
    };
  }

  // ---------- 旧接线台资料导入 ----------

  _loadLegacy(records) {
    if (!records) return;
    for (const customer of records.customers ?? []) {
      if (!this.customers.includes(customer)) this.customers.push({ ...customer });
    }
    for (const intake of records.intakes ?? []) {
      const customer = this.customers.find((candidate) => candidate.id === intake.client);
      const ticket = {
        id: intake.id,
        customer: intake.client,
        contact: customer?.contact ?? null,
        proof: customer?.proof ?? null,
        queue: intake.queue,
        origin: intake.origin,
        status: 'waiting',
        queuedAt: intake.at,
        verified: false,
        account: null,
        owner: null,
        receipt: this.idFactory('receipt'),
        history: [{ at: intake.at, status: 'waiting', reason: 'legacy-import' }],
      };
      this.tickets.push(ticket);
      this.receiptIndex.set(ticket.receipt, ticket.id);
      this.record('ticket-imported', { ticket: ticket.id, queuedAt: intake.at });
    }
    // 按资料时间顺序重放：收缩通知、旧承诺、核验结果，保证审计流因果正确。
    const notices = (records.shiftNotices ?? []).map((row) => ({
      kind: 'notice', at: row.at, payload: row,
    }));
    const promises = (records.agreedCallbacks ?? []).map((row) => ({
      kind: 'promise', at: row.at, payload: row,
    }));
    const proofs = (records.billingProofs ?? []).map((row) => ({
      kind: 'proof', at: row.at, payload: row,
    }));
    for (const item of [...notices, ...promises, ...proofs].sort((a, b) =>
      (a.at < b.at ? -1 : a.at > b.at ? 1 : 0))) {
      if (item.kind === 'notice') {
        this.applyShiftNotice({ notice: item.payload, at: item.at });
      } else if (item.kind === 'promise') {
        const ticket = this.getTicket(item.payload.ticket);
        const promise = {
          id: item.payload.id,
          ticket: ticket.id,
          shift: item.payload.shift,
          skill: ticket.queue,
          status: 'promised',
          at: item.at,
          releasedAt: null,
        };
        this.promises.push(promise);
        ticket.status = 'promised';
        ticket.history.push({
          at: item.at, status: 'promised', reason: 'legacy-promise', shift: item.payload.shift,
        });
        this.record('callback-promised', {
          ticket: ticket.id, shift: item.payload.shift, skill: ticket.queue, promise: promise.id,
          legacy: true,
        });
      } else {
        const row = item.payload;
        const ticket = this.tickets.find((candidate) => candidate.customer === row.client);
        const customer = this.customers.find((candidate) => candidate.id === row.client);
        const passed = Boolean(ticket && customer
          && ticket.proof === row.proof && customer.proof === row.proof
          && customer.account === row.account);
        this.verifications.push({
          id: this.idFactory('vf'), ticket: ticket?.id ?? null,
          proof: row.proof, account: row.account, passed, at: row.at,
        });
        if (passed) {
          ticket.verified = true;
          ticket.account = row.account;
          ticket.history.push({ at: row.at, status: ticket.status, reason: 'verified' });
        }
        this.record('identity-verification', {
          ticket: ticket?.id ?? null, proof: row.proof, account: row.account, passed,
          legacy: true,
        });
      }
    }
  }

  _promiseView(promise) {
    const shift = this.getShift(promise.shift);
    return {
      id: promise.id, ticket: promise.ticket, shift: promise.shift,
      from: shift.from, to: shift.to, status: promise.status, at: promise.at,
    };
  }
}

export { TICKET_STATUSES };
