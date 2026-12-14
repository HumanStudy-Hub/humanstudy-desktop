#!/usr/bin/env python3
"""The results page of a protocol run: human vs AI per effect, labelled an offline report. App-owned.

    python .opencode/skills/run/protocol_report.py artifacts/simulations/<stamp>

Reads the run folder (run.json with the engine's scores from hsenv.score, effects.json) and the project's
protocol.json (its SHA-256 must be the one the run recorded). The human side is the paper's printed numbers in
protocol.json (analysis effects `reported`); the AI side is effects.json, computed on the AI participants by the
engine. Writes results.html (the artifact kit inlined, protocol embedded, checked offline) and summary.json (the
Simulation tab's paragraph). It compares directions and sizes; it is not a leaderboard and not human data.
"""
from __future__ import annotations

import hashlib
import html
import json
import os
import sys
from pathlib import Path

HERE = Path(__file__).resolve().parent
REPORT_SCOPE = "offline_report — not a leaderboard"


def _num(v) -> str:
    if isinstance(v, bool) or not isinstance(v, (int, float)):
        return "—"
    return f"{v:.3f}".rstrip("0").rstrip(".") if isinstance(v, float) else str(v)


UNSIGNED = {"phi", "cramers_v"}   # no direction to compare
INCONSISTENT = __import__("re").compile(r"inconsisten|implausib|duplicat|mismatch|contradict|does not add up"
                                        r"|typo\w*\s+in\s+(?:the\s+)?(?:printed\s+)?(?:number|value|column|cell|table|statistic)", __import__("re").I)


def human_side(e: dict, metric: str | None = None) -> tuple[float | None, str, str | None]:
    """(the paper's value, how it was read, its metric) from the effect's printed numbers: printed cells give a
    risk or mean difference (treatment minus reference); else a printed estimate in the AI side's metric; else
    the printed value with its stated metric (None when it states none)."""
    rep = e.get("reported") or {}
    cells = rep.get("cells") or {}
    t, r = (e.get("contrast") or {}).get("treatment"), (e.get("contrast") or {}).get("reference")
    ct, cr = (cells.get(t) or {}) if t else {}, (cells.get(r) or {}) if r else {}
    if all(isinstance(c.get(k), (int, float)) for c in (ct, cr) for k in ("k", "n")) and ct["n"] and cr["n"]:
        return ct["k"] / ct["n"] - cr["k"] / cr["n"], f"{t} {ct['k']}/{ct['n']} vs {r} {cr['k']}/{cr['n']}", "risk_difference"
    if all(isinstance(c.get("mean"), (int, float)) for c in (ct, cr)):
        return ct["mean"] - cr["mean"], f"{t} mean {_num(ct['mean'])} vs {r} mean {_num(cr['mean'])}", "mean_difference"
    for est in rep.get("estimates") or []:
        if isinstance(est, dict) and est.get("metric") == metric and isinstance(est.get("value"), (int, float)):
            return float(est["value"]), f"printed {metric}", metric
    if isinstance(rep.get("value"), (int, float)):
        m = rep.get("metric") if isinstance(rep.get("metric"), str) else None
        return float(rep["value"]), f"printed {m or 'value (metric not stated)'}", m
    return None, "the paper prints no comparable number", None


def ai_side(block: dict | None) -> tuple[float | None, str]:
    if not block:   # no AI result for this effect: the cause is not known here
        return None, "not available"
    if block.get("status") != "computed" or not isinstance(block.get("value"), (int, float)):
        return None, block.get("reason") or block.get("status") or "not available"
    cells = block.get("cells") or {}
    parts = []
    for name, c in cells.items():
        if "k" in c and "n" in c:
            parts.append(f"{name} {c['k']}/{c['n']}")
        elif "mean" in c:
            parts.append(f"{name} mean {_num(c['mean'])} (n {c.get('n', '?')})")
    return float(block["value"]), " vs ".join(parts) or f"n {block.get('n', '?')}"


def citations(value):
    """The protocol schema permits a cite, a list, or a named map. Keep every reference."""
    if isinstance(value, list):
        return [cite for child in value for cite in citations(child)]
    if isinstance(value, dict):
        if "source" in value or "page" in value:
            return [value]
        return [cite for child in value.values() for cite in citations(child)]
    return []


def rows(protocol: dict, effects: dict) -> list[dict]:
    an = protocol.get("analysis") or {}
    defs = list(an.get("effects") or []) + list(an.get("effects_means") or [])
    pooled = effects.get("pooled")
    if not pooled:
        seeds = effects.get("per_seed") or {}
        pooled = seeds[sorted(seeds)[0]] if len(seeds) == 1 else []
    blocks = {b.get("effectId"): b for b in pooled or []}
    out = []
    for e in defs:
        block = blocks.get(e.get("id")) or {}
        a, awhy = ai_side(block)
        h, hwhy, hmetric = human_side(e, block.get("metric"))
        directional = e.get("direction_claimed") is not False and not e.get("suspect") and not e.get("direction_unresolved")
        # Like with like only (review 2, S8): an odds ratio or a d is never read by sign against a difference.
        comparable = hmetric is not None and hmetric == block.get("metric") and hmetric not in UNSIGNED
        same = None if h is None or a is None or not directional or not comparable or h == 0 else (a > 0) == (h > 0) and a != 0
        # Why a comparison was skipped, only as established here (never guessed): the words follow these codes.
        skip = None if same is not None else (
            "no_human" if h is None else "no_ai" if a is None
            else "metric_differs" if isinstance(hmetric, str) and hmetric.strip() and isinstance(block.get("metric"), str)
                and block["metric"].strip() and hmetric != block["metric"]
            else "metric_unknown" if not (isinstance(hmetric, str) and hmetric.strip())
            else "no_direction_claimed" if e.get("direction_claimed") is False
            else "unsigned" if hmetric in UNSIGNED or block.get("metric") in UNSIGNED
            # `suspect` marks a printed value the checks found implausible (hsenv checks.py); say "inconsistent" only
            # when its own note says so, else a neutral "flagged by the checks".
            else "inconsistent" if e.get("suspect") and INCONSISTENT.search(str(e.get("suspect")))
            else "flagged" if e.get("suspect") or e.get("direction_unresolved")
            else "zero_human" if h == 0 else "other")
        # "different metric" only when both sides state a metric and they differ (an unsigned or unstated metric is not).
        why = "different metric" if skip == "metric_differs" else None
        out.append({"effect": e.get("id"), "metric": block.get("metric") or (e.get("compute") or {}).get("op"),
                    "human_metric": hmetric, "human": h, "human_from": hwhy, "ai": a, "ai_from": awhy,
                    "same_direction": same, "not_compared": why, "skip": skip,
                    "cites": citations((e.get("reported") or {}).get("cite")),
                    "page": None})
    return out


def official(run: dict) -> bool:
    """hsenv.score's rule: pass/fail only when the AI n equals the human analysed n in every arm; and never when
    participants saw wording that is not the exact published text (approximate, supplied or reconstructed)."""
    return ((run.get("evaluation") or {}).get("plan") or {}).get("official") is True and not wording(run)


def wording(run: dict) -> dict:
    """{approx, user, reconstructed} counts of a published study's run whose wording was not all exact ({} else)."""
    w = (run.get("app") or {}).get("originalWording")
    return w if isinstance(w, dict) and any(int(v or 0) for v in w.values()) else {}


def unverified_n(run: dict) -> list:
    """Arms whose human n is the printed n_paper with no structured n_analysed: an official verdict is then a
    verdict on an unverified human n (hsenv.score labels it so)."""
    return list(((run.get("evaluation") or {}).get("plan") or {}).get("n_unverified_arms") or [])


def direction_reward(run: dict) -> dict | None:
    rewards = (run.get("evaluation") or {}).get("rewards")
    if not isinstance(rewards, dict):
        return None
    return next((v for k, v in sorted(rewards.items()) if k.startswith("direction_match") and isinstance(v, dict)), None)


def outcome(table: list[dict], run: dict | None = None, partial: bool = False) -> str:
    """The Simulation tab's headline, following hsenv.score (review 3, M1): a partial run is not_ready; a
    non_official run has values only, so a neutral "unknown" (Finished); an official run takes the verdict of the
    engine's direction reward, worded in the tab as direction agreement (agree / disagree), never as "showed the
    effect". The sign table on the page is a reading aid and never sets the headline."""
    if partial:
        return "not_ready"
    run = run or {}
    # A direction verdict only on the strict official comparison (official plan, verified human n, complete run);
    # otherwise the neutral "Finished": the headline never says more than the text (UX re-check).
    if not official(run) or unverified_n(run):
        return "unknown"
    # The headline follows the same per-comparison direction count as the paragraph (UX round 3):
    #   every comparison in the paper's direction, engine check passed  -> same
    #   every comparison in the paper's direction, engine check failed  -> same_ns (failed on significance only)
    #   some in the paper's direction, some not                         -> mixed (k of n)
    #   none in the paper's direction                                   -> differs
    judged = [r["same_direction"] for r in table if r["same_direction"] is not None]
    if not judged:
        return "unknown"
    same = sum(1 for x in judged if x)
    if same == len(judged):
        passed = (direction_reward(run) or {}).get("passed")
        return "same" if passed else "same_ns"
    return "differs" if same == 0 else "mixed"


# Plain words for the page, in the app's language (review: researchers read this first; code strings stay under
# "Technical details").
TEXT = {
    "en": {
        "banner": "Simulation with AI participants — not data from people. A comparison with the paper's printed numbers, not a leaderboard.",
        "partial_banner": "Partial run: not the planned number of participants.",
        "finished": "{done} of {planned} AI participants finished the study.",
        "partial": "Only part of the planned run finished, so this is not the planned comparison.",
        "why_calls": "Why: {failedCalls} model calls failed.", "why_cap": "Why: the run used up its approved model limit.",
        "why_unfinished": "Why: some participants did not finish.", "run_again": "Next: press Run simulation to run it again.",
        "directions": "In {same} of {compared} comparisons the AI participants differed in the same direction as the people in the paper.",
        "no_directions": "No result could be compared in direction with the paper.",
        "official": "Official comparison: the sample size matches the paper's analysed sample in every condition.",
        "unofficial": "Unofficial comparison: values only, no pass or fail.",
        "unverified": "The paper's sample size is taken as printed and has not been checked yet.",
        "caveat": "AI participants are not people: this is a simulation and a comparison with the paper's printed numbers, not a ranking.",
        "wording": "Not all wording was the exact published text: {approx} passage(s) came from your copy of the paper and may contain reading errors, {user} you supplied, {reconstructed} reconstructed. So this comparison is unofficial.",
        "col_what": "What was compared", "col_people": "People in the paper", "col_ai": "AI participants in this run",
        "col_dir": "Direction", "none": "The study defines no results to compare.",
        "same": "same direction", "opposite": "opposite direction", "nodiff": "no difference",
        "not_compared": "not compared", "different": "not compared (measured differently)",
        "note": "Each value is the difference between the two conditions compared (a difference in proportions or in means). The people column is the paper's printed numbers; the AI column comes from this run.",
        "prop": "difference in proportions", "mean": "difference in means", "diff": "difference",
        "vs": "vs", "mean_word": "mean", "not_available": "not available", "no_number": "the paper prints no comparable number", "not_computed": "not computed",
        "tech": "Technical details", "what_ran": "What ran", "scores": "Scores",
        "how_many": "exactly the approved number per condition: participants the study excludes are scored by its rules and not replaced, so the run stays within its approved model use",
        "baseline": "the random baseline the scores compare against was played without a model and is kept inside this run folder",
        "findings": "What this run found",
        "mark_no_human": "not compared (the paper prints no comparable number)", "mark_no_ai": "not available (see Technical details)",
        "f_same": "{name}: the AI participants differed in the same direction as the people in the paper.",
        "f_opposite": "{name}: the AI participants differed in the opposite direction from the people in the paper.",
        "f_nodiff": "{name}: the AI participants showed no difference between the conditions.",
        "f_no_human": "{name}: not compared, because the paper prints no comparable number.",
        "f_no_ai": "{name}: not compared; the AI result is not available (see Technical details).",
        "f_metric": "{name}: not compared, because the paper and this run measure it differently.",
        "f_no_claim": "{name}: not compared, because the study does not claim a direction for it.",
        "f_unsigned": "{name}: not compared in direction, because this measure has no direction.",
        "f_flagged": "{name}: not compared; flagged by the checks (see Technical details).",
        "f_inconsistent": "{name}: not compared, because the paper's printed numbers for this effect look inconsistent.",
        "f_zero_human": "{name}: not compared in direction, because the paper's difference is zero.",
        "f_other": "{name}: not compared (see Technical details).",
    },
    "zh": {
        "banner": "AI 参与者的模拟实验——不是真人数据。这是与论文印出数字的比较，不是排行榜。",
        "partial_banner": "部分运行：参与者人数没有达到计划。",
        "finished": "{planned} 名 AI 参与者中有 {done} 名完成了研究。",
        "partial": "只完成了计划中的一部分，所以这不是计划中的比较。",
        "why_calls": "原因：{failedCalls} 次模型调用失败。", "why_cap": "原因：运行用完了批准的模型用量。",
        "why_unfinished": "原因：有参与者没有完成。", "run_again": "下一步：点击“运行模拟”重新运行。",
        "directions": "在 {compared} 项比较中，有 {same} 项 AI 参与者的差异方向与论文中的人类参与者相同。",
        "no_directions": "没有可以与论文比较方向的结果。",
        "official": "正式比较：每个条件的样本量都与论文分析的样本量一致。",
        "unofficial": "非正式比较：只给出数值，不判定通过与否。",
        "unverified": "样本量按论文印出的数字，尚未核对。",
        "caveat": "AI 参与者不是真人：这是模拟实验，以及与论文印出数字的比较，不是排名。",
        "wording": "并非所有措辞都是原文：{approx} 段取自你手中的论文副本，可能有识别错误；{user} 段由你提供；{reconstructed} 段为重构。因此这是非正式比较。",
        "col_what": "比较的内容", "col_people": "论文中的人类参与者", "col_ai": "本次运行的 AI 参与者",
        "col_dir": "方向", "none": "这项研究没有定义可比较的结果。",
        "same": "方向相同", "opposite": "方向相反", "nodiff": "没有差异",
        "not_compared": "未比较", "different": "未比较（测量方式不同）",
        "note": "每个数值都是两个条件之间的差（比例之差或均值之差）。人类一栏是论文印出的数字；AI 一栏来自本次运行。",
        "prop": "比例之差", "mean": "均值之差", "diff": "差值",
        "vs": "对", "mean_word": "均值", "not_available": "无可用结果", "no_number": "论文没有印出可比较的数字", "not_computed": "未能计算",
        "tech": "技术细节", "what_ran": "运行内容", "scores": "评分",
        "how_many": "每个条件正好是批准的人数：研究排除的参与者按研究规则计分、不补人，因此运行不会超出批准的模型用量",
        "baseline": "评分对照的随机基线不用模型生成，保存在本次运行文件夹内",
        "findings": "本次运行的发现",
        "mark_no_human": "未比较（论文没有印出可比较的数字）", "mark_no_ai": "无可用结果（见技术细节）",
        "f_same": "{name}：AI 参与者的差异方向与论文中的人相同。",
        "f_opposite": "{name}：AI 参与者的差异方向与论文中的人相反。",
        "f_nodiff": "{name}：AI 参与者在各条件之间没有差异。",
        "f_no_human": "{name}：未比较，因为论文没有印出可比较的数字。",
        "f_no_ai": "{name}：未比较；没有可用的 AI 结果（见技术细节）。",
        "f_metric": "{name}：未比较，因为论文和本次运行的测量方式不同。",
        "f_no_claim": "{name}：未比较，因为研究没有为它声明方向。",
        "f_unsigned": "{name}：未比较方向，因为这种测量没有方向。",
        "f_flagged": "{name}：未比较；被检查标记（见技术细节）。",
        "f_inconsistent": "{name}：未比较，因为论文为这项结果印出的数字看起来不一致。",
        "f_zero_human": "{name}：未比较方向，因为论文中的差值为零。",
        "f_other": "{name}：未比较（见技术细节）。",
    },
}


def lang_of(lang) -> str:
    return "zh" if str(lang or "").lower().startswith("zh") else "en"


def facts(table: list[dict], run: dict, partial: bool) -> dict:
    """The structured summary the Simulation tab turns into words in the app's language."""
    p = run.get("participants") or {}
    app = run.get("app") or {}
    judged = [r for r in table if r["same_direction"] is not None]
    unverified = bool(unverified_n(run))
    return {"done": int(app.get("valid", p.get("completed", 0)) or 0), "planned": int(app.get("planned", p.get("records", 0)) or 0),
            "same": sum(1 for r in judged if r["same_direction"]), "compared": len(judged),
            # "official" only when the engine's plan is official, the paper's n is verified and the run is complete
            "official": bool(official(run) and not unverified and not partial), "unverified": unverified, "partial": bool(partial),
            "failedCalls": int(app.get("failed_calls") or 0), "tokenCap": bool(app.get("token_cap")),
            "engineDirection": (direction_reward(run) or {}).get("passed"),
            # only for a published study whose wording was not all exact
            **({"wording": {k: int(wording(run).get(k) or 0) for k in ("approx", "user", "reconstructed")}} if wording(run) else {})}


def paragraph(table: list[dict], run: dict, partial: bool = False, lang: str = "en") -> str:
    T, f = TEXT[lang_of(lang)], facts(table, run, partial)
    why = (T["why_cap"] if f["tokenCap"] else T["why_calls"] if f["failedCalls"] else T["why_unfinished"]).format(**f)
    parts = [T["finished"].format(**f), T["partial"] if partial else "", why if partial else "", T["run_again"] if partial else "",
             T["directions"].format(**f) if f["compared"] else T["no_directions"],
             "" if partial else T["official"] if f["official"] else T["unofficial"],
             T["unverified"] if f["unverified"] else "", T["wording"].format(**f["wording"]) if f.get("wording") else "", T["caveat"]]
    return ("" if lang_of(lang) == "zh" else " ").join(x for x in parts if x)


def _esc(v) -> str:
    return html.escape(str(v))


TECH = {
    "en": {"scores": "Scores", "none": "the engine did not score this run",
           "official": "official comparison (official plan, verified human n, complete run)",
           "unofficial": "unofficial comparison: values only, no pass or fail",
           "unverified": "human n unverified in %s (printed n, no analysed n)", "basis": "human n basis: ",
           "reward": "Reward", "value": "Value", "items": "Items", "labels": "Labels", "nc": "not computable",
           "no_verdict_partial": "no verdict (partial run)", "no_verdict": "no verdict", "passed": "passed",
           "not_passed": "not passed", "scored": "{a} scored, {b} not computable", "text": "The engine's text report",
           "unofficial_flag": "unofficial", "official_flag": "official", "itt_unchecked": "intention-to-treat not checked",
           "itt_na": "intention-to-treat not applicable", "view": "view: ", "code": "engine code",
           "reason": "engine reason", "scope": "offline report, not a leaderboard"},
    "zh": {"scores": "评分", "none": "引擎没有为本次运行评分",
           "official": "正式比较（正式计划、样本量已核对、运行完整）",
           "unofficial": "非正式比较：只给出数值，不判定通过与否",
           "unverified": "以下条件的人类样本量未核对：%s（论文印出的数字，没有分析样本量）", "basis": "人类样本量来源：",
           "reward": "评分项", "value": "数值", "items": "项目", "labels": "标注", "nc": "无法计算",
           "no_verdict_partial": "不判定（部分运行）", "no_verdict": "不判定", "passed": "通过",
           "not_passed": "未通过", "scored": "已计分 {a} 项，{b} 项无法计算", "text": "引擎的文字报告",
           "unofficial_flag": "非正式", "official_flag": "正式", "itt_unchecked": "未检查意向治疗分析",
           "itt_na": "不适用意向治疗分析", "view": "视角：", "code": "引擎代码",
           "reason": "引擎说明", "scope": "离线报告，不是排行榜"},
}


REWARD_NAMES = {
    "en": {"significance_match": "Significance agreement", "direction_match": "Direction agreement",
           "effect_gap": "Size of the difference", "within_human_range": "Within the human range",
           "human_noise_score": "Closeness given human variation", "spread_check": "Spread of answers",
           "validity": "Completed, not excluded", "loglik": "Fit to individual human answers"},
    "zh": {"significance_match": "显著性一致", "direction_match": "方向一致", "effect_gap": "差异大小",
           "within_human_range": "在人类范围内", "human_noise_score": "考虑人类波动的接近程度",
           "spread_check": "回答的离散程度", "validity": "完成且未被排除", "loglik": "与个体人类回答的拟合"},
}
STATUS = {"en": {"scored": "scored", "not_computable": "not computable", "agent_side_failed": "not computable on the AI side"},
          "zh": {"scored": "已计分", "not_computable": "无法计算", "agent_side_failed": "AI 一侧无法计算"}}


# What each score measures, in one line (the reader's question, not the engine's).
REWARD_MEANING = {
    "en": {"significance_match": "Whether the AI participants show a reliable difference where the paper did.",
           "direction_match": "Whether the AI participants differ in the same direction as the people in the paper.",
           "effect_gap": "How far the AI difference is from the paper's difference.",
           "within_human_range": "Whether the AI result lies within the range the paper's numbers allow.",
           "human_noise_score": "How close the AI result is, allowing for the variation among people.",
           "spread_check": "Whether the AI answers vary as much as people's answers did.",
           "validity": "The share of AI participants who completed the study and were not excluded by its rules.",
           "loglik": "How well the AI participants predict each person's own answers."},
    "zh": {"significance_match": "论文中有可靠差异的地方，AI 参与者是否也有。",
           "direction_match": "AI 参与者的差异方向是否与论文中的人相同。",
           "effect_gap": "AI 的差异与论文的差异相差多少。",
           "within_human_range": "AI 的结果是否落在论文数字允许的范围内。",
           "human_noise_score": "考虑到人与人之间的波动，AI 的结果有多接近。",
           "spread_check": "AI 回答的离散程度是否与人的回答相当。",
           "validity": "完成研究且未被研究规则排除的 AI 参与者所占的比例。",
           "loglik": "AI 参与者能多好地预测每个人自己的回答。"},
}

# The engine's reasons for a score it could not compute, in plain words (first match wins; the raw reason stays under
# "Engine codes"). The words say why, never more than the engine said.
PLAIN_REASONS = [
    ("needs individual human data", {
        "en": "Each person's answers from the original study are not available here, so this score cannot be computed.",
        "zh": "这里没有原研究中每个人的回答，所以无法计算这一项。"}),
    ("no printed human sd", {
        "en": "The paper does not print how much people's answers varied (the SD).",
        "zh": "论文没有印出人的回答的离散程度（标准差）。"}),
    ("no human value", {"en": "The paper prints no comparable number for this result.", "zh": "论文没有为这项结果印出可比较的数字。"}),
    ("no human direction", {"en": "The paper does not say in which direction this result went.", "zh": "论文没有说明这项结果的方向。"}),
    ("no baseline", {"en": "The random comparison run was not available.", "zh": "没有可用的随机对照运行。"}),
    ("uninformative without a floor", {
        "en": "The paper's own result is too uncertain to compare against.", "zh": "论文本身的结果不确定性太大，无法用来比较。"}),
    ("human side alone", {
        "en": "The paper's own result is too uncertain to compare against.", "zh": "论文本身的结果不确定性太大，无法用来比较。"}),
    ("no planned agent n", {
        "en": "The paper does not print its group sizes, so the expected variation cannot be estimated.",
        "zh": "论文没有印出各组人数，无法估计预期的波动。"}),
    ("agent_side_failed", {
        "en": "The AI participants' answers for this result could not be analysed.", "zh": "这项结果中 AI 参与者的回答无法分析。"}),
    ("no agent", {"en": "There were no usable AI answers for this result.", "zh": "这项结果没有可用的 AI 回答。"}),
    ("no comparable arm", {
        "en": "No condition had enough varied answers to compare.", "zh": "没有任何条件有足够且有变化的回答可以比较。"}),
    ("has no sign", {"en": "This kind of measure has no direction to compare.", "zh": "这类测量没有可比较的方向。"}),
    ("analysed agent n", {
        "en": "Too few AI answers remained after the study's exclusions.", "zh": "按研究规则排除后，剩下的 AI 回答太少。"}),
]


def plain_reason(reason: str, lang: str = "en") -> str:
    low = str(reason or "").lower()
    for key, words in PLAIN_REASONS:
        if key in low:
            return words[lang_of(lang)]
    return "The engine could not compute this score for the reason under Engine codes." if lang_of(lang) == "en" \
        else "引擎无法计算这一项，原因见“引擎代码”。"


CARD = {
    "en": {"title": "How closely the AI matched the paper", "lead": "Each score compares this run with the paper's printed numbers.",
           "computed": "{a} of {n} results scored", "nc_title": "Could not be computed", "codes": "Engine codes",
           "score": "Score", "result": "Result", "basis": "Based on"},
    "zh": {"title": "AI 与论文的接近程度", "lead": "每一项都把本次运行与论文印出的数字比较。",
           "computed": "{n} 项结果中有 {a} 项计分", "nc_title": "无法计算的项", "codes": "引擎代码",
           "score": "评分项", "result": "结果", "basis": "依据"},
}


def scores_card(run: dict, rewards: dict | None, partial: bool = False, lang: str = "en") -> str:
    """The engine's scores (hsenv.score.summarize, as run_study writes them in run.json evaluation.rewards), in plain
    words: the scores that were computed, with what each measures and its verdict (only on a strict official run);
    the scores that could not be computed, with the reason in plain words; every engine code, raw reason and label
    (offline_report, official or not, unverified human n, intention-to-treat, view) under a collapsed "Engine codes".
    Nothing is recomputed here."""
    L = lang_of(lang)
    X, C = TECH[L], CARD[L]
    ev = (run.get("evaluation") or {})
    summary = ev.get("rewards")
    if not isinstance(summary, dict):
        why = summary if isinstance(summary, str) else X["none"]
        return f'<div class="hs-card"><h2 class="hs-h2">{_esc(C["title"])}</h2><p class="hs-sub">{_esc(why)}</p></div>'
    plan = ev.get("plan") or {}
    basis = plan.get("human_n_basis") or {}
    # "official" only on the strict definition: official plan, verified human n, complete run (UX re-check).
    strict = bool(plan.get("official")) and not plan.get("n_unverified_arms") and not partial and not wording(run)
    head = [X["official"] if strict else X["unofficial"]]
    if plan.get("n_unverified_arms"):
        head.append(X["unverified"] % ", ".join(map(str, plan["n_unverified_arms"])))
    trs, missing, codes = [], [], []
    for rid, r in summary.items():
        if not isinstance(r, dict):
            continue
        base = rid.rsplit("-", 1)[0]
        name = REWARD_NAMES[L].get(base, base.replace("_", " "))
        meaning = REWARD_MEANING[L].get(base, "")
        reasons = r.get("reasons") or {}
        nc = int(r.get("not_computable") or 0)
        scored = r.get("n_scored")
        verdict = (X["no_verdict_partial"] if partial else X["no_verdict"] if r.get("passed") is None or not strict
                   else X["passed"] if r.get("passed") else X["not_passed"])
        flags = [x for x in (X["scope"], X["official_flag"] if strict else X["unofficial_flag"],
                             X["itt_unchecked"] if r.get("itt_unchecked") else None,
                             X["itt_na"] if r.get("itt_not_applicable") else None) if x]
        raw_why = "; ".join(f"{k} ({n})" for k, n in reasons.items()) if reasons else ""
        status = STATUS[L].get(str(r.get("status") or ""), str(r.get("status") or ""))
        codes.append(f'<li><code class="hs-code">{_esc(X["code"])}: {_esc(rid)}</code> · {_esc(status)} · {_esc(verdict)}'
                     f' · {_esc(X["scored"].format(a=scored if scored is not None else "—", b=nc))}'
                     f'{"<br><code class=hs-code>" + _esc(X["reason"]) + ": " + _esc(raw_why) + "</code>" if raw_why else ""}'
                     f'<br><span class="hs-sub">{_esc(" · ".join(flags))}</span></li>')
        plain = sorted({plain_reason(k, L) for k in reasons}) if reasons else []
        if r.get("value") is None:
            missing.append(f'<li><b>{_esc(name)}</b> — {_esc(" ".join(plain) or plain_reason(str(r.get("status") or ""), L))}</li>')
            continue
        items = C["computed"].format(a=scored, n=scored + nc) + "." if isinstance(scored, int) else ""
        note = (" " + " ".join(plain)) if nc and plain else ""
        shown_verdict = verdict if strict or partial else ""
        trs.append(f'<tr><td><b>{_esc(name)}</b><br><span class="hs-sub">{_esc(meaning)}</span></td>'
                   f'<td>{_num(r.get("value"))}{"<br><span class=hs-sub>" + _esc(shown_verdict) + "</span>" if shown_verdict else ""}</td>'
                   f'<td><span class="hs-sub">{_esc((items + note).strip())}</span></td></tr>')
    text = ev.get("text_report")
    pre = (f'<details><summary class="hs-sub" data-hs-control="reward-details" data-hs-action="toggle" data-hs-kind="boolean">{X["text"]}</summary><pre>{_esc(chr(10).join(map(str, text)))}</pre></details>'
           if isinstance(text, list) and text and strict else "")   # its lines carry passed=…: only on a strict official run
    basis_line = (f'<p><code class="hs-code">{_esc(X["code"])}: {_esc(X["basis"] + ", ".join(f"{k} {v}" for k, v in sorted(basis.items())))}</code></p>'
                  if basis else "")
    table = (f'<table class="hs-results"><thead><tr><th>{C["score"]}</th><th>{X["value"]}</th><th>{C["basis"]}</th></tr></thead><tbody>'
             + "".join(trs) + '</tbody></table>') if trs else ""
    nc_block = (f'<h3 class="hs-h3">{_esc(C["nc_title"])}</h3><ul class="hs-sub">' + "".join(missing) + '</ul>') if missing else ""
    engine = (f'<details><summary class="hs-sub" data-hs-control="engine-codes" data-hs-action="toggle" data-hs-kind="boolean">{_esc(C["codes"])}</summary>'
              f'<p class="hs-sub">{_esc(X["scores"])} — {_esc(X["scope"])}. {_esc("; ".join(head))}</p>{basis_line}<ul>' + "".join(codes) + f'</ul>{pre}</details>')
    return (f'<div class="hs-card"><h2 class="hs-h2">{_esc(C["title"])}</h2>'
            f'<p class="hs-sub">{_esc(C["lead"])} {_esc(TEXT[L]["official"] if strict else TEXT[L]["unofficial"])}</p>'
            f'{table}{nc_block}{engine}</div>')


def _plain_metric(metric, T) -> str:
    return {"risk_difference": T["prop"], "proportion_difference": T["prop"], "mean_difference": T["mean"]}.get(str(metric), T["diff"])


def _plain_from(text: str, T) -> str:
    return text.replace(" vs ", " %s " % T["vs"]).replace(" mean ", " %s " % T["mean_word"]) \
        .replace("the paper prints no comparable number", T["no_number"]).replace("not computed", T["not_computed"]) \
        .replace("not available", T["not_available"])


def page(protocol: dict, run: dict, table: list[dict], rewards: dict | None, partial: bool = False, lang: str = "en") -> str:
    L = lang_of(lang)
    T = TEXT[L]
    title = (protocol.get("meta") or {}).get("title") or protocol.get("id") or "Protocol run"
    labels = {e.get("id"): e.get("label") or e.get("title") or e.get("description")
              for e in list((protocol.get("analysis") or {}).get("effects") or []) + list((protocol.get("analysis") or {}).get("effects_means") or [])
              if isinstance(e, dict)}
    trs = []
    for r in table:
        mark = ((T["different"] if r["not_compared"] else T["mark_no_human"] if r.get("skip") == "no_human"
                 else T["mark_no_ai"] if r.get("skip") == "no_ai" else T["not_compared"]) if r["same_direction"] is None
                else T["same"] if r["same_direction"] else T["nodiff"] if r["ai"] == 0 else T["opposite"])
        page_ = f' data-page="{r["page"]}"' if isinstance(r["page"], int) else ""
        refs = []
        for cite in r.get("cites", []):
            pg = cite.get("page")
            if not isinstance(pg, int) or pg < 1:
                continue
            source = ((protocol.get("meta") or {}).get("sources") or {}).get(cite.get("source"))
            file = source.get("file") if isinstance(source, dict) else None
            file_attr = f' data-file="{html.escape(file, quote=True)}"' if isinstance(file, str) else ""
            refs.append(f'<button type="button" data-page="{pg}"{file_attr}>p. {pg}</button>')
        references = " ".join(refs)
        name = labels.get(r["effect"]) or str(r["effect"]).replace("_", " ")
        trs.append(
            f'<tr><td data-program-id="{html.escape(str(r["effect"]))}"{page_}><b>{html.escape(str(name))}</b>'
            f'<br><span class="hs-sub">{html.escape(_plain_metric(r["metric"], T))}</span></td>'
            f'<td>{_num(r["human"])}<br><span class="hs-sub">{html.escape(_plain_from(r["human_from"], T))}</span> {references}</td>'
            f'<td>{_num(r["ai"])}<br><span class="hs-sub">{html.escape(_plain_from(r["ai_from"], T))}</span></td>'
            f'<td>{mark}</td></tr>')
    findings = []
    for r in table:
        name = labels.get(r["effect"]) or str(r["effect"]).replace("_", " ")
        if r["same_direction"] is True:
            key = "f_same"
        elif r["same_direction"] is False:
            key = "f_nodiff" if r["ai"] == 0 else "f_opposite"
        else:
            key = {"no_human": "f_no_human", "no_ai": "f_no_ai", "metric_differs": "f_metric", "metric_unknown": "f_other", "inconsistent": "f_inconsistent", "no_direction_claimed": "f_no_claim",
                   "unsigned": "f_unsigned", "flagged": "f_flagged", "zero_human": "f_zero_human"}.get(r.get("skip") or "", "f_other")
        findings.append("<li>" + html.escape(T[key].format(name=name)) + "</li>")
    finding_block = (f'<div class="hs-card"><h2 class="hs-h2">{html.escape(T["findings"])}</h2><ul>' + "".join(findings) + "</ul></div>") if findings else ""
    rew = scores_card(run, rewards, partial, L)
    p = run.get("participants") or {}
    f = run.get("f") or {}
    M = {"Protocol": "研究方案", "Model": "模型", "Renderer": "页面呈现", "AI participants per arm": "每个条件的 AI 参与者",
         "Seeds": "随机种子", "Completed": "完成", "Model calls": "模型调用", "Images shown to the model": "是否给模型看图片",
         "Finished": "结束时间", "How many ran": "运行人数", "Baseline": "基线", "Participants": "参与者",
         "Participant file": "参与者设定文件"} if L == "zh" else {}
    who = run.get("participants_spec") or {}
    manifest = [("Protocol", f'{protocol.get("id")} (SHA-256 {str(run.get("protocol_sha256", ""))[:16]}…)'),
                ("Model", str(f.get("model") or "")),
                ("Participants", str(who.get("summary") or ("未记录" if L == "zh" else "not recorded"))),
                *([("Participant file", f'{who["file"]} (SHA-256 {str(who.get("sha256"))[:16]}…)')] if who.get("file") else []),
                ("Renderer", ("默认" if L == "zh" else "default") + " (render.render_state)"),
                ("AI participants per arm", json.dumps(run.get("n_per_arm"))), ("Seeds", json.dumps(run.get("seeds"))),
                ("Completed", (f'{p.get("records", 0)} 名中 {p.get("completed", 0)} 名' if L == "zh" else f'{p.get("completed", 0)} of {p.get("records", 0)}')),
                ("Model calls", str(run.get("calls", 0))),
                ("Images shown to the model", ("不展示：只给文字，图片以编号和其中核实过的文字出现" if L == "zh" else "not shown: text only; images appear as ids with their verified text lines")
                 if str(f.get("images") or "").startswith("NOT shown") else str(f.get("images") or "")), ("Finished", str(run.get("finishedAt", ""))),
                ("How many ran", T["how_many"]), ("Baseline", T["baseline"] + " (.baseline-cache)")]
    man = "".join(f"<tr><td>{html.escape(M.get(k, k))}</td><td>{html.escape(v)}</td></tr>" for k, v in manifest)
    return f"""<!doctype html>
<html lang="{'zh-CN' if L == 'zh' else 'en'}">
<head>
<meta charset="utf-8">
<meta name="hs-artifact" content="protocol-report">
<title>{html.escape(title)}</title>
<link rel="stylesheet" href="hs-kit.css">
<script src="hs-kit.js"></script>
<style>
.hs-results {{ width: 100%; border-collapse: collapse; table-layout: fixed; }}
.hs-results th, .hs-results td {{ text-align: left; vertical-align: top; padding: 6px 10px 6px 0; overflow-wrap: anywhere; }}
.hs-results thead th {{ border-bottom: 1px solid var(--hs-line, #cdd7c6); }}
details.hs-card > summary {{ cursor: pointer; }}
.hs-what td:first-child {{ width: 32%; color: var(--hs-muted, #5e6e60); }}
details pre {{ white-space: pre-wrap; overflow-wrap: anywhere; font-size: 11px; }}
.hs-code {{ font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 11px; color: var(--hs-muted, #5e6e60); }}
</style>
</head>
<body>
<div class="hs-page">
<div class="hs-banner">{html.escape(T["banner"])}{(' ' + html.escape(T["partial_banner"])) if partial else ''}</div>
<h1>{html.escape(title)}</h1>
<p class="hs-sub">{html.escape(paragraph(table, run, partial, L))}</p>
{('<p class="hs-sub">' + html.escape(("参与者：" if L == "zh" else "Participants: ") + who["summary"]) + '</p>') if who.get("summary") else ''}
{finding_block}
<div class="hs-card">
<table class="hs-results">
<thead><tr><th>{T["col_what"]}</th><th>{T["col_people"]}</th><th>{T["col_ai"]}</th><th>{T["col_dir"]}</th></tr></thead>
<tbody>
{chr(10).join(trs) or '<tr><td colspan="4">%s</td></tr>' % html.escape(T["none"])}
</tbody>
</table>
<p class="hs-sub">{html.escape(T["note"])}</p>
</div>
<details class="hs-card"><summary data-hs-control="technical-details" data-hs-action="toggle" data-hs-kind="boolean">{html.escape(T["tech"])}</summary>
{rew}
<div class="hs-card"><h2 class="hs-h2">{html.escape(T["what_ran"])}</h2><table class="hs-results hs-what">{man}</table></div>
</details>
</div>
</body>
</html>
"""


def build(run_dir: Path, project: Path, partial: bool | None = None, lang: str | None = None) -> dict:
    """partial: None reads run.json (status "partial" from app_run.py). lang: the app's language (en, zh-CN);
    None reads HUMANSTUDY_LANG."""
    lang = lang_of(lang if lang is not None else os.environ.get("HUMANSTUDY_LANG"))
    run_dir, project = Path(run_dir), Path(project)
    run = json.loads((run_dir / "run.json").read_text(encoding="utf-8"))
    raw = (project / "protocol.json").read_bytes()
    sha = hashlib.sha256(raw).hexdigest()
    if run.get("protocol_sha256") != sha:
        raise SystemExit("protocol.json is not the protocol this run used; no report was written")
    protocol = json.loads(raw.decode("utf-8"))
    effects = json.loads((run_dir / "effects.json").read_text(encoding="utf-8"))
    rewards = json.loads((run_dir / "rewards.json").read_text(encoding="utf-8")) if (run_dir / "rewards.json").is_file() else None
    table = rows(protocol, effects)
    if partial is None:
        partial = run.get("status") == "partial"
    # The kit beside this code first: the app's trusted copy when the app started the run (<code>/artifact-kit),
    # the project's installed kit otherwise (.opencode/artifact-kit, also beside .opencode/skills/run).
    kit = next((k for k in (HERE.parent.parent / "artifact-kit", project / ".opencode" / "artifact-kit") if (k / "inline.py").is_file()),
               project / ".opencode" / "artifact-kit")
    sys.path.insert(0, str(kit))
    import inline as kit_inline
    out = kit_inline.inline(page(protocol, run, table, rewards, partial, lang), None, (protocol, sha))
    problems, _ = kit_inline.check(out, None, protocol)
    if problems:
        raise SystemExit("results page failed the artifact checks: " + "; ".join(problems))
    (run_dir / "results.html").write_text(out, encoding="utf-8")
    f = facts(table, run, partial)
    summary = {"outcome": outcome(table, run, partial), "official": f["official"], "facts": f,
               "paragraph": paragraph(table, run, partial, "en"), "paragraph_zh": paragraph(table, run, partial, "zh"),
               "partial": partial, "model": (run.get("f") or {}).get("model"),
               "perCondition": max((run.get("n_per_arm") or {0: 0}).values()), "calls": run.get("calls", 0),
               "route": "protocol", "scope": REPORT_SCOPE}
    (run_dir / "summary.json").write_text(json.dumps(summary, indent=1, ensure_ascii=False) + "\n", encoding="utf-8")
    return summary


if __name__ == "__main__":
    if len(sys.argv) != 2:
        raise SystemExit(__doc__.split("\n\n")[1])
    run_dir = Path(sys.argv[1]).resolve()
    print(json.dumps(build(run_dir, run_dir.parents[2]), ensure_ascii=False))
