import { randomUUID } from "node:crypto";
import { createPatchAPI } from "../../lib/host/patch.js";

// Native lifecycle contract fixture; durable history survives owner disposal.
export function hostFixture(
  execute = async () => "done",
  { legacySubagents = false, workspaces = false, globalSubagentDefault: initialSubagentDefault = undefined } = {},
) {
  const created = [],
    resumed = [],
    disposed = [],
    attachments = [],
    stored = new Map(),
    logs = new Map(),
    headers = new Map(),
    permissionWrites = [],
    records = new Map(),
    liveAgents = new Map(),
    failures = new Map(),
    activeChildren = new Map(),
    globalListeners = new Map();
  let globalSubagentDefault = initialSubagentDefault;
  const globalContext = {
    on(name, listener) {
      const set = globalListeners.get(name) ?? new Set();
      globalListeners.set(name, set);
      set.add(listener);
      return () => set.delete(listener);
    },
  };
  const broadcast = (name, data) => {
    for (const listener of globalListeners.get(name) ?? []) {
      listener(data);
    }
  };
  const archived = new Set(), workspaceEntries = new Map();
  const workspaceRegistry = workspaces ? {
    get archivedSessionIds() { return [...archived]; },
    archiveSession: async (id) => { archived.add(id); },
    list: () => [...workspaceEntries.values()],
    async create(cwd) {
      if (!workspaceEntries.has(cwd)) {
        const members = new Set();
        workspaceEntries.set(cwd, {
          path: cwd,
          get sessionIds() { return [...members]; },
          async attachSession(id) {
            if (headers.get(id)?.cwd !== cwd) { throw new Error("会话原始目录与工作区不匹配"); }
            members.add(id);
          },
        });
      }
      return workspaceEntries.get(cwd);
    },
  } : undefined;
  const permissions = {
    names: ["read-only", "workspace-write", "danger-full-access", "auto"],
    set(session, preset) {
      if (!this.names.includes(preset)) throw new Error("unknown preset");
      session.append("permission/preset", { preset });
      permissionWrites.push({ sessionId: session.id, preset });
    },
  };
  let selection = {
    provider: "configured-provider",
    model: "configured-model",
  };
  async function create(options) {
    const id = options.sessionId ?? options.resumeSessionId;
    if (liveAgents.has(id)) {
      throw Object.assign(new Error(`会话 ${id} 已有活动代理`), { name: "SessionAlreadyOwnedError" });
    }
    const conversation = stored.get(id) ?? [];
    stored.set(id, conversation);
    const events = logs.get(id) ?? structuredClone(options.seed ?? []);
    logs.set(id, events);
    const header = headers.get(id) ?? { id, ...options.meta };
    headers.set(id, header);
    const listeners = new Map(),
      listenerSets = new Map(),
      tools = [],
      sections = [],
      contexts = [],
      variables = new Map(),
      injected = [],
      restrictions = [],
      guards = [],
      selected = [],
      queue = [],
      steered = [];
    let committedInjections = 0;
    let lastTurn = events.findLast(event => event.type === "turn/start")?.data.turn ?? 0;
    let runtimeContext = events.findLast(event => event.type === "user/message" && event.data.source?.kind === "runtime-context")?.data.content[0]?.text ?? "";
    let controller = new AbortController(),
      task = Promise.resolve(),
      runningLoop = null;
    const isToolVisible = (tool, targetRestrictions = restrictions) => targetRestrictions.every(filter => {
      if (Array.isArray(filter.allow) && !filter.allow.includes(tool.name)) { return false; }
      if (Array.isArray(filter.deny) && filter.deny.includes(tool.name)) { return false; }
      return true;
    });
    const emit = (name, data) => listeners.get(name)?.({ agent, ...data });
    const scope = {
      get: (name) =>
        ({
          systemPrompt: {
            section: (s) => {
              sections.push(s);
              return () => sections.splice(sections.indexOf(s), 1);
            },
            context: (entry) => {
              contexts.push(entry);
              return () => contexts.splice(contexts.indexOf(entry), 1);
            },
            variable: (name, fn) => {
              variables.set(name, fn);
              return () => variables.delete(name);
            },
          },
          tools: {
            get: (name, targetAgent) => {
              const found = tools.find(tool => tool.name === name);
              if (!found) { return undefined; }
              if (targetAgent === undefined || targetAgent === agent) {
                return isToolVisible(found) ? found : undefined;
              }
              return found;
            },
            restrict: (filter) => {
              const unknown = [...(filter.allow ?? []), ...(filter.deny ?? [])].filter(
                name => !tools.some(tool => tool.name === name),
              );
              if (unknown.length > 0) {
                throw new Error(`tools.restrict() names unknown global tools ${unknown.map(n => JSON.stringify(n)).join(", ")}`);
              }
              restrictions.push(filter);
              return () => restrictions.splice(restrictions.indexOf(filter), 1);
            },
            guard: (fn) => {
              guards.push(fn);
              return () => guards.splice(guards.indexOf(fn), 1);
            },
            register: (tool) => {
              tools.push(tool);
              return () => tools.splice(tools.indexOf(tool), 1);
            },
          },
        })[name],
      on(name, fn) {
        let set = listenerSets.get(name);
        if (!set) {
          set = new Set();
          listenerSets.set(name, set);
          listeners.set(name, (...args) => {
            let last;
            for (const listener of [...set]) {
              last = listener(...args);
            }
            return last;
          });
        }
        set.add(fn);
        return () => {
          set.delete(fn);
          if (set.size === 0) {
            listenerSets.delete(name);
            listeners.delete(name);
          }
        };
      },
    };
    const drain = () => {
      if (runningLoop) { return runningLoop; }
      runningLoop = (async () => {
        try {
          while (queue.length > 0) {
            const { message, mode } = queue.shift();
            let turn;
            let inStep = false;
            try {
              conversation.push(message);
              const visibleBeforeStep = tools.filter(tool => isToolVisible(tool));
              const admittedTools = new Map(visibleBeforeStep.map(tool => [tool.name, tool]));
              const admission = await listeners.get("agent/pre-step")?.({ agent, messages: [message] }, async () => ({
                kind: archived.has(id) ? "reject" : "enter",
              }));
              if (admission?.kind === "reject") { continue; }
              turn = ++lastTurn;
              agent.session.append("turn/start", { turn });
              agent.session.append("step/start", { turn, step: 1 });
              inStep = true;
              for (const context of injected.slice(committedInjections)) { agent.session.append("user/message", context); }
              committedInjections = injected.length;
              agent.session.append("user/message", message);
              const currentContext = contexts.map(entry => entry.text({ agent })).filter(Boolean).join("\n");
              if (currentContext !== runtimeContext) {
                const context = { role: "user", content: [{ type: "text", text: currentContext }], source: { kind: "runtime-context" } };
                conversation.push(context);
                agent.session.append("user/message", context);
                runtimeContext = currentContext;
              }
              const visibleTools = () => tools.filter(tool => isToolVisible(tool));
              const invokeTool = async (name, args = {}) => {
                const tool = visibleTools().find(item => item.name === name);
                if (admittedTools.has(name) && tool !== admittedTools.get(name)) {
                  throw new Error(`Unknown tool "${name}"`);
                }
                if (!tool) { throw new Error(`工具 ${name} 不可用或已被限制`); }
                for (const fn of guards) {
                  const reason = await fn({ agent, name, arguments: args });
                  if (reason) { throw new Error(reason); }
                }
                const wrappers = [...(listenerSets.get("tools/execute") ?? [])];
                const exec = { name, arguments: args, signal: controller.signal, agent };
                const dispatch = (index) => index >= wrappers.length
                  ? Promise.resolve(tool.execute(args, { signal: exec.signal, agent }))
                  : Promise.resolve(wrappers[index](exec, () => dispatch(index + 1)));
                return await dispatch(0);
              };
              const output = await execute({
                options,
                message,
                mode,
                steered,
                conversation,
                injected,
                selected,
                tools,
                visibleTools,
                invokeTool,
                sections,
                variables,
                restrictions,
                guards,
                agent,
                signal: controller.signal,
                session: agent.session,
                turn,
                emit,
                approve: (req) =>
                  listeners.get("approval/request")?.(
                    { agent, ...req },
                    async () => "unavailable",
                  ),
              });
              emit("agent/assistant-stream", { frame: { type: "start" } });
              emit("agent/assistant-stream", {
                frame: {
                  type: "chunk",
                  chunk: { type: "text-delta", text: output },
                },
              });
              emit("agent/assistant-stream", {
                frame: {
                  type: "end",
                  outcome: { kind: "committed", eventType: "assistant/message" },
                },
              });
              conversation.push({ role: "assistant", content: output });
            } catch (error) {
              failures.set(id, error);
              emit("agent/error", { error });
            } finally {
              if (inStep) { agent.session.append("step/end", { turn, step: 1 }); }
              if (turn !== undefined) { agent.session.append("turn/end", { turn }); }
            }
          }
        } finally {
          runningLoop = null;
        }
      })();
      task = runningLoop;
      return runningLoop;
    };
    const agent = {
      id,
      options: options.agentOptions ?? {},
      get status() { return runningLoop ? "running" : "idle"; },
      get running() { return Boolean(runningLoop); },
      session: {
        id,
        header,
        events,
        snapshotEvents: () => [...events],
        append: (type, data) => {
          const event = { type, data };
          events.push(event);
          listeners.get("session/event")?.(agent.session, event);
        },
      },
      ctx: scope,
      model: {
        select: (s) => selected.push(s),
        current: () => selected.at(-1) ?? (options.agentOptions?.provider && options.agentOptions?.model ? { ...options.agentOptions } : undefined),
      },
      inject: (message) => {
        injected.push(message);
        conversation.push(message);
      },
      cancel: () => controller.abort(),
      followup: (message) => {
        if (!runningLoop && controller.signal.aborted) {
          controller = new AbortController();
        }
        queue.push({ message, mode: "followup" });
        drain();
      },
      steer: (message) => {
        steered.push(message);
        if (!runningLoop && controller.signal.aborted) {
          controller = new AbortController();
        }
        queue.push({ message, mode: "steer" });
        drain();
      },
      whenIdle: () => task,
    };
    await options.setup?.(scope, agent);
    const handle = {
      agent,
      dispose: async () => {
        if (liveAgents.get(id) !== agent) { return; }
        disposed.push(agent.id);
        controller.abort();
        await task;
        liveAgents.delete(id);
        broadcast("agent/disposed", { agent });
      },
    };
    const record = {
      options,
      agent,
      handle,
      tools,
      restrictions,
      guards,
      steered,
      injected,
      conversation,
      selected,
      sections,
      variables,
      listeners,
    };
    records.set(id, record);
    liveAgents.set(id, agent);
    broadcast("agent/created", {
      agent,
      source: options.startSource ?? (options.resumeSessionId ? "resume" : "startup"),
    });
    if (options.resumeSessionId) resumed.push(record);
    else created.push(record);
    return handle;
  }
  const agents = { create, resume: create, get: id => liveAgents.get(id), ctx: globalContext };
  async function spawnChild({ childId, parent, prompt, signal, agentOptions }) {
    signal.throwIfAborted();
    if (!parent?.id) {
      throw new Error("Cannot read properties of undefined (reading 'id')");
    }
    const parentModel = records.get(parent.id)?.selected.at(-1);
    const initialModel = agentOptions?.provider && agentOptions?.model
      ? {
          provider: agentOptions.provider,
          model: agentOptions.model,
          ...(agentOptions.reasoningEffort === undefined ? {} : { reasoningEffort: agentOptions.reasoningEffort }),
        }
      : parentModel;
    const handle = await create({
      sessionId: childId,
      agentOptions: initialModel,
      meta: {
        origin: "subagent",
        parentSession: parent.id,
        delegationDepth: (parent.session?.header?.delegationDepth ?? 0) + 1,
      },
      setup: (_scope, agent) => {
        if (initialModel) { agent.model.select(initialModel); }
      },
    });
    handle.agent.followup({ role: "user", content: prompt });
    const result = handle.agent.whenIdle().then(() => ({
      output: [{ type: "text", text: records.get(childId).conversation.at(-1)?.content ?? "" }],
      stopReason: failures.has(childId) ? "error" : "completed",
    }));
    const activation = { childId, result, dispose: async () => {
      await handle.dispose();
      activeChildren.delete(childId);
    } };
    activeChildren.set(childId, activation);
    return activation;
  }
  async function startActivation(spec) {
    if ("request" in spec && spec.request !== undefined) {
      throw new Error("startActivation 仅接受扁平 SubagentActivationSpec，不应嵌套 request");
    }
    return await spawnChild({
      childId: spec.childId,
      parent: spec.parent,
      prompt: spec.prompt,
      signal: spec.signal,
      agentOptions: spec.agentOptions,
    });
  }
  const subagents = {
    ctx: globalContext,
    getProvider: () => ({
      continuable: !legacySubagents,
      capabilities: { agentOptions: true },
      prepareContinuable: async () => ({}),
    }),
    ...(legacySubagents ? {
      async startContinuable(spec) {
        const activation = await spawnChild({
          childId: spec.childId,
          parent: spec.request.parent,
          prompt: spec.request.prompt,
          signal: spec.signal,
        });
        void activation.result.then((result) => broadcast("subagent/end", { id: spec.childId, stopReason: result.stopReason, lastAssistantMessage: result.output }));
        return { childId: spec.childId };
      },
      async drainContinuableChildren(_parent, ids) {
        for (const id of ids) {
          await activeChildren.get(id)?.dispose();
        }
      },
    } : { startActivation }),
  };
  const loader = {
    patch: createPatchAPI(),
    dsh: { agentInstructions: { renderAgentInstructions: files => ({ text: files.map(file => `${file.displayPath}\n${file.content}`).join("\n") }) } },
    llm: {
      createUserMessage: (input) => ({
        id: randomUUID(),
        role: "user",
        ...input,
      }),
    },
    services: {
      get: (name) =>
        ({
          agents,
          sessions: { flush: async () => true },
          subagents,
          workspaceRegistry,
          subagentModelSelection: {
            defaultRoute: () => (globalSubagentDefault ? { ...globalSubagentDefault } : undefined),
          },
          agentPresets: {
            async mount(scope, id) {
              if (id !== "standard") { throw new Error("预设不存在"); }
              scope.get("systemPrompt").section({ name: "deployment:persona-prefix", text: "宿主标准系统提示词" });
              scope.get("tools").register({ name: "standard_read", execute: async () => ({ content: "宿主标准工具结果" }) });
              for (const toolName of ["read", "write", "edit", "glob", "grep", "bash"]) {
                scope.get("tools").register({ name: toolName, execute: async (args) => ({ tool: toolName, args, ok: true }) });
              }
              scope.get("tools").register({
                name: "subagent",
                execute: async (args, exec) => {
                  const parentAgent = exec?.agent;
                  const parentPreset = parentAgent?.session?.events.filter(e => e.type === "permission/preset").at(-1)?.data?.preset ?? "auto";
                  const parentModel = parentAgent ? records.get(parentAgent.id)?.selected?.at(-1) : undefined;
                  const initialModel = args?.savedModel
                    ? { ...args.savedModel }
                    : args?.provider && args?.model
                      ? {
                          provider: args.provider,
                          model: args.model,
                          ...(args.reasoning_effort ? { reasoningEffort: args.reasoning_effort } : {}),
                        }
                      : globalSubagentDefault
                        ? { ...globalSubagentDefault }
                        : parentModel;
                  const childId = `subagent-${randomUUID()}`;
                  const childHandle = await create({
                    sessionId: childId,
                    startSource: args?.source,
                    agentOptions: initialModel,
                    meta: {
                      origin: "subagent",
                      parentSession: parentAgent?.id,
                      delegationDepth: (parentAgent?.session?.header?.delegationDepth ?? 0) + 1,
                    },
                    setup: async (childScope, childAgent) => {
                      await loader.services.get("agentPresets").mount(childScope, "standard");
                      permissions.set(childAgent.session, parentPreset);
                      if (initialModel) { childAgent.model.select(initialModel); }
                    },
                  });
                  childHandle.agent.followup({ role: "user", content: args?.prompt ?? "子代理任务", source: { kind: "subagent-task" } });
                  await childHandle.agent.whenIdle();
                  const childModel = records.get(childId).selected.at(-1);
                  const childResult = records.get(childId).conversation.at(-1)?.content ?? "";
                  await childHandle.dispose();
                  if (parentAgent && args?.settle !== false) {
                    const wakeup = loader.llm.createUserMessage({
                      content: [{ type: "text", text: `子代理已完成：${childResult}` }],
                      source: { kind: "subagent-settled", childId },
                    });
                    if (parentAgent.running) { parentAgent.steer(wakeup); }
                    else { parentAgent.followup(wakeup); }
                  }
                  return { childId, output: childResult, model: childModel };
                },
              });
              return { id };
            },
            presetForSession: session => session.events.filter(event => event.type === "agent-preset/selected").at(-1)?.data.agentPreset ?? session.header.agentPreset ?? null,
          },
          workingDirectory: {
            get: (session) => session.events.filter(event => event.type === "working-directory/change").at(-1)?.data.cwd ?? session.header.cwd,
            set: async (agent, cwd, signal) => {
              signal?.throwIfAborted();
              agent.session.append("working-directory/change", { cwd });
              return cwd;
            },
          },
          permissionPresets: permissions,
          sessionTitle: {
            get: (session) => session.events.filter((e) => e.type === "session/title").at(-1)?.data,
            rename: (session, title) => session.append("session/title", { title }),
          },
          sessionPersistence: {
            stat: async (id) =>
              stored.has(id) ? { header: headers.get(id) } : undefined,
            flush: async () => {},
            open: async (id, access) => {
              if (access !== "read") { throw new Error("测试只读句柄不接受写入"); }
              if (!logs.has(id)) { throw Object.assign(new Error("会话不存在"), { name: "SessionPersistenceNotFoundError" }); }
              return { read: async (offset = 0, length = Infinity) => ({ events: logs.get(id).slice(offset, offset + length) }), close: async () => {} };
            },
          },
          agentDefaultModel: { currentSelection: () => ({ ...selection }) },
          attachments: {
            saveImage: async (image) => {
              attachments.push(image);
              return { attachmentId: "image-1" };
            },
          },
        })[name],
    },
  };
  return {
    loader,
    workspaceRegistry,
    created,
    resumed,
    disposed,
    records,
    attachments,
    stored,
    permissions,
    permissionWrites,
    listenerCount: (name) => globalListeners.get(name)?.size ?? 0,
    select: (value) => {
      selection = value;
    },
    selectSubagentDefault: (value) => {
      globalSubagentDefault = value;
    },
  };
}
