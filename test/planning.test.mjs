import assert from 'node:assert/strict';
import test from 'node:test';

import { canCover } from '../src/matching.mjs';
import {
  canBookPromise,
  classifyAfterShrink,
  effectiveAgents,
  planShift,
} from '../src/planning.mjs';

const agents = [
  { id: 'lin', skills: ['general', 'billing'] },
  { id: 'bo', skills: ['general', 'complaints'] },
  { id: 'qiu', skills: ['billing'] },
  { id: 'an', skills: ['complaints'] },
];

const noon = {
  id: 'noon',
  from: '2027-02-01T12:00:00Z',
  to: '2027-02-01T12:30:00Z',
  agents: ['lin', 'bo', 'qiu'],
  reserved: { billing: 1, general: 1 },
};

const late = {
  id: 'late',
  from: '2027-02-01T12:30:00Z',
  to: '2027-02-01T13:00:00Z',
  agents: ['lin', 'an'],
  reserved: { complaints: 1 },
  lendable: true,
};

test('一名坐席同一时段只能被一个技能组占用', () => {
  // lin 同时是 general 与 billing 的唯一候选时，两个需求不能压在同一人身上。
  const onlyLin = [{ id: 'lin', skills: ['general', 'billing'] }];
  const result = canCover(onlyLin, [
    { key: 'reserve:general', skill: 'general', units: 1 },
    { key: 'reserve:billing', skill: 'billing', units: 1 },
  ]);
  assert.equal(result.feasible, false);
  assert.deepEqual(result.unmatched, ['reserve:billing']);
});

test('保底容量钉住且必须整体可分配', () => {
  const present = effectiveAgents(noon, agents);
  const plan = planShift({ shift: noon, agents: present, activePromises: [] });
  assert.equal(plan.reserveFeasible, true);
  // 三人在岗时保底之外仍有余量，general 可以新约。
  assert.equal(canBookPromise({
    shift: noon, agents: present, activePromises: [], skill: 'general',
  }), true);
  // qiu 被抽走后只剩 lin/bo：general 与 billing 各需一人仍可满足，
  // 但两个在岗坐席已占满，第三个技能组（投诉，只有 bo 合格）借不到容量。
  const shrunk = effectiveAgents(noon, agents, ['qiu']);
  assert.equal(canBookPromise({
    shift: noon, agents: shrunk, activePromises: [], skill: 'general',
  }), true);
  assert.equal(canBookPromise({
    shift: noon, agents: shrunk, activePromises: [], skill: 'complaints',
  }), false);
  // 已有一份 billing 承诺（占用 billing 保底名额）时，再加一份 billing 无人可接。
  const billingExtra = canBookPromise({
    shift: noon,
    agents: shrunk,
    activePromises: [
      { id: 'p-billing', skill: 'billing', at: '2027-02-01T11:46:00Z' },
    ],
    skill: 'billing',
  });
  assert.equal(billingExtra, false);
  // 同一场景三人在岗时，qiu 可接第二份 billing。
  assert.equal(canBookPromise({
    shift: noon,
    agents: effectiveAgents(noon, agents),
    activePromises: [
      { id: 'p-billing', skill: 'billing', at: '2027-02-01T11:46:00Z' },
    ],
    skill: 'billing',
  }), true);
});

test('只有全部承诺都能分到合格坐席且保底仍兑现，其他组才能借用共享容量', () => {
  // noon 收缩后在岗 lin、bo：billing 保底=1（lin），general 保底=1（bo）。
  // 再加一份投诉承诺时，投诉唯一合格者 bo 已被 general 容量占用 => 借用不成立。
  const shrunk = effectiveAgents(noon, agents, ['qiu']);
  const plan = planShift({
    shift: noon,
    agents: shrunk,
    activePromises: [
      { id: 'p-complaints', skill: 'complaints', at: '2027-02-01T11:51:00Z' },
    ],
  });
  assert.equal(plan.feasible, false);
  assert.ok(plan.unmatched.includes('skill:complaints'));

  // 未收缩时三名坐席：qiu 接 billing 保底、lin 接 general 保底、bo 接投诉，整体可行。
  const full = planShift({
    shift: noon,
    agents: effectiveAgents(noon, agents),
    activePromises: [
      { id: 'p-complaints', skill: 'complaints', at: '2027-02-01T11:51:00Z' },
    ],
  });
  assert.equal(full.feasible, true);
});

test('lendable 关闭时超出保底的承诺不能借用共享容量', () => {
  const closed = { ...late, lendable: false };
  const present = effectiveAgents(late, agents);
  const plan = planShift({
    shift: closed,
    agents: present,
    activePromises: [
      { id: 'p-general', skill: 'general', at: '2027-02-01T12:31:00Z' },
    ],
  });
  assert.equal(plan.feasible, false);
  assert.deepEqual(plan.blockedByLending, ['p-general']);
  // 投诉保底本身仍然可行，不被借用规则影响。
  assert.equal(plan.reserveFeasible, true);
});

test('班表收缩按最早承诺保留，后来者进入待协商且保持顺序', () => {
  const shrunk = effectiveAgents(noon, agents, ['qiu']);
  const promises = [
    { id: 'promise-1', skill: 'general', at: '2027-02-01T11:46:00Z' },
    { id: 'promise-2', skill: 'billing', at: '2027-02-01T11:49:00Z' },
    { id: 'promise-3', skill: 'complaints', at: '2027-02-01T11:51:00Z' },
  ];
  const result = classifyAfterShrink({ shift: noon, agents: shrunk, activePromises: promises });
  // lin 可在 billing 保底与 general 承诺间重排，bo 接 general 保底；
  // 投诉承诺无人可接，最晚作出的 promise-3 进入待协商。
  assert.deepEqual(result.covered, ['promise-1', 'promise-2']);
  assert.deepEqual(result.renegotiate, ['promise-3']);
  assert.equal(result.reserveFeasible, true);});

test('预计有空但未承诺的位置不会被算作覆盖', () => {
  const shrunk = effectiveAgents(noon, agents, ['qiu']);
  // 只有一个投诉承诺：bo 能接，规划可行；但不存在任何“自动预留”的额外名额，
  // 再追加一份投诉承诺（bo 被 general 保底占用）即失败。
  const first = canBookPromise({
    shift: noon,
    agents: shrunk,
    activePromises: [{ id: 'p-c1', skill: 'complaints', at: '1' }],
    skill: 'complaints',
  });
  assert.equal(first, false); // general 保底已占 bo，投诉从一开始就借不到
  const withoutReservePressure = canBookPromise({
    shift: { ...noon, reserved: { billing: 1 } },
    agents: shrunk,
    activePromises: [{ id: 'p-c1', skill: 'complaints', at: '1' }],
    skill: 'complaints',
  });
  assert.equal(withoutReservePressure, false); // bo 已被该承诺占用，无第二人
});
