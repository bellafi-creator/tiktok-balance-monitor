#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
TikTok 广告余额「状态变化」告警
==============================
由 cron-job.org 每小时触发一次（GitHub Actions workflow_dispatch）。

规则：
  - 每次运行查询 US / MX / BR 三个账户，口径与每日播报完全一致：
      安全线 = 近7天日均消耗 × (14 + 周末/节假日提前天数)
      余额 < 安全线 → 状态「不足」
  - 仅当账户状态从「充足」变为「不足」时推送红色告警卡片。
  - 每天最多推送 1 条告警：同一天内后续状态翻转只更新状态，不再发消息。
  - 状态持久化在 state/alert_state.json，由 workflow 提交回仓库，跨运行去重。
  - 首次运行只初始化状态，不推送告警，避免把存量不足账户全部刷屏。
  - 不再使用 webhook 兜底，所有消息仅由应用机器人发到 FEISHU_NOTIFY_CHAT_ID。
"""
import json
import os
from datetime import date, datetime, timedelta, timezone
from pathlib import Path

import requests

from balance_monitor import (
    DEFAULT_ACCOUNTS,
    TokenExpiredError,
    build_feishu_msg,
    days_until_next_operable,
    get_7d_spend,
    get_advertiser_info,
    log,
    refresh_access_token,
)
from feishu_notify import notify, notify_card

BASE_DIR = Path(__file__).resolve().parent.parent
STATE_PATH = BASE_DIR / "state" / "alert_state.json"
BJ_TZ = timezone(timedelta(hours=8))


def now_bj_iso() -> str:
    return datetime.now(BJ_TZ).replace(microsecond=0).isoformat()


def get_token() -> str:
    """与 balance_monitor.py 主流程一致的 token 获取优先级。"""
    app_id = os.environ.get("TT_APP_ID", "")
    app_secret = os.environ.get("TT_APP_SECRET", "")
    fallback_token = os.environ.get("TT_ACCESS_TOKEN", "")
    refresh_token = os.environ.get("TT_REFRESH_TOKEN", "")
    token_url = os.environ.get("TT_TOKEN_URL", "")
    token_key = os.environ.get("TT_TOKEN_KEY", "")

    token = ""
    if token_url and token_key:
        try:
            r = requests.get(
                f"{token_url.rstrip('/')}/token",
                params={"key": token_key},
                timeout=30,
                headers={"User-Agent": "tiktok-token-client/1.0"},
            )
            r.raise_for_status()
            token = r.json().get("token") or ""
            if token:
                log("已从托管 OAuth Worker 获取最新 access_token")
        except Exception as e:
            log(f"从托管地址获取 token 失败，继续尝试其他方式：{e}")

    if not token and fallback_token:
        token = fallback_token
        log("使用兜底 Secret TT_ACCESS_TOKEN")

    if not token and refresh_token and app_id and app_secret:
        try:
            token = refresh_access_token(app_id, app_secret, refresh_token)
            log("已用 TT_REFRESH_TOKEN 自动换取当日 access_token")
        except Exception as e:
            log(f"refresh_token 续期失败，回退到 TT_ACCESS_TOKEN：{e}")

    return token


def load_state() -> dict:
    if not STATE_PATH.exists():
        return {}
    try:
        with STATE_PATH.open(encoding="utf-8") as f:
            data = json.load(f)
        return data if isinstance(data, dict) else {}
    except (OSError, json.JSONDecodeError) as e:
        log(f"读取告警状态失败，按空状态处理：{e}")
        return {}


def save_state(state: dict) -> None:
    STATE_PATH.parent.mkdir(parents=True, exist_ok=True)
    tmp = STATE_PATH.with_suffix(".json.tmp")
    with tmp.open("w", encoding="utf-8") as f:
        json.dump(state, f, ensure_ascii=False, indent=2)
    tmp.replace(STATE_PATH)


def collect_results(token: str) -> tuple[list[dict], int, int]:
    today = date.today()
    extra_days = days_until_next_operable(today)
    required_days = 14 + extra_days
    log(f"今天 {today}，距下一个可操作日 {extra_days} 天，安全天数 = {required_days}")

    info_list = get_advertiser_info([a["advertiser_id"] for a in DEFAULT_ACCOUNTS], token)
    info_map = {str(a.get("advertiser_id")): a for a in info_list}

    results = []
    for acc in DEFAULT_ACCOUNTS:
        adv_id = acc["advertiser_id"]
        info = info_map.get(adv_id, {})
        if not info:
            log(f"未获取到账户 {adv_id} 的信息，跳过")
            continue
        balance = float(info.get("balance", 0) or 0)
        currency = info.get("currency", "?")
        try:
            spend_7d = get_7d_spend(adv_id, acc["store_id"], token)
        except Exception as e:
            log(f"账户 {adv_id} 消耗查询失败：{e}")
            spend_7d = 0.0
        avg_daily = spend_7d / 7.0
        safety_line = avg_daily * float(required_days)
        alert = avg_daily > 0 and balance < safety_line
        results.append({
            "advertiser_id": adv_id,
            "name": acc["name"],
            "balance": balance,
            "currency": currency,
            "avg_daily_spend": avg_daily,
            "safety_line": safety_line,
            "days_left": balance / avg_daily if avg_daily > 0 else float("inf"),
            "topup": max(0.0, safety_line - balance),
            "alert": alert,
        })
        log(f"{acc['name']}: balance={balance:.2f}, 安全线={safety_line:.2f}, "
            f"{'⚠️ 不足' if alert else '✅ 充足'}")
    return results, required_days, extra_days


def notify_token_error(state: dict) -> None:
    """token 失效提醒：每天最多一条，同样只发余额播报群。"""
    today_str = date.today().isoformat()
    if state.get("__token_error_date") == today_str:
        log("今日已推送过 token 失效提醒，本次跳过")
        return
    text = (
        "🔑 TikTok access_token 已失效\n"
        f"⏰ {datetime.now(BJ_TZ):%Y-%m-%d %H:%M}（北京时间）\n\n"
        "余额监控本次未取到数据。请在电脑上喊我（AI 助手）重新授权一次即可恢复。\n"
        "💡 已接入云端 Worker 托管 token，正常情况无需手动重新授权。"
    )
    ok = notify(text, log=log)
    log("已推送 token 失效提醒" if ok else "token 失效提醒推送失败")
    state["__token_error_date"] = today_str
    save_state(state)


def main() -> int:
    token = get_token()
    if not token:
        log("缺少可用 token，无法执行余额告警检查")
        return 1

    state = load_state()
    try:
        results, required_days, extra_days = collect_results(token)
    except TokenExpiredError as e:
        log(f"⚠️ {e}")
        notify_token_error(state)
        return 1

    newly_alerted = []
    for r in results:
        name = r["name"]
        prev = state.get(name, {}).get("alert")
        cur = bool(r["alert"])
        if prev is False and cur is True:
            newly_alerted.append(name)
        entry = dict(state.get(name, {}))
        entry["alert"] = cur
        entry["updated_at"] = now_bj_iso()
        if prev is None or prev != cur:
            entry["since"] = now_bj_iso()
        state[name] = entry

    save_state(state)

    if not newly_alerted:
        log("无新增不足账户，未推送告警")
        return 0

    today_str = datetime.now(BJ_TZ).date().isoformat()
    if state.get("__last_alert_date") == today_str:
        log("今日已发送过余额告警，按每天 1 条上限跳过，仅更新账户状态")
        return 0

    log(f"今日首次新增不足账户：{newly_alerted}，推送告警卡片")
    card = build_feishu_msg(results, True, required_days, extra_days)
    card["body"]["elements"].insert(
        1,
        {"tag": "markdown", "content": f"🔔 本次新增不足：{'、'.join(newly_alerted)}"},
    )
    ok = notify_card(card, log=log)
    if ok:
        state["__last_alert_date"] = today_str
        save_state(state)
    log("余额告警卡片已推送" if ok else "余额告警卡片推送失败")
    return 0 if ok else 1


if __name__ == "__main__":
    raise SystemExit(main())
