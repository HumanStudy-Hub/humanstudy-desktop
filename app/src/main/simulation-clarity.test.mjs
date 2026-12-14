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
    ]
    writeFileSync(join(out, 'protocol.json'), JSON.stringify({ arms }))
    const { arms: list, more } = await protocolArmList(out)
    assert.equal(list.length, 60)
    assert.equal(more, 5, 'the rest is counted, never dropped silently')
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
  eff("uns", reported={"value": 0.3, "metric": "phi"}),
  eff("nohum"), eff("noclaim", direction_claimed=False, reported={"value": 0.2, "metric": "risk_difference"}),
  eff("esc", label="<script>x</script>", reported={"value": 0.2, "metric": "risk_difference"})]}}
blk = lambda i, m="risk_difference": {"effectId": i, "status": "computed", "value": 0.1, "metric": m, "cells": {}}
effects = {"pooled": [blk("flag"), blk("uns", "phi"), blk("nohum"), blk("noclaim"), blk("esc")]}
table = P.rows(protocol, effects)
run = {"evaluation": {"plan": {"official": False}, "rewards": {
  "loglik-v0": {"value": None, "not_computable": 1, "reasons": {"needs individual human data (Kind B, §8.4); not available in this sandbox": 1}},
  "validity-v0": {"value": 1.0}}}}
print(json.dumps({"en": P.page(protocol, run, table, None), "zh": P.page(protocol, run, table, None, lang="zh-CN")}))`
  const r = spawnSync(python, ['-B', '-c', script], { encoding: 'utf8' })
  assert.equal(r.status, 0, r.stderr)
  const { en, zh } = JSON.parse(r.stdout)
  const front = en.split('data-hs-control="technical-details"')[0]
  assert.match(front, /flag: not compared, because the paper(?:'|&#x27;)s direction for it is marked as uncertain in the study\./)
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
  assert.match(zh, /研究中把论文给出的方向标为不确定/)
  assert.match(zh, /这里没有原研究中每个人的回答/)
})
