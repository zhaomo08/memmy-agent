import type { RecallHit } from "../../types.js";

// 自动召回以用户原文为依据。仓库提示、标签和泛用动词不能单独触发注入。
const genericEnglish = new Set("a an and are also can could do fix for from help how in is it me my of on or please the this to that what with you your agent agents skill skills use using would should".split(" "));
const genericChinese = /(?:帮我|请问|我们|这个|那个|这些|那些|一下|如何|怎么|可以|需要|是否|目前|现在|最近|上次|之前|接下来|继续|按照|第一条|第二条|更新|优化|改进|分析|处理|执行|使用|配置|项目|方案|计划|任务|问题|实现|开发|查看|进行|最新|建议|系统|支持|本机|我的|什么|情况|已经|相关|关于|操作|记得|回忆|历史|记录)/gu;

export function selectTurnHits(query: string, hits: RecallHit[]): RecallHit[] {
  const words = new Set((query.toLowerCase().match(/[a-z][a-z0-9_]{1,}/g) ?? [])
    .filter(word => !genericEnglish.has(word)));
  const pairs = new Set<string>();
  for (const run of query.replace(genericChinese, " ").match(/[\p{Script=Han}]{2,}/gu) ?? []) {
    for (let i = 1; i < run.length; i++) pairs.add(run.slice(i - 1, i + 1));
  }
  const seen = new Set<string>();
  const kept: RecallHit[] = [];
  for (const hit of hits) {
    const text = [hit.title, hit.snippet, hit.sourceSkillId].join(" ").toLowerCase();
    const english = text.match(/[a-z][a-z0-9_]{1,}/g) ?? [];
    const matches = english.some(word => words.has(word));
    const overlap = [...pairs].filter(pair => text.includes(pair)).length;
    if (!matches && (!pairs.size || overlap < Math.min(pairs.size, Math.max(2, Math.ceil(pairs.size / 4))))) continue;
    const key = hit.sourceSkillId || hit.sourceTurnId || hit.snippet.trim() || hit.id;
    if (seen.has(key)) continue;
    seen.add(key);
    kept.push(hit);
    if (kept.length === 2) break;
  }
  return kept;
}
