// 坐席与技能需求之间的二分匹配。
// 一名坐席在同一时段只能贡献一份容量，且只能承接自身技能覆盖的队列。
// 可行性判断使用 Kuhn 增广路径：所有需求都能匹配到不同的合格坐席，
// 才能说明“所有有关技能组已承诺的回拨都能分到合格坐席”。

function maximumMatching(agents, demands) {
  // demands: [{ key, skill }]，每个元素是一个容量单元，需要不同坐席。
  const owner = new Map(); // agentId -> 占用该坐席的需求下标
  const candidateOf = (demandIndex) =>
    agents.filter((agent) => agent.skills.includes(demands[demandIndex].skill))
      .map((agent) => agent.id);

  const tryMatch = (demandIndex, seenAgents) => {
    for (const agentId of candidateOf(demandIndex)) {
      if (seenAgents.has(agentId)) continue;
      seenAgents.add(agentId);
      const holder = owner.get(agentId);
      if (holder === undefined || tryMatch(holder, seenAgents)) {
        owner.set(agentId, demandIndex);
        return true;
      }
    }
    return false;
  };

  // 多轮增广：保底需求先登记时可能占住关键坐席，单轮 Kuhn 会错过
  // 本可成立的全局重排（例如把 lin 让给投诉、bo 接 general 保底）。
  // 重复扫描直到一轮内没有新增匹配，即得到最大匹配。
  const matchedBy = new Array(demands.length).fill(false);
  let grew = true;
  while (grew) {
    grew = false;
    demands.forEach((demand, index) => {
      if (matchedBy[index]) return;
      if (tryMatch(index, new Set())) {
        matchedBy[index] = true;
        grew = true;
      }
    });
  }
  return {
    feasible: matchedBy.every(Boolean),
    unmatchedIndexes: matchedBy
      .map((matched, index) => (matched ? -1 : index))
      .filter((index) => index >= 0),
    // agentId -> 需求下标，由调用方按自己的 key 体系聚合。
    owner,
  };
}

/**
 * 判断一组技能需求能否由在岗坐席兑现。
 * @param {Array<{id:string, skills:string[]}>} agents 时段内实际在岗坐席
 * @param {Array<{key:string, skill:string, units:number}>} needs
 *   key 为需求来源（队列 id 或承诺 id），units 为该来源占用的容量份数
 * @returns {{feasible:boolean, unmatched:string[], assignment:Map<string,string[]>}}
 */
export function canCover(agents, needs) {
  const demands = [];
  const groupOfUnit = [];
  for (const need of needs) {
    for (let unit = 0; unit < need.units; unit += 1) {
      demands.push({ key: `${need.key}#${unit}`, skill: need.skill });
      groupOfUnit.push(need.key);
    }
  }
  const result = maximumMatching(agents, demands);
  const assignment = new Map();
  for (const [agentId, demandIndex] of result.owner) {
    const group = groupOfUnit[demandIndex];
    assignment.set(group, [...(assignment.get(group) ?? []), agentId]);
  }
  return {
    feasible: result.feasible,
    unmatched: [...new Set(result.unmatchedIndexes.map((index) => groupOfUnit[index]))],
    assignment,
  };
}
