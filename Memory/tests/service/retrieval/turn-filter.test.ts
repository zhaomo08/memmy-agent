import { expect, it } from "vitest";
import type { RecallHit } from "../../../src/types.js";
import { selectTurnHits } from "../../../src/service/retrieval/turn-filter.js";

function candidate(snippet: string, i: number): RecallHit {
  return { id: String(i), kind: "user_memory", memoryLayer: "UserMemory", status: "activated",
    score: 1, tags: ["Heimdall", "咖啡"], source: "search", snippet };
}

// 正例、相邻领域反例、完全无关的干扰项。禁止用原始私人会话作为 CI 输入。
const corpus = [
  "小红书发布前需要核实账号", "微信公众号的草稿写入要先查回执", "Telegram Bot 配置",
  "Heimdall 代码检索需要检查索引漂移", "Memmy 记忆召回调整", "升级备份前先验证数据库",
  "Mini 上执行视频剪辑", "语音合成使用分句缓存", "Redis 连接池需要限制并发"
].map(candidate);

it.each([
  ["如何检查 Heimdall 索引", ["3"]], ["调整 Memmy 记忆召回", ["4"]],
  ["微信公众号草稿写入", ["1"]], ["语音合成的分句缓存", ["7"]],
  ["Redis 连接池", ["8"]], ["用 Telegram Bot", ["2"]],
  ["我的咖啡配置", []], ["做第一条改进", []], ["分析这个项目的维护成本", []],
  ["比较三种 Agent 的优缺点", []], ["检查 miniature 工具的配置", []],
  ["请分析火星探测计划", []], ["当前系统需要更新吗", []],
] as Array<[string, string[]]>)("普通前置筛选 %s", (query, expected) => {
  expect(selectTurnHits(query, corpus).map(h => h.id)).toEqual(expected);
});

it("同一来源只保留一项，最多两项，优先原排序", () => {
  const hits = ["Redis 状态", "Redis 状态更新", "Redis 服务", "Redis 备份"].map(candidate)
    .map((h, i) => ({ ...h, sourceTurnId: i < 2 ? "shared" : h.id }));
  expect(selectTurnHits("Redis", hits).map(h => h.id)).toEqual(["0", "2"]);
});
