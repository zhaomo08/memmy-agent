import { afterEach, describe, expect, it, vi } from "vitest";
import { Repositories } from "../../../src/storage/repositories.js";
import { TurnValidity } from "../../../src/service/retrieval/turn-validity.js";
import { buildUserMemory } from "../../../src/service/user-memory/user-memory.js";
import type { MemoryRow } from "../../../src/types.js";
import { createMemoryServiceFixture } from "../../fixtures/memory-service-fixture.js";

const { cleanup, createTestService } = createMemoryServiceFixture();
afterEach(() => { cleanup(); vi.unstubAllEnvs(); });
const old = "2025-01-01T00:00:00Z";
const fresh = "2026-04-10T00:00:00Z";
const now = Date.parse(fresh);

function trace(id: string, answer: string, meta: Record<string, unknown> = {}): MemoryRow {
  return { id, timeline:old, userId:"one", memoryType:"LongTermMemory", status:"activated",
    visibility:"private", memoryValue:answer, tags:[], info:{ project_id:"p" }, memoryLayer:"L1",
    version:1, createdAt:old, updatedAt:fresh, properties:{internal_info:{
      memory_layer:"L1", trace:{ userText:"检查状态", agentText:answer }, ...meta
    }} };
}
function user(id: string, content: string, createdAt=old) {
  return buildUserMemory({ id, sourceTurnId:id+"-turn", userId:"one", memoryTypes:["User Preference"], content, createdAt });
}

describe("前置记忆有效性", () => {
  it("按观测时间判断运行快照，保留旧经验、未知日期和有新观测的记录", () => {
    const v = new TurnValidity([],now);
    const state = "服务地址：http://127.0.0.1:4000";
    const keep = v.filterAgent([trace("a",state),trace("b","一般通过配置文件设置端口"),
      trace("c",state,{observed_at:fresh}),trace("d","当前运行在本机",{observed_at:"unknown"}),
      trace("e","独立记录",{expires_at:fresh})]);
    expect(keep.map(m=>m.id)).toEqual(["b","c","d"]);
    expect(v.counts()).toEqual({expired:2});
  });

  it("可调整时效，错误参数回到 30 天", () => {
    const m = trace("a","目前已安装新版服务",{observed_at:"2026-04-01T00:00:00Z"});
    vi.stubEnv("MEMMY_RUNTIME_MAX_AGE_DAYS","7");
    expect(new TurnValidity([],now).filterAgent([m])).toEqual([]);
    vi.stubEnv("MEMMY_RUNTIME_MAX_AGE_DAYS","0");
    expect(new TurnValidity([],now).filterAgent([m])).toEqual([m]);
  });

  it("工具观测只在同用户、项目、设备、事实键下比较；同时间冲突两边都不注入", () => {
    const make=(id:string,value:string,at:string,scope="mac")=>trace(id,value,{claims:[
      { key:"device.total_memory", scope_key:scope, evidence_status:"verified", value, observed_at:at }
    ]});
    const v = new TurnValidity([],now);
    const rows = [make("a","8",old),make("b","16",fresh),make("c","32",old,"mini"),
      {...make("d","64",old),userId:"two"},{...make("e","128",old),info:{project_id:"other"}}];
    expect(v.filterAgent(rows).map(m=>m.id)).toEqual(["b","c","d","e"]);
    expect(v.counts()).toEqual({superseded:1});
    const tie = new TurnValidity([],now);
    expect(tie.filterAgent([make("x","8",fresh),make("y","16",fresh)])).toEqual([]);
    expect(tie.counts()).toEqual({conflict:2});
  });

  it("只折叠明确单值的默认设置；未命中新偏好时也不复活旧偏好及其来源", () => {
    const a=user("a","我的默认编辑器是 VS Code");
    const b=user("b","我的默认编辑器改为 Zed",fresh);
    const c=user("c","在工作项目我的默认编辑器是 IDEA");
    const d=user("d","我的默认编辑器是 VS Code 或 Zed");
    const v=new TurnValidity([a,b,c,d],now);
    expect(v.filterUsers([a,c,d])).toEqual([c,d]);
    expect(v.filterAgent([trace("t","VS Code",{source_raw_turn_id:a.sourceTurnId})])).toEqual([]);
    expect(v.counts()).toEqual({superseded:2});
  });

  it("尊重显式替换关系和状态，保留不同用户及长期偏好", () => {
    const a=user("a","回答请使用中文");
    const b={...user("b","回答请使用英文",fresh),replacesMemoryId:"a"};
    const c={...user("c","回答请使用中文"),userId:"two"};
    const d={...user("d","旧版"),status:"archived" as const};
    const v=new TurnValidity([a,b,c],now);
    expect(v.filterUsers([a,b,c,d])).toEqual([b,c]);
    expect(v.counts()).toEqual({superseded:1,inactive:1});
  });

  it("相同会话正文只留一个，保留不同项目、不同输入和不同内容版本", () => {
    const a=trace("a","同样的内容");
    const b=trace("b","同样的内容");
    const c=trace("c","同样的内容",{trace:{userText:"其他问题",agentText:"同样的内容"}});
    const skill=(id:string,hash:string):MemoryRow=>({...trace(id,"步骤"),memoryLayer:"Skill",
      properties:{internal_info:{memory_layer:"Skill",source_skill_id:"shared",read_only:true,source_content_hash:hash}}});
    const v=new TurnValidity([],now);
    expect(v.filterAgent([a,b,c,{...b,id:"d",info:{project_id:"q"}},skill("s","one"),skill("t","one"),skill("u","two")])
      .map(m=>m.id)).toEqual(["a","c","d","s","u"]);
    expect(v.counts()).toEqual({duplicate:2});
  });

  it("用户偏好替换时阻止只命中旧值的自动召回，保留原始记录和手动检索", async () => {
    const {db, service} = createTestService();
    try {
      const repo = new Repositories(db.db).userMemories;
      const {sessionId} = service.openSession({namespace:{source:"codex", profileId:"test", userId:"one"}});
      repo.insert(user("old-editor", "我的默认编辑器是 OldEditor"));
      repo.insert(user("new-editor", "我的默认编辑器是 NewEditor", fresh));
      const query = "OldEditor";
      const start = await service.startTurn({sessionId, query, contextHints:{taskKind:"local"}});
      expect(start.status).toContain("validity:superseded");
      expect(start.sourceMemoryIds).not.toContain("old-editor");
      expect((await service.search({sessionId, query})).hits.map(h => h.id)).toContain("old-editor");
      const current = await service.startTurn({sessionId, query:"NewEditor", contextHints:{taskKind:"local"}});
      expect(current.sourceMemoryIds).toContain("new-editor");
      expect(repo.listActive("one")).toHaveLength(2);
    } finally { db.close(); }
  });

  it.each(["code","local"])("真实服务 %s 路由在排序前排除过期技能并记录原因，手动查询和回退开关仍可用", async taskKind=>{
    const {db,service}=createTestService();
    try {
      const namespace={source:"codex",profileId:"test",userId:"validity-test"};
      const {sessionId}=service.openSession({namespace});
      const query="sqlite migration verification";
      const item=service.addMemory({namespace,requestId:"validity-skill",layer:"Skill",title:query,
        content:"Inspect sqlite migration verification before updating.",source:"antigravity",
        sourceAgentId:"antigravity",sourceSkillId:"db",sourceSkillVersion:"1"});
      db.db.prepare("UPDATE memories SET properties_json=json_set(properties_json,'$.internal_info.expires_at',?) WHERE id=?")
        .run(old,item.id);
      const args={sessionId,query,contextHints:{taskKind}};
      const start=await service.startTurn(args);
      expect(start.status).toContain("validity:expired");
      expect(start.sourceMemoryIds).not.toContain(item.id);
      expect(start.hits).toEqual([]);
      const event=db.db.prepare("SELECT dropped_json,request_json FROM recall_events WHERE id=?")
        .get(start.searchEventId) as {dropped_json:string;request_json:string};
      expect(JSON.parse(event.dropped_json)).toContainEqual({id:item.id,reason:"validity:expired"});
      expect(JSON.parse(event.request_json).turnValidity).toEqual({expired:1});
      expect((await service.search(args)).hits.map(x=>x.id)).toContain(item.id);
      vi.stubEnv("MEMMY_RECALL_VALIDITY","0");
      expect((await service.startTurn(args)).hits.map(x=>x.id)).toContain(item.id);
    } finally { db.close(); }
  });
});
