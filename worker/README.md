# TikTok token Worker（02 / 03 共用）

## 它做什么

- 把 TikTok OAuth 换到的 `access_token`（以及过审应用才会下发的 `refresh_token`）**加密**存到
  `bellafi-creator/tiktok-script-extractor` 的 `data/tiktok_token.json`（AES-GCM，密钥不在仓库里）。
- `GET /token?key=<WORKER_KEY>` 返回 `{ token, expires_at }`，供 02 的 `cloud_export.py` / `backfill_vsa.py`
  / `cloud_creative_export.py` 和 03 的 `balance_monitor.py` 共同拉取。
- `GET /login` 跳到 TikTok 授权页；`GET /callback?auth_code=...` 换 token 并加密写回。
- `GET /refresh?key=<WORKER_KEY>` 与 Cron Trigger：有 `refresh_token` 时自动续期；没有时返回 428，
  并提示走 `/login`。

> ⚠️ 当前用的 TikTok 开发者应用未过审，OAuth 响应里**没有 refresh_token**。
> 因此现在只能做到“One-click 重授权”：token 失效时访问 `/login` 完成一次授权，
> Worker 自动替换 token，两个项目都不用改 GitHub Secrets。
> 真正“以后不用管”需要应用过审拿到 `refresh_token`，之后 Cron 会每 12 小时自动续期。

## 部署

在 `03_广告余额监控/` 目录执行：

```bash
npx wrangler deploy
npx wrangler secret put TT_APP_ID
npx wrangler secret put TT_APP_SECRET
npx wrangler secret put WORKER_KEY
npx wrangler secret put GH_PAT
```

四个 secret 的值来源：
- `TT_APP_ID` / `TT_APP_SECRET`：TikTok for Business 开发者应用的凭据。
- `WORKER_KEY`：自定义长随机串；把它同时写进 02、03 仓库的 `TT_TOKEN_KEY` Secret。
- `GH_PAT`：对 `bellafi-creator/tiktok-script-extractor` 有 Contents 读写权限的 PAT。

部署后把 Worker 根地址（如 `https://tiktok-token-worker.<account>.workers.dev`）写进：
- 02 仓库 `TT_TOKEN_URL` Secret
- 03 仓库 `TT_TOKEN_URL` Secret

## TikTok 后台一次性配置

在应用的 Redirect URLs 里加入：`https://<你的 Worker 域名>/callback`。

## 首次授权

浏览器打开 `https://<你的 Worker 域名>/login` → 用有广告账户权限的 TikTok 账号登录同意 →
页面显示成功即完成。之后两个项目都会从 Worker 取最新 token。
