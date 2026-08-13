# ZCode 配置指南

本文记录 **anyllm-proxy + ZCode** 的正确接法，以及踩坑后确认过的易错点  
（尤其是 **Grok 思考等级 / Thought Level**）。

---

## 1. 先分清：ZCode 实际读哪个配置文件

| 路径 | 用途 | 是否生效 |
|------|------|----------|
| `%USERPROFILE%\.zcode\v2\config.json` | **v2 实际模型/供应商配置** | ✅ 当前桌面版生效 |
| `%USERPROFILE%\.zcode\v2\setting.json` | UI/行为设置（语言、是否显示思考过程等） | ✅ |
| `%USERPROFILE%\.zcode\cli\config.json` | CLI 插件/hooks 等 | 部分 |
| 旧文档里的 `~/.zcode/config.json` | 过时路径 | ❌ 不要当主配置 |

**结论：改模型、思考等级，改 `~\.zcode\v2\config.json`。**

`setting.json` 里的：

```json
"messageStreamShowReasoning": true
```

只控制「是否展示思考过程」，**不是**思考等级（low/medium/high）。

---

## 2. anyllm-proxy 侧（ZCode 怎么连）

### 2.1 启动代理

```bash
cd D:\document\anyllm-proxy
npm run dev
# 或 npm run build && npm start
```

检查：

```bash
curl http://localhost:8787/
```

应看到 `grok` 等 provider，且 Grok `authenticated: true`（需先 `npm run login -- grok`）。

### 2.2 ZCode 里自定义 Provider（示例）

在 ZCode UI 添加 **OpenAI Compatible** provider，或直接编辑  
`%USERPROFILE%\.zcode\v2\config.json`：

```json
{
  "provider": {
    "f3a7c2d8-1e5b-4f9a-8c3d-6b0e2f1a4d7c": {
      "name": "Grok (anyllm-proxy)",
      "kind": "openai-compatible",
      "options": {
        "apiKey": "any",
        "baseURL": "http://localhost:8787/grok/v1",
        "apiKeyRequired": true
      },
      "source": "custom",
      "models": {
        "grok-4.5": {
          "limit": { "context": 500000, "output": 131072 },
          "modalities": { "input": ["text", "image"], "output": ["text"] },
          "reasoning": {
            "enabled": true,
            "variants": ["low", "medium", "high"],
            "defaultVariant": "high"
          }
        },
        "grok-4": {
          "limit": { "context": 256000, "output": 131072 },
          "modalities": { "input": ["text", "image"], "output": ["text"] },
          "reasoning": {
            "enabled": true,
            "variants": ["low", "medium", "high"],
            "defaultVariant": "high"
          }
        }
      }
    }
  }
}
```

> `apiKey` 填 `"any"` 即可。真实 OAuth token 由 anyllm-proxy 注入。

其他供应商同理：

| Provider | baseURL |
|----------|---------|
| Grok | `http://localhost:8787/grok/v1` |
| Kimi | `http://localhost:8787/kimi/v1` |
| DeepSeek | `http://localhost:8787/deepseek/v1` |
| OpenCode Go | `http://localhost:8787/opencodego/v1` |
| Codex | `http://localhost:8787/codex/v1` |
| Claude | `http://localhost:8787/claude/v1` |

---

## 3. 思考等级（Thought Level）完整说明

### 3.1 现象：ZCode 里调不了思考等级

常见原因（按优先级）：

1. **模型定义没有 `reasoning`** → UI 不显示 Thought Level  
2. **写了错误字段格式**（见下）→ 启动后被规范化丢掉  
3. **ZCode 仍在运行时改文件** → 内存旧状态回写覆盖磁盘  
4. **只改了 `messageStreamShowReasoning`** → 那只是显示开关  
5. **代理/上游不支持** → 本仓库 Grok 路径已实测支持（见 §4）

### 3.2 磁盘格式 vs 运行时格式（最容易错）

ZCode **落盘**用的是 OpenCode 风格：

```json
"reasoning": {
  "enabled": true,
  "variants": ["low", "medium", "high"],
  "defaultVariant": "high"
}
```

ZCode **运行时**会转成：

```json
{
  "defaultLevel": "high",
  "levels": {
    "low": {},
    "medium": {},
    "high": {}
  }
}
```

然后 UI 的 `thoughtLevel.available` 来自这些 level 名。

#### ❌ 错误：直接往 config.json 写运行时格式

```json
"reasoning": {
  "enabled": true,
  "levels": ["low", "medium", "high"],
  "defaultLevel": "high",
  "providerOptionsByLevel": {
    "high": { "openaiCompatible": { "reasoningEffort": "high" } }
  }
}
```

问题：

- 客户端回写时会按 `variants/defaultVariant` 规范化  
- `providerOptionsByLevel` **不一定**被持久化  
- 进程在跑时，内存旧模型配置会把磁盘改回去

#### ✅ 正确：磁盘写 variants

```json
"reasoning": {
  "enabled": true,
  "variants": ["low", "medium", "high"],
  "defaultVariant": "high"
}
```

Grok 4.5 支持的档位（来自上游 `/v1/models`）：

| 档位 | 含义 | 备注 |
|------|------|------|
| `high` | 默认，更深推理 | 默认 |
| `medium` | 平衡 | |
| `low` | 快模式 | 不是单独模型 |
| `off` / `xhigh` | **不要配** | 上游不支持 / 元数据无此档 |

### 3.3 请求字段名（第二容易错）

| 层级 | 字段 | 是否被 Grok 识别 |
|------|------|------------------|
| ZCode 内部 providerOptions | `reasoningEffort` (camelCase) | 内部用 |
| 发到 OpenAI-compatible 上游 | `reasoning_effort` (snake_case) | ✅ 必须是这个 |
| 误写到 HTTP body 的 `reasoningEffort` | camelCase | ❌ 上游当未知字段忽略 |

ZCode 的 openai-compatible 适配层会做：

```text
reasoningEffort  →  reasoning_effort
```

所以 **只要模型 thought level 生效，发出的字段名是对的**。

anyllm-proxy 对 Grok 使用 `PassthroughAdapter`：

- **透传** body（含 `reasoning_effort`）
- 只可能改 model 名映射
- **不会删** effort 字段

### 3.4 修改配置的安全流程（防覆盖）

**ZCode 运行时会回写 `v2\config.json`。**  
所以：

1. **完全退出 ZCode**（托盘图标也退出，确认无 `ZCode.exe`）
2. 编辑 `%USERPROFILE%\.zcode\v2\config.json`
3. 保存后用文本/JSON 工具确认 `grok-4.5.reasoning.variants` 还在
4. 再启动 ZCode
5. **新建会话** 或至少重选一次 `grok-4.5`
6. 看输入区是否出现 Thought Level / 思考等级

如果跳过第 1 步：你刚写进去的字段可能几秒～几分钟内被旧内存状态冲掉。

### 3.5 如何确认没被覆盖

```powershell
# PowerShell：看 Grok 是否还有 variants
python -c "import json;from pathlib import Path;p=Path.home()/'.zcode'/'v2'/'config.json';d=json.loads(p.read_text(encoding='utf-8'));m=next(m for pid,pr in d['provider'].items() if 'grok' in pr.get('name','').lower() for mid,m in pr['models'].items() if mid=='grok-4.5');print(m.get('reasoning'))"
```

期望类似：

```text
{'enabled': True, 'variants': ['low', 'medium', 'high'], 'defaultVariant': 'high'}
```

若变成只有 `limit/modalities`，说明又被回写清掉了。

### 3.6 UI 仍无 Thought Level 时的检查清单

1. 当前会话模型是否真是 `.../grok-4.5`（不是别的 provider）  
2. `config.json` 里该模型是否仍有 `reasoning.variants`  
3. 是否已重启 ZCode + 新会话  
4. 内置带 reasoning 的模型（如 `GLM-5-Turbo`）能否显示 Thought  
   - 能 → UI 正常，问题在 Grok 模型定义  
   - 不能 → 客户端/会话状态问题  

---

## 4. 方案 D 实测结论（anyllm-proxy + SuperGrok）

环境：`http://localhost:8787/grok/v1` → `https://cli-chat-proxy.grok.com/v1`

| 检查项 | 结果 |
|--------|------|
| 代理是否透传 `reasoning_effort` | ✅ 透传 |
| 上游是否支持 effort | ✅ `/v1/models` 返回 `supports_reasoning_effort: true` |
| 合法值 | ✅ `low` / `medium` / `high` |
| 非法值 | ❌ `400 Invalid reasoning effort.`（证明上游在读该字段） |
| camelCase `reasoningEffort` 直传 | ⚠️ 200 但不被当 effort 用 |
| 响应是否有思考 | ✅ `message.reasoning_content` + `usage.completion_tokens_details.reasoning_tokens` |

探测命令示例：

```bash
curl -s http://localhost:8787/grok/v1/models

curl -s http://localhost:8787/grok/v1/chat/completions \
  -H "Content-Type: application/json" \
  -H "Authorization: Bearer any" \
  -d "{\"model\":\"grok-4.5\",\"stream\":false,\"max_tokens\":16,\"messages\":[{\"role\":\"user\",\"content\":\"hi\"}],\"reasoning_effort\":\"low\"}"
```

注意：简单题上 low/medium/high 的 token 差可能不大；  
**协议是否生效**以非法值 400、以及 models 元数据为准，不要只看简单题时延。

---

## 5. 推荐的 Grok 模型配置模板（可复制）

把下面片段合并进你的自定义 Grok provider 的 `models` 中：

```json
"grok-4.5": {
  "limit": {
    "context": 500000,
    "output": 131072
  },
  "modalities": {
    "input": ["text", "image"],
    "output": ["text"]
  },
  "reasoning": {
    "enabled": true,
    "variants": ["low", "medium", "high"],
    "defaultVariant": "high"
  },
  "zcode": {
    "modified": true
  }
}
```

`grok-4` 同理（可按需改 context）。

### 可选：带 reasoningSpec（更完整的映射）

若你希望配置里显式写出每个档位如何落到请求字段，可额外加：

```json
"reasoningSpec": {
  "defaultLevel": "high",
  "levels": {
    "low": {
      "openai-compatible": {
        "set": [{ "path": ["reasoningEffort"], "value": "low" }]
      }
    },
    "medium": {
      "openai-compatible": {
        "set": [{ "path": ["reasoningEffort"], "value": "medium" }]
      }
    },
    "high": {
      "openai-compatible": {
        "set": [{ "path": ["reasoningEffort"], "value": "high" }]
      }
    }
  }
}
```

注意：

- ZCode 回写时 **可能**把 `reasoningSpec` 清成 `null`，只保留 `reasoning.variants`  
- 只要 `variants` 还在，UI 一般仍会显示 Thought Level  
- 对 openai-compatible + 等级名恰好等于 effort 名（low/medium/high）的情况，通常已够用

---

## 6. Vision（图片输入 / 多模态）

anyllm-proxy 支持图片输入。客户端（ZCode）按 OpenAI 格式发：

```json
"messages": [{
  "role": "user",
  "content": [
    { "type": "text", "text": "这是什么？" },
    { "type": "image_url", "image_url": { "url": "data:image/png;base64,..." } }
  ]
}]
```

`image_url.url` 支持 base64 data URL（粘贴图片）或 http(s) URL。

### 6.1 各 provider 的支持情况

| Provider | 是否支持图片 | 机制 |
|----------|-------------|------|
| Grok / Kimi / DeepSeek / OpenCode | ✅ | OpenAI `image_url` 透传到 OpenAI 兼容上游（模型本身要支持 vision） |
| Claude | ✅ | 透传到 Anthropic 官方 OpenAI 兼容端点（原生支持 `image_url`） |
| Codex | ✅ | 代理自动把 `image_url` 转成 Responses API 的 `input_image` |

> Codex 路径曾经会把图片丢掉（旧版 `ResponsesAdapter` 只取文本），现已修复。

### 6.2 ZCode 侧必须做的配置

**模型定义里 `modalities.input` 必须含 `"image"`**，否则 ZCode 不会启用图片上传、也不会发图：

```json
"grok-4.5": {
  "limit": { "context": 500000, "output": 131072 },
  "modalities": { "input": ["text", "image"], "output": ["text"] }
}
```

改完同样要**完全退出 ZCode 再改 config**（同 §3.4，防回写覆盖）。

### 6.3 注意事项

- 代理请求体上限已调到 50MB，单次可发多张内联 base64 图；超大图建议压缩。
- 识图能力取决于**模型本身**（如 Grok 4.5 / Claude / GPT 系列支持 vision 的型号），代理只负责转发与格式转换。
- 不支持独立附件上传接口（`/files`）；只能把图片内联在请求 JSON 里。

---

## 7. 故障排查表

| 症状 | 原因 | 处理 |
|------|------|------|
| UI 完全没有思考等级 | 模型无 `reasoning.variants` | 按 §3.2 写入并重启 |
| 改完 config 又消失 | ZCode 进程回写覆盖 | 退出 ZCode 再改；改完再启动 |
| 有等级但效果不变 | 请求没带 `reasoning_effort` / 上游忽略 | 用 §4 curl 探测；确认选的是 Grok 自定义 provider |
| `Invalid reasoning effort` | 传了非法档位（如 xhigh/supermax） | 只用 low/medium/high |
| 有思考内容但无法关思考 | Grok 4.5 不支持 off | 正常，只能调 low～high |
| `Provider not enabled` / 未登录 | 代理无凭证 | `npm run login -- grok` 或设 `XAI_OAUTH_TOKEN` |
| 连不上 localhost:8787 | 代理没开 | `npm run dev` |
| 只看到思考过程开关 | 改错了 setting | 那是 `messageStreamShowReasoning`，不是等级 |

---

## 8. 和旧 README 示例的差异

旧示例里常见：

```json
"models": { "grok-4.5": {}, "grok-4": {} }
```

这在「能聊天」层面够用，但 **不会出现思考等级 UI**。  
要 Thought Level，必须给模型写上 `reasoning.variants`（§5）。

配置文件路径也请以 **`~\.zcode\v2\config.json`** 为准，不要再写旧的 `~/.zcode/config.json` 当主入口。

---

## 9. 快速操作清单（复制用）

```text
[ ] anyllm-proxy 已启动，/ 返回 grok authenticated=true
[ ] 完全退出 ZCode（无 ZCode.exe）
[ ] 编辑 %USERPROFILE%\.zcode\v2\config.json
[ ] grok-4.5 含 reasoning.variants = low/medium/high
[ ] 要用图片：grok-4.5 含 modalities.input = ["text","image"]（见 §6）
[ ] 保存后复查 JSON 仍在
[ ] 启动 ZCode
[ ] 新建会话，选择 Grok (anyllm-proxy) / grok-4.5
[ ] 输入区出现 Thought Level
[ ] （可选）curl 带 reasoning_effort=low 验证上游 200
```
