import { timingSafeEqual } from "node:crypto";
export function equalSecret(a, b) {
  if (typeof a !== "string" || typeof b !== "string" || !a || !b) return false;
  const aa = Buffer.from(a),
    bb = Buffer.from(b);
  return aa.length === bb.length && timingSafeEqual(aa, bb);
}
export function json(res, value, status = 200) {
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
  });
  res.end(JSON.stringify(value));
}
export async function body(req, max = 2 * 1024 * 1024) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > max) throw Object.assign(new Error("请求过大"), { status: 413 });
    chunks.push(Buffer.from(chunk));
  }
  return Buffer.concat(chunks);
}
export function browserAuthorized(ctx, req, res, peer?) {
  const site = req.headers["sec-fetch-site"];
  const origin = req.headers.origin;
  if (
    (site && !["same-origin", "none"].includes(site)) ||
    (origin && new URL(origin).host !== req.headers.host)
  ) {
    json(res, { error: "拒绝跨站请求" }, 403);
    return false;
  }
  let resolvedPeer = peer;
  if (!resolvedPeer) {
    const connection = ctx?.get?.("connection");
    if (typeof connection?.admit === "function") {
      const admission = connection.admit(req);
      if (admission && "rejection" in admission) {
        json(res, { error: "宿主浏览器认证被拒绝" }, admission.rejection);
        return false;
      }
      resolvedPeer = admission?.peer;
    } else if (typeof connection?.authorizeIndex === "function") {
      return connection.authorizeIndex(req, res);
    } else {
      json(res, { error: "DSH 浏览器认证不可用" }, 503);
      return false;
    }
  }
  if (!resolvedPeer) {
    json(res, { error: "DSH 浏览器认证不可用" }, 503);
    return false;
  }
  if (resolvedPeer.signal?.aborted) {
    json(res, { error: "浏览器会话已过期" }, 401);
    return false;
  }
  if (resolvedPeer.principal?.kind && resolvedPeer.principal.kind !== "owner") {
    json(res, { error: "需要所有者权限" }, 403);
    return false;
  }
  return true;
}
