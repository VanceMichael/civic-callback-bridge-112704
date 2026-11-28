// 电话线路方网关。
// 对应资料协议：
// - PUT /calls/{number}：202 只表示收到拨号要求；连接断开不代表没有呼出；
// - GET /calls/{number}：waiting/dialling/answered/ended，404 表示明确没有该编号；
// - DELETE：请线路方结束呼叫；记录到的 ended 不会重新开始；
// - 异步事件可能重投（event id 相同）、乱序（先 answered 后补 dialling）。
// 网关不直接改票据状态，把判断结果交给接续服务，保证处理权规则只在领域层收口。

import { DomainError } from './service.mjs';

const LINE_STATES = ['waiting', 'dialling', 'answered', 'ended'];
const RANK = { waiting: 0, dialling: 1, answered: 2, ended: 3 };

async function readJson(response) {
  const text = await response.text();
  return text ? JSON.parse(text) : null;
}

export class LineGateway {
  constructor({ baseUrl, idFactory, fetchImpl = fetch }) {
    this.baseUrl = baseUrl.replace(/\/$/, '');
    this.idFactory = idFactory;
    this.fetchImpl = fetchImpl;
    // number -> 本地观察记录（断线后仍保留，绝不假定没有呼出）
    this.calls = new Map();
    // event id 去重
    this.seenEvents = new Set();
  }

  /**
   * 发起回拨外呼。
   * 202：线路方已受理；网络错误/对方断开：外呼状态不明，登记为 unknown，
   * 由后续 GET 查询或异步事件澄清，不能当作“没有呼出”而新占一份承诺。
   */
  async startCallback({ ticketId, contact, shiftId, at }) {
    const number = this.idFactory('cb-line');
    const record = {
      number,
      ticketId,
      contact,
      shiftId,
      startedAt: at,
      lineState: null,
      observed: 'unknown', // unknown | requested | confirmed | ended | failed
      requestFailures: 0,
      history: [],
    };
    this.calls.set(number, record);
    try {
      const response = await this.fetchImpl(`${this.baseUrl}/calls/${number}`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ contact, ticket: ticketId, slot: shiftId }),
      });
      if (response.status !== 202) {
        record.observed = 'failed';
        record.history.push({ at, note: `unexpected-status-${response.status}` });
        throw new DomainError('line_rejected', `线路方返回 ${response.status}`, { number });
      }
      const body = await readJson(response);
      record.observed = 'requested';
      record.lineState = body?.state ?? 'waiting';
      record.history.push({ at, note: 'accepted', state: record.lineState });
    } catch (error) {
      if (error instanceof DomainError) throw error;
      record.requestFailures += 1;
      record.observed = 'unknown';
      record.history.push({ at, note: 'request-lost' });
      // 不抛“失败”结论：调用方必须通过 reconcileCall 澄清。
      return { number, accepted: false, ambiguous: true };
    }
    return { number, accepted: true, ambiguous: false, state: record.lineState };
  }

  /** 按外呼编号向线路方查询；404 才是明确没有该编号。 */
  async queryCall(number) {
    const record = this.calls.get(number);
    if (!record) throw new DomainError('unknown_call', `本地无此外呼编号：${number}`);
    const response = await this.fetchImpl(`${this.baseUrl}/calls/${number}`, {
      method: 'GET',
    });
    if (response.status === 404) {
      record.observed = 'failed';
      record.history.push({ at: new Date().toISOString(), note: 'line-404' });
      return { number, exists: false };
    }
    if (!response.ok) {
      throw new DomainError('line_unavailable', `线路查询失败：${response.status}`);
    }
    const body = await readJson(response);
    record.exists = true;
    this._mergeState(record, body.state, body.occurredAt ?? null, 'poll');
    return { number, exists: true, state: record.lineState, observed: record.observed };
  }

  /**
   * 接收线路方异步事件。按 occurredAt 合并乱序状态；
   * 同一 event 重投直接忽略；ended 为终态，之后的旧状态不会复活呼叫。
   */
  ingestEvent({ event, number, state, occurredAt }) {
    if (this.seenEvents.has(event)) {
      return { number, duplicated: true, state: this.calls.get(number)?.lineState ?? null };
    }
    this.seenEvents.add(event);
    const record = this.calls.get(number);
    if (!record) {
      // 线路方先有事件、本地记录缺失（极端恢复场景）：先建档再对账。
      const orphan = {
        number, ticketId: null, contact: null, shiftId: null,
        startedAt: occurredAt, lineState: null, observed: 'unknown',
        requestFailures: 0, history: [],
      };
      this.calls.set(number, orphan);
      this._mergeState(orphan, state, occurredAt, 'event');
      return { number, duplicated: false, orphan: true, state: orphan.lineState };
    }
    this._mergeState(record, state, occurredAt, 'event');
    return { number, duplicated: false, state: record.lineState };
  }

  /**
   * 请线路方结束呼叫。用于票据已被其他坐席接手、取消或改约后的迟到接听：
   * 结束线路、不转接原坐席、不消耗新承诺。
   */
  async terminateCall(number, reason) {
    const record = this.calls.get(number);
    if (!record) throw new DomainError('unknown_call', `本地无此外呼编号：${number}`);
    const response = await this.fetchImpl(`${this.baseUrl}/calls/${number}`, {
      method: 'DELETE',
    });
    if (response.status !== 204 && response.status !== 200) {
      throw new DomainError('terminate_failed', `结束呼叫失败：${response.status}`);
    }
    record.observed = 'ended';
    record.lineState = 'ended';
    record.history.push({
      at: new Date().toISOString(), note: 'terminated', reason: reason ?? 'unspecified',
    });
    return { number, ended: true, reason };
  }

  /**
   * 中断恢复后的逐号对账。结合线路查询结果给出处置建议，
   * 由领域服务决定是否结束线路或允许接手。
   */
  async reconcileCall(number, ticketState) {
    const record = this.calls.get(number);
    if (!record) throw new DomainError('unknown_call', `本地无此外呼编号：${number}`);
    const probed = await this.queryCall(number);
    if (!probed.exists) {
      record.observed = 'failed';
      return { number, decision: 'no-outbound', reason: 'line-404' };
    }
    const state = probed.state;
    // 以下票据状态意味着该外呼已陈旧，迟到接听一律拆线，不转接原坐席、不消耗新承诺：
    // - claimed：已被其他坐席接手；
    // - cancelled：求助已取消；
    // - waiting/renegotiating：原承诺已因改约、取消或时段结束而释放。
    // 只有 promised 票据的接听属于正常回拨流程，应允许电话坐席接手。
    const staleStates = ['cancelled', 'claimed', 'waiting', 'renegotiating'];
    if (staleStates.includes(ticketState)) {
      if (state !== 'ended') {
        await this.terminateCall(number, `stale-${ticketState}`);
      }
      return { number, decision: 'terminate', reason: `ticket-${ticketState}`, state };
    }
    if (state === 'ended') {
      record.observed = 'ended';
      return { number, decision: 'closed', reason: 'line-ended' };
    }
    record.observed = 'confirmed';
    return {
      number,
      decision: state === 'answered' ? 'allow-phone-claim' : 'wait',
      state,
    };
  }

  /** 主管视角：所有状态未明的外呼。 */
  ambiguousCalls() {
    return [...this.calls.values()]
      .filter((record) => record.observed === 'unknown')
      .map((record) => ({
        number: record.number, ticketId: record.ticketId,
        startedAt: record.startedAt, requestFailures: record.requestFailures,
        lineState: record.lineState,
      }));
  }

  getCall(number) {
    const record = this.calls.get(number);
    if (!record) throw new DomainError('unknown_call', `本地无此外呼编号：${number}`);
    return { ...record };
  }

  _mergeState(record, incoming, occurredAt, source) {
    if (!LINE_STATES.includes(incoming)) return;
    const previous = record.lineState;
    if (previous === 'ended') {
      // 终态不复活；迟到的旧状态只留痕。
      record.history.push({ at: occurredAt, note: 'ignored-after-end', state: incoming, source });
      return;
    }
    if (previous === null || RANK[incoming] >= RANK[previous] || source === 'poll') {
      record.lineState = incoming;
    } else {
      // 乱序补送的更早状态（如先 answered 后补 dialling）只留痕，不回退。
      record.history.push({ at: occurredAt, note: 'out-of-order-kept', state: incoming, source });
    }
    if (incoming === 'ended') record.observed = 'ended';
    else if (record.observed !== 'ended') record.observed = 'confirmed';
    record.history.push({
      at: occurredAt, note: 'state', from: previous, to: record.lineState, source,
    });
  }
}
