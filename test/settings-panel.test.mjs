import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import React, { act } from "react";
import { JSDOM } from "jsdom";
import { ConfigStore } from "@dsh-plugin/dsh-config-api/host";
import { template } from "../lib/host/config.js";
import { registerOperations } from "../lib/host/operations.js";
import { Memory } from "../lib/host/memory.js";
import { SkillStore } from "../lib/host/files.js";
import { loadClient, fireChange, fireBlur } from "./fixtures/client.mjs";

async function bootConfigServer(profile) {
  const paths = {
    home: path.dirname(path.dirname(profile)),
    profile,
    skills: path.join(profile, "skills"),
    data: path.join(profile, "data", "dsh-synapse"),
  };
  await mkdir(paths.data, { recursive: true });
  const store = new ConfigStore(profile);
  const handle = await store.register(null, template);
  const memory = new Memory(
    path.join(paths.data, "memory.sqlite"),
    {
      embed: async () => [1, ...Array(511).fill(0)],
      rerank: async (_query, docs) => docs.map(() => 1),
    },
    () => handle.get().value,
  );
  const service = {
    config: () => handle.get().value,
    paths,
    skills: new SkillStore(paths),
    memory,
    mcp: { list: async () => [] },
    reviews: { list: () => [], retry() {} },
    bot: { liveFeatures: async () => [] },
  };
  registerOperations(handle, (work) => work(service), () => "机器人：stopped");
  return {
    store,
    handle,
    close() {
      handle.dispose();
      memory.close();
      store.dispose();
    },
  };
}

test("SettingsPanel 刷新重启后的同 revision 密钥句柄、自动重试保存并将操作栏固定在底部", { timeout: 15000 }, async (t) => {
  const dom = new JSDOM("<!doctype html><body></body>", { pretendToBeVisual: true, url: "http://localhost" });
  globalThis.window = dom.window;
  globalThis.document = dom.window.document;
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  globalThis.ResizeObserver = class { observe() {} unobserve() {} disconnect() {} };
  dom.window.matchMedia = () => ({ matches: false, addListener() {}, removeListener() {}, addEventListener() {}, removeEventListener() {} });
  dom.window.confirm = () => true;
  dom.window.HTMLElement.prototype.scrollIntoView ??= () => {};
  const { createRoot } = await import("react-dom/client");

  const home = await mkdtemp(path.join(os.tmpdir(), "synapse-settings-panel-"));
  const profile = path.join(home, "profiles", "test");
  let server = await bootConfigServer(profile);

  const initialSnap = server.store.read("dsh-synapse");
  await server.handle.update({
    connection: { ...server.handle.get().value.connection, httpToken: "initial-secret-http" },
  }, initialSnap.revision);

  const { panels } = await loadClient();
  const SettingsPanel = panels.find((item) => item.id === "synapse-settings")?.component;
  assert(SettingsPanel, "SettingsPanel must be registered");

  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);

  const wire = (value) => JSON.parse(JSON.stringify(value));
  const invokeLog = [];
  const client = {
    list: async () => wire(server.store.list()),
    read: async (id) => wire(server.store.read(id)),
    update: async (id, value, expectedRevision) => wire(await server.store.update(id, wire(value), expectedRevision)),
    reset: async (id, expectedRevision) => wire(await server.store.reset(id, expectedRevision)),
    invoke: async (id, operation, request, signal) => {
      invokeLog.push(operation);
      return wire(await server.store.invoke(id, operation, wire(request), signal));
    },
    subscribe: () => () => {},
    dispose: () => {},
  };

  t.after(async () => {
    act(() => root.unmount());
    server.close();
    dom.window.close();
    delete globalThis.window;
    delete globalThis.document;
    delete globalThis.ResizeObserver;
    delete globalThis.IS_REACT_ACT_ENVIRONMENT;
    await rm(home, { recursive: true, force: true });
  });

  const renderView = async (view) => {
    await act(async () => {
      root.render(React.createElement(SettingsPanel, { view, client }));
    });
  };

  const buttonByText = (scope, label) =>
    [...scope.querySelectorAll("button")].find((btn) => btn.textContent?.trim() === label);
  const inputByLabel = (scope, text) => {
    const label = [...scope.querySelectorAll("label")].find((el) => el.textContent?.trim() === text);
    assert(label, `Missing label ${text}`);
    const forId = label.getAttribute("for");
    const input = (forId && document.getElementById(forId)) || label.parentElement?.querySelector("input");
    assert(input, `Missing input for ${text}`);
    return { input, fieldRoot: label.closest(".dsh-field") ?? label.parentElement?.parentElement ?? scope };
  };
  const toggleSection = async (sectionId) => {
    const btn = document.querySelector(`[data-section="${sectionId}"] button.dsh-disclosure__header--expandable`);
    assert(btn, `Missing section toggle for ${sectionId}`);
    await act(async () => {
      btn.click();
    });
  };

  const view1 = server.store.read("dsh-synapse");
  await renderView(view1);

  // 未修改时不显示底部操作栏
  assert.equal(document.querySelector(".syn-actions-bar"), null);

  // 验证已设密钥与未设密钥的占位提示区分
  await toggleSection("onebot");
  const onebotSection = document.querySelector('[data-section="onebot"]');
  const { input: httpTokenInput, fieldRoot: httpField } = inputByLabel(onebotSection, "HTTP 访问令牌");
  assert.equal(httpTokenInput.getAttribute("placeholder"), "已设置，输入以替换");
  assert(buttonByText(httpField, "清除"), "Configured httpToken should show clear button");

  const { input: wsInput, fieldRoot: wsField } = inputByLabel(onebotSection, "WebSocket 访问令牌");
  assert.notEqual(wsInput.getAttribute("placeholder"), "已设置，输入以替换");
  assert.equal(buttonByText(wsField, "清除"), undefined);

  // 输入新的 wsToken 并修改超时秒数
  await act(async () => {
    fireChange(wsInput, "typed-ws-secret");
  });
  await toggleSection("session");
  const { input: timeoutInput } = inputByLabel(document.querySelector('[data-section="session"]'), "单轮超时（秒）");
  await act(async () => {
    fireChange(timeoutInput, "180");
  });

  // 切换到「长期记忆」标签时，操作栏应在全局 .syn-actions-bar，不能出现在 .syn-body 内
  await toggleSection("memory");
  await act(async () => {
    await new Promise((r) => setTimeout(r, 30));
  });
  assert.equal(document.querySelector('[data-section="memory"] .syn-body .syn-ui-actions'), null);
  assert(document.querySelector('.syn-config > .syn-actions-bar .syn-ui-actions'), "Global sticky bar must stay outside section body");
  assert.equal(document.querySelectorAll(".syn-ui-actions").length, 1);

  const waitForStatus = async (pattern) => {
    const deadline = Date.now() + 5000;
    while (Date.now() < deadline) {
      const alert = document.querySelector('.syn-actions-bar [role="alert"]');
      if (alert?.textContent) throw new Error(`Unexpected alert: ${alert.textContent}`);
      const status = document.querySelector('.syn-actions-bar [role="status"]');
      if (status && pattern.test(status.textContent ?? "")) return;
      await act(async () => {
        await new Promise((r) => setTimeout(r, 20));
      });
    }
    throw new Error(`Timed out waiting for status ${pattern}`);
  };

  // 场景 1：服务端重启（相同 revision，新 $secret 句柄），通过 SSE view 更新接收
  const oldHttpHandle = view1.value.connection.httpToken.$secret;
  server.close();
  server = await bootConfigServer(profile);
  const view2 = server.store.read("dsh-synapse");
  assert.equal(view2.revision, view1.revision);
  assert.notEqual(view2.value.connection.httpToken.$secret, oldHttpHandle);
  await renderView(view2);

  // 点击保存应一次成功，并保留原 httpToken 与新输入的 wsToken、timeoutSec
  invokeLog.length = 0;
  await act(async () => {
    buttonByText(document.querySelector(".syn-actions-bar"), "保存设置").click();
  });
  await waitForStatus(/配置已保存/);
  assert.equal(invokeLog.filter((op) => op === "settings.save").length, 1);

  let disk = JSON.parse(await readFile(path.join(profile, "config", "dsh-synapse", "config.json"), "utf8"));
  assert.equal(disk.revision, 2);
  assert.equal(disk.value.limits.timeoutSec, 180);
  assert.equal(disk.value.connection.httpToken, "initial-secret-http");
  assert.equal(disk.value.connection.wsToken, "typed-ws-secret");

  // 场景 2：服务端再次重启但前端尚未收到新 view；直接点击保存应捕获 Invalid secret reference、重读并自动重试一次成功
  server.close();
  server = await bootConfigServer(profile);
  await toggleSection("session");
  const { input: timeoutInput2 } = inputByLabel(document.querySelector('[data-section="session"]'), "单轮超时（秒）");
  await act(async () => {
    fireChange(timeoutInput2, "240");
  });
  invokeLog.length = 0;
  await act(async () => {
    buttonByText(document.querySelector(".syn-actions-bar"), "保存设置").click();
  });
  await waitForStatus(/配置已保存/);
  assert.equal(invokeLog.filter((op) => op === "settings.save").length, 2);

  disk = JSON.parse(await readFile(path.join(profile, "config", "dsh-synapse", "config.json"), "utf8"));
  assert.equal(disk.revision, 3);
  assert.equal(disk.value.limits.timeoutSec, 240);
  assert.equal(disk.value.connection.httpToken, "initial-secret-http");
  assert.equal(disk.value.connection.wsToken, "typed-ws-secret");

  // 场景 3：服务端重启后点击「撤销更改」，不仅清除草稿修改，也同步刷新陈旧密钥句柄，后续保存一次成功
  server.close();
  server = await bootConfigServer(profile);
  const { input: timeoutInput3 } = inputByLabel(document.querySelector('[data-section="session"]'), "单轮超时（秒）");
  await act(async () => {
    fireChange(timeoutInput3, "300");
    fireBlur(timeoutInput3);
  });
  assert(buttonByText(document.querySelector(".syn-actions-bar"), "撤销更改"));
  await act(async () => {
    buttonByText(document.querySelector(".syn-actions-bar"), "撤销更改").click();
  });
  await waitForStatus(/已载入最新配置/);
  await act(async () => {
    await new Promise((r) => setTimeout(r, 30));
  });
  assert.equal(document.querySelector(".syn-actions-bar .syn-ui-actions"), null);
  assert.equal(inputByLabel(document.querySelector('[data-section="session"]'), "单轮超时（秒）").input.value, "240");

  await act(async () => {
    fireChange(inputByLabel(document.querySelector('[data-section="session"]'), "单轮超时（秒）").input, "320");
  });
  invokeLog.length = 0;
  await act(async () => {
    buttonByText(document.querySelector(".syn-actions-bar"), "保存设置").click();
  });
  await waitForStatus(/配置已保存/);
  assert.equal(invokeLog.filter((op) => op === "settings.save").length, 1);

  disk = JSON.parse(await readFile(path.join(profile, "config", "dsh-synapse", "config.json"), "utf8"));
  assert.equal(disk.revision, 4);
  assert.equal(disk.value.limits.timeoutSec, 320);
  assert.equal(disk.value.connection.httpToken, "initial-secret-http");
  assert.equal(disk.value.connection.wsToken, "typed-ws-secret");
});
