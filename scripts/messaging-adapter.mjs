import path from "node:path";

/** 禁用宿主默认文本流式/收尾直发，接入 send_msg 主动发送通道，并将停止命令扩展到所有并发活跃运行。 */
export function messagingAdapter(contents, file, vendor) {
  const replace = (from, to) => {
    if (!contents.includes(from)) { throw new Error(`主动消息适配锚点缺失：${from}`); }
    contents = contents.replaceAll(from, to);
  };
  const replaceSection = (from, until, replacement) => {
    const start = contents.indexOf(from);
    const end = contents.indexOf(until, start + from.length);
    if (start < 0 || end < 0) {
      throw new Error(`主动消息区间适配锚点缺失：${from} .. ${until}`);
    }
    contents = contents.slice(0, start) + replacement + contents.slice(end);
  };

  if (file === path.join(vendor, "src", "index.ts")) {
    contents = `import { attachMessaging } from ${JSON.stringify(path.resolve("src/bot-messaging.ts"))};\n${contents}`;
    replace(
      "attachSpeech(bot, (route, audio, signal) => SynapseDiscordBridge.getInstance().synapseVoice(route, audio, signal));",
      "attachSpeech(bot, (route, audio, signal) => SynapseDiscordBridge.getInstance().synapseVoice(route, audio, signal));\n        attachMessaging(bot, (request, _route, signal) => SynapseDiscordBridge.getInstance().synapseMessage(request, signal));",
    );
  }

  if (file.endsWith(path.join("discord-bridge", "index.ts"))) {
    contents = `import { sendDiscordMessage } from ${JSON.stringify(path.resolve("src/bot-messaging.ts"))};\nimport type { MessageSendRequest } from ${JSON.stringify(path.resolve("src/types.ts"))};\n${contents}`;
    replace(
      "  public async synapseVoice(route: ChatRoute, audio: Buffer, signal: AbortSignal) {",
      `  /** 向已启用的 Discord 桥接频道发送主动文本消息。 */
  public async synapseMessage(request: MessageSendRequest, signal: AbortSignal) {
    return sendDiscordMessage(this.client, request, signal, (guildId, name) => Boolean(this.resolveByChannel(guildId, name)?.entry.group));
  }

  public async synapseVoice(route: ChatRoute, audio: Buffer, signal: AbortSignal) {`,
    );
  }

  if (file.endsWith(path.join("hermes", "types.ts"))) {
    replace("export interface RouteInfo {", "export interface RouteInfo {\n  synapseMessageId?: string;");
    replace("  synapseVoiceSent?: boolean;", "  synapseVoiceSent?: boolean;\n  synapseMessageSent?: boolean;\n  synapseStopped?: boolean;");
    replace("  'voice.sent'?: (event: Record<string, unknown>) => void;", "  'voice.sent'?: (event: Record<string, unknown>) => void;\n  'message.sent'?: (event: Record<string, unknown>) => void;");
  }

  if (file.endsWith(path.join("hermes", "index.ts"))) {
    replace(
      "const rawText = this.extractText(msg.message);\n    if (!synapseQueued",
      "const rawText = this.extractText(msg.message);\n    if (!route.synapseMessageId && msg.message_id !== undefined) { route.synapseMessageId = String(msg.message_id); }\n    if (!synapseQueued",
    );
    replace(
      "const rawText = this.plainDiscordText(message, params.botUserId);\n    if (!synapseQueued",
      "const rawText = this.plainDiscordText(message, params.botUserId);\n    if (!route.synapseMessageId) { route.synapseMessageId = message.id; }\n    if (!synapseQueued",
    );
    replace(
      "groupId: route.groupId, channelId: route.channelId, name, admin:",
      "groupId: route.groupId, channelId: route.channelId, ...(route.synapseMessageId ? { messageId: route.synapseMessageId } : {}), name, admin:",
    );
    replace(
      "const userPrompt = route.type === 'user' ? text : `${senderLabel}: ${text}`;",
      "const bodyWithId = route.type !== 'group' && route.synapseMessageId ? `[消息ID:${route.synapseMessageId}] ${text}` : text;\n    const userPrompt = route.type === 'user' ? bodyWithId : `${senderLabel}: ${bodyWithId}`;",
    );
    replace(
      "        'voice.sent': () => { runState.synapseVoiceSent = true; },\n        'run.completed': ev => {",
      "        'voice.sent': () => { runState.synapseVoiceSent = true; },\n        'message.sent': () => { runState.synapseMessageSent = true; void this.recallReceiptOnce(runState); },\n        'run.completed': ev => {",
    );
    replace(
      "(!run.finalOutput && !run.messageDelta && !run.synapseVoiceSent && !run.synapsePresented?.length)",
      "(!run.finalOutput && !run.messageDelta && !run.synapseVoiceSent && !run.synapseMessageSent && !run.synapsePresented?.length)",
    );

    // 禁用普通流式文本下发与进度卡片推送：改由 Agent 在关键节点主动调用 send_msg。
    replaceSection(
      "      // 流式输出：工具调用前后强制下发中间文本；群聊另有逐句即时下发（见 message.delta）\n      const flushPendingText = async () => {",
      "      const stream = this.hermes.streamEvents(runId, {",
      "",
    );
    replace("        'tool.started': ev => {\n          void flushPendingText();", "        'tool.started': ev => {");
    replace("          runState.currentTool = null;\n          void flushPendingText();\n        },", "          runState.currentTool = null;\n        },");
    replaceSection(
      "        'message.delta': ev => {",
      "        'approval.request': ev => {",
      `        'message.delta': ev => {
          if (route.synapseSignal?.aborted) { return; }
          runState.messageDelta += ev.delta || '';
          runState.pendingText += ev.delta || '';
        },

`,
    );

    // 运行正常完成时不再自动直发文本或提取 MEDIA:，仅由 send_msg 投递，并在未捕获失败时发出错误提示。
    replaceSection(
      "  private async finishRunBody(run: RunState): Promise<void> {",
      "  // ===================================================================\n  //  停止命令",
      `  private async finishRunBody(run: RunState): Promise<void> {
    if (run.route.synapseSignal?.aborted) { run.synapseSendFailed = true; await this.drainSends(run); return; }
    if (run.synapseAutomatic && run.failed) { await this.drainSends(run); return; }
    await this.drainSends(run);
    if (run.failed && !run.synapseStopped && !run.synapseAutomatic) {
      const errorMsg = run.finalOutput?.trim() || '❌ 执行失败：未收到 DSH 响应，请稍后重试';
      this.appendHistory(this.getSessionKey(run.route), 'assistant', errorMsg, run.route.userId, run.senderLabel);
      await this.sendReplyWithMention(run.route, errorMsg, run.userMsgId).catch(error => {
        run.synapseSendFailed = true;
        this.bot?.logger?.warn('[Synapse] 错误提示发送失败: ' + (error instanceof Error ? error.message : String(error)));
      });
    }
  }

`,
    );

    // 群内存在并发插话运行时，停止命令需一并中止所有匹配会话。
    replaceSection(
      "  private async handleStopCommand(route: RouteInfo): Promise<void> {",
      "  // ===================================================================\n  //  审批处理",
      `  private async handleStopCommand(route: RouteInfo): Promise<void> {
    let stopped = 0;
    for (const [runId, run] of [...this.activeRuns]) {
      if (!this.routeMatches(route, run.route)) { continue; }
      stopped++;
      run.synapseStopped = true;
      try {
        if (run.synapseDelivery) { run.synapseDelivery.abort(); }
        else { await this.hermes.stopRun(runId); }
      } catch (error) {
        this.bot?.logger?.warn('[Synapse] 停止任务失败 (' + runId + '): ' + (error instanceof Error ? error.message : String(error)));
      }
    }
    await this.sendReply(route, stopped > 0 ? '已停止当前任务 ✋' : '当前没有正在运行的任务');
  }

`,
    );
  }

  return contents;
}
