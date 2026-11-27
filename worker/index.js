/**
 * TikTok token 托管 Worker（加密存储 + 可选自动刷新）
 *
 * 兼容 03 余额监控与 02 GMV 导出：两端都通过 GET /token?key=WORKER_KEY 取 token。
 *
 * 端点：
 *   GET /                  健康检查
 *   GET /login             302 跳转到 TikTok 授权页（redirect_uri = 本 Worker /callback）
 *   GET /callback?auth_code=xxx   OAuth 回调，换 token 并加密存入 GitHub
 *   GET /token?key=WORKER_KEY     解密返回 { token, expires_at }（供 02/03 拉取）
 *   GET /refresh?key=WORKER_KEY   有 refresh_token 时立即续期；没有则返回 428
 *   Cron Trigger              每 12 小时自动调用 /refresh 逻辑（需在 wrangler.toml 配置）
 *
 * 安全模型：GitHub 仓库里存的是 AES-GCM 密文；密钥由 WORKER_KEY + TT_APP_SECRET 派生。
 * 没有 WORKER_KEY 既不能读 token，也不能调 /token、/refresh。
 *
 * Worker 环境变量：
 *   TT_APP_ID, TT_APP_SECRET, WORKER_KEY, GH_PAT
 */
const TT_AUTH_URL = "https://business-api.tiktok.com/portal/auth";
const TT_API = "https://business-api.tiktok.com/open_api/v1.3";
const GH_API = "https://api.github.com";
const REPO = "bellafi-creator/tiktok-script-extractor";
const TOKEN_PATH = "data/tiktok_token.json";
const ENC_VERSION = 1;

function html(body, status = 200) {
  return new Response(
    `<!doctype html><html lang="zh"><head><meta charset="utf-8"><title>TikTok token worker</title>
     <style>body{font-family:-apple-system,system-ui,sans-serif;padding:48px;color:#1a1a1a}
     .muted{color:#888;font-size:13px}</style></head>
     <body><h2>${body}</h2><p class="muted">TikTok token 托管 · 加密存储</p></body></html>`,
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
function hex(n = 16) {
  const b = crypto.getRandomValues(new Uint8Array(n));
  return Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("");
}

/* ---------- AES-GCM 加解密（Workers 原生 WebCrypto） ---------- */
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

/* ---------- GitHub 仓库文件读写 ---------- */
// GitHub API 要求带 User-Agent，否则即使 token 正确也会返回 403。
function ghHeaders(pat) {
  return {
    Authorization: `Bearer ${pat}`,
    Accept: "application/vnd.github+json",
    "User-Agent": "tiktok-token-worker",
    "X-GitHub-Api-Version": "2022-11-28",
  };
}
async function ghGet(path, pat) {
  const r = await fetch(`${GH_API}/repos/${REPO}/contents/${path}`, {
    headers: ghHeaders(pat),
  });
  if (r.status === 404) throw new Error("not found");
  if (!r.ok) throw new Error("gh get " + r.status);
  const j = await r.json();
  return b64d(j.content);
}
async function ghPut(path, b64, pat) {
  let sha = null;
  const head = await fetch(`${GH_API}/repos/${REPO}/contents/${path}`, {
    headers: ghHeaders(pat),
  });
  if (head.status === 200) { const hj = await head.json(); sha = hj.sha; }
  const body = { message: "chore: update tiktok token", content: b64, branch: "main" };
  if (sha) body.sha = sha;
  const r = await fetch(`${GH_API}/repos/${REPO}/contents/${path}`, {
    method: "PUT",
    headers: { ...ghHeaders(pat), "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  if (!r.ok) throw new Error("gh put " + r.status);
}

/* ---------- token 存储 / OAuth ---------- */
async function readStore(env) {
  const txt = await ghGet(TOKEN_PATH, env.GH_PAT);
  return JSON.parse(await decryptPayload(txt, env));
}
async function writeStore(obj, env) {
  const stored = await encryptPayload(JSON.stringify(obj), env);
  await ghPut(TOKEN_PATH, b64e(stored), env.GH_PAT);
}
async function exchangeCode(code, env) {
  const r = await fetch(`${TT_API}/oauth2/access_token/`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ app_id: env.TT_APP_ID, secret: env.TT_APP_SECRET, auth_code: code }),
  });
  const j = await r.json();
  const data = j && j.data;
  if (!data || !data.access_token) {
    throw new Error("换取 token 失败：" + JSON.stringify({ code: j && j.code, message: j && j.message }).slice(0, 300));
  }
  return data;
}
async function doRefresh(env) {
  if (!env.GH_PAT) return { ok: false, reason: "worker missing GH_PAT" };
  let obj;
  try {
    obj = await readStore(env);
  } catch (e) {
    return { ok: false, reason: "读取 token 失败: " + e.message };
  }
  const rt = obj.refresh_token;
  if (!rt) {
    return { ok: false, reason: "Marketing API 广告主 token 本身长期有效、无需续期；如已被撤销授权，请访问 /login 重新授权" };
  }
  try {
    const r = await fetch(`${TT_API}/oauth2/refresh_token/`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        app_id: env.TT_APP_ID,
        secret: env.TT_APP_SECRET,
        refresh_token: rt,
        grant_type: "refresh_token",
      }),
    });
    const j = await r.json();
    const data = j && j.data;
    if (!data || !data.access_token) {
      return { ok: false, reason: "refresh 失败: " + JSON.stringify({ code: j && j.code, message: j && j.message }).slice(0, 300) };
    }
    obj = { ...obj, ...data, refreshed_at: new Date().toISOString() };
    await writeStore(obj, env);
    return { ok: true, expires_in: data.expires_in || null, refreshed_at: obj.refreshed_at };
  } catch (e) {
    return { ok: false, reason: "refresh 异常: " + e.message };
  }
}
function loginUrl(origin, env) {
  const redirect_uri = `${origin.replace(/\/$/, "")}/callback`;
  const params = new URLSearchParams({
    app_id: env.TT_APP_ID || "",
    state: hex(),
    redirect_uri,
    rid: hex(),
  });
  return `${TT_AUTH_URL}?${params.toString()}`;
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    if (url.pathname === "/") {
      return json({ ok: true, service: "tiktok-token-worker", storage: "encrypted", version: ENC_VERSION });
    }

    if (url.pathname === "/login") {
      if (!env.TT_APP_ID) return html("❌ Worker 未配置 TT_APP_ID", 500);
      return Response.redirect(loginUrl(url.origin, env), 302);
    }

    if (url.pathname === "/callback") {
      const code = url.searchParams.get("auth_code");
      if (!code) return html("❌ 缺少 auth_code 参数", 400);
      if (!env.GH_PAT) return html("❌ Worker 未配置 GH_PAT", 500);
      if (!env.WORKER_KEY) return html("❌ Worker 未配置 WORKER_KEY，无法加密存储", 500);
      try {
        const data = await exchangeCode(code, env);
        const obj = { ...data, updated_at: new Date().toISOString() };
        await writeStore(obj, env);
        const hint = obj.refresh_token
          ? "已拿到 refresh_token（账号授权类型），Cron 将每 12 小时自动续期。"
          : "Marketing API 广告主授权：此 token 长期有效、无需续期；仅当广告主在 TikTok 后台撤销应用授权时，才需访问 /login 重新授权一次。";
        return html("✅ OK — token 已加密保存。" + hint, 200);
      } catch (e) {
        return html("❌ Worker 错误：" + e.message, 500);
      }
    }

    if (url.pathname === "/token") {
      if (url.searchParams.get("key") !== env.WORKER_KEY) return json({ error: "unauthorized" }, 401);
      if (!env.GH_PAT) return json({ error: "worker missing GH_PAT" }, 500);
      try {
        const obj = await readStore(env);
        if (!obj.access_token) return json({ error: "no token" }, 404);
        return json({ token: obj.access_token, expires_at: obj.expires_at || null });
      } catch (e) {
        return json({ error: "no token stored: " + e.message }, 404);
      }
    }

    if (url.pathname === "/refresh") {
      if (url.searchParams.get("key") !== env.WORKER_KEY) return json({ error: "unauthorized" }, 401);
      const res = await doRefresh(env);
      return json(res, res.ok ? 200 : 428);
    }

    return html("未知路径", 404);
  },

  async scheduled(event, env, ctx) {
    // Cloudflare Cron：每 12 小时尝试续期；失败只记日志，不阻塞下一次定时任务。
    ctx.waitUntil(
      (async () => {
        const res = await doRefresh(env);
        console.log("scheduled refresh:", JSON.stringify(res));
      })()
    );
  },
};
