import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { defaultsFor, validateValues } from "@dsh-plugin/dsh-config-api";
import { template } from "../lib/host/config.js";
import { Agent } from "../lib/host/agent.js";
import { hostFixture } from "./fixtures/host.mjs";

test("聊天与审查模型通过 loader 校验并用于各自任务和后续消息", async (t) => {
  const chat = { provider: "foo", model: "chat", reasoningEffort: "high" };
  const review = { provider: "bar", model: "review", reasoningEffort: "low" };
  const c = validateValues(template.fields, {
    ...defaultsFor(template.fields),
    chatModel: chat,
    reviewModel: review,
  });
  const selected = [];
  const host = hostFixture(async ({ message, selected: choices }) => {
    selected.push(choices.at(-1));
    return message.content[0].text === "example"
      ? "done"
      : '{"memories":[],"skill":null}';
  });
  const data = await mkdtemp(path.join(os.tmpdir(), "synapse-models-"));
  const agent = new Agent({
    loader: host.loader,
    config: () => c,
    paths: { data, profile: data, home: data },
    memory: { search: async () => [], addMany: async () => {} },
    skills: { retrieve: async () => [] },
    mcp: { available: async () => [] },
  });
  t.after(async () => {
    await agent.close();
    await rm(data, { recursive: true, force: true });
  });
  const run = (channel) =>
    agent.run(
      "example",
      channel,
      [],
      undefined,
      undefined,
      "",
      undefined,
      `${channel}:example`,
    );
  await run("chat");
  await run("review");
  assert.deepEqual(selected, [chat, review]);
  c.chatModel = { provider: "foo", model: "changed" };
  await run("chat");
  assert.deepEqual(selected.at(-1), c.chatModel);
  c.chatModel = null;
  c.reviewModel = null;
  const fallback = { provider: "example", model: "default" };
  host.select(fallback);
  await run("chat");
  await run("review");
  assert.deepEqual(selected.slice(-2), [fallback, fallback]);
});

test("显式选择模型后无需配置宿主默认模型", async (t) => {
  const model = { provider: "foo", model: "example" };
  const host = hostFixture();
  host.select(undefined);
  const data = await mkdtemp(path.join(os.tmpdir(), "synapse-models-"));
  const agent = new Agent({
    loader: host.loader,
    config: () => {
      const c = defaultsFor(template.fields);
      Object.assign(c.memory, { enabled: false, learnMemory: false, learnSkills: false });
      return { ...c, chatModel: model };
    },
    paths: { data, profile: data, home: data },
    memory: {},
    skills: { retrieve: async () => [] },
    mcp: { available: async () => [] },
  });
  t.after(async () => {
    await agent.close();
    await rm(data, { recursive: true, force: true });
  });
  assert.equal(
    await agent.run(
      "example",
      "chat",
      [],
      undefined,
      undefined,
      "",
      undefined,
      "chat:example",
    ),
    "done",
  );
  assert.deepEqual(host.created[0].options.agentOptions, model);
});

test("subagentModel 与 learningModel 支持默认值、校验、热更新及清理", async (t) => {
  const defaults = defaultsFor(template.fields);
  assert.equal(defaults.subagentModel, null);
  assert.equal(defaults.learningModel, null);

  const subagent = { provider: "sub", model: "worker" };
  const learning = { provider: "learn", model: "summarizer", reasoningEffort: "low" };
  const validated = validateValues(template.fields, {
    ...defaults,
    subagentModel: subagent,
    learningModel: learning,
  });
  assert.deepEqual(validated.subagentModel, subagent);
  assert.deepEqual(validated.learningModel, learning);
});

test("Synapse 会话派发子代理默认使用 subagentModel，保留显式选择/冷恢复，且不干扰非 Synapse 会话", async (t) => {
  const chat = { provider: "foo", model: "chat", reasoningEffort: "high" };
  const review = { provider: "bar", model: "review", reasoningEffort: "medium" };
  const c = validateValues(template.fields, {
    ...defaultsFor(template.fields),
    chatModel: chat,
    reviewModel: review,
    subagentModel: { provider: "sub", model: "fast" },
  });
  Object.assign(c.memory, { enabled: false, learnMemory: false, learnSkills: false });

  let mode = "default";
  const childModels = [];
  const host = hostFixture(async ({ agent, options, invokeTool, message }) => {
    if (options.meta?.origin === "subagent") {
      childModels.push({ depth: options.meta.delegationDepth, model: agent.model.current() });
      if (mode === "nested" && options.meta.delegationDepth === 1) {
        await invokeTool("subagent", { prompt: "嵌套子代理", settle: false });
      }
      return "child-done";
    }
    if (message?.source?.kind === "subagent-settled") {
      return "settled";
    }
    if (mode === "concurrent") {
      await Promise.all([
        invokeTool("subagent", { prompt: "默认任务", settle: false }),
        invokeTool("subagent", {
          prompt: "显式同父路由",
          provider: chat.provider,
          model: chat.model,
          reasoning_effort: chat.reasoningEffort,
          settle: false,
        }),
        invokeTool("subagent", {
          prompt: "显式其他模型",
          provider: "custom",
          model: "deep",
          reasoning_effort: "low",
          settle: false,
        }),
      ]);
      return "concurrent-done";
    }
    if (mode === "cold-resume") {
      await invokeTool("subagent", {
        prompt: "冷恢复",
        source: "resume",
        savedModel: { provider: "saved", model: "historic", reasoningEffort: "medium" },
        settle: false,
      });
      return "resume-done";
    }
    if (mode === "nested") {
      await invokeTool("subagent", { prompt: "一级子代理", settle: false });
      return "nested-done";
    }
    await invokeTool("subagent", { prompt: "默认子代理", settle: false });
    return "done";
  }, { globalSubagentDefault: { provider: "global", model: "shared" } });

  const data = await mkdtemp(path.join(os.tmpdir(), "synapse-subagent-model-"));
  const agent = new Agent({
    loader: host.loader,
    config: () => c,
    paths: { data, profile: data, home: data },
    memory: { search: async () => [], addMany: async () => {} },
    skills: { retrieve: async () => [] },
    mcp: { available: async () => [] },
  });
  t.after(async () => {
    await agent.close();
    await rm(data, { recursive: true, force: true });
  });

  // 1. chat 与 review 通道均优先使用 subagentModel 覆盖全局默认与父会话继承
  await agent.run("t1", "chat", [], undefined, undefined, "", undefined, "chat:sub1");
  await agent.run("t2", "review", [], undefined, undefined, "", undefined, "review:sub1");
  assert.deepEqual(childModels.slice(-2), [
    { depth: 1, model: { provider: "sub", model: "fast" } },
    { depth: 1, model: { provider: "sub", model: "fast" } },
  ]);

  // 2. 与父会话同路由但省略 reasoningEffort 时，清除父会话的 reasoningEffort
  c.subagentModel = { provider: chat.provider, model: chat.model };
  await agent.run("t3", "chat", [], undefined, undefined, "", undefined, "chat:sub1");
  assert.deepEqual(childModels.at(-1), {
    depth: 1,
    model: { provider: chat.provider, model: chat.model },
  });

  // 3. 并发默认派发 + 显式同父路由 + 显式自定义模型互不串扰
  c.subagentModel = { provider: "sub", model: "fast" };
  mode = "concurrent";
  const beforeConcurrent = childModels.length;
  await agent.run("t4", "chat", [], undefined, undefined, "", undefined, "chat:sub1");
  assert.deepEqual(childModels.slice(beforeConcurrent), [
    { depth: 1, model: { provider: "sub", model: "fast" } },
    { depth: 1, model: chat },
    { depth: 1, model: { provider: "custom", model: "deep", reasoningEffort: "low" } },
  ]);

  // 4. 嵌套二级子代理同样默认继承 subagentModel，冷恢复保持原模型不被覆盖
  mode = "nested";
  const beforeNested = childModels.length;
  await agent.run("t5", "chat", [], undefined, undefined, "", undefined, "chat:sub1");
  assert.deepEqual(childModels.slice(beforeNested), [
    { depth: 1, model: { provider: "sub", model: "fast" } },
    { depth: 2, model: { provider: "sub", model: "fast" } },
  ]);

  mode = "cold-resume";
  await agent.run("t6", "chat", [], undefined, undefined, "", undefined, "chat:sub1");
  assert.deepEqual(childModels.at(-1), {
    depth: 1,
    model: { provider: "saved", model: "historic", reasoningEffort: "medium" },
  });

  // 5. 非 Synapse 会话派发的子代理不受 subagentModel 影响
  const agentsSvc = host.loader.services.get("agents");
  const presetsSvc = host.loader.services.get("agentPresets");
  const externalHandle = await agentsSvc.create({
    sessionId: "external-root",
    agentOptions: { provider: "ext", model: "root" },
    setup: async (scope, extAgent) => {
      await presetsSvc.mount(scope, "standard");
      extAgent.model.select({ provider: "ext", model: "root" });
    },
  });
  t.after(() => externalHandle.dispose());
  host.selectSubagentDefault(undefined);
  externalHandle.agent.followup({ role: "user", content: "ext-msg" });
  mode = "default";
  await externalHandle.agent.whenIdle();
  assert.deepEqual(childModels.at(-1), { depth: 1, model: { provider: "ext", model: "root" } });

  // 6. 清空 subagentModel 后自动摘除监听器并恢复默认回退（先回退 DSH 全局默认，再回退父会话模型）
  host.selectSubagentDefault({ provider: "global", model: "shared" });
  c.subagentModel = null;
  await agent.run("t7", "chat", [], undefined, undefined, "", undefined, "chat:sub1");
  assert.deepEqual(childModels.at(-1), { depth: 1, model: { provider: "global", model: "shared" } });
  assert.equal(host.listenerCount("agent/created"), 0);
  assert.equal(host.listenerCount("agent/disposed"), 0);

  host.selectSubagentDefault(undefined);
  await agent.run("t8", "chat", [], undefined, undefined, "", undefined, "chat:sub1");
  assert.deepEqual(childModels.at(-1), { depth: 1, model: chat });

  // 7. Harness 关闭后同样完整摘除监听器
  c.subagentModel = { provider: "sub", model: "fast" };
  await agent.run("t9", "chat", [], undefined, undefined, "", undefined, "chat:sub1");
  assert.equal(host.listenerCount("agent/created"), 1);
  await agent.close();
  assert.equal(host.listenerCount("agent/created"), 0);
  assert.equal(host.listenerCount("agent/disposed"), 0);
});
