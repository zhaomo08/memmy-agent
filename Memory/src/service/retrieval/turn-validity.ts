import type { MemoryRow, UserMemoryRecord } from "../../types.js";
import { isRecord } from "../../utils/json.js";

type Reason = "expired" | "superseded" | "conflict" | "duplicate" | "inactive";
type Entry = { id: string; time: number; value: string };
const text = (v: unknown) => typeof v === "string" ? v.trim() : "";
const date = (v: unknown) => Date.parse(text(v));
const day = 86_400_000;

// 只对带明确状态的旧运行快照使用年龄阈值。技术文档、用户偏好、一般经验不按年龄失效。
const runtimeSnapshot = /(?:当前|目前|现在|本机|实测|检查时).{0,24}(?:监听|运行在|已启动|已停止|已安装|部署在|版本(?:为|是|号|[:：\s]*v?\d)|端口(?:为|是|[:：\s]*\d))|(?:已经?|刚刚)(?:部署到|切换到|迁移到|升级到|启动了|停止了)|(?:正在监听|监听地址|服务地址|运行地址|服务端口|访问地址|本机端口)[:：为是\s]*(?:https?:\/\/|localhost|127\.|\d{2,5})|\b(?:currently running on|listening on|installed version[: ]+v?\d)/iu;

// 只识别单句、单值的明确自述。保留项目限定、多值和假设表达。
function userSetting(content: string): [string, string] | undefined {
  const match = /^我的默认(编辑器|浏览器|编程助手|终端|包管理器|回复语言)(?:是|为|改为|改成|[:：])\s*([\p{L}\d._+-]+(?: [A-Za-z0-9._+-]+){0,3})[。.]?$/u.exec(content.trim());
  if (!match || /(?:如果|或者|以及|还是|可能|临时|仅限|有时|除外|的话|不再|并且|和|或)/u.test(match[2]!)) return;
  return [match[1]!, match[2]!.replace(/\.$/, "")];
}

function add(groups: Map<string, Entry[]>, key: unknown[], entry: Entry) {
  const k = JSON.stringify(key);
  const rows = groups.get(k) ?? [];
  rows.push(entry);
  groups.set(k, rows);
}

/** 每次自动召回单独计算。只记录被排除的 ID 和原因，不改存储，不缓存正文。 */
export class TurnValidity {
  readonly dropped = new Map<string, Reason>();
  private readonly blockedTurns = new Set<string>();
  private readonly userReasons = new Map<string, Reason>();
  private readonly maxAge: number;

  constructor(users: UserMemoryRecord[], private readonly now = Date.now()) {
    const days = Number(process.env.MEMMY_RUNTIME_MAX_AGE_DAYS);
    this.maxAge = (Number.isInteger(days) && days >= 1 && days <= 365 ? days : 30) * day;
    const groups = new Map<string, Entry[]>();
    const replaced = new Set(users.filter(m => m.status === "active" && !m.deletedAt && !m.replacedByMemoryId)
      .map(m => JSON.stringify([m.userId, m.replacesMemoryId])));
    for (const m of users) {
      if (m.replacedByMemoryId || replaced.has(JSON.stringify([m.userId, m.id]))) {
        this.userReasons.set(m.id, "superseded");
        continue;
      }
      if (m.status !== "active" || m.deletedAt) continue;
      const setting = userSetting(m.content);
      if (setting) add(groups, [m.userId, setting[0]], { id: m.id, time: date(m.createdAt), value: setting[1] });
    }
    this.resolve(groups, this.userReasons);
    for (const m of users) {
      if (this.userReasons.has(m.id) && m.sourceTurnId) this.blockedTurns.add(JSON.stringify([m.userId, m.sourceTurnId]));
    }
  }

  private resolve(groups: Map<string, Entry[]>, out: Map<string, Reason>) {
    for (const group of groups.values()) {
      if (group.length < 2) continue;
      group.sort((a, b) => b.time - a.time || a.id.localeCompare(b.id));
      const first = group[0]!;
      // 观测时间缺失或最新时间相同且值不同，不把任一值当成当前事实。
      const unclear = group.some(e => !Number.isFinite(e.time) || e.time > this.now ||
        (e.time === first.time && e.value !== first.value));
      for (const e of group) {
        if (unclear) out.set(e.id, "conflict");
        else if (e.id !== first.id) out.set(e.id, e.value === first.value ? "duplicate" : "superseded");
      }
    }
  }

  filterUsers(rows: UserMemoryRecord[]): UserMemoryRecord[] {
    return rows.filter(m => {
      const reason = m.status !== "active" || m.deletedAt ? "inactive" :
        m.replacedByMemoryId ? "superseded" : this.userReasons.get(m.id);
      if (reason) this.dropped.set(m.id, reason);
      return !reason;
    });
  }

  filterAgent(rows: MemoryRow[]): MemoryRow[] {
    const groups = new Map<string, Entry[]>();
    const seen = new Set<string>();
    for (const m of rows) {
      const meta = m.properties.internal_info;
      const trace = isRecord(meta.trace) ? meta.trace : {};
      const scope = [m.userId, m.info.profile_id, m.info.project_id, m.visibility,
        m.visibility === "session" ? m.sessionId : null];
      if (m.deletedAt || m.status === "archived" || m.status === "deleted") {
        this.dropped.set(m.id, "inactive");
        continue;
      }
      if (text(meta.superseded_by_skill_id)) {
        this.dropped.set(m.id, "superseded");
        continue;
      }
      const until = date(meta.expires_at ?? m.info.expires_at);
      if (until <= this.now) {
        this.dropped.set(m.id, "expired");
        continue;
      }
      let key: string | undefined;
      if (m.memoryLayer === "L1") {
        const turn = text(meta.source_raw_turn_id ?? meta.raw_turn_id ?? trace.raw_turn_id);
        if (turn && this.blockedTurns.has(JSON.stringify([m.userId, turn]))) {
          this.dropped.set(m.id, "superseded");
          continue;
        }
        const observed = date(meta.observed_at ?? m.info.observed_at ?? m.timeline);
        const answer = text(trace.agentText) || m.memoryValue;
        if (observed <= this.now - this.maxAge && runtimeSnapshot.test(answer)) {
          this.dropped.set(m.id, "expired");
          continue;
        }
        const claims = meta.claims;
        const claim = Array.isArray(claims) && claims.length === 1 ? claims[0] : undefined;
        if (isRecord(claim) && claim.evidence_status === "verified" && text(claim.key) && text(claim.scope_key)) {
          add(groups, [...scope, claim.scope_key, claim.key], {
            id: m.id, time: date(claim.observed_at ?? meta.observed_at ?? m.timeline),
            value: JSON.stringify(claim.value ?? answer)
          });
          continue;
        }
        if (answer.trim()) key = JSON.stringify([...scope, "trace", text(trace.userText), answer.trim()]);
      } else if (m.memoryLayer === "Skill" && meta.read_only === true &&
        text(meta.source_skill_id) && text(meta.source_content_hash)) {
        key = JSON.stringify([...scope, "skill", meta.source_skill_id, meta.source_content_hash]);
      }
      if (key && seen.has(key)) this.dropped.set(m.id, "duplicate");
      if (key) seen.add(key);
    }
    this.resolve(groups, this.dropped);
    return rows.filter(m => !this.dropped.has(m.id));
  }

  counts() {
    const counts: Partial<Record<Reason, number>> = {};
    for (const reason of this.dropped.values()) counts[reason] = (counts[reason] ?? 0) + 1;
    return counts;
  }
}
