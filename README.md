# OpenCode Language Models for VS Code

把 OpenCode 配置中的 OpenAI 兼容聊天模型接入 VS Code Model Picker（语言模型选择器）的本地扩展。

- 从 `%USERPROFILE%\.config\opencode\opencode.jsonc` 动态读取 provider / model 元数据（JSONC，允许注释和尾逗号）。
- 只把密钥保存在环境变量中：识别 OpenCode `options.apiKey` 里精确的 `{env:NAME}` 占位符，请求时从当前 VS Code 进程环境变量 `process.env[NAME]` 读取，不写入任何文件、设置或日志。
- 不会修改 `opencode.jsonc`，也不会读取或使用其中的字面量 `apiKey` 值。
- 支持流式文本、工具调用 / 工具结果、图片输入（仅当模型声明支持）、取消请求、配置热更新。
- 打开 Model Picker（或 VS Code 刷新模型列表）时，扩展会为被查询的 provider 请求 `GET <baseURL>/models` 拉取实时上游模型列表；除实时列表和聊天请求外，不做后台轮询或调用真实 provider 端点。

## 安装

使用本仓库构建好的 VSIX 安装到 VS Code Stable 的 `Default` profile：

```powershell
code --install-extension dist\opencode-vscode-language-provider-0.1.0.vsix --profile Default
```

安装后重新加载 VS Code 窗口。要求 VS Code `1.151.1` 或更高版本。

## 配置

### 1. OpenCode 源配置

默认路径：`%USERPROFILE%\.config\opencode\opencode.jsonc`。

可以在 VS Code 设置中覆盖（`machine` 作用域）：

```json
{
  "opencodeLanguageProvider.configPath": "D:\\path\\to\\opencode.jsonc"
}
```

扩展只读取以下内容：provider ID、`options.baseURL`、`options.apiKey` 中精确的 `{env:NAME}` 占位符（只保留变量名，不保留其它任何值）、模型的 `id` / `name` / `family` / `version` / `limit` / `tool_call` / `modalities` / `body`。`settings.cache` 等字段不会发送给模型服务。

### 2. 环境变量名映射 `provider-env.jsonc`

位置：`%USERPROFILE%\.config\opencode\vscode-provider\provider-env.jsonc`。

- 文件不存在时，扩展首次启动会自动从打包模板创建，列出 10 个静态 provider ID 且值全部为空字符串；**不会覆盖已有文件，也不会猜测映射**。
- 文件只允许包含一个顶层键 `apiKeyEnv`；键必须是下列静态 vendor ID 之一；值只能是：
  - 非空字符串：合法的环境变量名（`^[A-Za-z_][A-Za-z0-9_]*$`），覆盖 OpenCode 中的 `{env:NAME}` 占位符；
  - `""` 或省略：回退到 OpenCode 中的精确 `{env:NAME}` 占位符；
  - `null`：明确不发送 `Authorization` 请求头，**仅允许用于回环地址（loopback）端点**；用于非回环 HTTPS 端点时请求会失败并提示缺少凭证。
- 文件按整体校验：未知顶层键、未知 provider ID、非法变量名或其它类型都会让整份文件失效。编辑过程中保持"上一次有效内容"；若启动时文件无效，则使用空的覆盖表并继续回退到 `{env:NAME}` 占位符，同时在输出通道和警告通知中报告解析/校验错误。
- 修改该文件只影响下一次请求的凭证查找，不会改变模型目录。

示例：

```json
{
  "apiKeyEnv": {
    "freemodel-dev": "MY_FREEMODEL_KEY",
    "openai-compatible": null
  }
}
```

支持的静态 provider ID（同时是 Model Picker 中的 vendor 与显示名）：

`freemodel-dev`、`orcarouter_another`、`100milionseek`、`amd-cn-radeon`、`SenseNova`、`nvidia_mirror`、`tokenrouter`、`openai-compatible`、`agnes`、`ant-ling`。

运行时出现未声明的新 provider ID 时不会注册，只在输出通道和警告中提示需要更新扩展。

### 3. 从 PowerShell 启动 VS Code 以继承环境变量

扩展在每次请求时读取 VS Code 进程的 `process.env`。请先在拥有这些环境变量的 PowerShell 中启动 VS Code：

```powershell
$env:MY_FREEMODEL_KEY = "在此填入你的密钥"
code
```

- 在 VS Code 启动之后再修改 PowerShell 环境变量不会影响已运行的进程，需要从该 PowerShell 重新启动 VS Code。
- 不要将密钥写入 `settings.json`、`provider-env.jsonc`、`opencode.jsonc` 的字面量字段或任何日志中；`provider-env.jsonc` 只保存变量名。

## 模型映射与能力

- 每个静态 vendor 注册一组模型；VS Code 模型 `id` 是 OpenCode `models` 映射的键。
- 上游请求模型 ID：模型配置中非空 `id`，否则回退到映射键。
- `name` / `family`：非空配置值，否则回退到映射键；`version` 非空配置值，否则 `"default"`。
- `modalities.output` 缺省时按文本输出处理；存在非文本输出（如视频）时跳过该模型并输出诊断。`modalities.input` 只有显式包含 `"image"` 才声明图片输入能力，缺省为纯文本。
- 只有 `tool_call: true` 才声明工具调用能力；不支持工具调用的文本模型仍然会列出。
- `limit.context` 为总上下文预算，`limit.output` 为输出预算：`maxOutputTokens = limit.output`，`maxInputTokens = limit.context - limit.output`。缺失、非正数或 `output > context` 时跳过并输出诊断。
- `body` 只允许 `reasoning_effort`（`low` / `medium` / `high` / `xhigh`）和 `preserve_thinking`（布尔值），provider 级先合并、model 级覆盖；其它键会让该 provider / model 被跳过并在输出通道给出不含值的诊断。协议字段 `model`、`messages`、`tools`、`tool_choice`、`stream` 等始终由扩展生成，配置不能覆盖。
- 请求使用 OpenAI 兼容的 Chat Completions 流式接口；消息中的文本、`text/*` 数据、合法 `application/json` 数据、声明的图片数据 URI、assistant 工具调用和 user 工具结果都会被显式映射，不支持的内容会直接报错而不是静默丢弃。
- 流式解析会忽略仅含 `usage` 或保活用途、`choices` 为空数组的收尾块（部分 provider 在 `finish_reason` 之后、`[DONE]` 之前仍会发送这类块）。

## 实时模型列表（Model Picker）

- VS Code 请求某个 vendor 的模型列表时，扩展使用该 provider 的 `options.baseURL` 派生模型列表地址并发送 `GET`：
  - 根路径或空路径 → `/models`；
  - 以 `/v1` 结尾 → `<path>/models`（保留已有前缀）；
  - 以 `/chat/completions` 结尾 → 将后缀替换为 `/models`；
  - 其它结尾路径不接受，直接回退到配置模型列表。
- 凭证规则与聊天请求相同：`provider-env.jsonc` 覆盖优先，其次精确 `{env:NAME}` 占位符；仅当解析到凭证值时发送 `Authorization: Bearer <值>`，回环地址的显式 `null` 覆盖不发送 `Authorization`。同样要求 HTTPS 或回环 HTTP，禁止 userinfo、query、fragment 和自动重定向。
- 期望响应为 JSON `{ "data": [ { "id": "..." }, ... ] }`；忽略非法条目并按首次出现顺序去重。
- 上游返回的全部模型 ID 按顺序显示：
  - 上游 ID 匹配配置模型的 `modelId`（配置的 `id`，缺省为映射键）时，沿用该配置模型的 picker `id`、名称、`family`、`version`、限额、能力与 `body` 覆盖；同一上游 ID 对应多个配置别名时都会显示。
  - 未匹配配置的上游 ID 使用保守默认值：picker `id`、`name`、`family` 均为上游 ID，`version` 为 `"default"`，`maxInputTokens = 119808`、`maxOutputTokens = 8192`（128k 上下文减 8k 输出），`toolCalling: true`，不支持图片输入，无 `body` 覆盖。
  - 实时列表成功时以它为准：配置中存在但上游列表缺失的模型（包括 `freemodel-dev` 的 `auto` 这类上游 `/models` 不返回的别名）不会显示。
- 获取失败（网络错误、8 秒超时、重定向、非 2xx、非法 JSON/结构、缺少凭证、非法端点）或请求被取消时，回退到当前配置模型列表；被取消或放弃的请求不会写入缓存。
- 内存缓存按 vendor 隔离：成功结果缓存 60 秒，失败结果缓存 15 秒；并发请求合并为一次上游请求；源配置或 `provider-env.jsonc` 有效变更时清空缓存并清除对应诊断去重状态。
- 失败只在输出通道写入安全诊断（provider ID、失败类别、HTTP 状态码、主机名），相同结果只写一次；不包含请求/响应正文、请求头、环境变量值或原始服务端消息，也不弹出警告通知。

## 端点与安全

- 只接受 HTTPS 端点，或回环 HTTP 端点：IPv4 `127.0.0.0/8`、IPv6 `::1`、精确主机名 `localhost`（连接前规范化为 `127.0.0.1`）。不会解析任意主机名来判断是否回环。
- 拒绝 URL 中包含 userinfo、query、fragment。聊天路径只允许根路径、以 `/v1` 结尾，或已经以 `/chat/completions` 结尾，否则拒绝；模型列表路径按上述规则由允许的 base URL 派生。
- 禁用自动重定向；`3xx` 响应作为错误返回，凭证不会转发到未校验的主机。
- 错误信息与实时列表诊断只包含 provider ID、模型 ID、主机名、HTTP 状态码、失败类别或缺失的变量名，不包含请求/响应正文、请求头、环境变量值或原始服务端错误文本。
- Token 计数为本地近似值（UTF-8 字节数 ÷ 3 向上取整；图片等非文本内容按 1024 计），不代表服务商的实际计费。

## 配置热更新与诊断

- 监听源配置文件与 `provider-env.jsonc` 所在目录，去抖后重新解析；源配置无效时保留上一次有效的模型目录；`provider-env.jsonc` 无效时保留上一次有效的映射。
- 配置路径设置变化时自动重新绑定监听并加载新文件。
- 有效模型目录变化后通知 VS Code 刷新对应 vendor 的模型列表，无需重启；源配置或 `provider-env.jsonc` 有效变更会同时清空实时模型列表缓存。
- 日志写入专用输出通道 **OpenCode Language Provider**；解析/校验错误会弹出带 **Show Output** 按钮的警告通知，相同警告会去重，直到文件内容变化或恢复有效。实时模型列表失败只写安全输出日志，不弹通知。

## 故障排查

1. 打开输出面板，选择 **OpenCode Language Provider**，查看具体文件路径、行/列或安全字段名。
2. 确认启动 VS Code 的进程中存在目标环境变量（只检查是否存在与是否为空，不打印值）：

   ```powershell
   if ($env:MY_FREEMODEL_KEY) { "set" } else { "unset or empty" }
   ```

3. 确认 `provider-env.jsonc` 中该 provider 的值为变量名、`""` 或（仅回环）`null`，且没有未知键。
4. 若端点返回 HTTP 错误，错误信息只显示状态码；检查端点、模型 ID、网络与密钥是否有效。
5. 如果配置模型没有出现在 Model Picker：先确认上游 `GET <baseURL>/models` 是否包含该模型 ID；实时列表成功时，缺失的配置模型会被隐藏。再检查实时列表请求是否失败并回退（输出通道会记录 `live model list unavailable` 及失败类别），以及该模型是否缺少有效的 `limit.context`/`limit.output`、是否包含非文本输出模态、或 `body` 中是否有不支持的键。

## 开发与验证

```powershell
npm run compile        # tsc --noEmit 并用 esbuild 打包 dist/extension.js
npm run test:unit      # Vitest 单元测试（test/unit）
npm run test:extension # 启动本机 VS Code 扩展宿主运行集成测试（test/extension）
npm test               # 依次运行单元与扩展宿主测试
npm run package        # 生成 dist/opencode-vscode-language-provider-0.1.0.vsix
```

扩展宿主测试只使用本地模拟 HTTP 服务器和临时目录 / 假环境变量，不会访问真实 provider 端点。
