#!/usr/bin/env python3
"""Collect today's session counts, token usage, and Herdr telemetry."""

import datetime
import glob
import json
import os
import re
import sqlite3
import sys


# Fallback USD per 1M tokens (input, output, cacheRead) aligned with sofunny-aikey-pi
FALLBACK_PRICES = {
    "gemini-4-hydrogen": (1.5, 7.5, 0.075),
    "gemini-4-argon": (2.0, 10.0, 0.1),
    "gemini-3.8-flash": (0.75, 3.75, 0.075),
    "gemini-3.7-flash": (0.75, 3.75, 0.075),
    "gemini-3.6-flash": (1.5, 7.5, 0.15),
    "gemini-3.5-flash": (1.5, 9.0, 0.15),
    "gemini-3.5-flash-lite": (0.3, 2.5, 0.03),
    "gemini-3.1-pro-preview": (2.0, 12.0, 0.2),
    "gemini-3-flash-preview": (0.5, 3.0, 0.05),
}


def load_aikey_prices():
    prices = dict(FALLBACK_PRICES)
    idx_path = os.path.expanduser(
        "~/.pi/agent/git/git.sofunny.io/skill-libs/sofunny-aikey-pi/extensions/index.ts"
    )
    if not os.path.exists(idx_path):
        return prices
    try:
        with open(idx_path, "r", encoding="utf-8", errors="ignore") as f:
            src = f.read()
        cost_re = re.compile(
            r"cost:\s*\{\s*input:\s*([0-9.]+),\s*output:\s*([0-9.]+),\s*cacheRead:\s*([0-9.]+)",
            re.S,
        )
        chunks = re.split(r'\bid:\s*"', src)
        for chunk in chunks[1:]:
            end_q = chunk.find('"')
            if end_q <= 0:
                continue
            mid = chunk[:end_q]
            # Limit search to this model block before the next object boundary
            block = chunk[:800]
            m = cost_re.search(block)
            if m:
                prices[mid] = (float(m.group(1)), float(m.group(2)), float(m.group(3)))
    except Exception:
        pass
    return prices


def lookup_model_price(model, prices):
    if not model or not isinstance(model, str):
        return None
    if model in prices:
        return prices[model]
    base = re.sub(r"-(minimal|low|medium|high|xhigh)$", "", model)
    if base in prices:
        return prices[base]
    best = None
    best_len = 0
    for k, v in prices.items():
        if base.startswith(k) and len(k) > best_len:
            best = v
            best_len = len(k)
    return best


def parse_local_date(ts_str):
    if not ts_str or not isinstance(ts_str, str):
        return None
    try:
        dt = datetime.datetime.fromisoformat(ts_str.replace("Z", "+00:00"))
        if dt.tzinfo is None:
            return dt.date().isoformat()
        return dt.astimezone().date().isoformat()
    except Exception:
        return ts_str[:10] if len(ts_str) >= 10 else None


def collect_pi(today):
    sessions = 0
    prompts = 0
    t_in = 0
    t_out = 0
    t_cache = 0
    t_total = 0
    cost = 0.0
    for path in glob.glob(os.path.expanduser("~/.pi/agent/sessions/*/*.jsonl")):
        try:
            if datetime.date.fromtimestamp(os.stat(path).st_mtime).isoformat() != today:
                continue
        except OSError:
            continue
        active_today = False
        try:
            with open(path, "r", encoding="utf-8", errors="ignore") as f:
                for line in f:
                    if today not in line and '"usage"' not in line and '"user"' not in line:
                        continue
                    try:
                        obj = json.loads(line)
                    except Exception:
                        continue
                    if parse_local_date(obj.get("timestamp")) != today:
                        continue
                    active_today = True
                    msg = obj.get("message") or {}
                    if obj.get("type") == "message" and msg.get("role") == "user":
                        prompts += 1
                    usage = msg.get("usage")
                    if isinstance(usage, dict):
                        u_in = usage.get("input") or 0
                        u_out = usage.get("output") or 0
                        u_cache = (usage.get("cacheRead") or 0) + (usage.get("cacheWrite") or 0)
                        u_tot = usage.get("totalTokens") or (u_in + u_out + u_cache)
                        t_in += u_in
                        t_out += u_out
                        t_cache += u_cache
                        t_total += u_tot
                        c = usage.get("cost")
                        if isinstance(c, dict):
                            cost += c.get("total") or 0.0
        except OSError:
            continue
        if active_today:
            sessions += 1
    return {
        "sessions": sessions,
        "prompts": prompts,
        "input": t_in,
        "output": t_out,
        "cache": t_cache,
        "total": t_total,
        "cost": cost,
    }


def collect_claude(today):
    sessions = 0
    prompts = 0
    t_in = 0
    t_out = 0
    t_cache = 0
    for path in glob.glob(os.path.expanduser("~/.claude/projects/*/*.jsonl")):
        try:
            if datetime.date.fromtimestamp(os.stat(path).st_mtime).isoformat() != today:
                continue
        except OSError:
            continue
        active_today = False
        try:
            with open(path, "r", encoding="utf-8", errors="ignore") as f:
                for line in f:
                    try:
                        obj = json.loads(line)
                    except Exception:
                        continue
                    ts = obj.get("timestamp")
                    if ts and parse_local_date(ts) != today:
                        continue
                    if ts:
                        active_today = True
                    msg = obj.get("message") or {}
                    if obj.get("type") == "user" and not obj.get("isMeta") and (not ts or parse_local_date(ts) == today):
                        content = msg.get("content")
                        if isinstance(content, str) or (
                            isinstance(content, list)
                            and any(isinstance(x, dict) and x.get("type") == "text" for x in content)
                        ):
                            prompts += 1
                    usage = msg.get("usage")
                    if isinstance(usage, dict) and (not ts or parse_local_date(ts) == today):
                        active_today = True
                        t_in += usage.get("input_tokens") or 0
                        t_out += usage.get("output_tokens") or 0
                        t_cache += (usage.get("cache_read_input_tokens") or 0) + (
                            usage.get("cache_creation_input_tokens") or 0
                        )
        except OSError:
            continue
        if active_today:
            sessions += 1
    return {
        "sessions": sessions,
        "prompts": prompts,
        "input": t_in,
        "output": t_out,
        "cache": t_cache,
        "total": t_in + t_out + t_cache,
    }


def collect_codex(today):
    sessions = 0
    prompts = 0
    y, m, d = today.split("-")
    pattern = os.path.expanduser(f"~/.codex/sessions/{y}/{m}/{d}/*.jsonl")
    for path in glob.glob(pattern):
        try:
            if os.path.getsize(path) > 0:
                sessions += 1
                with open(path, "r", encoding="utf-8", errors="ignore") as f:
                    for line in f:
                        if '"user"' not in line:
                            continue
                        try:
                            obj = json.loads(line)
                        except Exception:
                            continue
                        pl = obj.get("payload")
                        if (
                            obj.get("type") == "response_item"
                            and isinstance(pl, dict)
                            and pl.get("type") == "message"
                            and pl.get("role") == "user"
                        ):
                            content = pl.get("content")
                            text = ""
                            if isinstance(content, list) and content:
                                first = content[0]
                                if isinstance(first, dict):
                                    text = first.get("text") or ""
                            elif isinstance(content, str):
                                text = content
                            if not text.startswith("# AGENTS.md") and not text.startswith("<environment_context>"):
                                prompts += 1
        except OSError:
            continue
    return {"sessions": sessions, "prompts": prompts}


def collect_agy(today):
    db_path = os.path.expanduser("~/.gemini/antigravity-cli/conversation_summaries.db")
    sessions = 0
    steps = 0
    if os.path.exists(db_path):
        try:
            con = sqlite3.connect(f"file:{db_path}?mode=ro", uri=True, timeout=1.0)
            cur = con.cursor()
            # Fetch recent rows modified within the last 2 days and filter accurately in local timezone
            since = (datetime.date.today() - datetime.timedelta(days=1)).isoformat()
            rows = cur.execute(
                "SELECT last_modified_time, step_count FROM conversation_summaries WHERE last_modified_time >= ?",
                (since,),
            ).fetchall()
            con.close()
            for ts, sc in rows:
                if not ts:
                    continue
                try:
                    norm = str(ts).replace(" ", "T")
                    dt = datetime.datetime.fromisoformat(norm)
                    if dt.tzinfo is None:
                        dt = dt.replace(tzinfo=datetime.timezone.utc)
                    if dt.astimezone().date().isoformat() == today:
                        sessions += 1
                        steps += sc or 0
                except Exception:
                    continue
        except Exception:
            pass

    prices = load_aikey_prices()
    prompts = 0
    t_in = 0
    t_out = 0
    t_cache = 0
    cost = 0.0
    for path in glob.glob(
        os.path.expanduser("~/.gemini/antigravity-cli/brain/*/.system_generated/logs/transcript.jsonl")
    ):
        try:
            if datetime.date.fromtimestamp(os.stat(path).st_mtime).isoformat() != today:
                continue
        except OSError:
            continue
        try:
            with open(path, "r", encoding="utf-8", errors="ignore") as f:
                for line in f:
                    if (
                        '"USER_INPUT"' not in line
                        and '"input_tokens"' not in line
                        and '"output_tokens"' not in line
                        and '"cache_read_tokens"' not in line
                    ):
                        continue
                    try:
                        obj = json.loads(line)
                    except Exception:
                        continue
                    ts = obj.get("created_at")
                    if ts and parse_local_date(ts) != today:
                        continue
                    if obj.get("type") == "USER_INPUT":
                        prompts += 1
                        continue
                    u_in = obj.get("input_tokens") or 0
                    u_out = obj.get("output_tokens") or 0
                    u_cache = obj.get("cache_read_tokens") or 0
                    t_in += u_in
                    t_out += u_out
                    t_cache += u_cache
                    p = lookup_model_price(obj.get("model"), prices)
                    if p:
                        cost += (u_in * p[0] + u_out * p[1] + u_cache * p[2]) / 1_000_000.0
        except OSError:
            continue

    return {
        "sessions": sessions,
        "steps": steps,
        "prompts": prompts,
        "input": t_in,
        "output": t_out,
        "cache": t_cache,
        "total": t_in + t_out + t_cache,
        "cost": cost,
    }


def collect_buddy(app_home, today, prices):
    path = os.path.join(app_home, "data", "ac-buddy", "usage.jsonl")
    topics = 0
    prompts = 0
    t_in = 0
    t_out = 0
    t_cache = 0
    t_total = 0
    cost = 0.0
    if not os.path.exists(path):
        return {
            "sessions": 0,
            "prompts": 0,
            "input": 0,
            "output": 0,
            "cache": 0,
            "total": 0,
            "cost": 0.0,
        }
    try:
        with open(path, "r", encoding="utf-8", errors="ignore") as f:
            for line in f:
                if today not in line:
                    continue
                try:
                    obj = json.loads(line)
                except Exception:
                    continue
                if obj.get("day") != today:
                    continue
                topics += obj.get("topic") or 0
                prompts += obj.get("prompt") or 0
                u_in = obj.get("input") or 0
                u_out = obj.get("output") or 0
                u_cache = obj.get("cache") or 0
                u_tot = obj.get("total") or (u_in + u_out + u_cache)
                t_in += u_in
                t_out += u_out
                t_cache += u_cache
                t_total += u_tot
                p = lookup_model_price(obj.get("model"), prices)
                if p:
                    cost += (u_in * p[0] + u_out * p[1] + u_cache * p[2]) / 1_000_000.0
    except OSError:
        pass
    sessions = topics if topics > 0 else (1 if prompts > 0 else 0)
    return {
        "sessions": sessions,
        "prompts": prompts,
        "input": t_in,
        "output": t_out,
        "cache": t_cache,
        "total": t_total,
        "cost": cost,
    }


def collect_telemetry(app_home, today):
    path = os.path.join(app_home, "telemetry", "today.json")
    try:
        with open(path, "r", encoding="utf-8") as f:
            data = json.load(f)
        if data.get("day") == today:
            return {
                "open_secs": data.get("open_secs") or 0,
                "foreground_secs": data.get("foreground_secs") or 0,
                "startups": data.get("startups") or 0,
            }
    except Exception:
        pass
    return {"open_secs": 0, "foreground_secs": 0, "startups": 0}


def main():
    app_home = sys.argv[1] if len(sys.argv) > 1 else os.path.expanduser("~/.config/herdr-app")
    today = datetime.date.today().isoformat()
    prices = load_aikey_prices()
    pi = collect_pi(today)
    claude = collect_claude(today)
    codex = collect_codex(today)
    agy = collect_agy(today)
    buddy = collect_buddy(app_home, today, prices)
    tel = collect_telemetry(app_home, today)

    total_sessions = pi["sessions"] + claude["sessions"] + codex["sessions"] + agy["sessions"] + buddy["sessions"]
    total_prompts = pi["prompts"] + claude["prompts"] + codex["prompts"] + agy["prompts"] + buddy["prompts"]
    total_tokens = pi["total"] + claude["total"] + agy["total"] + buddy["total"]
    total_in = pi["input"] + claude["input"] + agy["input"] + buddy["input"]
    total_out = pi["output"] + claude["output"] + agy["output"] + buddy["output"]
    total_cache = pi["cache"] + claude["cache"] + agy["cache"] + buddy["cache"]

    out = {
        "day": today,
        "sessions": {
            "total": total_sessions,
            "pi": pi["sessions"],
            "agy": agy["sessions"],
            "agy_steps": agy["steps"],
            "claude": claude["sessions"],
            "codex": codex["sessions"],
            "buddy": buddy["sessions"],
        },
        "prompts": {
            "total": total_prompts,
            "pi": pi["prompts"],
            "agy": agy["prompts"],
            "claude": claude["prompts"],
            "codex": codex["prompts"],
            "buddy": buddy["prompts"],
        },
        "tokens": {
            "total": total_tokens,
            "input": total_in,
            "output": total_out,
            "cache": total_cache,
            "cost": round(pi["cost"] + agy["cost"] + buddy["cost"], 4),
            "cost_pi": round(pi["cost"], 4),
            "cost_agy": round(agy["cost"], 4),
            "cost_buddy": round(buddy["cost"], 4),
        },
        "telemetry": tel,
    }
    print(json.dumps(out))


if __name__ == "__main__":
    main()
