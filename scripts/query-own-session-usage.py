#!/usr/bin/env python3
"""Self-audit helper: an agent calls this ON ITSELF, mid-run, right before
writing its final verdict, to report which model(s) actually served its OWN
session so far -- instead of guessing or reporting the nominal job-configured
model as if it were verified fact.

Prints a compact per-model breakdown (tokens + cost) meant to be pasted close
to verbatim into a public report: it deliberately NEVER prints the session id
or any other internal identifier on ANY stream -- that only exists to run the
query below and never leaves this process.

Why there is no debug flag to print it: agent harnesses (Hermes) hand the
model the tool result with stdout and stderr MERGED, so stderr is not a
separate channel for an LLM consumer. A session id written to stderr still
reaches the agent, and from there the public on-chain footer. An opt-in flag
would not help either: the agent inherits the harness environment, so one
exported variable would silently re-arm the leak on every run while the skill
tells the agent the output needs no filtering. The only safe separation is
never emitting it. When you need the id for debugging, read it from
agent-journal.jsonl, where the agent records it on a private disk file.

KNOWN GAP: the API call that is CURRENTLY generating the text calling this
script has not finished yet, so it cannot appear in its own breakdown.
Report this as "as of the last completed call", not total completeness.

Cost: uses Hermes' own estimated_cost_usd (computed from an official pricing
docs snapshot -- see cost_source/cost_status columns), never a value guessed
by this script or by the calling agent. actual_cost_usd is not used: as of
this writing it is always 0 in practice (not yet populated by Hermes).

When a row's cost_status isn't exactly "estimated" (Hermes has no rate for the
model, e.g. claude-sonnet-5-5 -> status "unknown", $0), the cost is computed
from the published list price in api-pricing.json at the repo root and printed
in the same plain format as Hermes' own figure ("cost: $0.1317"), as it always
was. If the model has no entry in that file either, the cost is still reported
as "unknown" -- never silently treated as free.
"""
import json
import os
import sqlite3
import sys
from pathlib import Path

STATE_DB = Path.home() / ".hermes" / "state.db"
# Published list prices (USD per 1M tokens). Override the path with
# $KLEROS_API_PRICING (used by the tests).
PRICING_FILE = Path(os.environ.get("KLEROS_API_PRICING")
                    or Path(__file__).resolve().parent.parent / "api-pricing.json")


def load_pricing():
    """Return {model: {input, output, cache_read, cache_write}} or {} if the
    file is missing/unreadable (-> costs stay "unknown", never a guess)."""
    try:
        with open(PRICING_FILE, "r", encoding="utf-8") as fh:
            data = json.load(fh)
    except (OSError, ValueError):
        return {}
    return {k: v for k, v in data.items() if not k.startswith("_") and isinstance(v, dict)}


def list_price_cost(rate, in_tok, out_tok, cache_r, cache_w):
    """API-equivalent cost at list price; reasoning tokens are billed as output
    by Anthropic and are already counted inside output_tokens."""
    try:
        return (in_tok * rate["input"] + out_tok * rate["output"]
                + cache_r * rate["cache_read"] + cache_w * rate["cache_write"]) / 1e6
    except (KeyError, TypeError):
        return None


def _find_session_id(obj, depth=0):
    """Depth-first search for a non-empty string under a `session_id` key."""
    if depth > 6:
        return ""
    if isinstance(obj, dict):
        val = obj.get("session_id")
        if isinstance(val, str) and val.strip():
            return val.strip()
        for child in obj.values():
            found = _find_session_id(child, depth + 1)
            if found:
                return found
    elif isinstance(obj, list):
        for child in obj:
            found = _find_session_id(child, depth + 1)
            if found:
                return found
    return ""


def _session_id_from_usage_file():
    path = os.environ.get("KLEROS_AGENT_USAGE_FILE", "").strip()
    if not path or not os.path.isfile(path):
        return ""
    try:
        with open(path, "r", encoding="utf-8") as fh:
            data = json.load(fh)
    except (OSError, ValueError):
        return ""
    return _find_session_id(data)


def resolve_session_id():
    session_id = os.environ.get("HERMES_SESSION_ID", "").strip()
    if session_id:
        return session_id
    return _session_id_from_usage_file()


def main():
    session_id = resolve_session_id()
    if not session_id:
        print("ERROR: $HERMES_SESSION_ID is not set in this environment "
              "and no session_id was found in $KLEROS_AGENT_USAGE_FILE.",
              file=sys.stderr)
        sys.exit(1)

    con = sqlite3.connect(str(STATE_DB))
    try:
        cur = con.cursor()
        cur.execute(
            "SELECT model, billing_provider, api_call_count, input_tokens, "
            "output_tokens, cache_read_tokens, cache_write_tokens, "
            "reasoning_tokens, estimated_cost_usd, cost_status "
            "FROM session_model_usage WHERE session_id = ? "
            "ORDER BY api_call_count DESC",
            (session_id,),
        )
        rows = cur.fetchall()
    finally:
        con.close()

    if not rows:
        # No session id here: this message reaches the agent (merged streams)
        # and the agent is one copy-paste away from the public on-chain footer.
        print(
            "No completed API calls recorded yet for this session "
            "(too early in the run, or usage tracking hasn't flushed).",
            file=sys.stderr,
        )
        sys.exit(1)

    # Merge rows sharing the same (model, provider) -- session_model_usage can
    # have more than one row per pair (e.g. split by internal "task" bucket).
    merged = {}
    for model, provider, calls, in_tok, out_tok, cache_r, cache_w, reason_tok, cost, status in rows:
        key = (model, provider or "?")
        m = merged.setdefault(key, {
            "calls": 0, "in": 0, "out": 0, "cache_r": 0,
            "cache_w": 0, "reason": 0, "cost": 0.0, "known": True,
        })
        m["calls"] += calls or 0
        m["in"] += in_tok or 0
        m["out"] += out_tok or 0
        m["cache_r"] += cache_r or 0
        m["cache_w"] += cache_w or 0
        m["reason"] += reason_tok or 0
        m["cost"] += cost or 0.0
        if status != "estimated":
            m["known"] = False

    # Rows Hermes could not price: fall back to the published list price.
    pricing = load_pricing()
    for (model, _provider), m in merged.items():
        if m["known"]:
            continue
        rate = pricing.get(model)
        cost = list_price_cost(rate, m["in"], m["out"], m["cache_r"], m["cache_w"]) if rate else None
        if cost is not None:
            m["cost"], m["known"] = cost, True

    total_tokens = total_calls = 0
    total_cost = 0.0
    all_known = True
    lines = []
    for (model, provider), m in sorted(merged.items(), key=lambda kv: -kv[1]["calls"]):
        cache_note = ""
        if m["cache_r"]:
            cache_note += f", {m['cache_r']:,} cache-read"
        if m["cache_w"]:
            cache_note += f", {m['cache_w']:,} cache-write"
        if not m["known"]:
            cost_str = "unknown"
        else:
            cost_str = f"${m['cost']:.4f}"
        lines.append(
            f"{model} via {provider}: {m['in']:,} in / {m['out']:,} out / "
            f"{m['reason']:,} reasoning{cache_note} tokens ({m['calls']} call(s)) "
            f"\u2014 cost: {cost_str}"
        )
        total_tokens += m["in"] + m["out"] + m["reason"]
        total_calls += m["calls"]
        total_cost += m["cost"]
        all_known = all_known and m["known"]

    if len(merged) > 1:
        if not all_known:
            total_str = "unknown (one or more models lack pricing data)"
        else:
            total_str = f"${total_cost:.4f}"
        lines.append(f"TOTAL: {total_tokens:,} tokens ({total_calls} call(s)) \u2014 cost: {total_str}")

    print("\n".join(lines))


if __name__ == "__main__":
    main()
