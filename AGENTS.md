# AGENTS.md

本文件为在此仓库中工作的编码代理提供项目约定、命令与不可违反的安全/行为约束。

## 项目概览

这是一个本地 VS Code 扩展（TypeScript），把 OpenCode 配置中的 OpenAI 兼容模型接入 VS Code Model Picker：

- 读取 `~/.config/opencode/opencode.jsonc`（可由设置 `opencodeLanguageProvider.configPath` 覆盖），解析 provider、模型元数据和 `{env:NAME}` 占位符。
- 密钥只从环境变量读取，映射文件 `~/.config/opencode/vscode-provider/provider-env.jsonc` 只保存环境变量名、空字符串或 `null`。
- 打开 Model Picker 时，按需请求 `GET <baseURL>/models` 获取实时上游模型，并与配置元数据合并；失败时回退到配置模型列表。
- 聊天请求走 OpenAI 兼容的流式 Chat Completions（SSE），支持文本、工具调用、图片输入（仅模型声明支持时）、取消和配置热更新。
- 扩展只注册 10 个静态 vendor；日志写入输出通道 `OpenCode Language Provider`。

运行时唯一依赖是 `jsonc-parser`；其余为开发/测试依赖（TypeScript、esbuild、Vitest、Mocha、`@vscode/test-electron`、`@vscode/vsce`）。

## 常用命令

在仓库根目录（PowerShell）执行：

```powershell
npm run compile         # tsc --noEmit + esbuild 生成 dist/extension.js
npm run test:unit       # Vitest：test/unit/**/*.test.ts
npm run test:extension  # 启动本机 VS Code 扩展宿主运行 test/extension 集成测试
npm test                # 依次运行单元测试和扩展宿主测试
npm run package         # 生成 dist/opencode-vscode-language-provider-0.1.0.vsix
code --install-extension dist\opencode-vscode-language-provider-0.1.0.vsix --profile Default --force
```

验证改动时的推荐顺序：`npm run compile` → `npm run test:unit` → `npm run test:extension` → `npm run package`。

### 测试说明

- 单元测试位于 `test/unit`，测试文件名与被测模块对应。
- 扩展宿主测试位于 `test/extension`：
  - `runTests.js` 会先用 esbuild 重新构建 `dist/extension.js`，并把 `extension.test.ts` 打包到被 `.gitignore` 忽略的 `test/extension/out/`。
  - 通过 `@vscode/test-electron` 启动本机 VS Code；找不到 `Code.exe` 时可设置环境变量 `VSCODE_EXECUTABLE`。
  - 测试启动本地回环 mock server（`http://127.0.0.1:<port>/v1`），注入假密钥 `OPENCODE_EXTENSION_TEST_KEY=extension-test-secret`，使用临时目录和假 provider 配置；不访问真实 provider。
  - 扩展宿主测试较慢（约数秒到十余秒），失败时注意打印的 VS Code 日志。
- 不要提交 `node_modules/`、`.vscode-test/`、`dist/`、`test/extension/out/`、`*.vsix`、日志或任何真实密钥。

## 目录结构

- `src/extension.ts`：扩展入口。创建输出通道与 `Diagnostics`，启动 `ConfigStore`，为每个 vendor 注册 `OpenAICompatibleProvider`，订阅配置/override 变化并让 live 模型缓存失效、触发 picker 刷新。
- `src/constants.ts`：`VENDOR_IDS` 静态 vendor 列表及 `VendorId` 类型（与 `package.json`、模板、测试保持一致）。
- `src/config/openCode.ts`：解析 OpenCode JSONC（只读取白名单字段）。
- `src/config/providerEnv.ts`：解析/校验 `provider-env.jsonc`，实现凭证选择与环境变量读取。
- `src/config/store.ts`：`ConfigStore`，监听源配置和 override 文件（150ms 去抖），维护 last-known-good 状态，派发 `onDidChangeCatalog` / `onDidChangeOverrides`。
- `src/config/jsonc.ts`、`src/config/types.ts`：JSONC 解析、配置错误类型与内部类型。
- `src/catalog.ts`：把解析后的配置构造成 `ModelDescriptor`（每个 vendor 一组），包含限额/能力/`body` 校验、诊断生成，以及 `mergeLiveModels` 实时列表合并逻辑。
- `src/liveModels.ts`：`GET /models` 请求、响应解析去重、超时、TTL 缓存、in-flight 合并、取消与失效处理。
- `src/chat/provider.ts`：`OpenAICompatibleProvider`，实现 picker 列表（live listing + 回退）和流式聊天请求。
- `src/chat/endpoint.ts`：`resolveChatCompletionsUrl`、`resolveModelsUrl`、`validateEndpoint` 端点规范化与安全校验。
- `src/chat/serialize.ts`：把 VS Code 消息/工具定义转换为 OpenAI 兼容请求体。
- `src/chat/sse.ts`：解析 Chat Completions SSE 流，生成文本/工具调用事件。
- `src/chat/types.ts`：聊天请求类型与 `ChatRequestError`。
- `src/diagnostics.ts`：输出通道日志去重；区分带警告的 `report`、仅输出的 `writeOnce`、`clear`。
- `src/tokenCount.ts`：本地近似 token 计数。
- `resources/provider-env.template.jsonc`：首次启动时复制生成的 override 模板（所有值必须为空字符串）。
- `docs/superpowers/`：设计规范与实施计划（历史决策参考）。
- `test/`：单元测试与扩展宿主测试。

## 不可违反的安全与行为约束

### 密钥与诊断

- 密钥只能来自进程环境变量（`process.env[NAME]`）或 `provider-env.jsonc` 中指向的环境变量名。
- 不读取、不发送、不记录 OpenCode 配置里的字面量 `apiKey`；只识别精确的 `{env:NAME}` 占位符。
- 密钥、请求头、请求/响应正文、环境变量值、原始服务端错误文本绝不能出现在错误消息、日志、诊断、文件名或 git 提交中。
- 错误/诊断最多包含：provider ID、模型 ID、主机名、HTTP 状态码、失败类别、缺失的变量名或配置字段路径。
- `provider-env.jsonc` 只允许顶层键 `apiKeyEnv`，键必须是 `VENDOR_IDS` 之一，值只能是合法环境变量名、`""` 或 `null`；整份文件按整体校验。
- `null` 表示明确不发送 `Authorization`，只对 HTTP 回环端点有效；HTTPS 上视为缺少凭证。
- 结构化配置/校验错误通过 `diagnostics.report` 报出并弹出去重后的警告；实时模型列表失败只通过 `diagnostics.writeOnce` 写安全输出，不弹通知。

### 端点与网络

- 仅允许 HTTPS，或回环 HTTP（`127.0.0.0/8`、`::1`、精确主机名 `localhost` 并在连接前规范化为 `127.0.0.1`）。不得通过 DNS 解析任意主机名来判断回环。
- 拒绝含 userinfo、query、fragment 或空主机的 URL。
- 聊天路径只允许根路径、以 `/v1` 结尾、或以 `/chat/completions` 结尾；Models URL 规则：
  - 截断尾部斜杠后，`/chat/completions` 结尾 → 替换后缀为 `/models`；
  - 空路径或 `/v1` 结尾 → 追加 `/models`；
  - 其它终止路径拒绝。
- 所有请求必须 `redirect: "manual"`，3xx 作为错误返回，绝不跟随重定向或把凭证转发到其它主机。
- 不访问真实 provider 的自动化测试/脚本不得进入测试套件；扩展宿主测试只用本地 mock server。

### 实时模型列表（live models）

- `/models` 响应格式：`{ "data": [ { "id": "..." }, ... ] }`；忽略非法条目，按首次出现顺序去重。
- 成功列表具有权威性：只显示上游返回的 ID；上游缺失的配置模型（包括 `freemodel-dev` 的 `auto`）会被隐藏。
- 配置模型 `modelId`（配置的 `id`，缺省为映射键）匹配上游 ID 时，保留其 picker `id`、名称、`family`、`version`、限额、能力和 `bodyOverrides`；多个别名匹配同一上游 ID 时都显示。
- 未配置的上游 ID 使用默认值：picker `id`/`name`/`family` = 上游 ID，`version = "default"`，`maxInputTokens = 119808`，`maxOutputTokens = 8192`，`toolCalling: true`，无图片输入，无 `bodyOverrides`。
- 请求失败（网络、8 秒超时、重定向、非 2xx、非法 JSON/shape、缺凭证、非法端点）或被取消时回退到配置模型列表。
- 缓存按 provider 实例隔离：成功 60 秒、失败 15 秒；合并同 URL 的 in-flight 请求；调用方取消不得写入共享缓存；`invalidate()` 中止 in-flight 且不缓存结果。
- 源配置或 `provider-env.jsonc` 有效变更时必须让所有 provider 的 live 缓存失效并清除对应诊断去重状态。

### 配置与模型目录

- 配置解析/校验失败时保留上一次有效内容（源配置对应模型目录，override 对应映射表），不能清空可用模型。
- 模型限额：`maxInputTokens = limit.context - limit.output`，`maxOutputTokens = limit.output`；缺失、非正数或 `output > context` 时跳过该模型并生成诊断。
- 只有显式 `tool_call: true` 才声明 `toolCalling`；只有 `modalities.input` 显式包含 `"image"` 才声明 `imageInput`。
- `body` 只允许 `reasoning_effort`（`low`/`medium`/`high`/`xhigh`）和 `preserve_thinking`（boolean）；provider 级先合并、model 级覆盖；协议字段（`model`、`messages`、`tools`、`tool_choice`、`stream` 等）始终由扩展生成。
- 配置中的 `settings`、`cost` 等字段不会发送给模型服务。
- 热更新：监听文件所在目录、按目标路径过滤、去抖后重新解析；`configPath` 变化时重新绑定监听并加载；只有有效模型目录变化才触发 picker 刷新。

### 聊天与 SSE

- 请求体保持 `stream: true`；消息内容必须显式映射，不支持的内容抛 `ChatRequestError`，不能静默丢弃。
- SSE 解析要求最终出现非空 `finish_reason`，`[DONE]` 必须在 `finish_reason` 之后，之后不得再发数据。
- `choices` 为空数组的仅 usage / 保活块必须忽略（部分 provider 在 `finish_reason` 之后、`[DONE]` 之前发送 `{"choices":[], "usage":...}`）；`choices` 缺失或不是数组仍视为格式错误。
- 工具调用按 `index` 聚合，流完整结束后才产出；参数片段必须是合法 JSON 对象。
- 取消请求抛 `ChatRequestError("cancelled", ...)`，不得当作网络错误或格式错误处理。
- 新增或修改 SSE 行为时同步补充 `test/unit/sse.test.ts` 与 `test/unit/provider.test.ts`。

## 修改指南

- 新增/删除静态 vendor 时必须同时更新：`src/constants.ts`、`package.json` 的 `contributes.languageModelChatProviders`、`resources/provider-env.template.jsonc`、`README.md`、`test/unit/manifest.test.ts`（该测试硬编码了期望列表）；如 provider-env 模板测试或示例引用 vendor 也要同步。
- `package.json` 中 `engines.vscode` 当前为 `^1.151.1`，`opencodeLanguageProvider.configPath` 默认值为空字符串；`manifest.test.ts` 对此有断言。
- 代码风格：TypeScript `strict`、`noUnusedLocals`、`noUnusedParameters`；沿用现有命名与模块边界；注释保持简短并解释约束/原因。
- 处理来自配置或上游的未知对象时沿用现有 `isRecord` + 白名单字段模式；不要把未知对象直接展开进请求或诊断。
- 不要新增运行时依赖，除非确有必要；优先使用 Node 内置模块（`node:http`、`node:fs` 等）。
- 新行为/安全规则变化时同步更新 `README.md`（中文）；涉及设计决策时可更新 `docs/superpowers/` 下的规范/计划。
- 修改后至少运行 `npm run compile`、`npm run test:unit`、`npm run test:extension`；需要交付 VSIX 时再运行 `npm run package`。
- 除非用户明确要求，不要自行创建提交或推送；提交信息沿用仓库的 Conventional Commit 风格（如 `feat:`、`fix:`、`docs:`）。
- 提交前检查 `git status`，确保没有把真实密钥、`provider-env.jsonc` 中的个人映射、构建产物或测试输出加入暂存区。
