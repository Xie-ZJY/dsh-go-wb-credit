// WorkBuddy 积分：输入框上方一行显示国内版与国际版的剩余积分，点开看每个账号、每个积分包与免费模型，
// 并可以在面板里直接切换「当前优先使用哪个账号」。
// 凭证直接读 @huai_xin/dsh-workbuddy 写下的 credentials.json / accounts-<region>.json，不另做登录。
//
// 多账号（2026-11-21 增补）：一个部署可以有多个账号，凭据 ref 形如
//   WORKBUDDY_CN_TOKEN              ← 主账号（id = primary）
//   WORKBUDDY_CN_TOKEN#<accountId>  ← 后加的账号
// 账号顺序取 accounts-<region>.json 的 order；文件缺失时退回只读主账号。
// 企业账号（ultimate）的 summary 返回空 Packages，要显示成「无个人积分包」而不是丢掉。
//
// 切换账号（2026-11-22 增补）：workbuddy 插件的 listAccounts 把 primary 强制排在最前，
// 请求就是按这个顺序逐个试的，所以「让某个账号优先」只有一条可靠路径 —— 交换凭据：
// 把目标账号的 token/meta 换到主主账号的 ref 上，原主账号的凭据换到目标账号的 #id ref 上，
// 同时交换账号池里的 nickname/uid，保证面板显示与凭据一致。交换前备份 credentials.json。
//
// 两个接口分工（2026-11-19 实测）：
//   POST /billing/meter/get-user-resource-summary   ← 唯一带「已用」的接口
//        data.Packages[].CycleTotalCapacity / CycleRemainCapacity / CycleUsedCapacity
//        data.TotalCredits 才是当前剩余合计
//   POST /v2/billing/meter/get-user-resource        ← 只有包名与到期时间
//        data.Response.Data.Accounts[].PackageCode / PackageName / CycleEndTime
//        TotalDosage 是额度总量，**不是剩余**，别拿它当余额显示。
import { copyFileSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

export const name = 'local-wb-credit'

const REGIONS = {
  cn: {
    id: 'cn',
    label: '国内',
    endpoint: 'https://www.workbuddy.cn',
    domain: 'www.workbuddy.cn',
    ref: 'WORKBUDDY_CN_TOKEN',
    metaRef: 'WORKBUDDY_CN_ACCOUNT',
    ua: 'WorkBuddy/5.5.2 WorkBuddy/5.5.2 CLI/5.5.2',
    catalogPath: '/console/enterprises/personal/models'
  },
  intl: {
    id: 'intl',
    label: '国际',
    endpoint: 'https://www.workbuddy.ai',
    domain: 'www.workbuddy.ai',
    ref: 'WORKBUDDY_INTL_TOKEN',
    metaRef: 'WORKBUDDY_INTL_ACCOUNT',
    ua: 'WorkBuddy/5.5.2 WorkBuddy AI/5.5.2 CLI/5.5.2',
    // 国际站的账号级目录端点时常 500，模型清单在 /v3/config 里。
    catalogPath: '/v3/config'
  }
}

/** 主账号在账号池里的固定 id。workbuddy 的 listAccounts 把它的凭据当成部署自己的。 */
const PRIMARY_ACCOUNT = 'primary'

/** 上游余额只按分钟级变化，五分钟一次足够，不要拿它当余额轮询器。 */
const TTL_MS = 5 * 60_000
/** 倍率由上游按活动调整，不会一天变几次。 */
const RATE_TTL_MS = 30 * 60_000
const FILTER_TTL_MS = 60_000

function pluginDir() {
  const home = process.env.DSH_HOME && process.env.DSH_HOME.length > 0
    ? process.env.DSH_HOME
    : join(homedir(), '.dsh')
  return join(home, 'dsh-workbuddy')
}

function readJsonFile(path) {
  try {
    const parsed = JSON.parse(readFileSync(path, 'utf8'))
    return typeof parsed === 'object' && parsed !== null ? parsed : undefined
  } catch {
    return undefined
  }
}

function readCredentials() {
  const parsed = readJsonFile(join(pluginDir(), 'credentials.json'))
  return typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed) ? parsed : {}
}

/** 原子写：先写临时文件再改名，避免半个文件被 workbuddy 读到。 */
function writeJsonAtomic(path, value) {
  const staging = `${path}.${process.pid}.tmp`
  writeFileSync(staging, JSON.stringify(value, null, 2), { mode: 0o600 })
  renameSync(staging, path)
}

/** 一个账号的 token / meta 存放在哪两个 ref 上；主账号沿用部署自己的 ref。 */
function refsFor(region, accountId) {
  if (accountId === PRIMARY_ACCOUNT) return { tokenRef: region.ref, metaRef: region.metaRef }
  return { tokenRef: `${region.ref}#${accountId}`, metaRef: `${region.metaRef}#${accountId}` }
}

/**
 * 这个部署下所有已登录的账号，按账号池的显示顺序。
 *
 * 账号池文件（accounts-<region>.json）只决定顺序和昵称，是否可用由凭据说了算：
 * 文件里没有、但 credentials.json 里有 `<ref>#<id>` 的账号也要列出来，否则一次失败的
 * 池写入会让一个已登录的账号从面板上消失。
 */
function accountsOf(region) {
  const all = readCredentials()
  const pool = readJsonFile(join(pluginDir(), `accounts-${region.id}.json`))
  const meta = typeof pool?.accounts === 'object' && pool?.accounts !== null ? pool.accounts : {}
  const order = []
  if (pool?.version === 1 && Array.isArray(pool.order)) {
    for (const id of pool.order) if (typeof id === 'string' && id.length > 0) order.push(id)
  }
  // workbuddy 把 primary 排在最前，这里保持一致，面板显示顺序就是真实请求顺序。
  if (!order.includes(PRIMARY_ACCOUNT)) order.unshift(PRIMARY_ACCOUNT)
  const prefix = `${region.ref}#`
  for (const ref of Object.keys(all)) {
    if (!ref.startsWith(prefix)) continue
    const id = ref.slice(prefix.length)
    if (id.length > 0 && !order.includes(id)) order.push(id)
  }

  const accounts = []
  for (const id of order) {
    const token = all[refsFor(region, id).tokenRef]
    if (typeof token !== 'string' || token.length === 0) continue
    const nickname = typeof meta[id]?.nickname === 'string' && meta[id].nickname.length > 0 ? meta[id].nickname : ''
    accounts.push({ id, token, nickname, uid: typeof meta[id]?.uid === 'string' ? meta[id].uid : '' })
  }
  return accounts
}

/** 面板上给账号起个短名字：昵称优先，其次 id 前 8 位。 */
function accountLabel(account) {
  const name = account.nickname.length > 0 ? account.nickname : `${account.id.slice(0, 8)}…`
  return account.id === PRIMARY_ACCOUNT ? `${name}（主）` : name
}

/**
 * 把某个账号换成「当前优先使用」的那个。
 *
 * workbuddy 的 listAccounts 无条件把 primary 放在最前、请求按这个顺序逐个试，所以调整
 * order 数组对 primary 无效 —— 唯一的办法是交换凭据：目标账号的 token/meta 搬到主账号
 * 的 ref 上，原来的主账号凭据搬到目标 id 的 #ref 上。账号池里的 nickname/uid 跟着一起换，
 * 否则面板会显示「名字 A 的余额其实属于 B」。
 *
 * 交换是原子的两次写：先备份 credentials.json 与 accounts-<region>.json，任一步失败都能回滚。
 */
function switchPreferred(region, targetId) {
  if (targetId === PRIMARY_ACCOUNT) return { changed: false, reason: '已经是首选账号' }
  const dir = pluginDir()
  const credPath = join(dir, 'credentials.json')
  const poolPath = join(dir, `accounts-${region.id}.json`)
  const all = readCredentials()
  const pool = readJsonFile(poolPath) ?? { version: 1, order: [], accounts: {} }

  const primaryRefs = refsFor(region, PRIMARY_ACCOUNT)
  const targetRefs = refsFor(region, targetId)
  const primaryToken = all[primaryRefs.tokenRef]
  const targetToken = all[targetRefs.tokenRef]
  if (typeof targetToken !== 'string' || targetToken.length === 0) {
    return { changed: false, reason: '这个账号没有可用凭据，先重新登录' }
  }

  const stamp = new Date().toISOString().replace(/[:.]/g, '-')
  copyFileSync(credPath, `${credPath}.bak-${stamp}`)
  if (readJsonFile(poolPath) !== undefined) copyFileSync(poolPath, `${poolPath}.bak-${stamp}`)

  // 备份之后先在内存里拼好新内容，再一次性写盘。
  const next = { ...all }
  if (typeof primaryToken === 'string' && primaryToken.length > 0) {
    next[targetRefs.tokenRef] = primaryToken
    next[targetRefs.metaRef] = all[primaryRefs.metaRef]
  } else {
    delete next[targetRefs.tokenRef]
    delete next[targetRefs.metaRef]
  }
  next[primaryRefs.tokenRef] = targetToken
  next[primaryRefs.metaRef] = all[targetRefs.metaRef]

  const nextPool = {
    version: 1,
    order: Array.isArray(pool.order) ? [...pool.order] : [],
    accounts: { ...(typeof pool.accounts === 'object' && pool.accounts !== null ? pool.accounts : {}) }
  }
  const primaryEntry = nextPool.accounts[PRIMARY_ACCOUNT] ?? {}
  const targetEntry = nextPool.accounts[targetId] ?? {}
  if (typeof primaryToken === 'string' && primaryToken.length > 0) {
    nextPool.accounts[targetId] = { ...targetEntry, nickname: primaryEntry.nickname ?? targetEntry.nickname ?? '', uid: primaryEntry.uid ?? targetEntry.uid ?? '' }
    nextPool.accounts[PRIMARY_ACCOUNT] = { ...primaryEntry, nickname: targetEntry.nickname ?? '', uid: targetEntry.uid ?? '' }
  }
  if (!nextPool.order.includes(PRIMARY_ACCOUNT)) nextPool.order.unshift(PRIMARY_ACCOUNT)

  writeJsonAtomic(credPath, next)
  writeJsonAtomic(poolPath, nextPool)
  return { changed: true, reason: '' }
}

/** 千分位 + 最多一位小数（上游给到小数点后 8 位）。 */
function fmt(value) {
  const number = Number(value)
  if (!Number.isFinite(number)) return '—'
  const rounded = Math.round(number * 10) / 10
  const text = Number.isInteger(rounded) ? String(rounded) : rounded.toFixed(1)
  return text.replace(/\B(?=(\d{3})+(?!\d))/g, ',')
}

function headers(region, token, accept) {
  return {
    Authorization: `Bearer ${token}`,
    'Content-Type': 'application/json',
    Accept: accept,
    'X-Domain': region.domain,
    'X-Product': 'SaaS',
    'X-Product-Code': 'workbuddy',
    'User-Agent': region.ua
  }
}

/**
 * 国际站 TLS 握手经常被掐断（ECONNRESET），重试两三次就通；
 * 上游给的是限流式抖动，不是域名不可用，所以这里值得重试。
 */
async function retrying(attempt, run) {
  let last
  for (let index = 0; index < attempt; index += 1) {
    try {
      return await run()
    } catch (error) {
      last = error
      if (index + 1 < attempt) await new Promise((resolve) => setTimeout(resolve, 600 * (index + 1)))
    }
  }
  throw last
}

/** 剩余/已用只有 summary 接口给；包名与到期只有 get-user-resource 给，两边按 PackageCode 合并。 */
async function fetchBalance(region, token) {
  const [summaryJson, detailJson] = await Promise.all([
    retrying(3, () => fetch(`${region.endpoint}/billing/meter/get-user-resource-summary`, {
      method: 'POST',
      headers: headers(region, token, 'application/json'),
      body: '{}',
      signal: AbortSignal.timeout(15_000)
    }).then((response) => response.json())),
    retrying(3, () => fetch(`${region.endpoint}/v2/billing/meter/get-user-resource`, {
      method: 'POST',
      headers: headers(region, token, 'application/json'),
      body: '{}',
      signal: AbortSignal.timeout(15_000)
    }).then((response) => response.json())).catch(() => undefined)
  ])

  const summary = summaryJson?.data
  if (summary === undefined || summary === null || !Array.isArray(summary.Packages)) {
    return { state: 'error', reason: summaryJson?.msg ?? '余额接口没有返回数据' }
  }

  const detail = detailJson?.data?.Response?.Data
  const meta = new Map()
  for (const entry of Array.isArray(detail?.Accounts) ? detail.Accounts : []) {
    meta.set(String(entry.PackageCode ?? ''), {
      name: String(entry.PackageName ?? ''),
      end: String(entry.CycleEndTime ?? '').slice(0, 10)
    })
  }

  const packs = summary.Packages.map((entry) => {
    const code = String(entry.PackageCode ?? '')
    const info = meta.get(code)
    return {
      name: info?.name !== undefined && info.name.length > 0 ? info.name : code.slice(-6),
      remain: Number(entry.CycleRemainCapacity ?? 0),
      total: Number(entry.CycleTotalCapacity ?? 0),
      used: Number(entry.CycleUsedCapacity ?? 0),
      end: info?.end ?? ''
    }
  })

  const remain = Number(summary.TotalCredits ?? packs.reduce((sum, entry) => sum + entry.remain, 0))
  const total = packs.reduce((sum, entry) => sum + entry.total, 0)
  const used = packs.reduce((sum, entry) => sum + entry.used, 0)
  // 企业账号（ultimate）走企业额度，summary 里没有任何个人积分包 —— 这是正常形态，
  // 不是错误，面板上要如实写出来，而不是显示成 0 或空白。
  const enterprise = packs.length === 0
  return {
    state: 'ok',
    plan: String(summary.SubscriptionPackageName ?? ''),
    remain: Number.isFinite(remain) ? remain : 0,
    total,
    used,
    packs,
    enterprise
  }
}

/** 目录里倍率为 0 的模型：调用它们不扣积分，是真正能白嫖的那一档。 */
async function fetchFreeModels(region, token) {
  const response = await retrying(3, () => fetch(`${region.endpoint}${region.catalogPath}`, {
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: 'application/json',
      'X-Domain': region.domain,
      'X-Product': 'SaaS',
      'X-Product-Code': 'workbuddy',
      'User-Agent': region.ua
    },
    signal: AbortSignal.timeout(15_000)
  }))
  const json = await response.json().catch(() => undefined)
  const list = json?.data?.models
  if (!Array.isArray(list)) return undefined
  const free = []
  for (const entry of list) {
    const rate = String(entry?.credits ?? '').match(/x\s*([0-9.]+)/)
    if (rate === null) continue
    if (Number(rate[1]) !== 0) continue
    const id = String(entry?.id ?? '')
    if (id.length === 0) continue
    free.push({ id, name: String(entry?.name ?? id) })
  }
  return free
}

const cache = new Map()
const rateCache = new Map()

/**
 * 一个部署的全部账号余额。
 *
 * 缓存按部署存，不按账号：账号集合本身也会变（加号/退出/切换），按账号缓存会让新号一直
 * 显示不出来。单个账号失败不影响其它账号 —— 企业号没有积分包，个人号照常显示。
 */
async function load(id, force) {
  const region = REGIONS[id]
  const hit = cache.get(id)
  if (force !== true && hit !== undefined && Date.now() - hit.at < TTL_MS) return hit.value

  const accounts = accountsOf(region)
  if (accounts.length === 0) return { state: 'nologin', accounts: [] }

  try {
    const results = await Promise.all(accounts.map(async (account) => {
      try {
        return { ...account, balance: await fetchBalance(region, account.token) }
      } catch {
        return { ...account, balance: { state: 'error', reason: '连不上' } }
      }
    }))
    const ok = results.filter((entry) => entry.balance.state === 'ok')
    const value = {
      state: ok.length > 0 ? 'ok' : 'error',
      accounts: results,
      remain: ok.reduce((sum, entry) => sum + entry.balance.remain, 0),
      total: ok.reduce((sum, entry) => sum + entry.balance.total, 0),
      used: ok.reduce((sum, entry) => sum + entry.balance.used, 0),
      plan: ok.find((entry) => entry.balance.plan.length > 0)?.balance.plan ?? ''
    }
    if (value.state === 'ok') cache.set(id, { at: Date.now(), value })
    return value
  } catch {
    // 上游偶发断连时宁可显示上一次的读数，也不要把整行变成错误。
    return hit === undefined ? { state: 'error', accounts: [], reason: '连不上' } : { ...hit.value, stale: true }
  }
}

async function loadFree(id, force) {
  const region = REGIONS[id]
  const hit = rateCache.get(id)
  if (force !== true && hit !== undefined && Date.now() - hit.at < RATE_TTL_MS) return hit.value
  const [first] = accountsOf(region)
  if (first === undefined) return undefined
  try {
    const free = await fetchFreeModels(region, first.token)
    if (free === undefined) return hit?.value
    rateCache.set(id, { at: Date.now(), value: free })
    return free
  } catch {
    return hit?.value
  }
}

/**
 * 面板的一整份数据。
 *
 * 抽成独立函数是因为「切换账号」这个动作也要它：动作里返回 `patch` 才能让数字立刻变，
 * 而 `{ refresh: true }` 只重取视图、不重取数据（视图全是 { $: 'data.x' } 绑定时重画也没用）。
 */
async function buildPayload(force) {
  const [cn, intl, cnFree, intlFree] = await Promise.all([
    load('cn', force),
    load('intl', force),
    loadFree('cn', force),
    loadFree('intl', force)
  ])

  const rows = []
  for (const [id, label] of [['cn', '国内'], ['intl', '国际']]) {
    const balance = id === 'cn' ? cn : intl
    if (!Array.isArray(balance.accounts)) continue
    for (const account of balance.accounts) {
      const who = `${label}·${accountLabel(account)}`
      const value = account.balance
      if (value.state !== 'ok') {
        rows.push([who, value.reason ?? '连不上', '—', '—', '—', '—'])
        continue
      }
      if (value.packs.length === 0) {
        // 企业账号：额度由企业统一分配，没有个人积分包。
        rows.push([who, '企业账号 · 无个人积分包', fmt(value.remain), '—', '—', '—'])
        continue
      }
      for (const pack of value.packs) {
        rows.push([
          who,
          pack.name,
          fmt(pack.remain),
          fmt(pack.total),
          fmt(pack.used),
          pack.end.length > 0 ? pack.end : '—'
        ])
      }
    }
  }

  const free = []
  for (const [id, label] of [['cn', '国内'], ['intl', '国际']]) {
    const list = id === 'cn' ? cnFree : intlFree
    if (!Array.isArray(list)) continue
    for (const model of list) {
      free.push({ title: model.name, subtitle: `${label}·${model.id}`, trailing: '免费', tone: 'good' })
    }
  }

  const note = (balance) => {
    if (balance.state !== 'ok') return '先登录'
    const count = Array.isArray(balance.accounts) ? balance.accounts.length : 0
    const who = count > 1 ? `${count} 个账号 · ` : ''
    return `${who}${balance.plan.length > 0 ? balance.plan + ' · ' : ''}已用 ${fmt(balance.used)}`
  }

  // 「当前优先使用哪个」这一栏：点一行就把那个账号换到首选。首行 primary 就是正在用的。
  const switcher = []
  for (const [id, label] of [['cn', '国内'], ['intl', '国际']]) {
    const balance = id === 'cn' ? cn : intl
    if (!Array.isArray(balance.accounts) || balance.accounts.length < 2) continue
    balance.accounts.forEach((account) => {
      const current = account.id === PRIMARY_ACCOUNT
      const remain = account.balance.state === 'ok'
        ? (account.balance.packs.length === 0 ? '企业额度' : fmt(account.balance.remain))
        : '读取失败'
      switcher.push({
        title: `${label}·${accountLabel(account)}`,
        subtitle: `剩余 ${remain}`,
        trailing: current ? '正在用' : '点此切换',
        tone: current ? 'good' : undefined,
        action: current ? undefined : { id: 'switch', args: { region: id, account: account.id } }
      })
    })
  }

  return {
    cn: cn.state === 'ok' ? fmt(cn.remain) : '未登录',
    cnNote: note(cn),
    intl: intl.state === 'ok' ? fmt(intl.remain) : '未登录',
    intlNote: note(intl),
    rows: rows.length > 0 ? rows : [['—', '—', '—', '—', '—', '—']],
    switcher,
    free: free.length > 0 ? free : [{ title: '暂时读不到倍率', subtitle: '点刷新再试一次' }],
    hint: cn.stale === true || intl.stale === true
      ? '上游暂时连不上，显示的是上一次读数'
      : '「点此切换」会把那个账号换到首位，之后的请求优先用它；余额五分钟缓存一次，点刷新立刻重查'
  }
}

export function apply(ctx) {
  ctx.inject(['dshGo'], (ctx) => {
    let stripTimer

    // 「刷新积分」胶囊：清掉缓存再开面板，面板自己会去上游取新的。
    // 不在点按里等网络：桥接要求 3 秒内返回效果，而国际站一次请求可能重试十几秒。
    ctx.dshGo.on('wb-refresh', () => {
      cache.clear()
      rateCache.clear()
      return { open: 'panel:wb-detail', toast: '正在刷新' }
    })

    ctx.dshGo.strip('wb-balance', (scope, emit) => {
      let alive = true
      const tick = async () => {
        const [cn, intl] = await Promise.all([load('cn'), load('intl')])
        if (!alive) return
        const parts = []
        // 单行只说部署名和合计，不标账号数（×3 那种角标在输入框上方很扎眼）；
        // 每个账号的明细在面板里按行展开，这里不需要重复。
        if (cn.state === 'ok') parts.push(`国内 ${fmt(cn.remain)}`)
        if (intl.state === 'ok') parts.push(`国际 ${fmt(intl.remain)}`)
        if (parts.length === 0) {
          emit({ text: 'WorkBuddy 未登录' })
          return
        }
        emit({ text: parts.join(' · ') })
      }
      void tick()
      const timer = setInterval(() => void tick(), FILTER_TTL_MS)
      stripTimer = timer
      return () => {
        alive = false
        clearInterval(timer)
        if (stripTimer === timer) stripTimer = undefined
      }
    })

    ctx.dshGo.panel('wb-detail', {
      view: () => ({
        type: 'stack',
        title: 'WorkBuddy 积分',
        children: [
          {
            type: 'row',
            children: [
              {
                type: 'metric',
                label: '国内版剩余',
                value: { $: 'data.cn' },
                caption: { $: 'data.cnNote' }
              },
              {
                type: 'metric',
                label: '国际版剩余',
                value: { $: 'data.intl' },
                caption: { $: 'data.intlNote' }
              }
            ]
          },
          { type: 'text', text: '优先使用的账号（点一行切换）', tone: 'muted' },
          { type: 'list', items: { $: 'data.switcher' } },
          { type: 'text', text: '各账号积分包', tone: 'muted' },
          { type: 'table', columns: ['账号', '套餐', '剩余', '总量', '已用', '到期'], rows: { $: 'data.rows' } },
          { type: 'text', text: '不扣积分的模型', tone: 'muted' },
          { type: 'list', items: { $: 'data.free' } },
          { type: 'callout', tone: 'info', text: { $: 'data.hint' } },
          { type: 'actions', items: [{ label: '刷新', action: 'refresh', style: 'primary' }] }
        ]
      }),
      data: (scope, emit) => {
        let alive = true
        void buildPayload(false).then((payload) => {
          if (alive) emit(payload)
        })
        return () => {
          alive = false
        }
      },
      actions: {
        refresh: async () => {
          cache.clear()
          rateCache.clear()
          const payload = await buildPayload(true)
          // refresh 只重取视图；数字要立刻变必须靠 patch。
          return { refresh: true, patch: payload, toast: '已刷新' }
        },
        switch: async (scope, event) => {
          const regionId = String(event?.value?.region ?? '')
          const accountId = String(event?.value?.account ?? '')
          const region = REGIONS[regionId]
          if (region === undefined || accountId.length === 0) {
            return { toast: '切换参数不对' }
          }
          try {
            const result = switchPreferred(region, accountId)
            if (result.changed !== true) return { toast: result.reason }
          } catch (error) {
            return { toast: `切换失败：${error instanceof Error ? error.message : String(error)}` }
          }
          cache.clear()
          rateCache.clear()
          const payload = await buildPayload(true)
          return { refresh: true, patch: payload, toast: '已切换首选账号，下一个请求生效' }
        }
      }
    })

    ctx.on('dispose', () => {
      if (stripTimer !== undefined) clearInterval(stripTimer)
    })
  })
}
