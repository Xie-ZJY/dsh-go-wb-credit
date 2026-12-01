#!/usr/bin/env node
// 仓库自检 —— CI 和本地、以及解压出来的发布包都跑这一个脚本。
//
// 查五类问题：
//   1. 清单三处 name 不一致（package.json / cordis.patch.yml / lib/index.js），版本不是 semver
//   2. 提交了不该提交的凭据（token、硬编码密码、真手机号、私钥）
//   3. secrets.json / .env 被误加进版本库
//   4. 插件模块加载不起来、或导出的 apply / name 对不上
//   5. 代码里写死了本机绝对路径（/root、/opt、/sdcard …），换台手机就失效
//
// 用法：node .github/verify.mjs [--verbose]
//
// 注意：文件枚举在拿不到 git 时必须退回 readdirSync 递归。
// 否则在「没有 .git 的解压包」里 lsFiles 返回空数组，整段凭据扫描会被静默跳过 ——
// 那就是「包里的自检永远显示全部通过」的假绿。

import { readFileSync, existsSync, readdirSync, statSync } from 'node:fs'
import { join, dirname, relative } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { execFileSync } from 'node:child_process'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')
const VERBOSE = process.argv.includes('--verbose')

const passed = []
const problems = []

function ok(message) {
  passed.push(message)
  if (VERBOSE) console.log(`  ok   ${message}`)
}

function fail(message) {
  problems.push(message)
  console.log(`  FAIL ${message}`)
}

function read(rel) {
  return readFileSync(join(ROOT, rel), 'utf8')
}

// ───────────────── 文件枚举 ─────────────────

const SKIP_DIRS = new Set(['.git', 'node_modules', 'dist', '.DS_Store', '__pycache__'])
const BINARY_EXT = /\.(png|jpe?g|gif|webp|ico|zip|gz|tgz|woff2?|ttf|otf|mp4|mp3|wav|so|node)$/i

/** git 可用时用 git ls-files（尊重 .gitignore）；否则返回空数组，由调用方兜底。 */
function trackedFiles() {
  try {
    const out = execFileSync('git', ['ls-files'], {
      cwd: ROOT,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'] // 解压包里没有 .git，别让 fatal 噪音刷屏
    })
    return out.split('\n').filter((line) => line.length > 0)
  } catch {
    return []
  }
}

function walkFiles(dir = ROOT, prefix = '', acc = []) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (SKIP_DIRS.has(entry.name)) continue
    const rel = prefix ? `${prefix}/${entry.name}` : entry.name
    if (entry.isDirectory()) walkFiles(join(dir, entry.name), rel, acc)
    else if (entry.isFile()) acc.push(rel)
  }
  return acc
}

const tracked = trackedFiles()
// 关键的一行：git 拿不到就退回递归遍历，绝不因为「空数组」跳过扫描。
const files = tracked.length > 0 ? tracked : walkFiles()
console.log(`扫描 ${files.length} 个文件（来源：${tracked.length > 0 ? 'git ls-files' : 'readdir 递归'}）`)

// ───────────────── 1. 清单一致 ─────────────────

console.log('\n[1] 清单一致')

let pkg
try {
  pkg = JSON.parse(read('plugin/package.json'))
  ok('plugin/package.json 可解析')
} catch (error) {
  fail(`plugin/package.json 解析失败：${error.message}`)
}

const patchName = (() => {
  try {
    const text = read('plugin/cordis.patch.yml')
    const match = text.match(/^\s*name:\s*([A-Za-z0-9._-]+)\s*$/m)
    return match === null ? undefined : match[1]
  } catch {
    return undefined
  }
})()

const moduleName = (() => {
  try {
    const text = read('plugin/lib/index.js')
    const match = text.match(/export\s+const\s+name\s*=\s*['"]([^'"]+)['"]/)
    return match === null ? undefined : match[1]
  } catch {
    return undefined
  }
})()

if (pkg === undefined) {
  // 已经记过错了
} else if (patchName === undefined) {
  fail('plugin/cordis.patch.yml 里找不到 name')
} else if (moduleName === undefined) {
  fail('plugin/lib/index.js 里找不到 export const name')
} else if (pkg.name !== patchName) {
  fail(`package.json 的 name (${pkg.name}) 与 cordis.patch.yml 的 name (${patchName}) 不一致`)
} else if (pkg.name !== moduleName) {
  fail(`package.json 的 name (${pkg.name}) 与 index.js 导出的 name (${moduleName}) 不一致`)
} else {
  ok(`三处 name 一致：${pkg.name}`)
}

if (pkg !== undefined) {
  if (/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(String(pkg.version ?? ''))) {
    ok(`版本是 semver：${pkg.version}`)
  } else {
    fail(`版本不是 semver：${pkg.version}`)
  }

  // dsh-go 的安装入口：dsh.bundle.patch 必须指到真实存在的文件。
  const patchPath = pkg?.dsh?.bundle?.patch
  if (typeof patchPath !== 'string' || patchPath.length === 0) {
    fail('package.json 缺少 dsh.bundle.patch')
  } else if (!existsSync(join(ROOT, 'plugin', patchPath.replace(/^\.\//, '')))) {
    fail(`dsh.bundle.patch 指向的文件不存在：${patchPath}`)
  } else {
    ok(`dsh.bundle.patch 存在：${patchPath}`)
  }
}

// ───────────────── 2. 面板声明 ─────────────────

console.log('\n[2] 面板声明')

const contributes = pkg?.dshGo?.contributes ?? {}
const panels = Array.isArray(contributes.panels) ? contributes.panels : []
if (panels.length === 0) {
  fail('dshGo.contributes.panels 为空 —— 插件在 App 里没有任何可见入口')
} else {
  let panelOk = true
  for (const panel of panels) {
    if (typeof panel?.id !== 'string' || panel.id.length === 0) {
      fail('存在没有 id 的 panel')
      panelOk = false
    }
    if (typeof panel?.title !== 'string' || panel.title.length === 0) {
      fail(`panel ${panel?.id ?? '(无 id)'} 没有 title`)
      panelOk = false
    }
  }
  if (panelOk) ok(`${panels.length} 个 panel 都有 id 与 title`)
}

// 胶囊与面板必须对得上：strip 上声明的 panel 得真存在。
const panelIds = new Set(panels.map((panel) => panel?.id))
for (const strip of Array.isArray(contributes['composer.strip']) ? contributes['composer.strip'] : []) {
  if (typeof strip?.panel === 'string' && !panelIds.has(strip.panel)) {
    fail(`composer.strip ${strip.id} 指向不存在的 panel：${strip.panel}`)
  }
}

// ───────────────── 3. 凭据扫描 ─────────────────

console.log('\n[3] 凭据扫描')

const PATTERNS = [
  ['GitHub token', /gh[pousr]_[A-Za-z0-9]{20,}/],
  ['fine-grained token', /github_pat_[A-Za-z0-9_]{30,}/],
  ['JWT', /eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/],
  ['私钥', /-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----/],
  ['硬编码口令', /(?:PASSWORD|PASSWD|SECRET|accessToken|access_token|apiKey|api_key)\s*[:=]\s*['"][^'"\s]{6,}['"]/],
  ['手机号', /\b1[3-9]\d{9}\b/],
  ['Bearer 字面量', /Bearer\s+[A-Za-z0-9._-]{24,}/]
]

let scanned = 0
for (const rel of files) {
  if (BINARY_EXT.test(rel)) continue
  let text
  try {
    if (statSync(join(ROOT, rel)).size > 2 * 1024 * 1024) continue
    text = readFileSync(join(ROOT, rel), 'utf8')
  } catch {
    continue
  }
  scanned += 1
  const lines = text.split('\n')
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]
    // 允许显式豁免：行尾或上一行带 verify-ignore-secret（给示例文件用）
    if (line.includes('verify-ignore-secret')) continue
    for (const [label, pattern] of PATTERNS) {
      if (pattern.test(line)) {
        fail(`${rel}:${i + 1} 命中「${label}」`)
      }
    }
  }
}
if (problems.length === 0) ok(`${scanned} 个文本文件，零命中`)

// ───────────────── 4. 误提交 ─────────────────

console.log('\n[4] 误提交')

const FORBIDDEN = ['secrets.json', '.env', 'credentials.json', 'accounts-cn.json', 'accounts-intl.json']
if (tracked.length === 0) {
  // 解压包里没有 git 索引，改用文件列表判断
  const present = new Set(files.map((rel) => rel.split('/').pop()))
  const hit = FORBIDDEN.filter((name) => present.has(name))
  if (hit.length > 0) fail(`发布包里出现不该带的凭据文件：${hit.join(', ')}`)
  else ok('没有 secrets.json / .env / credentials.json（按文件列表判断）')
} else {
  const hit = FORBIDDEN.filter((name) => tracked.some((rel) => rel.split('/').pop() === name))
  if (hit.length > 0) fail(`被提交进版本库：${hit.join(', ')}`)
  else ok('git 索引里没有 secrets.json / .env / credentials.json')
}

// 版本库里的绝对路径检查：换手机就失效的硬编码
const BAD_PATHS = [/(^|[^\w])\/root\//, /(^|[^\w])\/opt\//, /(^|[^\w])\/sdcard\//, /\/data\/user\/0\//]
for (const rel of ['plugin/lib/index.js']) {
  if (!existsSync(join(ROOT, rel))) continue
  const lines = read(rel).split('\n')
  let bad = false
  for (let i = 0; i < lines.length; i += 1) {
    if (lines[i].trimStart().startsWith('//')) continue // 注释里写路径说明是允许的
    for (const pattern of BAD_PATHS) {
      if (pattern.test(lines[i])) {
        fail(`${rel}:${i + 1} 写死了本机绝对路径：${lines[i].trim().slice(0, 80)}`)
        bad = true
      }
    }
  }
  if (!bad) ok(`${rel} 没有写死本机绝对路径`)
}

// ───────────────── 5. 模块可加载 ─────────────────

console.log('\n[5] 模块可加载')

const entry = 'plugin/lib/index.js'
if (!existsSync(join(ROOT, entry))) {
  fail(`缺少 ${entry}`)
} else {
  try {
    const mod = await import(pathToFileURL(join(ROOT, entry)).href)
    if (typeof mod.apply !== 'function') fail(`${entry} 没有导出 apply 函数`)
    else ok('导出 apply 函数')
    if (typeof mod.name !== 'string') fail(`${entry} 没有导出 name 字符串`)
    else ok(`导出 name：${mod.name}`)
  } catch (error) {
    fail(`${entry} 加载失败：${error.message}`)
  }
}

// 相对路径导入必须都能解析（避免打包时漏文件）
for (const rel of files.filter((f) => f.startsWith('plugin/') && f.endsWith('.js'))) {
  const text = readFileSync(join(ROOT, rel), 'utf8')
  for (const match of text.matchAll(/from\s+['"](\.[^'"]+)['"]/g)) {
    const target = join(ROOT, dirname(rel), match[1])
    if (!existsSync(target)) fail(`${rel} 引用了不存在的文件：${match[1]}`)
  }
}
ok('相对导入全部可解析')

// ───────────────── 结果 ─────────────────

console.log('')
if (problems.length === 0) {
  console.log(`✅ 全部通过（${passed.length} 项）`)
  process.exit(0)
}
console.log(`❌ ${problems.length} 个问题：`)
for (const problem of problems) console.log(`  - ${problem}`)
process.exit(1)
