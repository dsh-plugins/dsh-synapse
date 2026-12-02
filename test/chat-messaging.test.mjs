import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm } from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { defaultsFor } from "@dsh-plugin/dsh-loader/config";
import { template } from "../lib/host/config.js";
import { Agent } from "../lib/host/agent.js";
import { CHAT_MAIN_DENIED_TOOLS } from "../lib/host/harness.js";
import { resolveMessageRequest } from "../lib/host/chat-messaging.js";
import { deliverMessage, sendDiscordMessage } from "../lib/host/bot-messaging.js";
import { hostFixture } from "./fixtures/host.mjs";

const groupRoute = {
  type: "group",
  userId: "1001",
  groupId: "2002",
  messageId: "3003",
  name: "测试群",
  admin: false,
};

const adminGroupRoute = {
  ...groupRoute,
  admin: true,
};

const privateRoute = {
  type: "user",
  userId: "1001",
  messageId: "4004",
  name: "测试私聊",
  admin: false,
};

const discordRoute = {
  type: "discord",
  userId: "dc:555",
  groupId: "2002",
  channelId: "666",
  messageId: "777",
  name: "Discord 频道",
  admin: true,
};

test("resolveMessageRequest 解析发送目标、引用、@ 权限与转发约束", () => {
  assert.deepEqual(resolveMessageRequest({ text: "  hello  " }, groupRoute), {
    text: "hello",
    targetType: "group",
    targetId: "2002",
  });

  assert.deepEqual(
    resolveMessageRequest(
      { text: "收到", target_type: "current", reply_message_id: "current", at_users: ["sender", "1002", "sender"] },
      groupRoute,
    ),
    {
      text: "收到",
      targetType: "group",
      targetId: "2002",
      replyMessageId: "3003",
      atUsers: ["1001", "1002"],
    },
  );

  assert.deepEqual(
    resolveMessageRequest({ text: "私聊你", target_type: "user", target_id: "sender" }, groupRoute),
    {
      text: "私聊你",
      targetType: "user",
      targetId: "1001",
    },
  );

  assert.deepEqual(
    resolveMessageRequest({ text: "全体通知", at_users: ["all"] }, adminGroupRoute),
    {
      text: "全体通知",
      targetType: "group",
      targetId: "2002",
      atUsers: ["all"],
    },
  );

  assert.deepEqual(
    resolveMessageRequest({ text: "长总结", as_forward: true }, groupRoute),
    {
      text: "长总结",
      targetType: "group",
      targetId: "2002",
      asForward: true,
    },
  );

  assert.deepEqual(
    resolveMessageRequest(
      { text: "discord ping", target_type: "current", reply_message_id: "current", at_users: ["sender", "all"] },
      discordRoute,
    ),
    {
      text: "discord ping",
      targetType: "discord",
      targetId: "666",
      replyMessageId: "777",
      atUsers: ["555", "all"],
    },
  );

  assert.throws(() => resolveMessageRequest({ text: "越权", at_users: ["all"] }, groupRoute), /管理员/);
  assert.throws(() => resolveMessageRequest({ text: "私聊艾特", at_users: ["1001"] }, privateRoute), /私聊消息不支持 @/);
  assert.throws(() => resolveMessageRequest({ text: "转发", as_forward: true }, privateRoute), /仅 QQ 群聊支持合并转发/);
  assert.throws(() => resolveMessageRequest({ text: "冲突", as_forward: true, reply_message_id: "3003" }, groupRoute), /合并转发消息不能同时指定/);
  assert.throws(() => resolveMessageRequest({ text: "跨群引用", target_type: "group", target_id: "9999", reply_message_id: "current" }, groupRoute), /当前会话目标内使用/);
  assert.throws(() => resolveMessageRequest({ text: "无目标ID", target_id: "9999" }, groupRoute), /显式指定 target_type/);
  assert.throws(() => resolveMessageRequest({ text: "超".repeat(2001), target_type: "discord", target_id: "666" }, groupRoute), /2000 字符/);
});

test("deliverMessage 与 sendDiscordMessage 构造正确消息段与请求载荷并遵守禁言检查", async () => {
  const signal = new AbortController().signal;
  const sent = [];
  const bot = {
    synapseMute: { canSend: async id => id !== "999" },
    getLoginInfo: async () => ({ user_id: 888, nickname: "SynapseBot" }),
    sendGroupMsg: async (id, message, options) => { sent.push({ kind: "group", id, message, options }); return 11; },
    sendPrivateMsg: async (id, message, options) => { sent.push({ kind: "user", id, message, options }); return 12; },
    sendGroupForwardMsg: async (id, nodes, options) => { sent.push({ kind: "forward", id, nodes, options }); return 13; },
  };

  assert.deepEqual(
    await deliverMessage(bot, { text: "完成", targetType: "group", targetId: "2002", replyMessageId: "3003", atUsers: ["1001"] }, groupRoute, signal),
    { platform: "qq", targetType: "group", targetId: "2002", messageId: 11 },
  );
  assert.deepEqual(sent[0].message, [
    { type: "reply", data: { id: "3003" } },
    { type: "at", data: { qq: "1001" } },
    { type: "text", data: { text: " 完成" } },
  ]);
  assert.equal(sent[0].options.merge, false);

  assert.deepEqual(
    await deliverMessage(bot, { text: "私信回复", targetType: "user", targetId: "1001", replyMessageId: "4004" }, privateRoute, signal),
    { platform: "qq", targetType: "user", targetId: "1001", messageId: 12 },
  );
  assert.deepEqual(sent[1].message, [
    { type: "reply", data: { id: "4004" } },
    { type: "text", data: { text: "私信回复" } },
  ]);

  assert.deepEqual(
    await deliverMessage(bot, { text: "折叠报告", targetType: "group", targetId: "2002", asForward: true }, groupRoute, signal),
    { platform: "qq", targetType: "group", targetId: "2002", messageId: 13 },
  );
  assert.equal(sent[2].kind, "forward");
  assert.equal(sent[2].nodes[0].uin, "888");

  await assert.rejects(
    deliverMessage(bot, { text: "被禁言", targetType: "group", targetId: "999" }, groupRoute, signal),
    /禁言/,
  );

  const discordPosts = [];
  const client = {
    isReady: () => true,
    channels: {
      cache: new Map([
        ["666", { guildId: "guild-1", name: "general", isTextBased: () => true }],
        ["667", { guildId: "guild-1", name: "general", isTextBased: () => false }],
      ]),
    },
    rest: {
      post: async (_route, payload) => {
        discordPosts.push(payload.body);
        return { id: "dc-msg-1" };
      },
    },
  };
  assert.deepEqual(
    await sendDiscordMessage(
      client,
      { text: "同步状态", targetType: "discord", targetId: "666", replyMessageId: "777", atUsers: ["555"] },
      signal,
      (guildId, name, channelId) => guildId === "guild-1" && name === "general" && channelId === "666",
    ),
    { platform: "discord", targetType: "discord", targetId: "666", messageId: "dc-msg-1" },
  );
  await assert.rejects(
    sendDiscordMessage(
      client,
      { text: "非文本频道", targetType: "discord", targetId: "667" },
      signal,
      () => true,
    ),
    /不是文本频道/,
  );
  assert.deepEqual(discordPosts[0], {
    content: "<@555> 同步状态",
    allowed_mentions: { parse: [], users: ["555"] },
    message_reference: { message_id: "777", fail_if_not_exists: false },
  });
});

test("聊天主会话禁用本地读写执行并保留子代理完整权限，子代理结算唤醒仍可调用 send_msg", async t => {
  const home = await mkdtemp(path.join(os.tmpdir(), "synapse-isolation-"));
  const c = defaultsFor(template.fields);
  Object.assign(c.memory, { enabled: false, learnMemory: false, learnSkills: false });
  const paths = { home, profile: path.join(home, "profiles", "p1"), data: path.join(home, "profiles", "p1", "data"), skills: path.join(home, "profiles", "p1", "skills") };
  await mkdir(paths.data, { recursive: true });

  const sentMessages = [];
  const mainToolChecks = [];
  const childToolChecks = [];
  let childInvoke;
  let settleWakeupResult;

  const host = hostFixture(async ({ options, message, invokeTool, visibleTools, session, signal }) => {
    if (options.meta?.origin === "subagent") {
      childToolChecks.push(visibleTools().some(item => item.name === "bash"));
      childInvoke = await invokeTool("read", { file_path: "README.md" });
      return "子代理读取完成";
    }
    if (message?.source?.kind === "subagent-settled") {
      settleWakeupResult = await invokeTool("send_msg", { text: "子代理结果汇报", reply_message_id: "current" });
      return "";
    }
    mainToolChecks.push({
      deniedHidden: CHAT_MAIN_DENIED_TOOLS.every(name => !visibleTools().some(item => item.name === name)),
      hasSendMsg: visibleTools().some(item => item.name === "send_msg"),
      hasSubagent: visibleTools().some(item => item.name === "subagent"),
    });
    for (const denied of ["read", "write", "bash"]) {
      await assert.rejects(invokeTool(denied, {}), /不可用|禁止/);
    }
    await invokeTool("send_msg", { text: "收到，已派发子代理处理", reply_message_id: "current", at_users: ["sender"] });
    await invokeTool("subagent", { prompt: "读取 README", settle: true });
    assert(session.events.some(event => event.type === "permission/preset" && event.data.preset === c.limits.sessionPermission));
    return "";
  });

  const agent = new Agent({
    loader: host.loader,
    config: () => c,
    paths,
    memory: {},
    skills: { retrieve: async () => [] },
    mcp: { available: async () => [] },
    sendMessage: async (request) => {
      sentMessages.push(request);
      return { platform: "qq", targetType: request.targetType, targetId: request.targetId, messageId: sentMessages.length + 100 };
    },
  });
  t.after(async () => { await agent.close(); await rm(home, { recursive: true, force: true }); });

  await agent.run("请帮我读取 README", "chat", [], undefined, undefined, "", undefined, "chat:group:2002", { route: groupRoute });
  await agent.close();

  // 恢复已有聊天会话时，按宿主实际工具子集过滤 restrict 且同样保留隔离与唤醒发送能力。
  const resumedAgent = new Agent({
    loader: host.loader,
    config: () => c,
    paths,
    memory: {},
    skills: { retrieve: async () => [] },
    mcp: { available: async () => [] },
    sendMessage: async (request) => {
      sentMessages.push(request);
      return { platform: "qq", targetType: request.targetType, targetId: request.targetId, messageId: sentMessages.length + 100 };
    },
  });
  t.after(async () => { await resumedAgent.close(); });
  await resumedAgent.run("继续已有会话", "chat", [], undefined, undefined, "", undefined, "chat:group:2002", { route: groupRoute });

  assert.equal(host.resumed.length, 1);
  assert.deepEqual(mainToolChecks, [
    { deniedHidden: true, hasSendMsg: true, hasSubagent: true },
    { deniedHidden: true, hasSendMsg: true, hasSubagent: true },
  ]);
  assert.deepEqual(childToolChecks, [true, true]);
  assert.deepEqual(childInvoke, { tool: "read", args: { file_path: "README.md" }, ok: true });
  assert.equal(settleWakeupResult?.sent, true);
  assert.equal(sentMessages.length, 4);
  assert.equal(sentMessages[0].text, "收到，已派发子代理处理");
  assert.deepEqual(sentMessages[0].atUsers, ["1001"]);
  assert.equal(sentMessages[1].text, "子代理结果汇报");
  assert.equal(sentMessages[1].replyMessageId, "3003");
});

test("并发插话在第二条消息未正式入站前不覆盖前序运行的权限与事件归属", async t => {
  const home = await mkdtemp(path.join(os.tmpdir(), "synapse-concurrent-perm-"));
  const c = defaultsFor(template.fields);
  Object.assign(c.memory, { enabled: false, learnMemory: false, learnSkills: false });
  c.modules.chat.groups = [2002];
  c.modules.chat.admins = [9001];
  const paths = { home, profile: path.join(home, "profiles", "p3"), data: path.join(home, "profiles", "p3", "data"), skills: path.join(home, "profiles", "p3", "skills") };
  await mkdir(paths.data, { recursive: true });

  let startedFirst;
  const firstEntered = new Promise(resolve => { startedFirst = resolve; });
  let releaseFirst;
  const firstHold = new Promise(resolve => { releaseFirst = resolve; });
  const eventsRun1 = [];
  const eventsRun2 = [];

  const host = hostFixture(async ({ message, invokeTool, visibleTools }) => {
    const text = Array.isArray(message.content) ? message.content.map(part => part.text).join("") : String(message.content);
    if (text === "user-msg") {
      startedFirst();
      await firstHold;
      // 此时管理员的 steer 消息已触发 agent.run，但尚在等待入站，不得解锁群管理或管理员 @all。
      assert.equal(visibleTools().some(item => item.name === "synapse_group_mute"), false);
      await assert.rejects(invokeTool("send_msg", { text: "越权全体", at_users: ["all"] }), /管理员/);
      await invokeTool("send_msg", { text: "普通用户回复" });
      return "";
    }
    assert.equal(visibleTools().some(item => item.name === "synapse_group_mute"), true);
    await invokeTool("send_msg", { text: "管理员全体公告", at_users: ["all"] });
    return "";
  });

  const agent = new Agent({
    loader: host.loader,
    config: () => c,
    paths,
    memory: {},
    skills: { retrieve: async () => [] },
    mcp: { available: async () => [] },
    sendMessage: async (request) => ({ platform: "qq", targetType: request.targetType, targetId: request.targetId, messageId: 801 }),
  });
  t.after(async () => { await agent.close(); await rm(home, { recursive: true, force: true }); });

  const r1 = agent.run("user-msg", "chat", [], undefined, (ev, data) => eventsRun1.push({ ev, data }), "", undefined, "chat:group:2002", { route: groupRoute });
  await firstEntered;
  const r2 = agent.run("admin-msg", "chat", [], undefined, (ev, data) => eventsRun2.push({ ev, data }), "", undefined, "chat:group:2002", {
    route: { ...adminGroupRoute, userId: "9001", messageId: "3999" },
  });
  await new Promise(resolve => setTimeout(resolve, 25));
  releaseFirst();
  await Promise.all([r1, r2]);

  assert(eventsRun1.some(item => item.ev === "message.sent"));
  assert(eventsRun2.some(item => item.ev === "message.sent"));
});

test("群聊、私聊与 GitHub 审查统一走 steer 插话，且 GitHub 审查保留最终输出作为评论", async t => {
  const home = await mkdtemp(path.join(os.tmpdir(), "synapse-steer-"));
  const c = defaultsFor(template.fields);
  Object.assign(c.memory, { enabled: false, learnMemory: false, learnSkills: false });
  const paths = { home, profile: path.join(home, "profiles", "p2"), data: path.join(home, "profiles", "p2", "data"), skills: path.join(home, "profiles", "p2", "skills") };
  await mkdir(paths.data, { recursive: true });

  const gates = new Map();
  const started = new Map();
  const holdFor = key => {
    let release;
    const hold = new Promise(resolve => { release = resolve; });
    gates.set(key, release);
    return hold;
  };
  const startedSignal = key => {
    let resolve;
    const promise = new Promise(r => { resolve = r; });
    started.set(key, resolve);
    return promise;
  };

  const firstGroupStarted = startedSignal("group-1");
  const firstPrivateStarted = startedSignal("private-1");
  const firstReviewStarted = startedSignal("review-1");
  const groupHold = holdFor("group-1");
  const privateHold = holdFor("private-1");
  const reviewHold = holdFor("review-1");

  const executionModes = [];
  const host = hostFixture(async ({ message, mode }) => {
    const text = Array.isArray(message.content) ? message.content.map(part => part.text).join("") : String(message.content);
    executionModes.push({ text, mode });
    started.get(text)?.();
    if (text === "group-1") { await groupHold; }
    if (text === "private-1") { await privateHold; }
    if (text === "review-1") { await reviewHold; }
    return `comment:${text}`;
  });

  const agent = new Agent({
    loader: host.loader,
    config: () => c,
    paths,
    memory: {},
    skills: { retrieve: async () => [] },
    mcp: { available: async () => [] },
    sendMessage: async (request) => ({ platform: "qq", targetType: request.targetType, targetId: request.targetId, messageId: 1 }),
  });
  t.after(async () => { await agent.close(); await rm(home, { recursive: true, force: true }); });

  const g1 = agent.run("group-1", "chat", [], undefined, undefined, "", undefined, "chat:group:2002", { route: groupRoute });
  await firstGroupStarted;
  assert.equal(agent.busy("chat:group:2002"), true);
  const g2 = agent.run("group-2", "chat", [], undefined, undefined, "", undefined, "chat:group:2002", { route: { ...groupRoute, userId: "1009", messageId: "3009" } });
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal(host.created[0].steered.length, 1);
  gates.get("group-1")();
  await Promise.all([g1, g2]);
  assert.equal(agent.busy("chat:group:2002"), false);

  const p1 = agent.run("private-1", "chat", [], undefined, undefined, "", undefined, "chat:user:1001", { route: privateRoute });
  await firstPrivateStarted;
  const p2 = agent.run("private-2", "chat", [], undefined, undefined, "", undefined, "chat:user:1001", { route: privateRoute });
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal(host.created[1].steered.length, 1);
  gates.get("private-1")();
  await Promise.all([p1, p2]);
  assert.equal(agent.busy("chat:user:1001"), false);

  const r1 = agent.run("review-1", "review", [], undefined, undefined, "", undefined, "review:github:owner/repo", { title: "PR#1" });
  await firstReviewStarted;
  const r2 = agent.run("review-2", "review", [], undefined, undefined, "", undefined, "review:github:owner/repo", { title: "PR#2" });
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal(host.created[2].steered.length, 1);
  gates.get("review-1")();
  const [r1Out, r2Out] = await Promise.all([r1, r2]);
  assert.equal(r1Out, "comment:review-1");
  assert.equal(r2Out, "comment:review-2");

  assert.deepEqual(
    executionModes,
    [
      { text: "group-1", mode: "followup" },
      { text: "group-2", mode: "steer" },
      { text: "private-1", mode: "followup" },
      { text: "private-2", mode: "steer" },
      { text: "review-1", mode: "followup" },
      { text: "review-2", mode: "steer" },
    ],
  );
});

test("主会话空闲后接收 subagent-settled 与 agent-message 唤醒及多步续跑放行，直插 user 消息仍拦截", async t => {
  const home = await mkdtemp(path.join(os.tmpdir(), "synapse-idle-wakeup-"));
  const c = defaultsFor(template.fields);
  Object.assign(c.memory, { enabled: false, learnMemory: false, learnSkills: false });
  const paths = { home, profile: path.join(home, "profiles", "p4"), data: path.join(home, "profiles", "p4", "data"), skills: path.join(home, "profiles", "p4", "skills") };
  await mkdir(paths.data, { recursive: true });

  const sent = [];
  const host = hostFixture(async ({ message, invokeTool, session, emit, agent }) => {
    const kind = message?.source?.kind;
    if (kind === "subagent-settled" || kind === "agent-message") {
      // 模拟 DSH 首步结束后追加 runtime-context/time-context/model-selection，并在下一步以 repeat-tool-reminder 或空 messages 续跑。
      const listeners = host.created[0].listeners;
      await listeners.get("agent/pre-step")?.({ agent, messages: [] }, async () => ({ kind: "enter" }));
      session.append("user/message", {
        role: "user",
        content: [{ type: "text", text: "runtime" }],
        source: { kind: "runtime-context" },
      });
      session.append("user/message", {
        role: "user",
        content: [{ type: "text", text: "time" }],
        source: { kind: "time-context" },
      });
      session.append("user/message", {
        role: "user",
        content: [{ type: "text", text: "model" }],
        source: { kind: "model-selection" },
      });
      await listeners.get("agent/pre-step")?.({
        agent,
        messages: [host.loader.llm.createUserMessage({ content: [{ type: "text", text: "repeat" }], source: { kind: "repeat-tool-reminder" } })],
      }, async () => ({ kind: "enter" }));
      await listeners.get("agent/pre-step")?.({ agent, messages: [] }, async () => ({ kind: "enter" }));
      return await invokeTool("send_msg", { text: `收到${kind}唤醒`, reply_message_id: "current" }).then(res => JSON.stringify(res));
    }
    await invokeTool("send_msg", { text: "已派发后台子代理" });
    assert.equal(typeof emit, "function");
    return "";
  });

  const agent = new Agent({
    loader: host.loader,
    config: () => c,
    paths,
    memory: {},
    skills: { retrieve: async () => [] },
    mcp: { available: async () => [] },
    sendMessage: async (request) => {
      sent.push(request);
      return { platform: "qq", targetType: request.targetType, targetId: request.targetId, messageId: sent.length + 500 };
    },
  });
  t.after(async () => { await agent.close(); await rm(home, { recursive: true, force: true }); });

  await agent.run("启动后台子代理", "chat", [], undefined, undefined, "", undefined, "chat:group:2002", { route: groupRoute });
  const root = host.created[0].agent;

  // 父会话完全空闲（activeRuns === 0）后，宿主直接投递 agent-message 与 subagent-settled 唤醒。
  root.followup(host.loader.llm.createUserMessage({
    content: [{ type: "text", text: "Agent worker-1 sent a message: 阶段进展" }],
    source: { kind: "agent-message", form: "relay", senderSessionId: "child-1" },
  }));
  await root.whenIdle();

  root.followup(host.loader.llm.createUserMessage({
    content: [{ type: "text", text: "Background subagent worker-1 finished." }],
    source: { kind: "subagent-settled", form: "notice", summary: "done", stopReason: "completed", senderSessionId: "child-1" },
  }));
  await root.whenIdle();

  assert.equal(sent.length, 3);
  assert.equal(sent[1].text, "收到agent-message唤醒");
  assert.equal(sent[1].replyMessageId, "3003");
  assert.equal(sent[2].text, "收到subagent-settled唤醒");

  // 直接绕过 Synapse 投递普通 user 消息或无唤醒上下文的 repeat-tool-reminder 时，turn/end 后 pre-step 均须拦截。
  const rootRecord = host.created[0];
  assert.throws(
    () => rootRecord.listeners.get("agent/pre-step")({
      agent: root,
      messages: [host.loader.llm.createUserMessage({ content: [{ type: "text", text: "绕过队列" }], source: { kind: "user" } })],
    }, async () => ({ kind: "enter" })),
    /只接受 Synapse 队列中的消息/,
  );
  assert.throws(
    () => rootRecord.listeners.get("agent/pre-step")({
      agent: root,
      messages: [host.loader.llm.createUserMessage({ content: [{ type: "text", text: "无来源" }], source: { kind: "repeat-tool-reminder" } })],
    }, async () => ({ kind: "enter" })),
    /只接受 Synapse 队列中的消息/,
  );
  // 真实 DSH Session 仅暴露 snapshotEvents() 而无 .events 属性，清空轮次状态后仍可按 snapshotEvents() 回溯唤醒来源。
  const originalSession = root.session;
  const savedEvents = [...originalSession.events];
  const snapshotOnlySession = {
    id: originalSession.id,
    header: originalSession.header,
    snapshotEvents: () => savedEvents,
  };
  Object.defineProperty(root, "session", { value: snapshotOnlySession, configurable: true });
  try {
    rootRecord.listeners.get("session/event")({ id: root.id }, { type: "turn/end", data: { turn: 99 } });
    const snapshotRes = await rootRecord.listeners.get("agent/pre-step")({ agent: root, messages: [] }, async () => ({ kind: "enter" }));
    assert.equal(snapshotRes.kind, "enter");
  } finally {
    Object.defineProperty(root, "session", { value: originalSession, configurable: true });
  }
});

test("并发插话写盘入站期间保留步骤内 send_msg 工具引用，不返回 unknown tool", async t => {
  const home = await mkdtemp(path.join(os.tmpdir(), "synapse-steer-tool-ref-"));
  const c = defaultsFor(template.fields);
  Object.assign(c.memory, { enabled: false, learnMemory: false, learnSkills: false });
  c.modules.chat.groups = [2002];
  c.modules.chat.admins = [9001];
  const paths = { home, profile: path.join(home, "profiles", "p5"), data: path.join(home, "profiles", "p5", "data"), skills: path.join(home, "profiles", "p5", "skills") };
  await mkdir(paths.data, { recursive: true });

  let firstEntered;
  const entered = new Promise(resolve => { firstEntered = resolve; });
  let releaseFirst;
  const firstHold = new Promise(resolve => { releaseFirst = resolve; });
  const sent = [];

  const host = hostFixture(async ({ message, invokeTool, visibleTools, session, agent }) => {
    const text = Array.isArray(message.content) ? message.content.map(part => part.text).join("") : String(message.content);
    if (text === "first-turn") {
      firstEntered();
      await firstHold;
      // 模拟在当前 step 执行中，第二条并发 steer 消息完成 user/message 入站并触发 run.onAdmitted()。
      const secondMsg = host.created[0].steered.at(-1);
      assert(secondMsg, "第二条消息应已通过 steer 投递");
      session.append("user/message", secondMsg);
      // 此时同步/随后在同一 step 内调用 send_msg，不能因工具被注销重建而触发 Unknown tool。
      const receipt = await invokeTool("send_msg", { text: "步内热插话后仍可发送" });
      assert.equal(receipt.sent, true);
      assert.equal(agent.status, "running");
      // 若第二条来自非管理员而当前步骤来自管理员，步内管理员工具应在 guard 拦截，并在步结束后清理。
      await assert.rejects(invokeTool("synapse_group_mute", { user_id: 1001, duration: 60 }), /管理员/);
      assert.equal(visibleTools().some(item => item.name === "send_msg"), true);
      return "";
    }
    assert.equal(visibleTools().some(item => item.name === "synapse_group_mute"), false);
    await invokeTool("send_msg", { text: "第二条消息发送成功" });
    return "";
  });

  const agent = new Agent({
    loader: host.loader,
    config: () => c,
    paths,
    memory: {},
    skills: { retrieve: async () => [] },
    mcp: { available: async () => [] },
    sendMessage: async (request) => {
      sent.push(request);
      return { platform: "qq", targetType: request.targetType, targetId: request.targetId, messageId: sent.length + 900 };
    },
  });
  t.after(async () => { await agent.close(); await rm(home, { recursive: true, force: true }); });

  const adminTurn = agent.run("first-turn", "chat", [], undefined, undefined, "", undefined, "chat:group:2002", {
    route: { ...adminGroupRoute, userId: "9001", messageId: "3100" },
  });
  await entered;
  // 在第一步尚未结束前发起并发插话（steer，且切换为普通成员，移除 synapse_group_mute），然后让第一步把 secondMsg 入站后再调 send_msg。
  const memberSteer = agent.run("second-turn", "chat", [], undefined, undefined, "", undefined, "chat:group:2002", {
    route: { ...groupRoute, userId: "1001", messageId: "3101" },
  });
  await new Promise(resolve => setTimeout(resolve, 25));
  releaseFirst();
  await Promise.all([adminTurn, memberSteer]);

  assert.equal(sent.length, 2);
  assert.equal(sent[0].text, "步内热插话后仍可发送");
  assert.equal(sent[1].text, "第二条消息发送成功");
});
