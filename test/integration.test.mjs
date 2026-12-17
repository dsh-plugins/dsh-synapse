import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { WebSocketServer } from "ws";
import { once } from "node:events";
import path from "node:path";
import os from "node:os";
import { fileURLToPath, pathToFileURL } from "node:url";
import { defaultsFor } from "@dsh-plugin/dsh-config-api";
import { template } from "../lib/host/config.js";
import { McpManager } from "../lib/host/mcp.js";
import { Bot } from "../lib/host/bot.js";
import { Gateway } from "../lib/host/gateway.js";
import { Agent } from "../lib/host/agent.js";
import { hostFixture } from "./fixtures/host.mjs";
import { apply, createService } from "../lib/host/index.js";
import { ChatState } from "../lib/host/chat-state.js";
import { ChatImages } from "../lib/host/chat-images.js";
import { ChatActivity } from "../lib/host/chat-activity.js";
import { AsyncWordCloud } from "../lib/host/word-cloud.js";
const waitFor = async (fn, ms = 10000) => {
  const until = Date.now() + ms;
  while (Date.now() < until) {
    if (await fn()) return;
    await new Promise((r) => setTimeout(r, 30));
  }
  throw new Error("Timed out waiting for integration state");
};

async function readBotLog(data) {
  const directory = path.join(data, "bot", "logs");
  const files = (await readdir(directory)).filter(name => /\.log(?:\.\d+)?$/.test(name));
  return (await Promise.all(files.map(name => readFile(path.join(directory, name), "utf8")))).join("\n");
}
test("real MCP stdio discovery, allowlist and invocation", async () => {
  const c = defaultsFor(template.fields);
  c.mcpServers = [
    {
      name: "fixture",
      enabled: true,
      transport: "stdio",
      command: process.execPath,
      args: [
        fileURLToPath(new URL("./fixtures/mcp-server.mjs", import.meta.url)),
      ],
      env: [],
      headers: [],
      allowedTools: ["read"],
      url: "",
    },
  ];
  const mcp = new McpManager(() => c);
  try {
    assert.equal((await mcp.list("fixture")).length, 2);
    const available = await mcp.available();
    assert.equal(available.length, 1);
    assert.equal(
      (await mcp.call(available[0], {})).content[0].text,
      "fixture result",
    );
    await assert.rejects(
      mcp.call({ server: "fixture", rawName: "blocked" }, {}),
      /允许列表/,
    );
  } finally {
    await mcp.close();
  }
});
test("full upstream bot starts, connects OneBot and executes /help and native queries", async (t) => {
  const home = await mkdtemp(path.join(os.tmpdir(), "synapse-bot-"));
  const profile = path.join(home, "profiles", "test"),
    data = path.join(profile, "data", "dsh-synapse");
  await mkdir(data, { recursive: true });
  const c = { ...defaultsFor(template.fields), enabled: true };
  Object.assign(c.memory, { enabled: false, learnMemory: false, learnSkills: false });
  c.modules.groupFeatures.command = [123];
  Object.assign(c.modules.chat, {
    requireMention: false,
    groups: [123],
    replyPerSentence: true,
  });
  Object.assign(c.modules.presentation, { reactionEnabled: false, progressAsImage: false });
  const voiceAudio = Buffer.concat([Buffer.from("ID3"), Buffer.alloc(128)]);
  Object.assign(c.speech, { enabled: true, apiKey: "fixture-speech-key", voiceId: "voc_example" });
  const requests = [];
  const http = createServer(async (req, res) => {
    let body = "";
    for await (const part of req) body += part;
    const payload = body ? JSON.parse(body) : {};
    requests.push({ url: req.url, body: payload });
    if (req.url === "/upload_group_file" && payload.name === "待取消.txt") {
      await once(res, "close");
      return;
    }
    if (req.url.startsWith("/speech/v1/text-to-speech/")) {
      assert.equal(req.headers["xi-api-key"], c.speech.apiKey);
      res.writeHead(200, { "Content-Type": "audio/mpeg" }); res.end(voiceAudio); return;
    }
    res.setHeader("Content-Type", "application/json");
    if (req.url === "/send_group_msg" && Array.isArray(payload.message) && payload.message.some(segment => segment.type === "image")) {
      res.end(JSON.stringify({ status: "ok", retcode: "0", data: null }));
      return;
    }
    if (req.url === "/send_group_msg" && Array.isArray(payload.message) && payload.message.some(segment => segment.type === "video")) {
      res.end(JSON.stringify({ status: "failed", retcode: 1200, message: "EventChecker Failed" }));
      return;
    }
    res.end(
      JSON.stringify({
        status: "ok",
        retcode: 0,
        data:
          req.url === "/get_login_info"
            ? { user_id: 42, nickname: "testbot" }
            : req.url === "/get_group_info"
              ? { group_name: "铁砧工艺交流反馈☕", group_all_shut: 0 }
              : req.url?.startsWith("/upload_")
                ? null
                : req.url === "/get_group_member_info"
                ? { role: "member", shut_up_timestamp: 0 }
              : { message_id: 77 },
      }),
    );
  });
  http.listen(0, "127.0.0.1");
  await once(http, "listening");
  c.connection.httpUrl = `http://127.0.0.1:${http.address().port}`;
  c.speech.baseUrl = `${c.connection.httpUrl}/speech/v1`;
  const ws = new WebSocketServer({ port: 0, host: "127.0.0.1" });
  await once(ws, "listening");
  c.connection.wsUrl = `ws://127.0.0.1:${ws.address().port}`;
  let socket;
  ws.on("connection", (s) => {
    socket = s;
  });
  const errors = [],
    received = [],
    resets = [];
  const originalFetch = globalThis.fetch;
  let queries = 0;
  t.mock.method(globalThis, "fetch", async (input, init) => {
    if (new URL(input).hostname === "piston-meta.mojang.com") {
      queries++;
      return Response.json({ latest: { release: "example-release", snapshot: "example-snapshot" } });
    }
    return originalFetch(input, init);
  });
  const presentedPng = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/lKcAAAAASUVORK5CYII=", "base64");
  const presentedVideo = Buffer.from("000000186674797069736f6d0000020069736f6d6d703431", "hex");
  const host = hostFixture(async ({ message, tools, signal, session, turn }) => {
    const input = message.content.filter(part => part.type === "text").map(part => part.text).join("\n");
    if (input.includes("cancel pending attachments")) {
      const first = path.join(session.header.cwd, "待取消.txt");
      await writeFile(first, "待取消");
      session.append("deliverables/presented", { turn, callId: "cancel", files: [{ path: first }, { path: "group/演示.mp4" }] });
      return "";
    }
    if (input.includes("present fixture files")) {
      const folder = input.includes("present fixture files private") ? "private" : "group";
      const cwd = path.join(session.header.cwd, folder);
      await mkdir(cwd, { recursive: true });
      await writeFile(path.join(cwd, "交付.txt"), "交付正文");
      await writeFile(path.join(cwd, "预览"), presentedPng);
      await writeFile(path.join(cwd, "演示.mp4"), presentedVideo);
      session.append("deliverables/presented", { turn, callId: "docs", files: [
        { path: path.join(folder, "交付.txt") },
        ...(folder === "group" ? [{ path: path.join(folder, "已移除.txt") }] : []),
        { path: path.join(folder, "预览") },
      ] });
      session.append("deliverables/presented", { turn, callId: "video", files: [{ path: path.join(cwd, "交付.txt") }, { path: path.join(folder, "演示.mp4") }] });
      return "";
    }
    if (input.includes("voice reply")) {
      const result = await tools.find(tool => tool.name === "synapse_send_voice").execute({ text: "你好，这是一条语音回复。" }, { signal });
      assert.equal(result.sent, true);
      return "";
    }
    if (input.includes("merge queued sentences")) {
      await tools.find(tool => tool.name === "send_msg").execute({ text: "甲".repeat(190) + "。\n" + "乙".repeat(190) + "。", as_forward: true }, { signal });
      return "";
    }
    if (input.includes("first group message")) {
      const version = await tools.find((tool) => tool.name === "synapse_minecraft_version").execute({}, { signal });
      await tools.find(tool => tool.name === "send_msg").execute({ text: `hello ${version.release}` }, { signal });
      return "";
    }
    await tools.find(tool => tool.name === "send_msg").execute({ text: "hello" }, { signal });
    return "plain output not auto sent";
  });
  const agent = new Agent({ loader: host.loader, config: () => c, paths: { home, profile, data, skills: path.join(profile, "skills") }, memory: {}, skills: { retrieve: async () => [] }, mcp: { available: async () => [] }, sendVoice: (route, audio, signal) => bot.sendVoice(route, audio, signal), sendMessage: (request, route, signal) => bot.sendMessage(request, route, signal) });
  const state = new ChatState(path.join(data, "chat-state.sqlite"));
  const activity = new ChatActivity({ state, config: () => c, images: new ChatImages({ home, profile, data }, state, () => c), cloud: new AsyncWordCloud(path.join(data, "chat-state.sqlite")) });
  await activity.recover((...args) => agent.harness.hasInput(...args));
  const gateway = new Gateway(
      {
        run: async (...args) => {
          received.push({ input: args[0], key: args[7], context: args[8] });
          return agent.run(...args);
        },
        reset: async (key) => {
          resets.push(key);
          await agent.reset(key);
        },
        whenCurrentSettled: key => agent.whenCurrentSettled(key),
      },
      () => c,
      (e) => errors.push(e.message),
      activity,
    );
  await gateway.start();
  const bot = new Bot(
    { home, profile, data },
    () => c,
    gateway,
    (e) => errors.push(e.message),
  );
  try {
    await bot.start();
    await waitFor(() => bot.state === "running" && socket, 15000);
    socket.send(
      JSON.stringify({
        post_type: "message",
        message_type: "group",
        group_id: 123,
        user_id: 1,
        self_id: 42,
        message_id: 1,
        raw_message: "/help",
        message: [{ type: "text", data: { text: "/help" } }],
        sender: { user_id: 1, nickname: "tester", role: "owner" },
      }),
    );
    await waitFor(
      () => requests.some((r) => ["/send_group_msg", "/send_group_forward_msg"].includes(r.url) && /mcv|help|github/.test(JSON.stringify(r.body))),
      12000,
    );
    assert.match(
      JSON.stringify(requests.find((r) => ["/send_group_msg", "/send_group_forward_msg"].includes(r.url) && /mcv|help|github/.test(JSON.stringify(r.body))).body),
      /mcv|help|github/,
    );
    socket.send(
      JSON.stringify({
        post_type: "message",
        message_type: "private",
        sub_type: "friend",
        user_id: 1,
        self_id: 42,
        message_id: 2,
        raw_message: "你好",
        message: [{ type: "text", data: { text: "你好" } }],
        sender: { user_id: 1, nickname: "tester" },
      }),
    );
    await waitFor(
      () =>
        requests.some(
          (r) =>
            r.url === "/send_private_msg" &&
            JSON.stringify(r.body).includes("hello"),
        ),
      12000,
    );
    assert.equal(received[0].key, "chat:user:1");
    assert.equal(received[0].context.title, "【私聊】tester（1）");
    socket.send(JSON.stringify({
      post_type: "message", message_type: "group", group_id: 123, user_id: 1,
      self_id: 42, message_id: 99, raw_message: "merge queued sentences",
      message: [{ type: "text", data: { text: "merge queued sentences" } }],
      sender: { user_id: 1, nickname: "tester", role: "owner" },
    }));
    await waitFor(() => requests.some(r => r.url === "/send_group_forward_msg" && JSON.stringify(r.body).includes("甲".repeat(190)) && JSON.stringify(r.body).includes("乙".repeat(190))));
    const merged = requests.find(r => r.url === "/send_group_forward_msg" && JSON.stringify(r.body).includes("甲".repeat(190)));
    assert.equal(merged.body.messages.length, 1);
    assert.equal(merged.body.messages[0].data.content.find(segment => segment.type === "text").data.text, "甲".repeat(190) + "。\n" + "乙".repeat(190) + "。");
    assert.ok(!requests.some(r => JSON.stringify(r.body).includes("plain output not auto sent")));
    for (const [user, text] of [
      [1, "first group message"],
      [2, "second group message"],
      [1, "清除上下文"],
    ]) {
      if (text === "清除上下文") {
        await waitFor(() => received.length === 4, 12000);
        await waitFor(() => requests.some((r) => r.url === "/send_group_msg" && JSON.stringify(r.body).includes("example-release")));
      }
      socket.send(
        JSON.stringify({
          post_type: "message",
          message_type: "group",
          group_id: 123,
          user_id: user,
          self_id: 42,
          message_id: 100 + user,
          raw_message: text,
          message: [{ type: "text", data: { text } }],
          sender: { user_id: user, nickname: "tester" + user, role: "owner" },
        }),
      );
    }
    await waitFor(() => resets.length === 1, 12000);
    assert.deepEqual(
      received.slice(2).map((r) => r.key),
      ["chat:group:123", "chat:group:123"],
    );
    assert.match(received[2].input, /first group message/);
    assert.match(received[3].input, /second group message/);
    assert.equal(received[2].context.title, "【群聊】铁砧工艺交流反馈☕（123）");
    assert.equal(received[3].context.route.userId, "2");
    assert.equal(queries, 1);
    await waitFor(() => requests.some((r) => r.url === "/send_group_msg" && JSON.stringify(r.body).includes("example-release")));
    assert.deepEqual(resets, ["chat:group:123"]);
    await waitFor(() => requests.some(item => item.url === "/send_group_msg" && JSON.stringify(item.body).includes("上下文已清除")), 12000);
    const speechStart = requests.length;
    for (const type of ["group", "private"]) {
      socket.send(JSON.stringify({ post_type: "message", message_type: type, sub_type: "friend",
        ...(type === "group" ? { group_id: 123 } : {}), user_id: 1, self_id: 42, message_id: type === "group" ? 301 : 302,
        raw_message: "voice reply", message: [{ type: "text", data: { text: "voice reply" } }], sender: { user_id: 1, nickname: "tester" },
      }));
      await waitFor(() => requests.slice(speechStart).some(item => item.url === `/send_${type === "group" ? "group" : "private"}_msg` && item.body.message?.some(segment => segment.type === "record")), 12000);
    }
    const voices = requests.slice(speechStart).filter(item => item.body.message?.some(segment => segment.type === "record"));
    assert.equal(voices.length, 2);
    assert(voices.every(item => item.body.message.length === 1 && item.body.message[0].data.file === `base64://${voiceAudio.toString("base64")}`));
    await waitFor(() => gateway.runs.size && [...gateway.runs.values()].every(run => run.done && (!run.groupId || run.delivered)), 12000);
    assert(!requests.slice(speechStart).some(item => /未收到|执行失败|没有返回文本/.test(JSON.stringify(item.body))));
    assert.equal(requests.filter(item => item.url.startsWith("/speech/v1/text-to-speech/")).length, 2);
    const presentStart = requests.length;
    for (const [type, messageId] of [["group", 401], ["private", 402]]) {
      const text = `present fixture files ${type}`;
      socket.send(JSON.stringify({ post_type: "message", message_type: type, sub_type: "friend",
        ...(type === "group" ? { group_id: 123 } : {}), user_id: 1, self_id: 42, message_id: messageId,
        raw_message: text, message: [{ type: "text", data: { text } }], sender: { user_id: 1, nickname: "tester" },
      }));
    }
    await waitFor(() => requests.slice(presentStart).filter(item => item.body.message?.some(segment => segment.type === "video")).length === 2, 20000);
    await waitFor(() => requests.slice(presentStart).some(item => item.url === "/send_group_msg" && JSON.stringify(item.body).includes("有 1 个交付文件发送失败")));
    assert(requests.slice(presentStart).some(item => item.url === "/send_group_msg" && JSON.stringify(item.body).includes("有 1 个交付文件发送结果未确认")));
    const delivered = requests.slice(presentStart);
    for (const [type, target, id] of [["group", "group_id", 123], ["private", "user_id", 1]]) {
      const uploads = delivered.filter(item => item.url === `/upload_${type}_file`);
      assert.deepEqual(uploads.map(item => item.body), [{ [target]: String(id), name: "交付.txt", file: `base64://${Buffer.from("交付正文").toString("base64")}` }]);
      const media = delivered.filter(item => item.url === `/send_${type}_msg` && item.body.message?.some(segment => ["image", "video"].includes(segment.type)));
      assert.deepEqual(media.map(item => item.body), [
        { [target]: String(id), message: [{ type: "image", data: { file: `base64://${presentedPng.toString("base64")}` } }] },
        { [target]: String(id), message: [{ type: "video", data: { file: `base64://${presentedVideo.toString("base64")}` } }] },
      ]);
    }
    assert(!delivered.some(item => /未收到|执行失败/.test(JSON.stringify(item.body))));
    const cancelStart = requests.length;
    for (const [messageId, text] of [[403, "cancel pending attachments"], [404, "停止"]]) {
      socket.send(JSON.stringify({ post_type: "message", message_type: "group", group_id: 123, user_id: 1,
        self_id: 42, message_id: messageId, raw_message: text, message: [{ type: "text", data: { text } }],
        sender: { user_id: 1, nickname: "tester" },
      }));
      if (messageId === 403) {
        await waitFor(() => requests.slice(cancelStart).some(item => item.url === "/upload_group_file" && item.body.name === "待取消.txt"));
      }
    }
    await waitFor(() => requests.slice(cancelStart).some(item => item.url === "/send_group_msg" && JSON.stringify(item.body).includes("已停止当前任务")));
    assert(!requests.slice(cancelStart).some(item => item.body.message?.some(segment => segment.type === "video")));
    const botLog = await readBotLog(data);
    assert.match(botLog, /\[Synapse\] DSH 任务已提交/);
    assert.doesNotMatch(botLog, /\[Hermes\]/);
    assert.deepEqual(errors, []);
  } catch (e) {
    const log = await readBotLog(data).catch(() => "(no upstream log)");
    throw new Error(
      e.message +
        "\n" +
        bot.state +
        "\n" +
        bot.stderr +
        "\n" +
        log.slice(-6000) +
        "\n" + JSON.stringify({ received: received.map(item => ({ key: item.key, input: item.input })), errors,
          pending: state.allMessages().map(({ seq, messageId, foreground, batchId }) => ({ seq, messageId, foreground, batchId })) }),
      { cause: e },
    );
  } finally {
    await bot.stop();
    await gateway.close();
    await agent.close();
    await activity.close();
    for (const s of ws.clients) s.terminate();
    await new Promise((r) => ws.close(r));
    await new Promise((r) => http.close(r));
  }
});
test("0.3.0-rc.3 lifecycle registers config bridge, authenticates routes and disposes services", async () => {
  const home = await mkdtemp(path.join(os.tmpdir(), "synapse-host-"));
  const profile = path.join(home, "profiles", "test");
  await mkdir(profile, { recursive: true });
  const routes = new Map(),
    registrations = new Map(),
    cleanups = [];
  const ctx = {
    baseUrl: pathToFileURL(profile + path.sep).href,
    effect(fn) {
      cleanups.push(fn());
    },
    logger: { warn() {} },
    get(name) {
      if (name === "connection") {
        return { authorizeIndex: () => true };
      }
      if (name !== "webServer") return;
      return {
        register(route) {
          registrations.set(route.path, route);
          routes.set(route.path, route.handler);
          return () => {
            registrations.delete(route.path);
            routes.delete(route.path);
          };
        },
      };
    },
  };
  try {
    await apply(ctx);
    assert(routes.has("/api/dsh-config/dsh-synapse"));
    assert.equal(registrations.get("/api/dsh-config/dsh-synapse").auth, "required");
    assert(routes.has("/api/dsh-synapse/"));
    assert.equal(registrations.get("/api/dsh-synapse/").auth, "required");
    assert(routes.has("/hooks/dsh-synapse/github"));
    assert.equal(registrations.get("/hooks/dsh-synapse/github").auth, "anonymous");
    assert(!routes.has("/synapse"));
    assert(!routes.has("/synapse-panel.js"));
    const status = await new Promise((resolve) =>
      routes.get("/api/dsh-synapse/")(
        { url: "/api/dsh-synapse/status", headers: {} },
        {
          writeHead() {},
          end(s) {
            resolve(JSON.parse(s));
          },
        },
      ),
    );
    assert.equal(status.running, true);
    assert.equal(status.bot, "stopped");
    const closing = cleanups.map(fn => fn());
    assert(closing.some(result => result instanceof Promise));
    await Promise.all(closing);
    assert.equal(routes.size, 0);
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

test("service shutdown releases the gateway while a config command waits for its write", { timeout: 10000 }, async () => {
  const home = await mkdtemp(path.join(os.tmpdir(), "synapse-config-close-"));
  const profile = path.join(home, "profiles", "test");
  await mkdir(profile, { recursive: true });
  const config = defaultsFor(template.fields);
  config.modules.chat.groups = [123];
  config.modules.chat.admins = [1];
  const entered = Promise.withResolvers();
  const queuedWrite = Promise.withResolvers();
  const service = await createService({
    baseUrl: pathToFileURL(profile + path.sep).href,
    get: () => undefined,
  }, config, () => {}, (_value, _source, _previous, signal) => {
    entered.resolve(signal);
    return queuedWrite.promise;
  });
  try {
    const { gateway } = service;
    const request = fetch(`${gateway.url}/v1/activity/command`, {
      method: "POST",
      headers: { authorization: `Bearer ${gateway.token}` },
      body: JSON.stringify({ groupId: 123, userId: 1, line: "/synapse probability on" }),
    });
    const signal = await Promise.race([entered.promise, request.then(async res => { throw new Error(await res.text()); })]);
    await service.close();
    assert.equal(signal.aborted, true);
    await request.catch(() => {});
  } finally {
    queuedWrite.resolve();
    await service.close();
    assert.equal(path.dirname(home), path.resolve(os.tmpdir()));
    await rm(home, { recursive: true, force: true });
  }
});

test("Cordis 4 strict-inject activates Synapse without host service and serves memory.page", { timeout: 10000 }, async () => {
  const { Context } = await import("@deepseek-ai/cordis");
  const synapsePlugin = await import("../lib/host/index.js");
  const home = await mkdtemp(path.join(os.tmpdir(), "synapse-cordis4-"));
  const profile = path.join(home, "profiles", "test");
  await mkdir(profile, { recursive: true });
  const routes = new Map();
  const root = new Context();
  root.baseUrl = pathToFileURL(profile + path.sep).href;
  const ownerPeer = { principal: { kind: "owner" } };
  root.provide("connection", { admit: () => ({ peer: ownerPeer }) });
  root.provide("webServer", {
    register(route) {
      routes.set(route.path, route.handler);
      return () => routes.delete(route.path);
    },
  });
  let fiber;
  try {
    fiber = root.plugin(synapsePlugin);
    await fiber;
    const status = await new Promise((resolve) =>
      routes.get("/api/dsh-synapse/")(
        { url: "/api/dsh-synapse/status", headers: {} },
        { writeHead() {}, end: (s) => resolve(JSON.parse(s)) },
        ownerPeer,
      ),
    );
    assert.equal(status.running, true);
    assert.equal(status.lastError, "");

    const payload = JSON.stringify({ input: { scope: "all", query: "", page: 1, pageSize: 10 } });
    const req = {
      method: "POST",
      url: "/api/dsh-config/dsh-synapse/dsh-synapse/operations/memory.page",
      headers: { "content-type": "application/json", host: "127.0.0.1" },
      async *[Symbol.asyncIterator]() {
        yield Buffer.from(payload);
      },
      on() {},
      removeListener() {},
    };
    const memoryPage = await new Promise((resolve) => {
      const res = {
        statusCode: 200,
        headers: {},
        destroyed: false,
        writableEnded: false,
        setHeader(k, v) { this.headers[k] = v; },
        writeHead(code) { this.statusCode = code; },
        on() {},
        removeListener() {},
        end(s) { this.writableEnded = true; resolve(JSON.parse(s)); },
      };
      void routes.get("/api/dsh-config/dsh-synapse")(req, res, ownerPeer);
    });
    assert.equal(memoryPage.ok, true);
    assert.deepEqual(memoryPage.value.value, { items: [], total: 0, page: 1, pageSize: 10 });
  } finally {
    await fiber?.dispose();
    assert.equal(path.dirname(home), path.resolve(os.tmpdir()));
    await rm(home, { recursive: true, force: true });
  }
});
