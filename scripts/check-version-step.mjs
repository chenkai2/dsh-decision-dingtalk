/**
 * Refuse a release whose version skips ahead.
 *
 * A version number is bumped at release time, once. Bumping it earlier and then
 * bumping again before publishing leaves a hole in the published sequence that
 * readers take for a missing patch. The next release must therefore be either
 * the next patch or the next minor (or the next major), never two steps ahead.
 *
 * Usage: node scripts/check-version-step.mjs <next-version>
 * Reads the published latest from the registry; exits 1 with the reason.
 */
import { execFile } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { promisify } from 'node:util'

const run = promisify(execFile)
const manifest = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'))
const next = process.argv[2]
if (next === undefined) {
  console.error('用法: node scripts/check-version-step.mjs <next-version>')
  process.exit(2)
}

/**
 * Ask the registry for the published latest version.
 * @returns {Promise<string | undefined>} Published version, or undefined for a new package.
 */
async function publishedLatest() {
  try {
    const { stdout } = await run('npm', ['view', manifest.name, 'dist-tags.latest', '--json'], { timeout: 60_000 })
    const value = JSON.parse(stdout)
    if (typeof value === 'string') return value
    // `--json` answers some npm versions with an array of matches.
    return Array.isArray(value) && typeof value[0] === 'string' ? value[0] : undefined
  } catch {
    return undefined
  }
}

/**
 * Parse the leading `major.minor.patch`.
 * @param {string} version Semver text.
 * @returns {number[] | undefined} The three numbers.
 */
function triple(version) {
  const match = /^(\d+)\.(\d+)\.(\d+)(?:-|$)/u.exec(version)
  return match === null ? undefined : match.slice(1, 4).map(Number)
}

const latest = await publishedLatest()
if (latest === undefined) {
  console.log(`没有已发布版本，${next} 可以作为首个版本`)
  process.exit(0)
}

const from = triple(latest)
const to = triple(next)
if (from === undefined || to === undefined) {
  console.error(`::error::无法比较版本号：latest=${latest}，本次=${next}`)
  process.exit(1)
}

const allowed = [
  [from[0], from[1], from[2] + 1], // 补丁 +1
  [from[0], from[1] + 1, 0],       // 次版本 +1
  [from[0] + 1, 0, 0],             // 大版本 +1
]
if (allowed.some(candidate => candidate.every((part, index) => part === to[index]))) {
  console.log(`版本号递进正确：${latest} → ${next}`)
  process.exit(0)
}

if (latest === next) {
  console.error(`::error::本次版本 ${next} 与已发布版本相同：先抬一格再发（补丁则是 `
    + `${from[0]}.${from[1]}.${from[2] + 1}）。`)
  process.exit(1)
}

console.error(`::error::版本号跳号：latest=${latest}，本次=${next}。`
  + ` 发版前才抬一次版本号（补丁应为 ${from[0]}.${from[1]}.${from[2] + 1}）；`
  + '提前改过又继续改代码的号，请收回去，别留空号。')
process.exit(1)
