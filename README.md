# Galgame HS Translator

**一个纯静态、零构建的 Galgame / 视觉小说 AI 翻译工作台。**

逐行对齐、并发请求、术语表、文风预设、失败重试、纯静态部署。兼容任意 OpenAI Chat Completions 接口，填入你自己的 API Key 即可使用。

[English](README.en.md) · 简体中文

![MIT License](https://img.shields.io/badge/license-MIT-5b5bf5)
![Vanilla JavaScript](https://img.shields.io/badge/frontend-vanilla%20JS-e65ba7)
![Node.js >= 20](https://img.shields.io/badge/node-%3E%3D20-18845b)
![PRs Welcome](https://img.shields.io/badge/PRs-welcome-brightgreen)

![Galgame HS Translator 工作台预览](docs/preview.png)

> 预览图使用演示数据。截图中的 `sk-demo-local-preview` 仅为占位文本。

## 为什么做这个

Galgame 文本通常是大量短句、对话、旁白、拟声词和角色口癖，普通的整段翻译很容易：

- 把多行台词合并成一段，破坏剧本/脚本对齐；
- 丢失说话人语气，或者把成人向 HS 场景翻成含糊的暗示；
- 长文本只能一次请求，等待久、失败后需要从头再来；
- 换一个模型服务商就要换一套工具。

这个项目把这些问题放在一个本地网页里解决：**一行原文对应一行译文**，多批并发请求，术语表和文风贯穿每次请求，失败的行可以单独重试，换服务商只需要改 API 地址、模型名和 Key。

## 功能

- **双模式启动**：直接双击 `index.html`，或者用 `npm start` 启动零依赖本地服务器。
- **任意 OpenAI 兼容 API**：DeepSeek、OpenAI、OpenRouter、Gemini（OpenAI 兼容端点）、SiliconFlow、Groq、Ollama、LM Studio、自定义接口。
- **并发线程池**：1–16 个并发 worker，按批发送请求，分批写入结果；进度实时显示。
- **逐行对齐**：空行保留、不发送给模型；`translations[i]` 始终对应原文第 `i` 行。
- **术语表**：每行 `原文=译文`，在每次请求中注入；支持注释行。
- **四种文风**：自然中文台词、忠实直译、官能增强、自定义文风。
- **显式场景保留**：默认系统提示词要求保留原文的露骨程度、语气、喘息、拟声词和身体细节，不使用审查、删减、改成暗示等处理。
- **上下文理解**：每批附带前后各 3 行场景文本；上下文只用于理解，不会被翻译。
- **容错输出解析**：兼容纯 JSON 数组、Markdown 代码围栏、包装对象、键名变体、编号列表、id→文本对象。
- **失败处理**：请求重试、缺失行单行回退、429 限速保护、可只重试失败行、可中途取消并保留已完成结果。
- **文件导入导出**：导入 `.txt` / `.md` / `.json` / `.jsonl`；导出 TXT 或逐行 JSONL。
- **可选本地代理**：模型 API 不返回 CORS 响应头时，通过同源 `/api/proxy` 转发；服务端不保存 Key、不记录请求内容。
- **浏览器本地保存**：接口、模型、语言、文风、术语表自动保存在 `localStorage`；API Key 仅在用户勾选后写入 `localStorage`，否则只放 `sessionStorage`。
- **无外部依赖、无构建步骤**：原生 HTML + CSS + JavaScript；Node 只用于可选的本地服务器和测试。
- **适配静态托管**：GitHub Pages、Cloudflare Pages、Netlify、Nginx、Caddy、Docker 都能直接部署。

## 快速开始

Browser requirement: a current Chrome, Edge, Firefox, or Safari with `fetch` and `AbortController` support. Node.js 20+ is only required for the optional local server and tests.

### 方式一：直接打开 HTML

双击 `index.html`。不需要安装 Node，不需要构建。

此时使用“浏览器直连”模式。浏览器会从本地文件直接请求模型 API，因此目标 API 需要返回允许跨域的响应头（`Access-Control-Allow-Origin` 等）。如果测试连接时报 CORS/网络错误，请用方式二。

### 方式二：启动本地服务器（推荐）

需要 Node.js 20 或更高版本。项目没有任何 npm 依赖，通常无需 `npm install`。

```bash
npm start
```

打开：

```text
http://127.0.0.1:8787
```

默认只监听 `127.0.0.1`，不会暴露到局域网。更改端口或监听地址：

```bash
npm start -- --port 8788
npm start -- --host 0.0.0.0 --port 8787
```

也可以直接用环境变量：

```bash
PORT=8788 HOST=127.0.0.1 node server.mjs
```

本地服务器同时提供：

- `/`：静态工作台；
- `/api/proxy`：同源转发接口，用于绕过 API 的 CORS 限制；
- `/healthz`：健康检查。

> 通过本地服务器打开页面后，如果希望使用代理，请在 **高级 API 选项 → 请求方式** 中选择“本地代理”。代理地址保持 `/api/proxy`。

### 方式三：Docker

```bash
docker compose up -d --build
```

打开 `http://127.0.0.1:8787`。容器只映射到本机回环地址。

或直接：

```bash
docker build -t galgame-hs-translator-web .
docker run --rm -p 127.0.0.1:8787:8787 galgame-hs-translator-web
```

## 使用说明

1. 打开工作台，填写 **服务商 / API 地址 / 模型 ID / API Key**。
2. 点 **测试连接**，确认接口、模型和 Key 可用。
3. 选择原文语言、目标语言和文风。需要时填写 **术语表**。
4. 在“原文”文本框粘贴文本（一行一段），或载入 / 拖入文件。
5. 设置 **并发线程**、**每批行数** 和 **失败重试**。
6. 点 **开始翻译**。每完成一批就会立刻出现在右侧“译文”中。
7. 完成后可复制译文、下载 TXT、下载 JSONL；如果有失败行，点 **重试失败行**。

### 术语表

每行一条：

```text
雪乃=雪乃
先輩=前辈
お兄ちゃん=哥哥
```

- `=`、`＝`、`=>`、`→` 以及 Tab 都可以作为分隔符。
- 以 `#` 开头的行会被忽略。
- 最多读取 500 条，自动去重。
- 每次请求都会把术语表放进提示词的 JSON 数据里。

### 文风

| 选项 | 说明 |
| --- | --- |
| `自然中文台词` | 流畅、口语化、符合角色性格与场景的视觉小说台词 |
| `忠实直译` | 尽量贴近原文的语序、省略、语气和称呼 |
| `官能增强` | 保持并强化原文的临场感、身体细节与露骨程度 |
| `自定义文风` | 使用你填写的文风指令 |

### 并发线程

“并发线程”表示最多同时进行多少个 API 请求，不是 CPU 线程。项目用浏览器 `fetch` 并发和有序 Worker 池实现。

- 默认 3 个并发，范围 1–16。
- 建议普通 API 使用 2–6 个并发；不要超过服务商的速率限制。
- 每批行数默认 12，范围 1–40；每批文本总字符上限 8000。
- 并发 worker 按批领取任务，写入结果时按原始行号定位，输出顺序不会乱。

### 失败与重试

- 每批请求失败或有缺失行时自动重试，默认最多 2 次（总共尝试 3 次）。
- 如果一批有缺失行，回退为逐行请求，只补缺失行。
- HTTP 429 只做有限重试，不立即拆成单行请求，避免放大限速。
- 401/403/404 等配置类错误会停止整个任务，已完成的批次保留。
- 取消任务不会清空已完成的结果。
- 失败行在译文区显示为 `［未翻译］`，点“重试失败行”只重做这些行。

### 文件格式

纯文本：一行一段，空行保留。

JSONL（每行一个 JSON）：

```json
{"text":"「先輩、ずっと一緒にいてくれますか？」"}
{"source":"「当たり前だよ。……君さえよければ、ずっと隣にいる。」"}
```

也支持对象里的 `ja`、`orig`、`original`、`content` 字段，或直接是字符串。导入时只提取文本，按行号对齐。

导出的 JSONL：

```json
{"index":0,"source":"原文","translation":"译文"}
```

## 服务商示例

内置预设只是开箱示例，**模型 ID 和地址以你的服务商实际提供的为准**。

| 服务商 | API 地址 | 示例模型 |
| --- | --- | --- |
| DeepSeek | `https://api.deepseek.com/v1` | `deepseek-chat` |
| OpenAI | `https://api.openai.com/v1` | `gpt-4o-mini` |
| OpenRouter | `https://openrouter.ai/api/v1` | `openai/gpt-4o-mini` |
| Google Gemini | `https://generativelanguage.googleapis.com/v1beta/openai` | `gemini-2.0-flash` |
| SiliconFlow | `https://api.siliconflow.cn/v1` | `deepseek-ai/DeepSeek-V3` |
| Groq | `https://api.groq.com/openai/v1` | `llama-3.3-70b-versatile` |
| Ollama | `http://localhost:11434/v1` | 你本地拉取的模型 |
| LM Studio | `http://localhost:1234/v1` | 你加载的模型 |

项目只要求服务端兼容 OpenAI Chat Completions：

```http
POST {base}/chat/completions
Authorization: Bearer {apiKey}
Content-Type: application/json

{
  "model": "...",
  "messages": [
    { "role": "system", "content": "..." },
    { "role": "user", "content": "..." }
  ],
  "stream": false
}
```

响应需要包含 `choices[0].message.content`（字符串或 `[{type:"text", text:"..."}]` 形式）。不使用流式返回。

如果服务商需要额外的请求头或参数，展开“高级 API 选项”填写 JSON。例如：

```json
{
  "HTTP-Referer": "https://your-site.example",
  "X-Title": "Galgame HS Translator"
}
```

```json
{
  "temperature": 0.4,
  "max_tokens": 4096
}
```

额外参数不能覆盖 `model`、`messages`、`stream`，它们由程序控制。

## 浏览器直连 vs 本地代理

| 模式 | 使用方式 | API 要求 | 适用场景 |
| --- | --- | --- | --- |
| 浏览器直连 | 双击 HTML，或本地服务器打开页面 | API 要允许页面来源跨域 | 支持 CORS 的 API、Ollama、LM Studio、自己搭的服务 |
| 本地代理 | `npm start` 后在“高级 API 选项”切换 | 无跨域要求 | 不返回 CORS 头的云端 API |

浏览器直连失败时，页面会给出明确提示。代理只监听本机回环地址，不保存 API Key，不写请求日志。

代理模式下，页面先把请求发给同源的 `/api/proxy`，由 Node 转发到目标 API。上游返回内容会原样回传，但不会把上游的 `set-cookie` 或跨域响应头转给浏览器。非本页来源携带 `Origin` 的浏览器请求会被拒绝；`169.254.0.0/16` 链路本地地址和常见云元数据主机名会被拦截。

> 如果你需要把服务暴露给局域网或公网，请自行在反向代理层增加认证；默认情况下 `HOST=127.0.0.1`，仅本机可访问。

## 隐私与安全

- 页面不会把文本发送给本项目作者或任何第三方统计/分析服务。
- 文本只会发送到你填写的模型 API。
- API Key 默认不写入持久存储；勾选“记住 API Key”后才会保存到当前浏览器的 `localStorage`。不勾选时放在 `sessionStorage`，关闭标签页即清除。
- 本地代理不会持久化 Key，也不记录请求体；只按请求内容转发。
- 请勿在公共电脑上勾选“记住 API Key”，也不要把 Key 提交到 Git 仓库。
- 模型最终输出由所选的模型服务商生成。项目前端本身不做内容过滤，但不同服务商可能有自己的策略。

## 部署到 GitHub Pages

仓库已包含 `.github/workflows/pages.yml`。发布步骤：

1. 在 GitHub 创建仓库并推送本项目。
2. 打开 **Settings → Pages**，将 **Source** 选为 **GitHub Actions**。
3. 推送 `main` 分支，或在 **Actions** 中手动运行 **Deploy to GitHub Pages**。
4. 打开部署后的 `https://<username>.github.io/<repo>/`。

GitHub Pages 是静态托管，只能使用浏览器直连模式；不返回 CORS 头的 API 需要你自行准备 HTTPS 代理，或让用户下载项目后本地运行 `npm start`。

所有页面资源使用相对路径，因此部署在子路径下也可以正常加载。

## 部署到普通服务器 / Nginx

把以下文件复制到站点根目录即可：

```text
index.html
favicon.svg
src/
```

静态服务器不需要 Node。若要使用 `/api/proxy`，则运行 `node server.mjs` 或使用 Docker，并建议只在本机回环地址后面通过 Nginx/Caddy 反向代理。

## 开发与测试

```bash
npm run check   # 语法检查
npm test        # 23 项核心与服务器测试
npm start       # 本地启动
```

项目没有第三方依赖，测试使用 Node.js 内置测试运行器。CI 配置在 `.github/workflows/ci.yml`。

项目结构：

```text
galgame-hs-translator-web/
├─ index.html              # 页面结构
├─ favicon.svg
├─ src/
│  ├─ core.js              # 提示词、分批、解析、端点规范化（浏览器/Node 共用）
│  ├─ app.js               # 状态、并发 Worker 池、请求与 UI
│  └─ styles.css           # 响应当前主题、无外部资源
├─ server.mjs              # 零依赖静态服务器 + 本地代理
├─ tests/
│  ├─ core.test.cjs
│  └─ server.test.mjs
├─ docs/preview.png
├─ Dockerfile
├─ docker-compose.yml
└─ .github/workflows/
```

### 工作流程

```text
输入文本
  → splitSourceLines / buildBatches（空行跳过，保留原始行号）
  → N 个并发 Worker 领取批次
  → 每个批次带上下文、术语表、文风构造 system + user 消息
  → POST {endpoint}/chat/completions
  → 解析 JSON / 容错提取 id → 译文
  → 缺失行重试或单行回退
  → 按原始行号写入结果数组
  → TXT / JSONL 导出
```

核心逻辑不依赖 DOM；`src/app.js` 不依赖任何构建工具。新增服务商时通常只需要改 `src/core.js` 里的 `PROVIDERS` 数组；新增文风时改 `STYLE_PRESETS` 和 `STYLE_OPTIONS`。

## FAQ

**测试连接提示 CORS / Failed to fetch？**

使用 `npm start` 启动本地服务，把页面地址改为 `http://127.0.0.1:8787`，然后在“高级 API 选项”的请求方式里选择“本地代理”。

**401 / 403？**

检查 API Key 是否有效、是否填了正确的服务商、账户是否有该模型的权限/额度。可以在独立终端先用 `curl` 验证同一地址、模型和 Key。

**返回空文本？**

一些推理模型只返回 `reasoning_content`，不把最终结果放在 `message.content`。换一个对话/翻译模型，或者在该服务商的设置里关闭“只用推理内容输出”。

**模型拒绝了一部分行？**

本项目会把格式错误或缺失行重试并拆成单行补翻；如果仍失败，可换模型/服务商，或在“自定义文风”里补充你的文风和要求。模型服务商自身的策略不在本项目控制范围内。

**本地模型需要 API Key 吗？**

Ollama、LM Studio 等通常不需要，Key 留空即可。代码会按需省略 `Authorization` 请求头。

**行数有限制吗？**

界面不限制总行数，会按批并发处理。单次请求的批次大小受“每批行数”（1–40）和 8000 字符上限约束，超长单行会单独成批。

**为什么截图里的 API Key 是假的？**

预览图用演示数据生成，Key 是占位文本。请填自己的 Key，不要提交到仓库。

## Roadmap

- [ ] 术语表批量导入 CSV/JSON
- [ ] 翻译记忆（本地缓存相同原文）
- [ ] 角色声线/称呼配置
- [ ] `.xlsx` 或游戏脚本格式插件
- [ ] 可选的流式响应显示
- [ ] 更丰富的服务商预设与模型自动发现

欢迎 Issue / PR。

## 贡献

见 [CONTRIBUTING.md](CONTRIBUTING.md)。提交前请运行：

```bash
npm run check
npm test
```

请勿在 Issue、截图、测试数据或提交中放入真实 API Key。

## 许可证

[MIT](LICENSE)

项目名称中的 “HS” 指成人向视觉小说场景；本项目只提供翻译工作流，不包含任何游戏资源或受版权保护的文本。
