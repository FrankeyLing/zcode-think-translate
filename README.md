# zcode-think-translate

ZCode 插件，在每轮回复结束后自动翻译思维链（COT）和正文，译文显示在专属侧栏面板，不进入对话上下文。

思路参考自 [dsh-think-translate](https://github.com/UncleK/dsh-think-translate)，针对 ZCode 插件体系重新实现。

---

## 功能

| 功能 | 说明 |
|------|------|
| 🧠 COT 翻译 | 翻译 `<thinking>` 块（扩展思维模式） |
| 📝 正文翻译 | 翻译最终回复的文本块 |
| 🖼️ 侧栏面板 | 译文在独立面板展示，零上下文污染 |
| 🔄 多轮翻译 | 可选翻译 agent 执行过程中所有中间轮次 |
| 🔗 Provider 链 | Google → Bing → LLM，自动降级 |
| 🛡️ 代码保护 | 代码块、URL、文件路径不参与翻译 |
| ⚙️ MCP 配置 | 通过 `translate_config_set` 工具实时调整 |

---

## 安装

### 1. 克隆仓库

```bash
git clone https://github.com/FrankeyLing/zcode-think-translate.git
```

### 2. 添加本地测试市场

在 ZCode 中打开 **插件市场 → 添加 → 添加插件市场**，粘贴克隆后的仓库目录路径。

### 3. 安装插件

在 **个人 → dev-zcode-think-translate → Think Translate** 中点击**安装**。

安装后可在 **设置 → 插件** 中管理。

---

## 配置

配置文件自动生成于 `~/.zcode/cli/zcode-think-translate.json`。

可通过 MCP 工具在对话中直接调整，例如：

```
帮我把翻译目标语言改成日文，并且启用 LLM 翻译
```

也可以手动编辑配置文件：

```jsonc
{
  "enabled": true,
  "targetLang": "zh-CN",        // 目标语言，BCP-47 格式
  "translateThinking": true,    // 翻译 COT
  "translateBody": true,        // 翻译正文
  "translateAllTurns": false,   // 翻译所有中间轮次（agent 多步任务时有用）
  "providers": ["google", "bing"], // 翻译 provider 链，按顺序降级
  "maxCharsPerBlock": 3000,     // 每块最多翻译字符数（0 = 不限）
  "llm": {
    "enabled": false,
    "baseURL": "",              // OpenAI 兼容接口，如 http://127.0.0.1:8787/v1
    "apiKey": "",
    "model": "deepseek-chat"
  }
}
```

### 使用本地 LLM 接口

```jsonc
{
  "providers": ["llm"],
  "llm": {
    "enabled": true,
    "baseURL": "http://127.0.0.1:8787/v1",
    "apiKey": "",
    "model": "deepseek-chat"
  }
}
```

---

## 注意事项

- Google 翻译和 Bing 翻译需要代理，插件通过 curl 自动读取 `HTTPS_PROXY` / `HTTP_PROXY` 环境变量。
- 译文写入本地缓存文件（`~/.zcode/cli/zcode-think-translate/cache/`），不进入对话上下文。
- 插件不修改原始对话内容，原文始终保留。

---

## MCP 工具

安装后可在对话中直接使用：

| 工具 | 说明 |
|------|------|
| `translate_config_get` | 查看当前配置 |
| `translate_config_set` | 修改配置（支持所有字段） |
| `translate_toggle` | 快速开关翻译 |
| `translate_get_latest` | 获取最新一条翻译缓存（面板内部使用） |
| `translate_list_session` | 列出最近翻译记录 |

---

## 文件结构

```
.zcode-plugin/plugin.json   # 插件声明
hooks/hooks.json            # Stop hook 定义
scripts/translate-hook.mjs  # 翻译核心逻辑（写缓存，返回 {}）
scripts/mcp-server.mjs      # MCP 配置服务 + 缓存读取工具
dist/server.mjs             # __zcode-plugin-host 入口
dist/ui/panel.html          # 翻译侧栏面板（自包含 HTML）
marketplace.json            # 本地测试市场
```

---

## License

MIT © 2026 [FrankeyLing](https://github.com/FrankeyLing)
