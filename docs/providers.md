# 供应商接入速查表

## Grok (xAI SuperGrok)

- **登录方式**: OAuth 2.0 设备码 + PKCE
- **走订阅**: 请求路由到 `cli-chat-proxy.grok.com`（而非 `api.x.ai`），计在 SuperGrok 配额上
- **登录命令**: `npm run login -- grok`
- **环境变量**: `XAI_OAUTH_TOKEN`（可选，跳过 OAuth 直接注入）
- **ZCode 路径**: `http://localhost:8787/grok/v1`
- **可用模型**: `grok-4.5`、`grok-4`（自动映射到 `-build` 订阅变体）

## Kimi (Moonshot)

- **登录方式**: API Key（无 OAuth）
- **获取 Key**: https://platform.moonshot.ai
- **环境变量**: `MOONSHOT_API_KEY=sk-xxx`
- **ZCode 路径**: `http://localhost:8787/kimi/v1`
- **可用模型**: `kimi-k3`、`kimi-k2.7-code`、`kimi-k2.6`、`kimi-k2.5`、`moonshot-v1-auto`

## DeepSeek

- **登录方式**: API Key（无 OAuth）
- **获取 Key**: https://platform.deepseek.com/api_keys
- **环境变量**: `DEEPSEEK_API_KEY=sk-xxx`
- **ZCode 路径**: `http://localhost:8787/deepseek/v1`
- **可用模型**: `deepseek-v4-pro`、`deepseek-v4-flash`
- **别名**: `deepseek-chat`、`deepseek-reasoner`、`deepseek-coder` → 自动映射到 `deepseek-v4-pro`

## OpenCode Go

- **登录方式**: API Key（源自订阅，无交互 OAuth）
- **获取 Key**: OpenCode Go 订阅页
- **环境变量**: `OPENCODE_API_KEY=sk-opencode-xxx`
- **ZCode 路径**: `http://localhost:8787/opencodego/v1`
- **可用模型**: 聚合 25+ 模型，包括 `grok-4.5`、`deepseek-v4-pro`、`glm-5.2`、`kimi-k3` 等

## Codex (OpenAI) — 阶段二

- **登录方式**: OAuth（ChatGPT Plus/Pro 订阅）或 API Key
- **登录命令**: `npm run login -- codex`
- **OAuth 流程**: OpenAI 自定义 JSON 设备认证（非 RFC 8628）
  1. `POST .../deviceauth/usercode` JSON `{client_id}` → `user_code`
  2. 用户打开 `https://auth.openai.com/codex/device` 输入 code
  3. 轮询 `POST .../deviceauth/token` → `authorization_code` + PKCE
  4. form 换 token：`POST .../oauth/token`
- **API Key 环境变量**: `OPENAI_API_KEY`（设置后走 `api.openai.com/v1`）
- **OAuth API 端点**: `https://chatgpt.com/backend-api/codex`（Responses API）
- **ChatGPT 订阅可用模型**: `gpt-5.6-sol`、`gpt-5.6-terra`、`gpt-5.6-luna`（别名 `gpt-5.6` → sol）
- **订阅端约束**: 强制 `stream=true`、`store=false`，不支持 `max_output_tokens`
- **reasoning.effort**: `none` / `low` / `medium` / `high` / `xhigh` / `max`

## Claude (Anthropic) — 阶段二

- **登录方式**: OAuth（Pro/Max 订阅）或 API Key
- **API Key 环境变量**: `ANTHROPIC_API_KEY`（用 `x-api-key` header）
- **OAuth token 环境变量**: `CLAUDE_CODE_OAUTH_TOKEN`（用 `Bearer` + `oauth-2025-04-20` beta header）
- **API 端点**: `https://api.anthropic.com/v1/messages`
