/**
 * TikTok 余额监控 — 托管 OAuth 收口 Worker（加密存储版）
 *
 * 安全模型：仓库保持 Public，写入 data/tiktok_token.json 的内容是 AES-GCM 密文。
 * 密钥由 Cloudflare Worker 环境变量 WORKER_KEY（+ TT_APP_SECRET）派生，
 * 不在仓库里、不出现在任何日志或响应里。
 * 即使有人公开读取该文件，没有 WORKER_KEY 也无法还原 access_token。
 *
 * 端点：
 *   GET /callback?auth_code=xxx   TikTok 授权回调，换 token 并加密存入仓库
 *   GET /token?key=WORKER_KEY     解密后返回 { "token": "..." } 供 GitHub Actions 拉取
 *   GET /                         健康检查（不回显任何密钥/token）
 *
 * 需要的 Worker 环境变量（与旧版完全相同，零新增配置）：
 *   TT_APP_ID, TT_APP_SECRET, WORKER_KEY   （已配置）
 *   GH_PAT   —— GitHub Fine-grained PAT（Contents: Read and write）
 *
 * 与旧版差异：仅 /callback 写入前加密、/token 读取后解密；
 * REPO / TOKEN_PATH / ghPut / ghGet 全部不变，PAT 范围与 workflow 无需改动。
 */
const TT_API = "https://business-api.tiktok.com/open_api/v1.3";
const GH_API = "https://api.github.com";
const REPO = "bellafi-creator/tiktok-script-extractor";
const TOKEN_PATH = "data/tiktok_token.json";
const ENC_VERSION = 1;

function html(body, status = 200) {
  return new Response(
    `<!doctype html><html lang="zh"><head><meta charset="utf-8"><title>token capture</title>
     <style>body{font-family:-apple-system,system-ui,sans-serif;padding:48px;color:#1a1a1a}
     .ok{color:#0a8f3c}</style></head>
     <body><h2>${body}</h2>
     <p style="color:#888;font-size:13px">TikTok 余额监控 · 托管 OAuth 收口（加密存储）</p></body></html>`,
    { status, headers: { "Content-Type": "text/html; charset=utf-8" } }
  );
}
function json(obj, status = 200) {
  return new Response(JSON.stringify(obj), {
    status,
    headers: { "Content-Type": "application/json; charset=utf-8" },
  });
}
function b64e(s) { return btoa(unescape(encodeURIComponent(s))); }
function b64d(s) { return decodeURIComponent(escape(atob(s))); }

/* ---------- AES-GCM 加解密（WebCrypto，Cloudflare Workers 原生支持，无需外部库） ---------- */
function b64ToBytes(s) {
  const bin = atob(s);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}
function bytesToB64(buf) {
  let bin = "";
  const b = new Uint8Array(buf);
  for (let i = 0; i < b.length; i++) bin += String.fromCharCode(b[i]);
  return btoa(bin);
}
async function encKey(env) {
  if (!env.WORKER_KEY) throw new Error("WORKER_KEY not configured");
  // 混合两个已配置的变量做密钥材料；任一都不存在于公开仓库中
  const material = `${env.WORKER_KEY}|${env.TT_APP_SECRET || ""}|tiktok-token-v1`;
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(material));
  return crypto.subtle.importKey("raw", digest, { name: "AES-GCM" }, false, ["encrypt", "decrypt"]);
}
async function encryptPayload(plain, env) {
  const key = await encKey(env);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = await crypto.subtle.encrypt(
    { name: "AES-GCM", iv }, key, new TextEncoder().encode(plain)
  );
  return JSON.stringify({ v: ENC_VERSION, iv: bytesToB64(iv), data: bytesToB64(ct) });
}
async function decryptPayload(stored, env) {
  const obj = JSON.parse(stored);
  if (obj.v !== ENC_VERSION || !obj.iv || !obj.data) {
    throw new Error("unsupported token format (plaintext rejected)");
  }
  const key = await encKey(env);
  const pt = await crypto.subtle.decrypt(
    { name: "AES-GCM", iv: b64ToBytes(obj.iv) }, key, b64ToBytes(obj.data)
  );
  return new TextDecoder().decode(pt);
}

/* ---------- GitHub 仓库文件读写（保持不变） ---------- */
async function ghGet(path, pat) {
  const r = await fetch(`${GH_API}/repos/${REPO}/contents/${path}`, {
    headers: { Authorization: `Bearer ${pat}`, Accept: "application/vnd.github+json" },
  });
  if (r.status === 404) throw new Error("not found");
  if (!r.ok) throw new Error("gh get " + r.status);
  const j = await r.json();
  return b64d(j.content);
}
async function ghPut(path, b64, pat) {
  let sha = null;
  const head = await fetch(`${GH_API}/repos/${REPO}/contents/${path}`, {
    headers: { Authorization: `Bearer ${pat}`, Accept: "application/vnd.github+json" },
  });
  if (head.status === 200) { const hj = await head.json(); sha = hj.sha; }
  const body = { message: "chore: update tiktok token", content: b64, branch: "main" };
  if (sha) body.sha = sha;
  const r = await fetch(`${GH_API}/repos/${REPO}/contents/${path}`, {
    method: "PUT",
    headers: { Authorization: `Bearer ${pat}`, "Content-Type": "application/json", Accept: "application/vnd.github+json" },
    body: JSON.stringify(body),
  });
  if (!r.ok) throw new Error("gh put " + r.status);
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    if (url.pathname === "/") {
      return json({ ok: true, service: "tiktok-token-worker", storage: "encrypted", version: ENC_VERSION });
    }

    if (url.pathname === "/callback") {
      const code = url.searchParams.get("auth_code");
      if (!code) return html("❌ 缺少 auth_code 参数", 400);
      if (!env.GH_PAT) return html("❌ Worker 未配置 GH_PAT 环境变量（请在 Cloudflare 设置里添加）", 500);
      if (!env.WORKER_KEY) return html("❌ Worker 未配置 WORKER_KEY，无法加密存储", 500);
      try {
        const r = await fetch(`${TT_API}/oauth2/access_token/`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ app_id: env.TT_APP_ID, secret: env.TT_APP_SECRET, auth_code: code }),
        });
        const j = await r.json();
        const token = j?.data?.access_token;
        if (!token) return html("❌ 换取 token 失败：" + JSON.stringify(j).slice(0, 400), 500);
        const plain = JSON.stringify({ access_token: token, updated_at: new Date().toISOString() });
        const stored = await encryptPayload(plain, env);
        await ghPut(TOKEN_PATH, b64e(stored), env.GH_PAT);
        return html("✅ OK — token 已加密保存。可关闭此页面，余额监控将继续运行。", 200);
      } catch (e) {
        return html("❌ Worker 错误：" + e.message, 500);
      }
    }

    if (url.pathname === "/token") {
      if (url.searchParams.get("key") !== env.WORKER_KEY) return json({ error: "unauthorized" }, 401);
      if (!env.GH_PAT) return json({ error: "worker missing GH_PAT" }, 500);
      try {
        const txt = await ghGet(TOKEN_PATH, env.GH_PAT);
        const plain = await decryptPayload(txt, env);
        const obj = JSON.parse(plain);
        if (!obj.access_token) return json({ error: "no token" }, 404);
        return json({ token: obj.access_token });
      } catch (e) {
        return json({ error: "no token stored: " + e.message }, 404);
      }
    }

    return html("未知路径", 404);
  },
};
