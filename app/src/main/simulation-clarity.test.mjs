// 0.8.12: the Simulation tab and results page speak in the study's own names and plain words.
import { build } from 'esbuild'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath, pathToFileURL } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const python = ['python3.12', 'python3.13', 'python3.11'].find((p) => spawnSync(p, ['-c', 'import sys; assert sys.version_info >= (3, 10)']).status === 0)

test('arm list: labels, reason fallbacks, bounded with a count of the rest', async () => {
  const out = mkdtempSync(join(tmpdir(), 'arms-'))
  try {
    await build({ entryPoints: [join(here, 'package-readiness.ts')], bundle: true, platform: 'node', format: 'esm', outfile: join(out, 'p.mjs'), logLevel: 'error', external: ['electron'] })
    const { protocolArmList } = await import(pathToFileURL(join(out, 'p.mjs')).href)
    const arms = [
      { id: 'a', label: 'Study 1: story A', runnable: false, why: 'Missing from the source: story A wording' },
      { id: 'b', label: 'Study 1: story B', runnable: false, reason: 'by reason' },
      { id: 'c', runnable: false, not_runnable_reason: 'by not_runnable_reason' },
      { id: 'a', label: 'duplicate id ignored' },
      ...Array.from({ length: 62 }, (_, i) => ({ id: 'r' + i, label: 'Run ' + i })),
      { id: 'late', label: 'Late blocked', runnable: false, why: 'x' },
    ]
    writeFileSync(join(out, 'protocol.json'), JSON.stringify({ arms }))
    const { arms: list, runnableMore, blockedMore } = await protocolArmList(out)
    assert.equal(list.length, 60)
    assert.deepEqual([runnableMore, blockedMore], [5, 1], 'the rest is counted by kind, never dropped silently')
    assert.deepEqual(list.slice(0, 3).map((a) => [a.label, a.runnable, a.why]), [
      ['Study 1: story A', false, 'Missing from the source: story A wording'], ['Study 1: story B', false, 'by reason'], ['c', false, 'by not_runnable_reason']])
    assert.equal(list[3].why, undefined, 'a runnable group has no reason')
  } finally { rmSync(out, { recursive: true, force: true }) }
})

test('results page: findings only state what was established; scores in plain words; escaped; zh', { skip: !python }, () => {
  const script = `
import sys, json; sys.path.insert(0, ${JSON.stringify(join(here, '../../../pack/skills/run'))}); import protocol_report as P
eff = lambda i, **k: {"id": i, "label": k.pop("label", i), "contrast": {"treatment": "t", "reference": "r"}, **k}
protocol = {"id": "p", "meta": {"title": "T"}, "analysis": {"effects": [
  eff("flag", suspect=True, reported={"value": 0.2, "metric": "risk_difference"}),
  eff("incons", suspect="printed values implausible: duplicated column", reported={"value": 0.2, "metric": "risk_difference"}),
  eff("unres", direction_unresolved=True, reported={"value": 0.2, "metric": "risk_difference"}),
  eff("noai", reported={"value": 0.2, "metric": "risk_difference"}),
  eff("nometric", reported={"value": 0.2}),
  eff("emptymetric", reported={"value": 0.2, "metric": ""}),
  eff("typoname", suspect="typo in author name", reported={"value": 0.2, "metric": "risk_difference"}),
  eff("typocol", suspect="typo in the printed value of column 3", reported={"value": 0.2, "metric": "risk_difference"}),
  eff("uns", reported={"value": 0.3, "metric": "phi"}),
  eff("nohum"), eff("noclaim", direction_claimed=False, reported={"value": 0.2, "metric": "risk_difference"}),
  eff("esc", label="<script>x</script>", reported={"value": 0.2, "metric": "risk_difference"})]}}
blk = lambda i, m="risk_difference": {"effectId": i, "status": "computed", "value": 0.1, "metric": m, "cells": {}}
effects = {"pooled": [blk("emptymetric"), blk("typoname"), blk("typocol"), blk("flag"), blk("incons"), blk("unres"), blk("nometric"), blk("uns", "phi"), blk("nohum"), blk("noclaim"), blk("esc")]}
table = P.rows(protocol, effects)
run = {"evaluation": {"plan": {"official": False}, "rewards": {
  "loglik-v0": {"value": None, "not_computable": 1, "reasons": {"needs individual human data (Kind B, §8.4); not available in this sandbox": 1}},
  "validity-v0": {"value": 1.0}}}}
print(json.dumps({"en": P.page(protocol, run, table, None), "zh": P.page(protocol, run, table, None, lang="zh-CN")}))`
  const r = spawnSync(python, ['-B', '-c', script], { encoding: 'utf8' })
  assert.equal(r.status, 0, r.stderr)
  const { en, zh } = JSON.parse(r.stdout)
  const front = en.split('data-hs-control="technical-details"')[0]
  assert.match(front, /flag: not compared; flagged by the checks \(see Technical details\)\./)
  assert.match(front, /unres: not compared; flagged by the checks/)
  assert.match(front, /incons: not compared, because the paper(?:'|&#x27;)s printed numbers for this effect look inconsistent\./)
  assert.match(front, /noai: not compared; the AI result is not available \(see Technical details\)\./)
  assert.match(front, /nometric: not compared \(see Technical details\)\./, 'an unstated metric is not called "different"')
  assert.match(front, /emptymetric: not compared \(see Technical details\)\./, 'an empty metric is not called "different"')
  assert.match(front, /typoname: not compared; flagged by the checks/, 'a typo elsewhere is not an inconsistent number')
  assert.match(front, /typocol: not compared, because the paper(?:'|&#x27;)s printed numbers for this effect look inconsistent/)
  assert.ok(!/uncertain/.test(front))
  assert.match(front, /not available \(see Technical details\)/, 'table: a missing AI result is neutral')
  assert.match(front, /not compared \(the paper prints no comparable number\)/, 'table: a missing human number says so')
  assert.equal((front.match(/measured differently/g) || []).length, 0)
  assert.match(front, /uns: not compared in direction, because this measure has no direction\./)
  assert.ok(!/measure it differently/.test(front), 'matching unsigned metrics are not "measured differently"')
  assert.match(front, /nohum: not compared, because the paper prints no comparable number\./)
  assert.match(front, /noclaim: not compared, because the study does not claim a direction for it\./)
  assert.ok(!en.includes('<script>x</script>') && en.includes('&lt;script&gt;x&lt;/script&gt;'), 'labels are escaped')
  assert.match(en, /Each person(?:'|&#x27;)s answers from the original study are not available here, so this score cannot be computed\./)
  assert.ok(!/paper reports only group results/.test(en))
  assert.match(en, /completed the study and were not excluded by its rules/)
  assert.ok(!/— of —|undefined of/.test(en), 'no score line without a scored count')
  assert.match(zh, /本次运行的发现/)
  assert.match(zh, /被检查标记（见技术细节）/)
  assert.match(zh, /论文为这项结果印出的数字看起来不一致/)
  assert.match(zh, /这里没有原研究中每个人的回答/)
})

test('material gaps: the build gap labels, or material words in en/zh; never model or allowance problems', async () => {
  const out = mkdtempSync(join(tmpdir(), 'gap-'))
  try {
    await build({ entryPoints: [join(here, '../shared/material-gap.ts')], bundle: true, platform: 'node', format: 'esm', outfile: join(out, 'g.mjs'), logLevel: 'error' })
    const { isMaterialGap } = await import(pathToFileURL(join(out, 'g.mjs')).href)
    for (const yes of ['Original story wording is missing (source_unavailable).', 'not_reported', 'The questionnaire is in the supplement',
      'Prompt and story wording for the LLM condition are missing', '论文中没有原文', '缺少问卷材料'])
      assert.equal(isMaterialGap(yes), true, yes)
    for (const no of ['The model is unavailable', 'Hosted allowance exhausted', 'runtime not installed', '模型不可用', '下载问卷材料超时', '引擎出错', '预算不足', '密钥无效', '', undefined])
      assert.equal(isMaterialGap(no), false, String(no))
  } finally { rmSync(out, { recursive: true, force: true }) }
})

test('plan groups: the capped list plus its count, never every id plus a count', async () => {
  const out = mkdtempSync(join(tmpdir(), 'groups-'))
  try {
    await build({ entryPoints: [join(here, '../shared/protocol-arms.ts')], bundle: true, platform: 'node', format: 'esm', outfile: join(out, 'a.mjs'), logLevel: 'error' })
    const { shownGroups } = await import(pathToFileURL(join(out, 'a.mjs')).href)
    const list = Array.from({ length: 60 }, (_, i) => ({ id: 'r' + i, label: 'R' + i, runnable: i !== 0 }))
    const all = Array.from({ length: 70 }, (_, i) => 'r' + i).filter((id) => id !== 'r0')
    const s = shownGroups(list, all, 10)
    assert.equal(s.ids.length + s.more, all.length, 'each runnable group counted once')
    assert.deepEqual(shownGroups([], ['a', 'b'], 7), { ids: ['a', 'b'], more: 0 })
  } finally { rmSync(out, { recursive: true, force: true }) }
})
