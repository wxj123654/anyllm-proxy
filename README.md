# anyllm-proxy

统一的本地 LLM 代理服务器。用一个进程同时代理多个供应商，每个供应商既支持 **OAuth 订阅登录**（SuperGrok / ChatGPT Plus / Claude Pro），也支持 **API Key**。ZCode / Claude Code / Codex CLI 等 AI 编程工具只需指向 `localhost` 即可调用所有供应商。

## 快速开始

### 1. 安装依赖

```bash
cd C:\Users\19425\Documents\anyllm-proxy
npm install
```

### 2. 配置凭据

复制环境变量模板并填入你的 Key：

```bash
cp .env.example .env
# 编辑 .env，填入你有 Key 的供应商
```

### 3. 启动服务

```bash
npm run dev    # 开发模式（热重载）
# 或
npm run build && npm start
```

启动后访问 `http://localhost:8787/` 查看已启用的供应商列表。

### 4. ZCode 配置

**完整步骤、思考等级、易错点**见 [`docs/zcode-setup.md`](docs/zcode-setup.md)。

要点：

- 实际生效文件是 **`%USERPROFILE%\.zcode\v2\config.json`**（不是旧的 `~/.zcode/config.json`）
- Provider `kind` 用 `openai-compatible`，`baseURL` 指向 `http://localhost:8787/<provider>/v1`
- `apiKey` 填 `"any"` 即可（真实凭据由代理注入）
- 若要在 ZCode 里调 Grok **思考等级**，模型上必须写磁盘格式：

```json
"reasoning": {
  "enabled": true,
  "variants": ["low", "medium", "high"],
  "defaultVariant": "high"
}
```

- **先完全退出 ZCode 再改 config**，否则进程会用内存旧状态回写覆盖你的修改

## 支持的供应商

| 供应商 | 登录方式 | 端点路径 | 状态 |
|--------|---------|---------|------|
| **Grok (xAI)** | OAuth 设备码（SuperGrok 订阅） | `/grok/v1/*` | ✅ 可用 |
| **Kimi (Moonshot)** | API Key | `/kimi/v1/*` | ✅ 可用 |
| **DeepSeek** | API Key | `/deepseek/v1/*` | ✅ 可用 |
| **Codex (OpenAI)** | OAuth（ChatGPT 订阅）或 API Key | `/codex/v1/*` | ✅ 可用 ¹ |
| **Claude (Anthropic)** | OAuth 手动粘贴（Pro/Max 订阅）或 API Key | `/claude/v1/*` | ✅ 可用 |
| **OpenCode Go** | API Key（源自订阅） | `/opencodego/v1/*` | ✅ 可用 |

> ¹ Codex 的 OAuth 模式走 `chatgpt.com/backend-api/codex`，该私有端点可能要求未公开的 attestation header。设置 `OPENAI_API_KEY` 走公开 `/v1/responses` 端点是最可靠的路径（ResponsesAdapter 自动转换格式）。

### Vision（图片输入）

支持多模态图片输入。客户端按 OpenAI 格式发 `content: [{type:"image_url", image_url:{url}}]`（base64 data URL 或 http URL）即可：

- **Grok / Kimi / DeepSeek / OpenCode / Claude**：`image_url` 直接透传到上游（Claude 走 Anthropic 官方 OpenAI 兼容端点，原生支持）
- **Codex**：代理自动把 `image_url` 转成 Responses API 的 `input_image`

> ZCode 侧需把模型配置的 `modalities.input` 设为 `["text","image"]`，否则 UI 不启用图片上传。详见 [`docs/zcode-setup.md`](docs/zcode-setup.md) §6。不支持独立附件上传接口（`/files`），仅支持请求 JSON 内联图片。

### OAuth 登录

```bash
# Grok — 设备码流程（浏览器输入短码）
npm run login -- grok

# Codex — 设备码流程
npm run login -- codex

# Claude — 手动粘贴流程（浏览器授权后复制 code 粘贴）
npm run login -- claude
```

登录后 token 自动存储到 `~/.anyllm-proxy/credentials.json`，过期前自动刷新。

### 各供应商环境变量

| 变量 | 供应商 | 说明 |
|------|--------|------|
| `MOONSHOT_API_KEY` | Kimi | platform.moonshot.ai 获取 |
| `DEEPSEEK_API_KEY` | DeepSeek | platform.deepseek.com 获取 |
| `OPENCODE_API_KEY` | OpenCode Go | 订阅页获取 |
| `XAI_OAUTH_TOKEN` | Grok | 可选：跳过 OAuth 直接注入 token |
| `OPENAI_API_KEY` | Codex | 走 API Key 模式 |
| `CLAUDE_CODE_OAUTH_TOKEN` | Claude | 可选：注入 OAuth token |
| `ANTHROPIC_API_KEY` | Claude | 走 API Key 模式 |

## 架构

本项目采用三个**深模块**（deep module）设计：

- **CredentialProvider** — 认证抽象（OAuth / ApiKey / StaticToken 三种 adapter）
- **Forwarder** — 请求转发（凭证注入 + SSE 透传 + 重定向禁止 + JSON 安全校验）
- **ProtocolAdapter** — 协议转换（OpenAI ↔ Responses API 等，正交于供应商）

供应商退化为纯配置文件。详见 [docs/architecture.md](docs/architecture.md)。

## 安全

- 凭据存储在 `~/.anyllm-proxy/credentials.json`，文件权限 `0600`
- 所有上游响应经过 JSON 解析后重新序列化，防止非 JSON 内容注入
- OAuth 请求禁止重定向（防凭证重放攻击）
- OAuth 端点域名白名单校验（防 SSRF）
- CLI 登录的 providerId 经硬编码白名单校验

## 开发

```bash
npm run typecheck   # 类型检查
npm run build       # 编译到 dist/
npm run dev         # tsx 热重载开发
```
