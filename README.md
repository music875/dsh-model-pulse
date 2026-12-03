# dsh-model-pulse

**在 dsh-go 手机 App 的输入框上方，常驻一行当前模型的关键读数。**

**只接入有官方 API 机制的渠道。** 没有公开余额接口的厂商不做假数据，只报 key 是否可用。

```
谷 • 5 折 • ¥12.40          ← DeepSeek（错峰 + 余额）
资源包 7.6万                 ← 智谱 GLM（余量 + 可用性）
$3.21                       ← OpenRouter（美元额度）
¥8.50                       ← Moonshot（现金余额）
key 可用                     ← OpenAI / Anthropic（无公开余额接口）
```

## 支持矩阵（12 家，均已实测验证）

| 厂商 | key | 显示内容 | 依据 |
|---|---|---|---|
| DeepSeek | `DEEPSEEK_API_KEY` | 错峰峰谷 + 现金余额 | `GET /user/balance` ✔ |
| 智谱 BigModel | `CUSTOM_OPEN_BIGMODEL_2_API_KEY`<br>`ZHIPU_API_KEY` | 资源包余量 + 可用性 | 账单接口 ✔ + `/models` ✔ |
| Moonshot / Kimi | `MOONSHOT_API_KEY` | 现金余额 ¥ | `GET /v1/users/me/balance` ✔ |
| 硅基流动 | `SILICONFLOW_API_KEY` | 现金余额 ¥ | `GET /v1/user/info` ✔ |
| OpenRouter | `OPENROUTER_API_KEY` | 美元额度 | `GET /api/v1/credits` ✔ |
| 通义千问 | `DASHSCOPE_API_KEY` | key 可用 / 限流 / 无额度 | `GET /compatible-mode/v1/models` ✔ |
| 豆包 / 火山方舟 | `ARK_API_KEY` | key 可用 / 限流 / 无额度 | `GET /api/v3/models` ✔ |
| 百度千帆 | `QIANFAN_API_KEY` | key 可用 / 限流 / 无额度 | `GET /v2/models` ✔ |
| MiniMax | `MINIMAX_API_KEY` | 美元余额 | `POST /account/query_balance` ✔ |
| OpenAI | `OPENAI_API_KEY` | key 可用 | `GET /v1/models` ✔ |
| Anthropic | `ANTHROPIC_API_KEY` | key 可用 | `GET /v1/models` ✔ |
| xAI / Grok | `XAI_API_KEY` | key 可用 | `GET /v1/models` ✔ |

## 为什么有些厂商只显示「key 可用」

不是偷懒，是这些厂商**确实没有公开的余额查询接口**。经过逐一核实：

| 厂商 | 结论 |
|---|---|
| OpenAI | `credit_grants` 返回 403「must be made with a session key」，只允许浏览器会话；`organization/costs` 需要 Admin key，且只报「已花」不报「还剩」 |
| Anthropic | `/api/oauth/usage` 是订阅 OAuth 接口，API key 请求返回 403；Usage & Cost Admin API 同样只报用量不报余额 |
| 通义 / 豆包 / 千帆 | 无余额接口，只有用量统计 |
| xAI | 官方 OpenAPI 规范里除 `/2/usage/tweets` 外无任何 billing 路径，余额只在 console 网页显示 |

**余额耗尽时 `/models` 仍返回 200**（它不消耗 token，也不检查余额），所以文案写「key 可用」而不是「有额度」——这是准确的，不夸大。

## 零成本探测

所有「可用性探测」都走 `GET /models`（纯读接口），**不发对话请求**。

早期版本用 `max_tokens=1` 的 chat 请求探测，看起来只花 1 个 token，但状态条每 10 秒轮询一次，一天就是 8640 条真实调用，一个月累计会产生实际扣费，账单里还会出现一串无意义调用。已全部改掉。

## 中转站一律跳过

provider 名命中以下特征就不套官方余额：

```
proxy · relay · forward · mirror · gateway
中转 · 代理 · 转发 · 镜像
toter · ygxnhzy · api2d · openai-sb · oneapi · newapi
```

理由：中转站和官方是两套账。拿官方余额接口去查中转站，要么报错，要么显示不属于你的数字。

## 1.2.1 修复

本版修掉 6 个真实 bug，全部经实测确认：

| # | 问题 | 后果 | 修法 |
|---|---|---|---|
| 1 | OpenAI 用 `chatgpt.com/backend-api/wham/usage` | 那是网页订阅接口，API key 调不通，永远显示不出来 | 改为 `api.openai.com/v1/models` 探测 |
| 2 | Anthropic 用 `/api/oauth/usage` | 订阅 OAuth 接口，API key 返回 403 | 改为 `/v1/models` 探测 |
| 3 | MiniMax 用 `GET /v1/query/account` | 实测 404，端点根本不存在 | 改为 `POST /account/query_balance` |
| 4 | xAI 用 `GET /v1/me` 解析 `balance` 字段 | 该端点不存在，且 xAI 无余额接口 | 改为 `/v1/models` 探测 |
| 5 | 3 个厂商用 `max_tokens=1` chat 探测 | 每 10 秒一次真实调用，持续扣费 | 全部改为 `/models` 零成本探测 |
| 6 | `gpt-4o`、`ernie` 等模型名匹配不上 | 用户按模型名配 provider 时识别失败 | 正则补 `gpt` / `o1` / `o3` / `ernie` |

另外：智谱支持 `ZHIPU_API_KEY` 与 `CUSTOM_OPEN_BIGMODEL_2_API_KEY` 双别名，用户配哪个都能识别。

## 安装

```sh
dsh plugin --profile web add https://github.com/music875/dsh-model-pulse
```

装完在 App 里**重启本机引擎**（设置 › 本机引擎 › 重启）生效。

本插件是 **dsh-go 原生插件**，不是 Cordis bundle。目录在 `$DSH_HOME/dsh-go/plugins/`。

> **插件昵称是 `dsh-modeL-pulse`**（App 里显示的名字）。包名必须保持全小写 `dsh-model-pulse`——桥接层的包名校验只接受小写，改了插件就挂不上原生界面。

## 已知限制

- **只有 dsh-go 原生界面显示**，网页/桌面版看不到。
- **峰谷只有 DeepSeek**：其它厂商没有可靠的公开错峰定价数据，不编造。
- **一半厂商只能判可用性**：这是上游接口的现实，不是实现缺陷。
- **中转站不显示任何读数**：设计如此。
