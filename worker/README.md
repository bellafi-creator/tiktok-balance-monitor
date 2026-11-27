# TikTok token Worker（02 / 03 共用）

## 它做什么

- 把 TikTok 广告主授权换到的 `access_token` **加密**存到
  `bellafi-creator/tiktok-script-extractor` 的 `data/tiktok_token.json`（AES-GCM，密钥不在仓库里）。
- `GET /token?key=<WORKER_KEY>` 返回 `{ token, expires_at }`，供 02 的 `cloud_export.py` / `backfill_vsa.py`
  / `cloud_creative_export.py` 和 03 的 `balance_monitor.py` 共同拉取。
- `GET /login` 跳到 TikTok 授权页；`GET /callback?auth_code=...` 换 token 并加密写回。
- 如果将来换成会下发 `refresh_token` 的授权类型，`GET /refresh?key=<WORKER_KEY>` 与 Cron Trigger
  会自动续期；没有 `refresh_token` 时返回 428。

## 关于 token 有效期（重要，别被旧资料误导）

TikTok 有两类完全不同的 token，不要混为一谈：

| 类型 | 端点 | 有效期 | 续期方式 |
|---|---|---|---|
| **Marketing API 广告主授权**（本项目在用） | `/oauth2/access_token/` | **长期有效，不过期** | 无需续期；广告主撤销授权时才需重新 `/login` |
| TikTok 用户授权 / Accounts API | `open.tiktokapis.com` 或 `/tt_user/oauth2/token/` | 24 小时 | 用 refresh_token（1 年）续期 |

本项目用的应用（App ID `7674678805224046613`，状态 Approved）走的是**第一种**：后台显示的是
"Advertiser authorization URL"，授权的是广告账户，因此换到的 token **长期有效、没有 refresh_token**，
这完全正常，不代表授权失败或未过审。**结论：正常情况下无需任何人工维护，是真·完全自动化。**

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

部署后把 Worker 根地址写进：
- 02 仓库 `TT_TOKEN_URL` Secret
- 03 仓库 `TT_TOKEN_URL` Secret

> 当前已部署：`https://tiktok-token-worker.bf-creator-7lholq.workers.dev`

## TikTok 后台一次性配置

在应用的 Advertiser redirect URLs 里加入：`https://<你的 Worker 域名>/callback`。

## 首次授权 / 失效后重授权

浏览器打开 `https://<你的 Worker 域名>/login` → 用有广告账户权限的 TikTok 账号登录同意 →
页面显示成功即完成。之后两个项目都会从 Worker 取最新 token，不用改任何 GitHub Secret。
