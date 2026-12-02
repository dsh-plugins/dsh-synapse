import type { AvailableTool, ChatRoute, MessageReceipt, MessageSendRequest, MessageSender } from "./types.js";
import { nativeTool, textArgument } from "./native-tools.js";

const MESSAGE_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
const POSITIVE_ID_RE = /^[1-9]\d*$/;
const SNOWFLAKE_RE = /^\d+$/;
const DISCORD_USER_RE = /^(?:dc:)?(\d+)$/;

function isSafePositiveId(value: string): boolean {
  if (!POSITIVE_ID_RE.test(value)) { return false; }
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) && parsed > 0;
}

function defaultTargetId(route: ChatRoute): string | undefined {
  if (route.type === "group") { return route.groupId; }
  if (route.type === "user") { return route.userId; }
  return route.channelId;
}

function resolveTarget(args: Record<string, unknown>, route: ChatRoute): { targetType: "group" | "user" | "discord"; targetId: string; isCurrent: boolean } {
  const rawType = args.target_type ?? "current";
  if (typeof rawType !== "string" || !["current", "group", "user", "discord"].includes(rawType)) {
    throw new Error("target_type 仅支持 current、group、user 或 discord");
  }
  const rawId = args.target_id;
  if (rawId !== undefined && typeof rawId !== "string") {
    throw new Error("target_id 必须是字符串");
  }
  const explicitId = typeof rawId === "string" ? rawId.trim() : undefined;
  const currentId = defaultTargetId(route);

  if (rawType === "current") {
    if (!currentId) { throw new Error("当前聊天路由缺少默认发送目标"); }
    if (explicitId !== undefined && explicitId !== currentId) {
      throw new Error("指定了不同的 target_id，请同时显式指定 target_type");
    }
    return { targetType: route.type, targetId: currentId, isCurrent: true };
  }

  if (rawType === "group") {
    const targetId = explicitId ?? (route.type === "group" || route.type === "discord" ? route.groupId : undefined);
    if (!targetId || !isSafePositiveId(targetId)) {
      throw new Error("发送到 QQ 群聊需要有效的正整数 target_id");
    }
    return { targetType: "group", targetId, isCurrent: route.type === "group" && targetId === route.groupId };
  }

  if (rawType === "user") {
    const resolvedExplicit = explicitId === "sender" ? route.userId : explicitId;
    const targetId = resolvedExplicit ?? (route.type === "user" || (route.type === "group" && isSafePositiveId(route.userId)) ? route.userId : undefined);
    if (!targetId || !isSafePositiveId(targetId)) {
      throw new Error("发送到 QQ 私聊需要有效的正整数 QQ 号 target_id");
    }
    return { targetType: "user", targetId, isCurrent: route.type === "user" && targetId === route.userId };
  }

  const targetId = explicitId ?? (route.type === "discord" ? route.channelId : undefined);
  if (!targetId || !SNOWFLAKE_RE.test(targetId)) {
    throw new Error("发送到 Discord 需要有效的数字频道 target_id");
  }
  return { targetType: "discord", targetId, isCurrent: route.type === "discord" && targetId === route.channelId };
}

function resolveReplyMessageId(raw: unknown, targetType: "group" | "user" | "discord", isCurrent: boolean, route: ChatRoute): string | undefined {
  if (raw === undefined) { return undefined; }
  if (typeof raw !== "string" || !raw.trim()) {
    throw new Error("reply_message_id 必须是非空字符串");
  }
  const value = raw.trim();
  if (value === "current") {
    if (!isCurrent) { throw new Error("仅可在当前会话目标内使用 reply_message_id=\"current\""); }
    if (!route.messageId) { throw new Error("当前消息没有可引用的消息 ID"); }
    return route.messageId;
  }
  if (targetType === "discord" ? !SNOWFLAKE_RE.test(value) : !MESSAGE_ID_RE.test(value)) {
    throw new Error("reply_message_id 格式无效");
  }
  return value;
}

function resolveAtUsers(raw: unknown, targetType: "group" | "user" | "discord", route: ChatRoute): string[] | undefined {
  if (raw === undefined) { return undefined; }
  if (!Array.isArray(raw)) { throw new Error("at_users 必须是字符串数组"); }
  if (raw.length === 0) { return undefined; }
  if (raw.length > 20) { throw new Error("单次最多 @ 20 个成员"); }
  if (targetType === "user") { throw new Error("私聊消息不支持 @ 成员"); }

  const resolved: string[] = [];
  const seen = new Set<string>();
  const add = (value: string) => {
    if (!seen.has(value)) {
      seen.add(value);
      resolved.push(value);
    }
  };

  for (const item of raw) {
    if (typeof item !== "string" || !item.trim()) {
      throw new Error("at_users 中的每一项都必须是非空字符串");
    }
    const token = item.trim();
    if (token === "all") {
      if (!route.admin) { throw new Error("仅管理员可使用 @全体成员（all）"); }
      add("all");
      continue;
    }
    if (token === "sender") {
      if (targetType === "discord") {
        const match = DISCORD_USER_RE.exec(route.userId);
        if (!match || !route.userId.startsWith("dc:")) {
          throw new Error("当前发送者不是 Discord 用户，无法在 Discord 中 @sender");
        }
        add(match[1]);
      } else {
        if (!isSafePositiveId(route.userId)) {
          throw new Error("当前发送者不是有效的 QQ 用户，无法 @sender");
        }
        add(route.userId);
      }
      continue;
    }
    if (targetType === "discord") {
      const match = DISCORD_USER_RE.exec(token);
      if (!match) { throw new Error(`Discord @ 目标无效：${token}`); }
      add(match[1]);
      continue;
    }
    if (!isSafePositiveId(token)) {
      throw new Error(`QQ @ 目标必须是有效 QQ 号、sender 或 all：${token}`);
    }
    add(token);
  }
  return resolved.length ? resolved : undefined;
}

/** 校验并归一化 send_msg 工具参数，确保目标、权限与消息引用均处于受控范围内。 */
export function resolveMessageRequest(args: Record<string, unknown>, route: ChatRoute): MessageSendRequest {
  const text = textArgument(args, "text", 8000);
  const { targetType, targetId, isCurrent } = resolveTarget(args, route);
  const asForward = args.as_forward;
  if (asForward !== undefined && typeof asForward !== "boolean") {
    throw new Error("as_forward 必须是布尔值");
  }
  if (asForward && targetType !== "group") {
    throw new Error("仅 QQ 群聊支持合并转发消息");
  }
  const replyMessageId = resolveReplyMessageId(args.reply_message_id, targetType, isCurrent, route);
  if (asForward && replyMessageId) {
    throw new Error("合并转发消息不能同时指定 reply_message_id");
  }
  const atUsers = resolveAtUsers(args.at_users, targetType, route);
  if (targetType === "discord" && Array.from(text).length > 2000) {
    throw new Error("Discord 单条消息正文最多 2000 字符");
  }
  return {
    text,
    targetType,
    targetId,
    ...(replyMessageId ? { replyMessageId } : {}),
    ...(atUsers ? { atUsers } : {}),
    ...(asForward ? { asForward: true } : {}),
  };
}

/** 将群聊/私聊发送能力暴露为原生工具，由模型在关键节点主动向聊天端回复消息。 */
export function messagingTools(
  getRoute: () => ChatRoute | undefined,
  send?: MessageSender,
  onSent?: (receipt: MessageReceipt) => void,
): AvailableTool[] {
  if (!send || !getRoute()) { return []; }
  return [nativeTool(
    "send_msg",
    "主动向 QQ 群、QQ 私聊或已桥接的 Discord 频道发送文本消息。注意：你的普通文字输出不会再自动发到聊天窗口，必须通过本工具发送消息。"
    + "应在收到复杂/耗时任务、派发子代理开始执行、关键阶段进展，以及任务完成得出结论时主动调用本工具向用户同步。"
    + "target_type 默认为 \"current\"（当前会话）；可设为 \"group\"/\"user\"/\"discord\" 并配合 target_id 跨目标发送。"
    + "reply_message_id 可传 \"current\" 引用当前触发消息，或传入精确消息 ID 引用历史消息。"
    + "at_users 可传 QQ 号/Discord 用户 ID、\"sender\"（当前触发者）或 \"all\"（仅管理员可用）。"
    + "as_forward 仅 QQ 群聊可用，较长内容或需整理展示时可设为 true 发送单条合并转发消息。",
    {
      text: { type: "string", description: "要发送的文本内容，非空且最多 8000 字符。" },
      target_type: { type: "string", enum: ["current", "group", "user", "discord"], description: "发送目标类型，默认 current（当前会话）。" },
      target_id: { type: "string", description: "目标 ID（群号、QQ 号或 Discord 频道 ID）；target_type 为 current 时可省略。" },
      reply_message_id: { type: "string", description: "引用回复的消息 ID；可传 \"current\" 引用当前触发消息。" },
      at_users: { type: "array", items: { type: "string" }, description: "要 @ 的用户列表：支持 QQ 号/Discord ID、\"sender\"，管理员可用 \"all\"。" },
      as_forward: { type: "boolean", description: "是否以 QQ 合并转发消息发送（仅群聊可用，默认 false）。" },
    },
    ["text"],
    async (args, signal) => {
      const route = getRoute();
      if (!route) { throw new Error("当前会话缺少可用聊天路由，无法发送消息"); }
      const request = resolveMessageRequest(args, route);
      const receipt = await send(request, route, signal);
      onSent?.(receipt);
      return {
        sent: true,
        ...receipt,
        replied: Boolean(request.replyMessageId),
        ...(request.atUsers ? { atUsers: request.atUsers } : {}),
        ...(request.asForward ? { asForward: true } : {}),
      };
    },
  )];
}
