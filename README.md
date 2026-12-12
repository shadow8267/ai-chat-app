# AI Chat

**本地优先的 AI 写作与对话客户端 —— 同一套前端代码，跑在浏览器和 Android 上。**

![界面](docs/screenshots/desktop.png)

## 特性

- **双端同源**：一份 HTML/CSS/JS，浏览器直接打开，安卓端用 WebView 打包成 APK
- **不绑定服务商**：兼容 OpenAI 与 Gemini 接口，任何兼容端点都能接（含本地 Ollama / LM Studio / vLLM）
- **为长文写作设计**：世界观、作品记忆、风格模板、讨论区、正文修订，都在同一个会话里
- **数据在自己手里**：电脑端会话与图片直接写进程序目录的 `data/`，整个文件夹搬走就能换机器
- **多会话并行**：不同会话可以同时生成，切走不中断，回来接着看
- **四套主题**：清晨 / 深夜 / 石墨 / 玻璃
- **局域网同步**：电脑起一个小服务，手机填地址和口令即可增量合并

## 下载

- **网页版**：[Releases](../../releases) 里的 `AI-Chat-v1.0.1.zip`，解压后双击 `start.bat`，浏览器会自动打开
- **安卓版**：`AI-Chat-v1.0.1.apk`（debug 签名，安装时需允许「未知来源」）

## 快速开始

### 桌面端

需要 Python 3.9+（只用来起本地静态服务和 CORS 代理，无第三方依赖）：

```bash
cd ai-chat
python server.py
```

打开 <http://localhost:5200>。Windows 也可以直接双击 `ai-chat/start.bat`。

数据默认写进 `ai-chat/data/`：`workspaces/chrome` 和 `workspaces/edge` 各存一份，互不覆盖。要换位置可以设环境变量 `AI_CHAT_DATA`。

### Android

下载 [Releases](../../releases) 里的 APK 安装，或在 Android Studio 里打开 `android/` 自行构建：

```bash
cd android
./gradlew assembleDebug
```

<img src="docs/screenshots/mobile.png" width="260" alt="移动端">

## 配置模型

设置 → 模型配置，填接口地址、API Key 和模型名。接口地址形如 `https://api.openai.com/v1`，**不要**带 `/chat/completions`。

可以存多套配置，在顶栏随时切换。画图模型在「设置 → 画图模型」里单独配置。

## 数据与隐私

- **电脑端**：会话、设置、图片原件都写入程序目录的 `data/`，图片按内容哈希存原件、会话里只留引用。清理浏览器站点数据不会删掉这些文件。
- **安卓端**：会话保存在本机数据库（IndexedDB）。
- **API Key** 只存在本机，请求由你的浏览器或应用直接发给你配置的服务商；这个项目不收集任何数据。
- **备份**：仍建议定期用「导出全部」留一份；磁盘里还有 `backups/` 和 `trash/` 记录同步前快照与删除内容。
- **局域网同步**是手动触发的增量合并：相同会话跳过、内容冲突另存副本、设置只补缺项、删除不会传播。

## License

[MIT](LICENSE)
