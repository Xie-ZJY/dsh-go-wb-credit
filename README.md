# dsh-go-wb-credit

在 [dsh-go](https://github.com/ccch1mneyyy/dsh-Go) 手机 App 里看 **WorkBuddy 积分**的原生插件：输入框上方一行显示国内版与国际版的剩余积分，点开是一个面板——每个账号、每个积分包、哪些模型不扣积分，还能直接切换「优先用哪个账号」。

**下载**：[最新构建](https://github.com/Xie-ZJY/dsh-go-wb-credit/releases/latest)

那边的 `Source code (zip)` 是 GitHub 自动打的整包，直接用。仓库另附一个 `plugin-only.zip`（几 KB），只要插件时用它。

## 需要什么

| 项 | 说明 |
|---|---|
| App | dsh-go（原生界面插件，不是 Cordis 网页插件） |
| 前置插件 | [`@huai_xin/dsh-workbuddy`](https://www.npmjs.com/package/@huai_xin/dsh-workbuddy)，已登录至少一个账号 |
| Node | 18+（插件只用 `node:fs` / `node:os` / `node:path` 和全局 `fetch`，无第三方依赖） |

本插件**不登录、不存密码**。token 从 workbuddy 已经写下的文件里读：

```
${DSH_HOME:-~/.dsh}/dsh-workbuddy/credentials.json      ← 各账号 token（不提交、不外传）
${DSH_HOME:-~/.dsh}/dsh-workbuddy/accounts-<region>.json ← 只有顺序和昵称
```

读不到就降级成「未登录」，不会抛异常、不会让界面变红。详见 [examples/README.md](examples/README.md)。

## 装

```sh
# 1. 插件（仓库里已经放进 plugin/ 一层，解压的 zip 直接 cp 也行）
cp -r plugin ~/.dsh/dsh-go/plugins/local-wb-credit
chmod -R u+rw ~/.dsh/dsh-go/plugins/local-wb-credit

# 2. 装进当前 profile
dsh plugin --profile web add ~/.dsh/dsh-go/plugins/local-wb-credit
```

装完重启 App，输入框上方就有 `WorkBuddy 积分` 胶囊。

卸载：

```sh
dsh plugin --profile web remove local-wb-credit
rm -rf ~/.dsh/dsh-go/plugins/local-wb-credit
```

> 目录名和包名都必须是 `local-wb-credit`：它同时是 `package.json` 的 `name`、`cordis.patch.yml` 的 `name` 和 `lib/index.js` 导出的 `name`，三处不一致 dsh-go 就不认。

## 面板

| 位置 | 内容 |
|---|---|
| 输入框上方胶囊 `wb-balance` | `国内 12,340 · 国际 860`，每 60 秒重读一次缓存值 |
| 面板 `wb-detail` | 两个 metric（剩余）+ 账号列表 + 积分包表格 + 零倍率模型 + 刷新 |
| 动作 `wb-refresh` | 清缓存后开面板，立刻去上游取新数 |

**切换优先账号**：点列表里的「点此切换」，把那个账号换到首位，下一个请求生效。

## 数据是怎么来的

两个接口分工明确，别混：

| 接口 | 给什么 |
|---|---|
| `POST /billing/meter/get-user-resource-summary` | `Packages[].CycleTotalCapacity / CycleRemainCapacity / CycleUsedCapacity`、`TotalCredits` —— **唯一带「已用」的接口**，剩余合计看这里 |
| `POST /v2/billing/meter/get-user-resource` | 只有包名 `PackageName` 与到期 `CycleEndTime`，两边按 `PackageCode` 合并 |

`get-user-resource` 里的 `TotalDosage` 是额度**总量**，不是剩余——拿它当余额显示会直接看错。

零倍率模型来自目录端点（国内 `/console/enterprises/personal/models`，国际 `/v3/config`），`credits` 形如 `x1.5`，取 `x0` 的那批。

## 已知限制

- 余额按部署整体缓存 **5 分钟**；倍率缓存 30 分钟；胶囊文字 60 秒刷新一次。要立刻看新数就点「刷新」。
- 国际站 TLS 握手常被掐断（`ECONNRESET`），代码里自带最多 3 次退避重试，所以那一下可能慢十几秒——面板不会卡住，胶囊读的是缓存。
- 企业账号（`ultimate`）的 summary 里**没有个人积分包**，这是正常形态，面板会写「企业额度」而不是 0。
- 切换账号是**改写 `credentials.json`**（交换 token 到主账号的 ref，改前自动备份）。这是 workbuddy 把 `primary` 强制排第一决定的唯一可靠路径，不是本插件的偏好。
- 上游接口是非公开的，字段随版本变；变了改 `lib/index.js` 里的 `fetchBalance` 就行，UI 层不用动。

## 开发

```sh
# 结构与可加载性（用的是 dsh-go 自带的检查器）
node "${DSH_HOME:-$HOME/.dsh}/skills/dsh-go-plugin/kit/bin/check.mjs" "$PWD/plugin" --load

# 仓库门禁：清单一致 / 面板声明 / 凭据扫描 / 写死绝对路径 / 模块可加载
node .github/verify.mjs --verbose
```

CI 只做 GitHub 给不了的事：`plugin-only.zip`、`BUILD.txt`、`SHA256SUMS.txt`，资产名固定并覆盖同名文件。整包由 GitHub 在每个 release 页脚自动附上，不重复打包。

源码不含任何凭据；CI 会在每次 push 时扫一遍 token / 私钥 / 硬编码口令 / 手机号，命中即红。

## 许可

MIT © 2026 Xie-ZJY
