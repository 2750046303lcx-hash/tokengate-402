# tokengate-402

给 AI 交易机器人用的 Base 代币安检 API。机器人每次支付 **0.01 USDC**，可获取蜜罐信号、买卖税、流动性和风险原因。项目使用 Cloudflare Workers、TypeScript 和 Hono。

## Public API

Screen a token on Base for honeypot signals, buy and sell taxes, and DEX liquidity. Each check costs **0.01 USDC** using x402 v2. Opening the following example without a payment signature returns a free HTTP 402 quote.

```text
GET https://tokengate-402.2750046303lcx.workers.dev/check?address=0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913
```

[Health](https://tokengate-402.2750046303lcx.workers.dev/health) · [x402 manifest](https://tokengate-402.2750046303lcx.workers.dev/.well-known/x402.json) · [Agent instructions](https://tokengate-402.2750046303lcx.workers.dev/llms.txt)

## 在本机打开

安装 [Node.js](https://nodejs.org/)（22 或以上）后，在这个项目文件夹打开终端。首次运行时执行以下命令。

```powershell
npm ci
npm run dev
```

看到终端里的 `Ready on` 后，打开 [本机健康检查](http://127.0.0.1:8787/health)。若终端显示了不同的端口，以它显示的端口为准。按 `Ctrl+C` 停止服务。

## 接口

| 接口 | 用途 | 价格 |
| --- | --- | --- |
| `GET /health` | 运行状态、版本和网络 | 免费 |
| `GET /.well-known/x402.json` | x402 发现清单、报价与输入输出结构 | 免费 |
| `GET /.well-known/x402` | 同一份清单，兼容读取此路径的目录 | 免费 |
| `GET /llms.txt` | 给 AI Agent 阅读的使用说明 | 免费 |
| `GET /check?address=0x…` | 检查 Base 代币 | 0.01 USDC |
| `POST /check` | 同样的检查，支持 JSON | 0.01 USDC |

`address` 是 `0x` 加 40 个十六进制字符的非零地址。混合大小写地址通过 EVM 校验和检查。POST 需要 `Content-Type: application/json`，请求体示例见下方。

```json
{"address":"0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913"}
```

首次请求返回 HTTP `402`。客户端从 `PAYMENT-REQUIRED` 响应头读取 x402 v2 报价，用自己的钱包签名，再带 `PAYMENT-SIGNATURE` 重发同一请求。报价和签名网络为 Base 主网 `eip155:8453`，资产为原生 USDC，`10000` 是六位小数下的 `0.01 USDC`。402 同时提供 JSON 报价和 Bazaar 发现信息。 [x402 协议说明](https://docs.x402.org/introduction) · [Base USDC 合约](https://developers.circle.com/stablecoins/usdc-contract-addresses)

Worker 依次等 PayAI 验证签名授权并确认结算成功。收到有效的 Base 交易哈希后，Worker 才读取 Base 合约代码，然后并行调用三个风险数据源。结算回执通过 `PAYMENT-RESPONSE` 返回。付款状态不明时可能收到 `503` 和 `payment_settlement_unconfirmed`，请先根据原付款授权或已返回的交易哈希核查。 [PayAI Base 主网说明](https://docs.payai.network/x402/base-mainnet-express) · [PayAI 结算说明](https://docs.payai.network/x402/servers/payment-safety)

有付款凭证的请求会在结算前检查 JSON 和地址格式。链上合约代码在结算后检查，因此填入一个格式正确但没有部署代码的地址会在已支付后返回 `422`，并附结算回执。Base RPC 不可用时会返回 `503`，已结算的请求也会附回执。

## 怎么读结果

- `verdict` 是 `SAFE`、`CAUTION` 或 `DANGER`。`risk_score` 范围为 0 到 100，分数越高风险越大。`red_flags` 给出机器可读的原因代码。
- `is_honeypot` 为 `true`、`false` 或 `null`。任一来源报告蜜罐时，结果为 `DANGER`。`null` 表示缺少判断依据。
- `buy_tax` 和 `sell_tax` 是百分比，`5` 表示 5%。两个来源都有数值时取较高值。`liquidity_usd` 是 DexScreener 收录的相关 Base 池的去重美元流动性总额。未知值用 `null`。
- `sources_status` 分别给出 GoPlus、Honeypot.is 和 DexScreener 的状态。`ok` 为正常，`partial` 为数据不全，`no_data` 为无可用记录，`timeout` 为五秒超时，`error` 为请求或解析失败。部分数据缺失时，结果至少为 `CAUTION`。

`SAFE` 表示收集到的信号里未发现明显风险。机器人可以结合 `red_flags` 和 `sources_status` 决定是否中止交易。 [GoPlus 字段](https://docs.gopluslabs.io/reference/response-details) · [Honeypot.is](https://docs.honeypot.is/ishoneypot) · [DexScreener](https://docs.dexscreener.com/api/reference)

## 运行自测

在开发服务运行时，另开一个终端执行 `npm run test:http`，检查健康接口、两种请求方式的 `402` 报价以及发现清单。可用 `npm run test:http -- http://127.0.0.1:8788` 指定不同端口。

`npm test` 使用固定的样例响应验证并行抓取、打分、五秒超时、付款失败拦截和付款成功后的执行顺序。`npm run test:live` 直接在本地测试脚本中查询真实的三个数据源并显示各自状态。它们都不会产生主网转账。

## 发布到 Cloudflare

`npm run build` 在本机检查部署包。准备正式公开发布时，在终端运行 `npx wrangler login`，按浏览器提示登录自己的 Cloudflare 账号，再运行 `npm run deploy`。部署后的地址会显示在终端。 [Wrangler 官方命令](https://developers.cloudflare.com/workers/wrangler/commands/general/)

`wrangler.toml` 已配置 `PAY_TO_ADDRESS`、PayAI `FACILITATOR_URL` 和 Base `BASE_RPC_URL`。公开收款地址足够接收 USDC，服务端不需要钱包私钥或助记词。PayAI 的匿名结算额度有限，费率和支持网络见其公开接口。 [PayAI 网络与费率](https://facilitator.payai.network/supported)
