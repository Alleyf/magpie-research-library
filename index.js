// magpie tool plugin entry: exposes the research library to every agent
// through magpie's MCP server (tools appear as research-library_<tool>).
// IMPORTANT: export only the plugin function — magpie calls every exported
// function as a plugin. Core logic lives in lib.js.
import { tool } from "@opencode-ai/plugin";
import { startService } from "./server.js";
import {
  loadState, saveState, searchResources, listLibrary, addResource, updateResource,
  createCollection, renameCollection, deleteCollection, moveCollection,
  fetchIcon, refreshIcons, libraryStats,
  enrichResource, enrichAll, builtinIcon,
  buildAgentPrompt,
  pendingEnrichResources, markPendingEnrich,
  listGraph, addEdge, removeEdge, setStage,
  createStage, renameStage, deleteStage, moveStage,
} from "./lib.js";

// v0.7.0: the plugin also serves its own page over a local HTTP service, so the
// page can reach magpie's models (magpie plugin pages have no network at all).
// The host is Bun; starting the server at module load is the documented pattern.
const serviceReady = startService()
  .then((info) => {
    console.log(`[research-library] listening on http://127.0.0.1:${info.port}`);
    return info;
  })
  .catch((err) => {
    console.error("[research-library] 服务起不来：" + (err?.message || err));
    return null;
  });

function note() {
  return "已写入科研资源库的库文件 ~/.config/magpie/research-library/library.json，页面（重新打开即可）会直接看到。";
}

export const ResearchLibraryTools = async () => ({
  tool: {
    search: tool({
      description:
        "搜索用户的科研资源库（Research library search）。写论文、画图、做实验前先查这里有没有现成的 Skill / 提示词 / GitHub 仓库 / 推特帖子 / 抖音小红书B站分享可用，例如查「写作」「绘图」「审稿」，也可按分享口令搜。Returns matching resources with title, url, summary, tags, status, rating, shareCode, prompt (提示词正文), stars (GitHub star 数), skillName.",
      args: {
        query: tool.schema.string().optional().describe("关键词空格分隔（AND），支持 tag:写作 type:Skill status:在用 collection:论文写作 pinned:yes 语法；留空返回全部"),
        collection: tool.schema.string().optional().describe("集合名（用户自建，如「论文写作」；「未分类」指无集合）"),
        type: tool.schema.string().optional().describe("类型：Skill / 提示词 / GitHub 仓库 / 推特 / 抖音 / 小红书 / B站 / 微信公众号 / 知乎 / 论文 / 笔记 / 其他"),
        status: tool.schema.string().optional().describe("状态：待评估 / 已收藏 / 在用 / 已弃用"),
        tag: tool.schema.string().optional().describe("按标签过滤"),
        pinned: tool.schema.boolean().optional().describe("true 只看置顶"),
        stage: tool.schema.string().optional().describe("科研环节：选题调研 / 方案设计 / 实验实现 / 数据绘图 / 论文写作 / 润色投稿（用户可自定义）"),
        limit: tool.schema.number().int().min(1).max(100).optional().describe("最多返回条数，默认 20"),
      },
      async execute(args) {
        const { library } = loadState();
        const hits = searchResources(library, args);
        return JSON.stringify({ count: hits.length, results: hits }, null, 2);
      },
    }),

    list: tool({
      description:
        "列出科研资源库的集合与全部资源标题（List research library）。想知道库里有什么、有哪些集合时用。",
      args: {
        collection: tool.schema.string().optional().describe("只列某个集合，如「论文写作」"),
      },
      async execute(args) {
        const { library } = loadState();
        return JSON.stringify(listLibrary(library, args), null, 2);
      },
    }),

    add: tool({
      description:
        "把链接或分享文本加入科研资源库（Add to research library）。用户分享 GitHub 仓库、Skill、提示词、推特帖子、网页，或粘贴抖音/小红书/B站/微信公众号/知乎的分享口令文本并说「收藏/入库/加到资源库」时用：分享文本放 text 参数（原文整段），会自动解析标题、作者、口令、链接与环节并去重；没有链接的抖音口令不会编造 URL。**只给 GitHub 仓库地址即可，不必提供内容**：入库后自动抓取仓库 description、topics（转为标签）、语言、star 数与 README 摘要，并据此填写用途（summary）与标签；Skill 仓库额外读 SKILL.md 的 name/description（支持子目录）。summary/scenario/tags 若你已了解真实内容可自行填写，否则留空由抓取补全，不要编造。",
      args: {
        url: tool.schema.string().optional().describe("资源链接（GitHub / X / 抖音 / 小红书 / B站 / 任意网址，可带分享参数）；与 text 至少给一个。GitHub 仓库只给地址即可，内容会自动抓取"),
        text: tool.schema.string().optional().describe("分享文本原文，如抖音「…【标题】长按复制打开抖音…口令」、小红书/B站分享文案；自动解析标题/口令/链接"),
        title: tool.schema.string().optional().describe("标题；省略时从链接推导"),
        summary: tool.schema.string().optional().describe("一句话用途；GitHub 仓库省略时会自动用仓库描述/README 摘要填充"),
        scenario: tool.schema.string().optional().describe("使用场景，如「写摘要与引言」"),
        prompt: tool.schema.string().optional().describe("提示词正文（类型=提示词时填写，方便在库里一键复制）"),
        tags: tool.schema.array(tool.schema.string()).optional().describe("标签，如 [\"写作\",\"Skill\"]；GitHub 仓库省略时会自动用仓库 topics 填充"),
        collection: tool.schema.string().optional().describe("集合名；不存在会自动新建；省略进「待整理收件箱」（无则未分类）"),
        stage: tool.schema.string().optional().describe("科研环节（拓扑图泳道）：选题调研 / 方案设计 / 实验实现 / 数据绘图 / 论文写作 / 润色投稿；不存在会自动新建；省略时按标签推断"),
        type: tool.schema.string().optional().describe("类型：Skill / 提示词 / GitHub 仓库 / 推特 / 抖音 / 小红书 / B站 / 微信公众号 / 知乎 / 论文 / 笔记 / 其他；省略时推导"),
        status: tool.schema.string().optional().describe("状态：待评估 / 已收藏 / 在用 / 已弃用"),
        pinned: tool.schema.boolean().optional().describe("是否置顶"),
      },
      async execute(args) {
        if (!args.url && !args.text) {
          return JSON.stringify({ created: false, error: "url 与 text 至少给一个（分享口令文本放 text）。" }, null, 2);
        }
        const { library } = loadState();
        const result = addResource(library, args);
        if (!result.created) {
          return JSON.stringify({ ...result, message: "库里已有这条，未重复添加。" }, null, 2);
        }
        // Best-effort enrichment: real icon (GitHub avatar / favicon), GitHub
        // stars, SKILL.md name/description. Fallback to an offline brand icon
        // so even network failures show a real logo instead of a letter.
        const stored = library.resources.find((r) => r.id === result.resource.id);
        let enriched = { changed: [] };
        if (stored) {
          try { enriched = await enrichResource(stored, { timeoutMs: 10000 }); }
          catch { /* never blocks add */ }
          if (!stored.icon) {
            const bi = builtinIcon(stored.url, stored.type);
            if (bi) { stored.icon = bi; enriched.changed.push("icon(brand)"); }
          }
          result.resource = { ...result.resource, icon: stored.icon, stars: stored.stars, skillName: stored.skillName, prompt: stored.prompt };
        }
        result.enriched = enriched.changed;
        result.icon = enriched.changed.some((c) => c.indexOf("icon") === 0) ? "已获取" : "未抓到（已回退品牌图标）";
        if (stored?.repoMeta) {
          result.repo = {
            fullName: stored.repoMeta.fullName,
            description: stored.repoMeta.description || stored.repoMeta.readmeSummary || "",
            topics: stored.repoMeta.topics || [],
            language: stored.repoMeta.language || "",
          };
        }
        saveState(library);
        const extra = result.createdCollection ? `已新建集合「${result.createdCollection}」。` : "";
        return JSON.stringify({ ...result, message: extra + note() }, null, 2);
      },
    }),

    prompt: tool({
      description:
        "生成一段可直接给其他 agent 使用的科研资源库提示词（Build agent prompt from research library）。按科研环节分组，组内区分 Skill / 提示词 / 其他资源，每条含名称、用途、链接与 star 数，末尾附资源关系；提示词正文会内联。用户说「把资源库整理成提示词」「给 agent 一份清单」「生成给 codex/claude 的说明」时用。",
      args: {
        scope: tool.schema.enum(["all", "skills", "prompts", "collection", "stage"]).optional().describe("范围：all 全部、skills 仅 Skill、prompts 仅提示词、collection 按集合、stage 按科研环节"),
        collection: tool.schema.string().optional().describe("collection 时的集合名"),
        stage: tool.schema.string().optional().describe("stage 时的科研环节名，如「论文写作」"),
        includePrompts: tool.schema.boolean().optional().describe("是否内联提示词正文，默认 true"),
        includeRelations: tool.schema.boolean().optional().describe("是否包含资源关系，默认 true"),
        includeUnused: tool.schema.boolean().optional().describe("是否包含已弃用资源，默认 false"),
        intro: tool.schema.string().optional().describe("开头引导语；省略则用默认引导语"),
        title: tool.schema.string().optional().describe("提示词标题，默认「科研资源库」"),
      },
      async execute(args) {
        const { library } = loadState();
        let ids = null;
        if (args.scope === "collection" && args.collection) {
          const col = (library.collections || []).find((c) => c.name === args.collection);
          ids = col ? library.resources.filter((r) => r.collectionId === col.id).map((r) => r.id) : [];
        } else if (args.scope === "stage" && args.stage) {
          const st = (library.stages || []).find((s) => s.name === args.stage);
          ids = st ? library.resources.filter((r) => (r.stages?.length ? r.stages : [r.stage]).includes(st.id)).map((r) => r.id) : [];
        } else if (args.scope === "skills") {
          ids = library.resources.filter((r) => r.type === "Skill").map((r) => r.id);
        } else if (args.scope === "prompts") {
          ids = library.resources.filter((r) => r.type === "提示词").map((r) => r.id);
        }
        const text = buildAgentPrompt(library, {
          ids: ids || undefined,
          includePrompts: args.includePrompts !== false,
          includeRelations: args.includeRelations !== false,
          includeUnused: !!args.includeUnused,
          intro: args.intro || undefined,
          title: args.title || undefined,
        });
        if (!text) return JSON.stringify({ empty: true, message: "该范围内没有资源可生成提示词。" }, null, 2);
        return JSON.stringify({ prompt: text, chars: text.length }, null, 2);
      },
    }),

    collections: tool({
      description:
        "管理科研资源库的集合（Manage research library collections）：list 列出集合与条数，create 新建，rename 改名/改描述，delete 删除（任何集合都能删，包括最后一个；其中资源移到「待整理收件箱」，没有则变为未分类），move 上移/下移排序。用户说「建个集合」「把集合改名」「删掉某集合」时用。",
      args: {
        action: tool.schema.enum(["list", "create", "rename", "delete", "move"]).describe("操作"),
        name: tool.schema.string().optional().describe("集合名（create 时为新集合名，其余为目标集合）"),
        newName: tool.schema.string().optional().describe("rename 时的新名字"),
        description: tool.schema.string().optional().describe("集合描述（create/rename）"),
        direction: tool.schema.enum(["up", "down"]).optional().describe("move 时的方向"),
        color: tool.schema.string().optional().describe("集合颜色（十六进制，如 #4d7a52），create/rename 时用"),
        icon: tool.schema.string().optional().describe("集合图标（一个 emoji 或短文本），create/rename 时用"),
      },
      async execute(args) {
        const { library } = loadState();
        let result;
        if (args.action === "list") {
          return JSON.stringify(listLibrary(library).collections, null, 2);
        } else if (args.action === "create") {
          result = createCollection(library, { name: args.name, description: args.description, color: args.color, icon: args.icon });
        } else if (args.action === "rename") {
          result = renameCollection(library, { name: args.name, newName: args.newName, description: args.description, color: args.color, icon: args.icon });
        } else if (args.action === "delete") {
          result = deleteCollection(library, { name: args.name });
        } else if (args.action === "move") {
          result = moveCollection(library, { name: args.name, direction: args.direction || "up" });
        }
        const ok = result.created || result.updated || result.deleted || result.moved;
        if (!ok) return JSON.stringify(result, null, 2);
        saveState(library);
        return JSON.stringify({ ...result, message: note() }, null, 2);
      },
    }),

    refresh_icons: tool({
      description:
        "给科研资源库里缺图标的资源抓取图标（Refresh resource icons）：GitHub 用作者头像、其他站点用 favicon，存为 data URI 供页面显示。用户说「图标没了/补一下图标」或页面里新加的资源只有字母头像时用。force=true 时全部重抓。想同时补 GitHub star 数与 Skill 描述请用 enrich 工具。",
      args: {
        force: tool.schema.boolean().optional().describe("true 时连已有图标一起重抓，默认只补缺失"),
      },
      async execute(args) {
        const { library } = loadState();
        const result = await refreshIcons(library, { force: !!args.force });
        saveState(library);
        return JSON.stringify({ ...result, message: note() }, null, 2);
      },
    }),

    enrich: tool({
      description:
        "补全科研资源库里资源的元数据（Enrich research library resources）：GitHub 仓库抓 star 数与仓库元信息（description、topics→标签、语言，仓库没写描述时用 README 摘要）、Skill 仓库读 SKILL.md 的 name/description 作为标题与用途、给缺图标的资源抓真实图标（失败回退内置品牌图标）。页面里的「AI 补全元信息」走的是插件服务 + magpie 自己的模型（会写一句话用途/标签/环节）；本工具只抓硬元信息、不耗模型额度，适合批量跑或 agent 自主维护。给 GitHub 仓库地址即可，内容自动抓取，不必手填。用户说「补全信息/更新 star 数/刷新图标/同步 Skill 描述」时用。默认只处理缺失项；force=true 时全部重抓（含已存在的标题/用途/star）。",
      args: {
        ids: tool.schema.array(tool.schema.number().int()).optional().describe("只补全指定资源 id 列表；省略则处理全部（含页面标记的待补全项）"),
        force: tool.schema.boolean().optional().describe("true 时连已有数据一起重抓，默认只补缺失"),
      },
      async execute(args) {
        const { library } = loadState();
        const pending = pendingEnrichResources(library).map((r) => r.id);
        const ids = args.ids || (pending.length ? pending : undefined);
        const result = await enrichAll(library, { ids, force: !!args.force, timeoutMs: 10000 });
        saveState(library);
        return JSON.stringify({
          ...result,
          pendingBefore: pending.length,
          message: (pending.length ? `已处理 ${pending.length} 条页面待补全项。` : "") + note(),
        }, null, 2);
      },
    }),

    stats: tool({
      description:
        "科研资源库统计（Research library stats）：总数、按状态/类型/集合分布、置顶数、热门标签、最近添加。用户问「库里有多少/都有些什么」时用。",
      args: {},
      async execute() {
        const { library } = loadState();
        return JSON.stringify(libraryStats(library), null, 2);
      },
    }),

    update: tool({
      description:
        "更新科研资源库中一条资源的状态/评分/摘要/备注/提示词正文（Update research library entry）。评估或用过某个资源后，把结论写回库里，如 status 改为「在用」「已弃用」，rating 1-5；提示词资源可用 prompt 字段改正文。",
      args: {
        id: tool.schema.number().int().optional().describe("资源 id（search/list 结果里有）"),
        url: tool.schema.string().optional().describe("或用资源链接定位"),
        status: tool.schema.string().optional().describe("状态：待评估 / 已收藏 / 在用 / 已弃用"),
        title: tool.schema.string().optional().describe("新标题"),
        type: tool.schema.string().optional().describe("新类型"),
        pinned: tool.schema.boolean().optional().describe("置顶/取消置顶"),
        rating: tool.schema.number().int().min(1).max(5).optional().describe("评分 1-5"),
        summary: tool.schema.string().optional().describe("一句话用途"),
        prompt: tool.schema.string().optional().describe("提示词正文（类型=提示词时，方便一键复制）"),
        notes: tool.schema.string().optional().describe("备注/评估结论"),
        scenario: tool.schema.string().optional().describe("使用场景"),
        tags: tool.schema.array(tool.schema.string()).optional().describe("标签（整体替换）"),
        collection: tool.schema.string().optional().describe("移动到某集合（集合名；「未分类」移出集合；不存在自动新建）"),
        stage: tool.schema.string().optional().describe("移动到某科研环节（环节名；「未归类」移出；不存在自动新建）"),
        stages: tool.schema.array(tool.schema.string()).optional().describe("一次指定多个科研环节（资源可跨环节；第一项是主环节）"),
      },
      async execute(args) {
        const { library } = loadState();
        const result = updateResource(library, args);
        if (!result.updated) return JSON.stringify(result, null, 2);
        saveState(library);
        return JSON.stringify({ ...result, message: note() }, null, 2);
      },
    }),
    graph: tool({
      description:
        "科研拓扑图：资源之间的关系与科研环节（Research topology graph）。list 查看环节泳道、节点与全部关系；add_edge 建关系——kind: flow 前后衔接（上游产出喂下游，如调研→写作）、replace 并列替换（同类二选一）、combine 配合组合（一起用）、reference 参考启发；remove_edge 删关系；set_stage 把资源放到某环节（可传多个环节，资源能跨环节；选题调研/方案设计/实验实现/数据绘图/论文写作/润色投稿）；create_stage/rename_stage/delete_stage/move_stage 管理环节（删环节资源变未归类）。用户谈到「流程/拓扑/哪个接哪个/替代关系」或让你整理资源关系时用。from/to/resource 可用 id、标题或链接。",
      args: {
        action: tool.schema.enum(["list", "add_edge", "remove_edge", "set_stage",
          "create_stage", "rename_stage", "delete_stage", "move_stage"]).describe("操作"),
        from: tool.schema.string().optional().describe("关系起点（id/标题/链接）"),
        to: tool.schema.string().optional().describe("关系终点（id/标题/链接）"),
        kind: tool.schema.enum(["flow", "replace", "combine", "reference"]).optional()
          .describe("flow 前后衔接 / replace 并列替换 / combine 配合组合 / reference 参考启发"),
        label: tool.schema.string().optional().describe("关系短标签，如「产出初稿」「二选一」"),
        edgeId: tool.schema.string().optional().describe("remove_edge 时的关系 id（list 里有）"),
        resource: tool.schema.string().optional().describe("set_stage 的资源（id/标题/链接）"),
        stage: tool.schema.string().optional().describe("环节名（set_stage/create_stage/rename_stage/delete_stage/move_stage）；set_stage 也可以是环节名数组"),
        stages: tool.schema.array(tool.schema.string()).optional().describe("set_stage 一次设多个环节（资源跨环节，第一项为主环节）"),
        newName: tool.schema.string().optional().describe("rename_stage 的新环节名"),
        color: tool.schema.string().optional().describe("环节颜色（十六进制）"),
        direction: tool.schema.enum(["left", "right"]).optional().describe("move_stage 方向"),
      },
      async execute(args) {
        const { library } = loadState();
        if (args.action === "list") return JSON.stringify(listGraph(library), null, 2);
        let result;
        if (args.action === "add_edge") result = addEdge(library, args);
        else if (args.action === "remove_edge") result = removeEdge(library, { id: args.edgeId, from: args.from, to: args.to, kind: args.kind });
        else if (args.action === "set_stage") {
          result = setStage(library, { resource: args.resource, stage: args.stages?.length ? args.stages : args.stage });
        }
        else if (args.action === "create_stage") result = createStage(library, { name: args.stage, color: args.color });
        else if (args.action === "rename_stage") result = renameStage(library, { name: args.stage, newName: args.newName, color: args.color });
        else if (args.action === "delete_stage") result = deleteStage(library, { name: args.stage });
        else if (args.action === "move_stage") result = moveStage(library, { name: args.stage, direction: args.direction || "left" });
        const ok = result.created || result.deleted || result.updated || result.moved;
        if (!ok) return JSON.stringify(result, null, 2);
        saveState(library);
        return JSON.stringify({ ...result, message: note() }, null, 2);
      },
    }),

  },
});
