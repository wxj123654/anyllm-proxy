# 架构设计文档

## 背景

本项目起源：将 SuperGrok 订阅接入 ZCode，参考了 [pi-grok](https://github.com/stnly/pi-grok) 和 [pi-grok-cli](https://github.com/kenryu42/pi-grok-cli) 的实现原理——通过 OAuth 设备码登录复刻官方 Grok CLI 身份，再走 `cli-chat-proxy.grok.com` 代理端点让请求计在订阅配额上。

扩展需求：不止 Grok，还要支持 Codex（ChatGPT 订阅）、Claude（Pro/Max 订阅）、Kimi、DeepSeek、OpenCode Go 等，每个供应商既可用 API Key 也可用 OAuth 登录。

## 原始方案的问题

初版方案是"每个供应商一个目录，各自实现 auth.ts + proxy.ts + router.ts"。经架构审查（`improve-codebase-architecture` skill），发现三个核心问题：

### 问题 1：OAuth 逻辑散落 = 浅模块

Grok、Codex、Claude 三个供应商都需要 OAuth，各自的 `auth.ts` interface 几乎相同（`login()` / `refresh()` / `getValidToken()`），implementation 也几乎相同（只是 client_id / endpoint / scope 不同）。

> **删除测试**：删掉 `grok/auth.ts`，OAuth/PKCE/设备码/刷新逻辑全部要重写。但三个文件的复杂度是重复的——真正的 seam 是**认证策略**，不是**供应商归属**。

### 问题 2：proxy.ts 是 6 个浅转发壳

每个 `proxy.ts` 做的都是同一件事：拿 credential → 拼 header → fetch 上游 → 转发 SSE。转发是真实职责，但被复制了 6 遍。

### 问题 3：协议转换困在供应商目录里

Codex 的 `responses-bridge.ts`（chat/completions ↔ Responses API 转换）被塞进 `codex/` 目录。但协议格式和供应商身份是正交维度——如果 DeepSeek 的 Responses endpoint 也需要转换，逻辑会重复。

## 优化后的架构：三个深模块

### 1. CredentialProvider（认证 seam）

```
interface CredentialProvider {
  getAuthHeader(ctx): Promise<AuthHeader>   // 统一输出
  isAuthenticated(): Promise<boolean>
}
```

三种 adapter 满足这个 interface：

| Adapter | 深度 | 说明 |
|---------|------|------|
| `OAuthCredentialProvider` | **深** | 吸收 PKCE 生成、设备码流程、浏览器回调、token 轮询、自动刷新（过期前 5 分钟）、JWKS 校验、单飞刷新锁。配置只需 client_id / endpoint / scope |
| `ApiKeyCredentialProvider` | 浅但合理 | Key 就是 Key，没有复杂逻辑，但 interface 统一了 Forwarder 的契约 |
| `StaticTokenProvider` | 浅但合理 | 环境变量注入的 OAuth token，跳过交互登录。三个 adapter 共存验证了 seam 的真实性 |

**Leverage**：新增 OAuth 供应商只需加 config，不加代码。
**Locality**：OAuth 的 bug 集中在一个文件，不再散在 3 个供应商目录。

### 2. Forwarder（转发深模块）

```
async function forward(req, res, config: ForwarderConfig): Promise<void>
```

吸收：凭证注入、重定向禁止（凭证重放防护）、请求超时、额外 header 盖章、模型名映射、SSE 流式透传、上游错误归一化、JSON 安全校验（parse 后重新序列化，防止非 JSON 内容注入）。

每个供应商的 router 是一行：`await forward(req, res, config)`。

### 3. ProtocolAdapter（协议转换，正交维度）

```
interface ProtocolAdapter {
  transformRequest(body, ctx): unknown
  transformResponse(rawBody, ctx): string
  mapPath(subPath): string
}
```

- `PassthroughAdapter`（默认）：OpenAI → OpenAI，只做模型名映射
- `ResponsesAdapter`（Codex）：chat/completions ↔ Responses API

协议转换和供应商身份正交——一个供应商声明用哪个 adapter，而不是把转换逻辑写进供应商目录。

## 目录结构

```
src/
├── core/                          # 深模块
│   ├── credential-provider.ts     # interface + CredentialError
│   ├── oauth-provider.ts          # 深：PKCE + 设备码 + 授权码 + 刷新 + JWKS
│   ├── apikey-provider.ts         # adapter
│   ├── static-token-provider.ts   # adapter
│   ├── multi-account-provider.ts  # adapter：多账号轮转 + 配额故障转移 (阶段三)
│   ├── jwks.ts                    # ES256 id_token 签名验证 (阶段三)
│   ├── forwarder.ts               # 深：转发 + 安全 + SSE 转换钩子 + 429 故障转移
│   └── protocol/
│       ├── types.ts               # ProtocolAdapter interface (+ SSE 转换)
│       ├── passthrough.ts         # 默认 adapter
│       └── responses-bridge.ts    # Codex Responses API 转换 (非流式 + SSE)
├── providers/                     # 纯配置，无逻辑
│   ├── registry.ts                # provider id → config 映射
│   ├── grok.ts                    # config: OAuth params + proxy headers
│   ├── codex.ts                   # config: OAuth + ResponsesAdapter
│   ├── claude.ts                  # config: OAuth(APIKey) + beta header
│   ├── kimi.ts                    # config: ApiKey
│   ├── deepseek.ts                # config: ApiKey
│   └── opencodego.ts             # config: ApiKey
├── store/credentials.ts           # JSON 文件 0600 存储 + 内存 adapter
├── utils/
│   ├── stream.ts                  # 流式透传
│   └── sse.ts                     # SSE 解析 + 序列化 (阶段三)
├── cli/login.ts                   # OAuth 登录命令 (设备码 + 手动粘贴)
├── server.ts                      # 路由挂载
├── config.ts                      # 环境变量配置 + .env 加载（见下文）
└── index.ts                       # 入口
```

## 配置加载（.env）

所有凭据与设置都从 `process.env` 读取。但 `npm run dev` / `npm start` 启动的进程并不会自动 export `.env`——如果不在代码里加载，README 里"编辑 `.env`"的指引就是空话。

`config.ts` 的 `loadConfig()` 在解析任何变量前先调用 `loadDotenv()`，一个零依赖的极简 `.env` 解析器（纯 Node `fs`，不引入 dotenv）。因此 `npm run dev`、`npm start`、`npm run login` 三条入口都自动生效。

语义：

| 规则 | 行为 |
|------|------|
| 文件路径 | `<cwd>/.env`，缺失不报错（回退到真实环境变量） |
| 优先级 | **真实环境变量始终胜出**——已存在于 `process.env` 的 key 不被覆盖 |
| 注释 / 空行 | `#` 开头的行和空行跳过 |
| 引号 | 值两端匹配的单 / 双引号会被剥除 |
| 容错 | 无法解析的行静默跳过 |

`OAuthCredentialProvider` 登录得到的 token 存在 `~/.anyllm-proxy/credentials.json`，不依赖 `.env`。`StaticTokenProvider` 的注入型 token（如 `XAI_OAUTH_TOKEN`）属环境变量，若写在 `.env` 里同样会被加载。

## 安全设计

| 威胁 | 防护 |
|------|------|
| **凭证重放**（OAuth 重定向到攻击者） | `redirect: "manual"`，任何 3xx 直接拒绝 |
| **SSRF**（伪造 OAuth 端点） | OAuth URL 域名白名单（`auth.x.ai` / `auth.openai.com` / `platform.claude.com` / `claude.ai`），只允许 HTTPS |
| **响应注入**（上游返回 HTML 而非 JSON） | 非流式响应 `safeParseJson` 后用 `res.json()` 重新序列化；非 JSON 上游响应返回 502 错误 |
| **日志注入** | redirect target 不写入日志 |
| **凭据泄露** | credentials.json 权限 0600，不离开本机 |
| **token 过期** | 过期前 5 分钟自动刷新（单飞锁防并发） |
| **JWK 注入**（伪造 id_token 签名密钥） | ES256 锁定、禁止 `jku`/`jwk`/`x5u` header 参数、JWKS 缓存 + kid 强制刷新 |
| **配额耗尽**（单账号 429） | MultiAccountProvider 自动故障转移到下一个账号，配额到期自动恢复 |

## 各供应商接入参数

### Grok (xAI)

| 参数 | 值 |
|------|-----|
| client_id | `b1a00492-073a-47ea-816f-4c329264a828` |
| 设备码端点 | `https://auth.x.ai/oauth2/device/code` |
| Token 端点 | `https://auth.x.ai/oauth2/token` |
| API 端点 | `https://cli-chat-proxy.grok.com/v1` |
| 特殊 headers | `x-grok-client-version: 0.2.101`、`x-grok-client-mode: interactive`、`X-XAI-Token-Auth: xai-grok-cli`、`x-authenticateresponse: authenticate-response` |
| 模型映射 | `grok-4.5` → `grok-4.5-build` |

### Codex (OpenAI)

| 参数 | 值 |
|------|-----|
| client_id | `app_EMoamEEZ73f0CkXaXp7hrann` |
| 设备码端点 | `https://auth.openai.com/api/accounts/deviceauth/usercode`（JSON body） |
| 设备码轮询 | `https://auth.openai.com/api/accounts/deviceauth/token`（JSON body） |
| 验证页 | `https://auth.openai.com/codex/device` |
| Token 端点 | `https://auth.openai.com/oauth/token`（form-urlencoded 换 code） |
| redirect_uri | `https://auth.openai.com/deviceauth/callback` |
| flow | `openai-device`（非 RFC 8628） |
| API 端点 | `https://chatgpt.com/backend-api/codex`（Responses API） |
| API Key 模式 | `https://api.openai.com/v1` |

### Claude (Anthropic)

| 参数 | 值 |
|------|-----|
| client_id | `9d1c250a-e61b-44d9-88ed-5944d1962f5e` |
| Authorize | `https://claude.ai/oauth/authorize` |
| Token | `https://platform.claude.com/v1/oauth/token` |
| API 端点 | `https://api.anthropic.com/v1/messages` |
| OAuth 必需 header | `anthropic-beta: oauth-2025-04-20` |
| API Key header | `x-api-key`（非 Bearer） |

### Kimi / DeepSeek / OpenCode Go

纯 API Key，无 OAuth。详见各自 provider 配置文件。

## 实现阶段

| 阶段 | 内容 | 状态 |
|------|------|------|
| **一** | 骨架 + 三个深模块 + Grok(OAuth) + Kimi/DeepSeek/OpenCodeGo(APIKey) | ✅ 完成 |
| **二** | Codex（OAuth + ResponsesAdapter 双向转换）+ Claude（OAuth 手动粘贴流程） | ✅ 完成 |
| **三** | SSE 流式转换 + 多账号故障转移 + JWKS 校验 | ✅ 完成 |

### 阶段二新增

**OAuthProvider 扩展**：新增 `buildAuthorizeUrl()` + `exchangeAuthCode()` 支持授权码流程（Claude 用）。Grok 走 RFC 8628 设备码；Codex 走 OpenAI 自定义 JSON 设备认证（`flow: "openai-device"`：usercode → poll token → form 换 authorization_code）。`OAuthProviderConfig` 新增可选字段：`authorizeUrl`、`redirectUri`、`flow`、`deviceAuthTokenUrl`、`verificationUri`。

**ResponsesAdapter 完整实现**：非流式 chat/completions ↔ Responses 双向转换。请求侧：messages→input、system→instructions、tools 扁平化、max_tokens→max_output_tokens、tool 结果→function_call_output。响应侧：output 数组展平为 choices，function_call→tool_calls。

**Codex ChatGPT 订阅端约束**（实测）：`chatgpt.com/backend-api/codex/responses` 要求 `stream=true`、`store=false`，拒绝 `max_output_tokens`，且模型必须用具体 slug（如 `gpt-5.6-sol`，别名 `gpt-5.6` 会 400）。`ResponsesAdapter({ chatgptCodexMode: true })` 会强制这些约束；上游 SSE 可能无 `Content-Type`，Forwarder 用 `wantsStream` 兜底按 SSE 解析。部分环境仍可能要求未公开的 attestation header。

**Claude 手动粘贴流程**：Claude 不支持设备码，也不支持 localhost 回调。流程为：CLI 打开 `claude.ai/oauth/authorize` → 用户授权后跳到 `platform.claude.com/oauth/code/callback` 页面显示 code → 用户复制粘贴回 CLI。

### 阶段三新增

**SSE 流式协议转换**：`ProtocolAdapter` interface 新增可选方法 `transformSseChunk()`。`Forwarder` 检测上游返回 `text/event-stream` 时，若 adapter 提供此方法，则通过 `SseParser`（`utils/sse.ts`）逐事件解析、转换、重新序列化后输出，而非原样透传字节。`ResponsesAdapter` 实现了完整的 Responses SSE 事件 → CC delta chunk 转换（`response.output_text.delta` → `delta.content`、`response.function_call_arguments.delta` → `delta.tool_calls`、`response.completed` → `finish_reason` + `[DONE]`）。PassthroughAdapter 不实现此方法，保持零开销透传。

**多账号故障转移**：新增 `MultiAccountProvider`（`core/multi-account-provider.ts`），本身满足 `CredentialProvider` interface，内部持有多个子 provider 轮转。Forwarder 收到 429 时检查 credential 是否有 `markExhausted()` 方法，有则标记当前账号耗尽并自动重试一次（切到下一个账号）。配额到期后账号自动恢复。这让 Forwarder 无感知地支持多账号——seam 的威力。

**JWKS ES256 校验**：新增 `JwksVerifier`（`core/jwks.ts`），验证 OAuth id_token 的 ES256 签名。算法锁定 ES256、禁止 `jku`/`jwk`/`x5u` header 参数（防 JWK 注入）、JWKS 缓存 1 小时 + kid 未命中强制刷新（处理密钥轮换）。在 `OAuthProviderConfig.jwksUri` 配置后启用，校验失败非致命（仅 warn 日志，token 仍可用于 API 调用）。

### Vision（多模态图片）支持

客户端（ZCode）统一发 OpenAI chat-completions 格式，图片以 `content: [{type:"image_url", image_url:{url,detail?}}]` 内联（base64 data URL 或 http URL）。各 provider 的处理：

| Provider | 适配器 | 图片处理 | 是否需转换 |
|----------|--------|----------|-----------|
| Grok / Kimi / DeepSeek / OpenCode | Passthrough | OpenAI `image_url` 透传到 OpenAI 兼容上游 | 否（透传即可） |
| Claude | Passthrough | OpenAI `image_url` 透传到 Anthropic 官方 OpenAI 兼容端点（`api.anthropic.com/v1/chat/completions`，原生支持 `image_url`） | 否 |
| Codex | ResponsesAdapter | OpenAI `image_url` → Responses `input_image` | **是** |

**关键发现**：Anthropic 官方托管 OpenAI 兼容端点，原生接受 `image_url`，故 Claude 无需额外适配器——ZCode 发的 OpenAI 格式图直接透传即可。

**共享转换层** `core/protocol/vision.ts`：`normalizeContent()` 把 OpenAI content（string 或 part 数组）归一成 provider 无关的 `NormalizedPart`（text / image），统一处理 `image_url` 的两种形态（字符串 / `{url,detail}` 对象）并丢弃不支持的 part（audio/file）。各适配器再把 `NormalizedPart` 转成自家线协议格式。

**ResponsesAdapter 修复**：原本 `extractText` 丢掉所有非文本 part，导致 Codex 路径图片被剥光。现 user/assistant 常规消息改用 `normalizeContent` 取 parts，`toInputMessage` 生成多 part 的 `content`：text → `input_text`/`output_text`，image → `{type:"input_image", image_url, detail?}`。system / tool / assistant+tool_calls 仍走纯文本（`extractText` 内部基于 `normalizeContent` 取文本）。响应侧无需改（vision 回答以 `output_text` 文本返回）。

**请求体上限**：`server.ts` 的 JSON limit 由 10MB 调到 50MB，以容纳内联 base64 图片。

**ZCode 侧前置条件**：模型配置的 `modalities.input` 必须含 `"image"`，否则 ZCode UI 不启用图片上传、不会发图。详见 `docs/zcode-setup.md`。

**测试**：项目首个测试套件（vitest）。`vision.test.ts` 覆盖 `normalizeContent` / `partsToText` 的各种 content 形态；`responses-bridge.test.ts` 覆盖图片保留 + 纯文本 / system / tool / assistant+tool_calls 回归。生产 tsconfig 排除 `*.test.ts`，build 不产出测试。
