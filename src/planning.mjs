// 班表容量规划。
// 规则来源（资料协议 + 业务约定）：
// - 开始含、结束不含；每名坐席在一个时段只贡献一份回拨处理容量；
// - reserved 是队列保底容量，保底钉住、不得借给其他组；
// - 超出保底的承诺占用共享在岗容量，只有 lendable !== false 时才可借用；
// - 借用的前提是：全部保底仍能兑现，且所有已承诺回拨都能分到合格坐席；
// - 容量不足时按最早作出的承诺保留，其余进入待协商。

import { canCover } from './matching.mjs';

/**
 * 应用班表收缩通知，得到实际在岗坐席（含技能）。
 */
export function effectiveAgents(shift, allAgents, removedAgentIds = []) {
  const removed = new Set(removedAgentIds.flat());
  const byId = new Map(allAgents.map((agent) => [agent.id, agent]));
  return shift.agents
    .filter((id) => !removed.has(id))
    .map((id) => byId.get(id))
    .filter(Boolean);
}

function buildNeeds(shift, activePromises) {
  // 每个技能组的容量需求 = max(保底数, 承诺数)：
  // 承诺可以坐进本组保底名额，不与保底重复计容量；超出保底的部分才借用共享在岗容量。
  const promisedBySkill = new Map();
  for (const promise of activePromises) {
    promisedBySkill.set(promise.skill, (promisedBySkill.get(promise.skill) ?? 0) + 1);
  }
  const skills = new Set([
    ...Object.keys(shift.reserved ?? {}),
    ...promisedBySkill.keys(),
  ]);
  const needs = [];
  for (const skill of skills) {
    const reserved = shift.reserved?.[skill] ?? 0;
    const promised = promisedBySkill.get(skill) ?? 0;
    const units = Math.max(reserved, promised);
    needs.push({
      key: `skill:${skill}`,
      skill,
      units,
      reservedUnits: reserved,
      borrowedUnits: Math.max(0, promised - reserved),
    });
  }
  const reserveNeeds = [...skills].map((skill) => ({
    key: `reserve:${skill}`, skill, units: shift.reserved?.[skill] ?? 0, reserved: true,
  })).filter((need) => need.units > 0);
  const promiseNeeds = [...activePromises]
    .sort((a, b) => (a.at < b.at ? -1 : a.at > b.at ? 1 : (a.id < b.id ? -1 : 1)))
    .map((promise) => ({ key: promise.id, skill: promise.skill, units: 1, reserved: false }));
  return { needs, reserveNeeds, promiseNeeds, promisedBySkill };
}

/**
 * 对单个时段做完整可行性规划。
 * 匹配语义：每个技能组需求 max(保底, 承诺) 个合格坐席，一人一份。
 * 借用语义：lendable === false 时，超出保底的承诺直接标记 blockedByLending，
 * 不参与匹配；其余需求仍照常匹配并给出保底是否可兑现的结论。
 * @param shift 时段（含 reserved、lendable）
 * @param agents 实际在岗坐席 [{id, skills}]
 * @param activePromises 仍有效的承诺 [{id, skill, at}]
 */
export function planShift({ shift, agents, activePromises }) {
  const { reserveNeeds, promiseNeeds, promisedBySkill } =
    buildNeeds(shift, activePromises);
  const blockedByLending = new Set();
  if (shift.lendable === false) {
    for (const [skill, promised] of promisedBySkill) {
      let excess = promised - (shift.reserved?.[skill] ?? 0);
      // 最晚作出的超额承诺不允许借用，逐条标出。
      const sameSkill = promiseNeeds.filter((need) => need.skill === skill);
      for (const need of sameSkill.slice(-Math.max(0, excess))) {
        blockedByLending.add(need.key);
      }
    }
  }
  const matchablePromises = activePromises.filter(
    (promise) => !blockedByLending.has(promise.id));
  const matchableNeeds = buildNeeds(shift, matchablePromises).needs;
  const result = canCover(agents, matchableNeeds);
  return {
    feasible: result.feasible && blockedByLending.size === 0,
    reserveFeasible: canCover(agents, reserveNeeds).feasible,
    assignment: result.assignment,
    reserveNeeds,
    promiseNeeds,
    blockedByLending: [...blockedByLending],
    unmatched: result.unmatched,
  };
}

/**
 * 在现有承诺之外，再给指定技能增加一份承诺时是否仍可兑现。
 * 借用关闭的时段，任何超出该技能保底的新承诺都直接拒绝。
 */
export function canBookPromise({ shift, agents, activePromises, skill }) {
  const reserved = shift.reserved?.[skill] ?? 0;
  const sameSkillPromised = activePromises.filter((promise) => promise.skill === skill).length;
  if (shift.lendable === false && sameSkillPromised + 1 > reserved) {
    return false;
  }
  const withExtra = [...activePromises, { id: '__probe__', skill, at: '9999' }];
  const plan = planShift({ shift, agents, activePromises: withExtra });
  return plan.feasible && !plan.unmatched.includes(`skill:${skill}`);
}

/**
 * 班表收缩后的承诺分类。
 * “按最早已经作出的承诺保留”对应最大可行前缀：从全部承诺出发，
 * 若整体不可行则剔除最晚作出的一条再重新整体规划（允许早先承诺在坐席间重排），
 * 直到剩余集合可行。被剔除者按原承诺顺序进入待协商，回到队列时保持原排队先后。
 * 预计有空但未承诺的位置不会被算作覆盖。
 */
export function classifyAfterShrink({ shift, agents, activePromises }) {
  const ordered = [...activePromises].sort((a, b) =>
    (a.at < b.at ? -1 : a.at > b.at ? 1 : (a.id < b.id ? -1 : 1)));
  let kept = ordered;
  while (kept.length > 0) {
    const plan = planShift({ shift, agents, activePromises: kept });
    if (plan.feasible) break;
    kept = kept.slice(0, -1); // 剔除最晚承诺，保留最早者
  }
  const covered = kept.map((promise) => promise.id);
  const coveredSet = new Set(covered);
  const renegotiate = ordered
    .filter((promise) => !coveredSet.has(promise.id))
    .map((promise) => promise.id);
  const finalPlan = planShift({ shift, agents, activePromises: kept });
  const reserveOnly = planShift({ shift, agents, activePromises: [] });
  return {
    covered,
    renegotiate,
    reserveFeasible: reserveOnly.reserveFeasible,
    assignment: finalPlan.assignment,
  };
}
