import type { ChatRoute, MessageReceipt, MessageSendRequest, MessageSender } from "./types.js";
import { Routes, type Client } from "discord.js";

/** 复用 Discord 已登录的 REST 连接，仅向已配置且有效的桥接频道发送消息。 */
export async function sendDiscordMessage(
  client: Client | undefined,
  request: MessageSendRequest,
  signal: AbortSignal,
  canSendChannel: (guildId: string, name: string, channelId: string) => boolean,
): Promise<MessageReceipt> {
  signal.throwIfAborted();
  if (!client?.isReady()) { throw new Error("Discord 客户端尚未就绪"); }
  if (!/^\d+$/.test(request.targetId)) { throw new Error("Discord 目标频道 ID 无效"); }
  const channel = client.channels.cache.get(request.targetId);
  if (!channel || !("guildId" in channel) || !("name" in channel) || typeof (channel as any).isTextBased !== "function" || !(channel as any).isTextBased()) {
    throw new Error("Discord 频道不可用或不是文本频道");
  }
  if (!canSendChannel(String(channel.guildId), String(channel.name), request.targetId)) {
    throw new Error("Discord 频道未绑定到启用的群桥接");
  }
  const atUsers = request.atUsers ?? [];
  const hasAll = atUsers.includes("all");
  const mentionUsers = atUsers.filter(item => item !== "all");
  const prefix = atUsers.map(item => (item === "all" ? "@everyone" : `<@${item}>`)).join(" ");
  const content = prefix ? `${prefix} ${request.text}` : request.text;
  if (Array.from(content).length > 2000) {
    throw new Error("Discord 发送内容（含 @ 提及）超过 2000 字符上限");
  }
  const body: Record<string, unknown> = {
    content,
    allowed_mentions: {
      parse: hasAll ? ["everyone"] : [],
      ...(mentionUsers.length ? { users: mentionUsers } : {}),
    },
    ...(request.replyMessageId ? { message_reference: { message_id: request.replyMessageId, fail_if_not_exists: false } } : {}),
  };
  const message = await client.rest.post(Routes.channelMessages(request.targetId), { body, signal }) as { id?: string };
  if (!message?.id) { throw new Error("Discord 未返回消息 ID"); }
  return { platform: "discord", targetType: "discord", targetId: request.targetId, messageId: message.id };
}

function isSafePositiveId(value: unknown): value is string {
  if (typeof value !== "string" || !/^[1-9]\d*$/.test(value)) { return false; }
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) && parsed > 0;
}

/** 子进程通过 QQBot 或 DiscordBridge 投递 send_msg 请求，确保禁言检查和顺序队列一致。 */
export async function deliverMessage(
  bot: any,
  request: MessageSendRequest,
  route: ChatRoute,
  signal: AbortSignal,
  discord?: (request: MessageSendRequest, route: ChatRoute, signal: AbortSignal) => Promise<MessageReceipt>,
): Promise<MessageReceipt> {
  signal.throwIfAborted();
  if (!request || typeof request.text !== "string" || !request.text.trim()) {
    throw new Error("发送文本不能为空");
  }
  if (request.targetType === "discord") {
    if (!discord) { throw new Error("Discord 发送通道不可用"); }
    return await discord(request, route, signal);
  }
  if (request.targetType !== "group" && request.targetType !== "user") {
    throw new Error("未知的消息发送目标类型");
  }
  if (!isSafePositiveId(request.targetId)) {
    throw new Error("QQ 发送目标 ID 无效");
  }

  if (request.targetType === "group") {
    if (bot.synapseMute && !await bot.synapseMute.canSend(request.targetId)) {
      throw new Error(`QQ 群 ${request.targetId} 中 Bot 已被禁言，本次消息未发送`);
    }
    signal.throwIfAborted();
    if (request.asForward) {
      const login = await bot.getLoginInfo();
      signal.throwIfAborted();
      const atPrefix = (request.atUsers ?? [])
        .map(item => (item === "all" ? "@全体成员" : `@${item}`))
        .join(" ");
      const text = atPrefix ? `${atPrefix} ${request.text}` : request.text;
      const messageId = await bot.sendGroupForwardMsg(
        Number(request.targetId),
        [{ name: String(login?.nickname || "Bot"), uin: String(login?.user_id || ""), content: text }],
        { merge: false, signal },
      );
      signal.throwIfAborted();
      if (!Number.isSafeInteger(messageId)) {
        throw new Error("OneBot 未确认合并转发消息发送，请检查 Bot 日志；请求可能已送达，勿直接重试");
      }
      return { platform: "qq", targetType: "group", targetId: request.targetId, messageId };
    }
    const segments: Record<string, unknown>[] = [];
    if (request.replyMessageId) {
      segments.push({ type: "reply", data: { id: request.replyMessageId } });
    }
    for (const user of request.atUsers ?? []) {
      segments.push({ type: "at", data: { qq: user } });
    }
    segments.push({
      type: "text",
      data: { text: `${request.atUsers?.length ? " " : ""}${request.text}` },
    });
    const messageId = await bot.sendGroupMsg(Number(request.targetId), segments, { merge: false, signal });
    signal.throwIfAborted();
    if (!Number.isSafeInteger(messageId)) {
      throw new Error("OneBot 未确认群消息发送，请检查 Bot 日志；请求可能已送达，勿直接重试");
    }
    return { platform: "qq", targetType: "group", targetId: request.targetId, messageId };
  }

  const segments: Record<string, unknown>[] = [];
  if (request.replyMessageId) {
    segments.push({ type: "reply", data: { id: request.replyMessageId } });
  }
  segments.push({ type: "text", data: { text: request.text } });
  const messageId = await bot.sendPrivateMsg(Number(request.targetId), segments, { merge: false, signal });
  signal.throwIfAborted();
  if (!Number.isSafeInteger(messageId)) {
    throw new Error("OneBot 未确认私聊消息发送，请检查 Bot 日志；请求可能已送达，勿直接重试");
  }
  return { platform: "qq", targetType: "user", targetId: request.targetId, messageId };
}

/** Bot 子进程 IPC 接收 send_msg 请求与取消信号，返回平台消息回执。 */
export function attachMessaging(bot: any, discord: MessageSender): void {
  const tasks = new Map<string, AbortController>();
  const reply = (payload: object) => {
    if (process.connected) {
      process.send?.(payload, error => {
        if (error) { bot.logger?.warn("[Synapse] 消息发送回执的 IPC 通知失败"); }
      });
    }
  };
  process.on("message", (message: any) => {
    if (message?.type === "message-cancel") {
      tasks.get(message.id)?.abort(new Error("消息发送已取消"));
      return;
    }
    if (message?.type !== "message-send" || typeof message.id !== "string" || tasks.has(message.id)) { return; }
    const controller = new AbortController();
    tasks.set(message.id, controller);
    void deliverMessage(bot, message.request, message.route, controller.signal, discord).then(
      receipt => reply({ type: "message-result", id: message.id, receipt }),
      error => {
        const text = error instanceof Error ? error.message : "未知错误";
        bot.logger?.warn(`[Synapse] 主动消息发送失败：${text}`);
        reply({ type: "message-result", id: message.id, error: text });
      },
    ).finally(() => tasks.delete(message.id));
  });
}
