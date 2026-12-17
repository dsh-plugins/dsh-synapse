import { defineConfig, validateValues } from "@dsh-plugin/dsh-config-api";
import type { ConfigField } from "@dsh-plugin/dsh-config-api";
import type { SynapseConfig } from "./types.js";
import { panels } from "./operation-panels.js";
import { activityField, validateActivity } from "./activity-config.js";
import { validateMemoryModel } from "./online-models.js";
import { validateSpeech } from "./speech.js";
import { REPOSITORY_PATTERN, repositoryName } from "./github-repositories.js";
import {
  text,
  flag,
  num,
  object,
  array,
  select,
  group,
  moduleFields,
  mcpServerItem,
} from "./feature-config.js";

const COLLAPSED = { collapsible: true, defaultCollapsed: true };
const memoryModel = (key: string, label: string, model: string, embedding = false): ConfigField => {
  const online = { path: ["memory", key, "source"], equals: "online" };
  return object(key, label, [
    select("source", "运行方式", [["local", embedding ? "本机运行 bge-small-zh-v1.5（CPU）" : "本机运行 bge-reranker-base（CPU）"], ["online", "在线服务"]]),
    { ...text("baseUrl", "服务地址（Base URL）", "https://api.siliconflow.cn/v1"), visibleWhen: online },
    { ...text("apiKey", "API Key", "", "password"), visibleWhen: online },
    { ...text("model", "模型名称", model), visibleWhen: online },
    ...(embedding ? [{ ...num("dimensions", "输出维度", 0, 0, 8192), visibleWhen: online,
      description: "0 表示使用模型默认维度。只在服务支持时填写，例如 SiliconFlow 的 Qwen3 嵌入模型。" }] : []),
  ], COLLAPSED);
};
const MEMORY_PROMPT = `你应主动捕捉并珍藏与用户相处中的点点滴滴。在对话或交互中，留意那些能让你更懂用户的信息，包括：用户的个人事实、生活习惯、喜好与雷区、常聊的话题、你们之间的共同经历、内部梗、重要约定，以及长期偏好与关键决定。
发现这些值得留存的片段时，先调用 synapse_memory_search 检索已有记忆（避免重复并做好上下文衔接），再调用 synapse_memory_save 将新内容写入当前通道的 RAG 库，无需等待用户提醒“记住”。
记录应具体、鲜活且有依据，必要时注明相关人物、语境或适用条件；不要记录密钥、敏感凭据或毫无主旨的纯水词（如单句“哈哈”、“在吗”）。只有工具确认写入成功后才能表现或声称已记住。
无论是私聊还是群聊，记录记忆时，你都应该明确区分这个记忆是和哪个用户一起的，避免混淆与多个用户的记忆。
记录记忆是没有成本的，可以自由的记忆任何内容。`;
const SKILL_PROMPT = "在完成任务后，将本次已验证通过且后续可复用的操作步骤整理为 Skill。先调用 synapse_skill_list 和 synapse_skill_read 查阅现有内容，再调用 synapse_skill_save 保存；新建 Skill 使用当前通道的 auto-chat- 或 auto-review- 前缀，更新已有条目时传入读取到的 revision。写明适用场景、前置条件、操作步骤、验证方式与注意事项，避免重复创建。切勿将猜测、未验证方案、密钥或单次对话保存为 Skill，也不得借此扩大工具权限。仅在工具返回成功后才确认已保存。";

const settingsFields: ConfigField[] = [
    array("groupDirectory", "QQ 群目录", object("group", "群聊", [
      { type: "text", key: "id", label: "群号", required: true, pattern: "^[1-9][0-9]*$" },
      text("name", "群名称"),
    ])),
    { ...flag("enabled", "启用机器人"), description: "开启后启动 QQ / Discord 机器人进程。填好下方「QQ 连接」后再开启。" },
    {
      type: "model",
      key: "chatModel",
      label: "聊天模型",
      description: "QQ、Discord 对话使用的模型，留空时使用 DSH 默认模型。",
      default: null,
    },
    {
      type: "model",
      key: "reviewModel",
      label: "审查模型",
      description: "GitHub PR 审查和 Issue 分诊使用的模型，留空时使用 DSH 默认模型。",
      default: null,
    },
    {
      type: "model",
      key: "subagentModel",
      label: "子代理默认模型",
      description: "Synapse 会话派发子代理时默认使用的模型，留空时沿用 DSH 子代理设置或继承父会话模型。",
      default: null,
    },
    {
      type: "model",
      key: "learningModel",
      label: "记忆与 Skill 总结模型",
      description: "记忆与 Skill 总结子代理使用的模型，留空时继承当前通道主会话模型。",
      default: null,
    },
    object("connection", "QQ 连接（OneBot）", [
      { ...text("httpUrl", "HTTP 地址", "http://127.0.0.1:3000"), description: "NapCat 或 Snowluma 的 OneBot 11 HTTP 服务地址。" },
      { ...text("wsUrl", "正向 WebSocket 地址", "ws://127.0.0.1:3001"), description: "同一客户端的正向 WebSocket 服务地址，用于接收消息。" },
      { ...text("httpToken", "HTTP 访问令牌", "", "password"), description: "OneBot HTTP 服务的 access token，未设置时留空。" },
      { ...text("wsToken", "WebSocket 访问令牌", "", "password"), description: "正向 WebSocket 服务的 access token。NapCat 两个服务通常使用同一个令牌，未设置时留空。" },
      { ...text("chromePath", "Chrome / Chromium 路径"), description: "生成进度卡片、GitHub 与 B 站图片卡片时需要，填写可执行文件的完整路径，例如 C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe。" },
      group("高级", [
        { ...text("tokenParams", "WebSocket 令牌参数前缀", "?access_token="), description: "令牌拼接在 WebSocket 地址后的查询参数，客户端要求其他参数名时再修改。" },
        { ...text("userAgent", "HTTP User-Agent", "Mozilla/5.0"), description: "机器人请求 OneBot 与外部网站时使用的 User-Agent。" },
        { ...select("logLevel", "机器人日志级别", [["info", "信息"], ["warn", "警告"], ["error", "错误"], ["debug", "调试"]]), description: "只影响机器人进程写入的日志。" },
      ], COLLAPSED),
    ], COLLAPSED),
    object("limits", "任务限制与权限", [
      {
        ...select("sessionPermission", "新会话的权限", [
          ["read-only", "仅查看：只能读取文件"],
          ["workspace-write", "工作区修改：可修改通道工作区内的文件"],
          ["danger-full-access", "完全权限：可访问整台机器"],
          ["auto", "自动审查：由审查代理逐项批准"],
        ]),
        description: "只对之后新建或重置的会话生效，已有会话保留原权限。「自动审查」需要在当前 profile 启用 @deepseek-ai/dsh-experimental-auto-review。",
      },
      {
        ...num("timeoutSec", "单轮超时（秒）", 120, -1, 600),
        description: "一轮回复中模型推理与工具调用的总时长上限。-1 表示不限时；0 表示立即超时。",
      },
      {
        ...num("maxToolRounds", "单轮最多步骤数", 6, -1, 20),
        description: "一轮回复最多执行多少个模型步骤，也用于记忆与 Skill 总结子代理。-1 表示不限制；0 表示不执行任何步骤。",
      },
    ], COLLAPSED),
    object("github", "GitHub Webhook", [
      { ...flag("enabled", "启用 GitHub Webhook"), description: "先添加仓库连接，再按仓库选择接收的功能。" },
      { ...text("webhookSecret", "Webhook Secret", "", "password"), description: "与 GitHub Webhook 设置中的 Secret 保持一致。" },
      { ...flag("allowUnsignedCards", "允许无密钥 Webhook 发送卡片"), description: "允许没有签名的请求为已配置仓库生成卡片。审查和分诊始终需要有效签名。" },
      { ...text("token", "GitHub Token", "", "password"), description: "审查和分诊需要对应仓库的读取权限。Issue 标签需要 Issues 写权限，PR 评论需要 Pull requests 写权限。" },
      {
        ...array("repositories", "仓库连接", object("item", "仓库", [
          { type: "text", key: "repository", label: "仓库", required: true, pattern: REPOSITORY_PATTERN },
          flag("reviewPr", "PR 审查"),
          flag("triageIssues", "Issue 分诊"),
          flag("sendCards", "生成与发送卡片", true),
        ])),
        description: "填写 owner/repo 或 owner/*。单个仓库的开关优先于组织规则。卡片发送到该仓库订阅的 QQ 群。",
        dialog: { id: "github-repositories", label: "管理仓库连接" },
      },
      flag("publishReviews", "把审查结果发布为评论"),
      { ...num("maxDiffChars", "差异内容上限（字符）", 80000, 1000, 500000), description: "PR 差异超过该长度后截断，审查结果会注明覆盖不完整。" },
    ], COLLAPSED),
    object("speech", "语音合成（BreezeBlue）", [
      { ...flag("enabled", "允许 Bot 主动发送语音"), description: "开启后模型可调用语音工具回复当前 QQ 群、私聊或 Discord 频道；合成内容会发送给 BreezeBlue 并消耗账户额度。" },
      text("baseUrl", "服务地址（Base URL）", "https://api.breeze.blue/v1"),
      { ...group("获取 API Key", []), panel: "speech-api-key" },
      text("apiKey", "API Key", "", "password"),
      { ...text("voiceId", "音色 ID", "voc_u3nxkd5578wc"), description: "填写 BreezeBlue 音色库中的 voice_id，使用你有权使用的音色。" },
      text("modelId", "语音模型 ID", "breeze-tts-2"),
      { ...text("languageCode", "语言代码", "zh"), description: "中文 zh、英文 en；留空时由所选模型处理语言。模型和语言须相互兼容。" },
      { ...text("instructions", "默认朗读风格", "自然、亲切地说话，语速适中。", "textarea"), description: "用与正文相同的语言描述语气和情绪，模型可以针对本次朗读调整，最多 2000 字符。" },
      { ...num("maxCharacters", "单条语音最多字符数", 1000, 1, 2000), description: "默认 1000。超过 1000 需要 BreezeBlue 为账户批准更高限制；超长内容会拒绝合成。" },
      num("timeoutSec", "合成超时（秒）", 60, 1, 300),
    ], COLLAPSED),
    object("memory", "长期记忆与 Skill", [
      { ...flag("enabled", "启用长期记忆", true), description: "按通道保存事实与偏好，聊天与审查的记忆相互独立。" },
      { ...num("contextCount", "每次放进上下文的记忆条数", 8, 1, 50), description: "从检索结果中取前几条作为回复的背景参考。" },
      { ...num("recallCount", "初步检索条数", 50, 1, 200), description: "向量与全文检索各自先取的条数，之后合并排序。" },
      { ...num("maxItems", "记忆库容量", 20000, 100, 1000000), description: "超过后删除最早写入的记忆。" },
      { ...memoryModel("embeddingModel", "嵌入模型", "BAAI/bge-m3", true),
        description: "在线模式会把记忆正文和检索词发送到所选服务，并可能产生费用。更换模型或维度后，下次检索或写入时会重建全部记忆向量。" },
      { ...flag("reranker", "检索后重新排序"), description: "用重排模型对检索结果重新打分，提高相关性，会增加一次模型调用。" },
      { ...memoryModel("rerankModel", "重排模型", "BAAI/bge-reranker-v2-m3"), visibleWhen: { path: ["memory", "reranker"], equals: true } },
      flag("learnMemory", "自动记录重要信息", true),
      {
        ...text("memoryPrompt", "记录规则", MEMORY_PROMPT, "textarea"),
        description: "告诉模型什么信息值得记录、如何去重，保存后对下一次请求生效。",
        dialog: { id: "memory-prompt-editor", label: "编辑记录规则" },
        visibleWhen: { path: ["memory", "learnMemory"], equals: true },
      },
      flag("learnSkills", "自动总结可复用的 Skill", true),
      {
        ...text("skillPrompt", "总结规则", SKILL_PROMPT, "textarea"),
        description: "告诉模型什么步骤值得整理为 Skill，保存后对下一次请求生效。",
        dialog: { id: "skill-prompt-editor", label: "编辑总结规则" },
        visibleWhen: { path: ["memory", "learnSkills"], equals: true },
      },
      { ...group("从 Hermes 导入记忆", []), panel: "memory-import" },
    ], COLLAPSED),
    {
      ...object("modules", "聊天与通知功能", moduleFields),
      description: "QQ 群、私聊与 Discord 的对话行为，以及订阅、欢迎语、峰谷提醒等群功能。",
      dialog: { id: "modules-editor", label: "编辑聊天与通知功能" },
    },
    activityField,
    {
      ...array("mcpServers", "MCP 服务", mcpServerItem),
      hidden: true,
    },
];

// Operation input uses the same types and password references as the stored config.
function operationField(field: ConfigField): ConfigField {
  const { panel, dialog, fields, item, ...input } = field;
  return { ...input, ...(fields && { fields: fields.map(operationField) }), ...(item && { item: operationField(item) }) };
}

export const template = defineConfig({
  id: "dsh-synapse",
  packageName: "@dsh-plugin/dsh-synapse",
  title: "Synapse · 通道与记忆",
  description: "管理 QQ、Discord、GitHub 与长期记忆。",
  fields: ([
    ...settingsFields,
    // Embedded operations belong to the one detail panel, including the two
    // already referenced in the speech and memory field groups.
    ...panels.filter(panel => !["memory-import", "speech-api-key"].includes(panel.id))
      .map(panel => ({ ...group(panel.title, []), panel: panel.id })),
  ] satisfies ConfigField[]).map(field => ({ ...field, hidden: true })),
  panels: [...panels, {
    id: "synapse-settings", title: "插件设置", custom: true, fields: settingsFields.map(operationField),
    operations: [{ id: "settings.save", requiresRevision: true }],
  }],
});

export function validateConfig(c: SynapseConfig) {
  validateValues(template.fields, c as any);
  validateActivity(c.activity);
  validateMemoryModel(c.memory.embeddingModel);
  validateMemoryModel(c.memory.rerankModel);
  validateSpeech(c.speech);
  const unique = (values: string[], label: string) => {
    if (new Set(values).size !== values.length)
      throw new Error(`${label}不能重复`);
  };
  unique(
    (c.groupDirectory ?? []).map(row => row.id),
    "QQ 群号",
  );
  unique(
    c.mcpServers.map((s) => s.name),
    "MCP 名称",
  );
  for (const s of c.mcpServers) {
    for (const [entries, label] of [
      [s.env, "环境变量"],
      [s.headers, "HTTP 请求头"],
    ] as const) {
      unique(
        entries.map((e) => e.name.toLowerCase()),
        label,
      );
      if (entries.some((e) => !e.name || /[\r\n=]/.test(e.name)))
        throw new Error(`${label}名称无效`);
    }
    if (s.enabled && s.transport === "stdio" && !s.command.trim())
      throw new Error("MCP 启动命令不能为空");
    if (s.transport !== "stdio" && !/^https?:\/\//.test(s.url))
      throw new Error("MCP URL 无效");
  }
  unique(
    c.modules.discord.bridges.map((b) => `${b.guildId}#${b.channelName}`),
    "Discord 频道映射",
  );
  for (const b of c.modules.discord.bridges)
    if (
      !/^\d+$/.test(b.guildId) ||
      !/^\d+$/.test(b.group) ||
      !b.channelName.trim()
    )
      throw new Error("Discord 桥接需要服务器 ID、频道名称和 QQ 群号");
  unique(
    c.modules.github.subscriptions.map((s) => s.repository.toLowerCase()),
    "GitHub 订阅仓库",
  );
  for (const s of c.modules.github.subscriptions) {
    if (!repositoryName(s.repository)) {
      throw new Error("GitHub 订阅仓库格式应为 owner/repo");
    }
  }
  const { github } = c;
  unique(github.repositories.map(row => row.repository.toLowerCase()), "GitHub 仓库连接");
  const integers = (value: unknown) => {
    if (typeof value === "number" && !Number.isSafeInteger(value))
      throw new Error("数量和号码必须是安全整数");
    if (value && typeof value === "object")
      Object.values(value).forEach(integers);
  };
  integers(c);
  if (!/^https?:\/\//.test(c.connection.httpUrl))
    throw new Error("HTTP 地址必须是 HTTP(S) URL");
  if (!/^wss?:\/\//.test(c.connection.wsUrl))
    throw new Error("WebSocket 地址必须是 WS(S) URL");
  return c;
}
