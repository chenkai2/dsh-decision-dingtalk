import assert from 'node:assert/strict'
import test from 'node:test'
import { closeBrackets, completeBrackets, dropValuelessKeys, isGenuiFence, readFenceSpec, rewriteTables, trimToRoot } from '../lib/dsh-ui-fence.js'

test('a fence label survives the punctuation a model leaves on it', () => {
  for (const label of ['dsh-ui', 'dsh-ui>', 'DSH-UI', 'dsh-ui`', 'dsh-ui。', ' dsh-ui ']) {
    assert.equal(isGenuiFence(label), true, label)
  }
  for (const label of ['json', 'dsh-ui-something', '', 'genui']) {
    assert.equal(isGenuiFence(label), false, label)
  }
})

test('both Tetris spellings of a table become rows', () => {
  const keyed = rewriteTables('{"columns":["a"],["rows":[["1"]]]}')
  assert.equal(JSON.parse(keyed).rows[0][0], '1')
  const matrix = rewriteTables('{"columns":["a"], [["1"],["2"]], "x":1}')
  const parsed = JSON.parse(matrix)
  assert.deepEqual(parsed.rows, [['1'], ['2']])
  assert.equal(parsed.x, 1)
})

test('the balanced root is taken even when prose follows it', () => {
  assert.equal(trimToRoot('{"a":1} 然后一句话'), '{"a":1}')
  assert.equal(trimToRoot('没有 JSON'), undefined)
})

test('missing closers are appended, crossed ones are refused', () => {
  assert.equal(closeBrackets('{"a":[1'), '{"a":[1]}')
  assert.equal(closeBrackets('{"a":1}'), '{"a":1}')
  assert.equal(closeBrackets('{"a":[1}'), undefined)
})

test('a key that never got a value is dropped', () => {
  const out = dropValuelessKeys('{"columns", "rows":[["1"]], "x":2}')
  assert.deepEqual(JSON.parse(out), { rows: [['1']], x: 2 })
})

test('a spec is read across the repairs', () => {
  assert.equal(readFenceSpec('{"items":[{"type":"keyvalue","pairs":[]}]}')?.items.length, 1)
  assert.equal(readFenceSpec('{"items":[{"type":"table","columns":["a"],["rows":[["1"]]]}]}')?.items[0].rows[0][0], '1')
  assert.equal(readFenceSpec('不是 JSON'), undefined)
})

test('a missing closer inside a nested value is inserted', () => {
  // 真实样本：模型漏掉 rows 的 `]`，直接跟 `}`
  const broken = '{"items":[{"type":"table","columns":["a"],"rows":[["1"],["2"]}]}'
  const fixed = completeBrackets(broken)
  assert.deepEqual(JSON.parse(fixed).items[0].rows, [['1'], ['2']])
})

test('a fence that drops one closer still parses', () => {
  const broken = '{"items":[{"type":"table","columns":["问题","修法"],"rows":[["甲","乙"],["丙","丁"]}]}'
  const spec = readFenceSpec(broken)
  assert.equal(spec?.items?.[0]?.rows?.length, 2)
})

test('balanced text is left alone', () => {
  const text = '{"a":[1,2]}'
  assert.equal(completeBrackets(text), text)
})
