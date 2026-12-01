# 本仓库不含任何凭据

插件自己不登录、不存密码。它只读 `@huai_xin/dsh-workbuddy` 写在本机的两个文件：

| 文件 | 谁写 | 里面是什么 |
|---|---|---|
| `${DSH_HOME:-~/.dsh}/dsh-workbuddy/credentials.json` | workbuddy 登录后写入 | 各账号的 token，key 形如 `WORKBUDDY_CN_TOKEN`、`WORKBUDDY_CN_TOKEN#<accountId>` |
| `${DSH_HOME:-~/.dsh}/dsh-workbuddy/accounts-<region>.json` | workbuddy 维护 | 只存顺序和昵称，不存 token |

`accounts-<region>.json` 的结构（仅示意，值都是占位）：

```json
{
  "version": 1,
  "order": ["primary", "acc_xxxx"],
  "accounts": {
    "primary": { "nickname": "主账号", "uid": "000000" },
    "acc_xxxx": { "nickname": "备用号", "uid": "000000" }
  }
}
```

所以：

- 这两个文件**不要提交**（`.gitignore` 已挡住，CI 也会拦）。
- 换机器时不要拷 `credentials.json`，在新机器上重新登录 workbuddy 更干净。
- 插件读不到这两个文件时不会抛异常，面板显示「未登录」。

「切换首选账号」这个动作会**改写** `credentials.json`：把目标账号的 token 换到主账号的 ref 上，并先备份一份。这是 workbuddy 插件把 `primary` 强制排在最前决定的，不是本插件的随意设计，详见 README 的「切换账号」一节。
