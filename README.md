<p align="center">
  <img src="https://raw.githubusercontent.com/MUKAPP/dsh-codebridge/main/icon.svg" width="72" height="72" alt="CodeBridge">
</p>

<h1 align="center">CodeBridge</h1>

<p align="center">
  <a href="https://www.npmjs.com/package/dsh-codebridge"><img src="https://img.shields.io/npm/v/dsh-codebridge.svg" alt="npm version"></a>
  <img src="https://img.shields.io/badge/DSH-0.3.0--rc.4-blue" alt="DSH 0.3.0-rc.4">
  <img src="https://img.shields.io/badge/Node.js-24.22.3%20%7C%2026.13.1%2B-339933" alt="Node.js ^24.22.3 || >=26.13.1">
  <a href="https://github.com/MUKAPP/dsh-codebridge/blob/main/LICENSE"><img src="https://img.shields.io/badge/License-MIT-yellow.svg" alt="License: MIT"></a>
</p>

为 **DeepSeek Harness（DSH）标准模式**提供会话级 Node.js TypeScript/JavaScript REPL：既可直接运行 JS/TS 代码（精确计算、数据与文本处理、脚本原型验证或调用 Node API），也可通过 `tools.*` 编排多步工具调用，并由模型按次控制状态保留、临时隔离与单会话重置。原有原生工具仍保留并可直接调用。

## 核心能力

- **直接运行 JS/TS 与多工具编排**：纯 JS/TS 代码可直接通过 `codebridge_exec` 执行，无需先查 `codebridge_tools`；单步读写或查询继续直调原生工具；涉及多工具协作、循环、条件分支、批量筛选、分页或汇总时一次编排完成。
- **模型按次控制状态**：默认执行后释放环境；需要连续处理时传入 `retainState: true` 复用变量、函数与导入，最后一步释放；支持 `isolated: true` 临时隔离与 `resetState: true` 单会话重置。
- **可选重启 JSON 数据恢复**：在插件设置中按 profile 开启后，自动保存受支持的顶层 JSON 数据变量，进程重启后按原变量名恢复，不重跑历史代码。
- **按需工具发现与只读诊断**：`codebridge_tools` 支持按关键词搜索当前代理可见工具摘要、按精确名称查询完整参数与规范 JSON 输出结构，以及不启动进程的只读环境诊断。
- **可恢复的大输出预览**：展示正文超过字节预算时，通过宿主 `spillStore` 保存完整 JSON，仅展示首尾预览并附取回位置，规范返回值保持完整。
- **沿用会话权限且与 PTC Plus 共存**：子调用经过完整 DSH 工具管线（可见性、审批、取消、记录），文件与网络操作遵循宿主沙箱策略；通过 `ptcRuntime` 命名隔离绑定专用官方 Node 运行时，避免与 PTC Plus 冲突；Web GUI 展开输入时提供语法高亮、行号与按需格式化视图。长输出可展开、收起和复制文本，图片可点击放大。

## 安装与更新

### 通过 DSH 插件管理器（推荐）

已在 npm 发布预编译包 [`dsh-codebridge`](https://www.npmjs.com/package/dsh-codebridge)，无需批准源码构建脚本：

- **Web / 桌面端**：在 DSH 左侧打开 **插件 → 添加插件**，输入 `dsh-codebridge`（如需指定版本可写 `dsh-codebridge@<版本号>`）。
- **命令行**（以 `web` profile 为例）：

```sh
dsh plugin --profile web add dsh-codebridge
```

升级到最新版本时，在插件管理器中更新或重新执行安装命令即可。

### 其他安装方式

- **GitHub Releases**：从 [GitHub Releases](https://github.com/MUKAPP/dsh-codebridge/releases) 复制目标版本 Assets 下的 `.tgz` 下载地址，粘贴到 **添加插件** 入口（预编译包，无需批准构建脚本）。
- **源码安装**：在同一入口输入 `https://github.com/MUKAPP/dsh-codebridge.git`。若管理器提示构建脚本待批准，核对脚本后允许并重试。

### 安装与兼容说明

- 安装或升级完成后按提示启用或重启 DSH；**仅刷新浏览器页面不会重新加载 Host 插件**。
- 安装与插件配置作用于当前 profile 下的所有会话。
- 兼容 DSH `0.3.0-rc.1`–`0.3.0-rc.4`，SDK 构建基线为 `0.3.0-rc.4`，`engines.dsh` 声明为 `>=0.3.0-rc.1 <0.4`；Node.js 要求 `^24.22.3 || >=26.13.1`，具体 SDK 构建基线见 [package.json](https://github.com/MUKAPP/dsh-codebridge/blob/main/package.json)。

## 工具速览与示例

Web 聊天中，“执行代码”显示任务描述，“查询工具”显示工具名、搜索词或诊断范围。调用失败时，折叠行优先显示错误首行。展开可查看输入和输出。

| 工具 | 参数 | 用途 |
| --- | --- | --- |
| `codebridge_tools` | `names` 或 `query`，可选 `detail`、`offset`、`limit`、`diagnostics` | 搜索工具摘要、查询完整参数与规范 JSON 输出结构，或只读诊断环境 |
| `codebridge_exec` | `code`、`description`，可选 `retainState`、`isolated`、`resetState`、`timeoutMs`、`maxInlineBytes` | 在会话级 TypeScript/JavaScript REPL 中直接运行代码或调用 `tools.*` 编排工具 |

### 示例 1：直接运行 JS/TS 代码

纯计算、数据处理、文本/正则解析或调用 Node API 时，直接调用 `codebridge_exec`，无需先查 `codebridge_tools`：

```json
{
  "description": "统计各级别日志条数",
  "code": "const rows = ['INFO ok', 'WARN slow', 'ERROR fail', 'INFO done'];\nconst counts = rows.reduce<Record<string, number>>((acc, line) => {\n  const level = line.split(' ')[0];\n  acc[level] = (acc[level] ?? 0) + 1;\n  return acc;\n}, {});\ncounts"
}
```

### 示例 2：查询结构并编排工具

1. **查询参数与规范输出结构**（已知工具名用 `names`，未知工具名先用 `query` 搜摘要）：

```json
{ "names": ["working_directory"] }
```

2. **执行编排代码**（通过 `tools.<工具名>(参数)` 调用，支持顶层 `await` 与末表达式返回）：

```json
{
  "description": "读取当前工作目录",
  "code": "const directory = await tools.working_directory({}); directory",
  "timeoutMs": 10000
}
```

3. **多步连续处理**：首步传入 `"retainState": true` 保留环境，后续步骤复用变量、函数与导入；中途穿插一次性任务传入 `"isolated": true`；最后一步使用默认 `retainState: false` 释放环境。

## 插件设置

在左侧 **插件 → CodeBridge** 详情页的 **设置** 区可调整配置，点击 **保存更改** 后生效（选择 **恢复继承值** 后同样需要保存）：

| 设置 | 配置键 | 默认值 | 说明 |
| --- | --- | --- | --- |
| 重启后恢复 | `restoreOnRestart` | 关闭（`false`） | 仅对 `retainState: true` 的调用保存受支持的顶层 JSON 数据变量；重启后自动恢复数据，释放状态时清除恢复基线 |

配置作用于当前 profile，每次调用是否保留进程内环境仍由模型通过 `retainState` 决定。详见 [状态管理、重启恢复与运行时配置](https://github.com/MUKAPP/dsh-codebridge/blob/main/docs/state-and-recovery.md)。

## 核心执行规则

- **REPL 语法与返回值**：支持可擦除 TypeScript 语法（不支持 `enum`/`namespace`）、顶层 `await` 与末表达式返回无损 JSON（对象字面量作末表达式需写 `({...})`）；不支持顶层 `return` 与静态 `import`/`export`，导入模块使用 `await import(...)`。
- **子调用串行执行**：即使代码中使用 `Promise.all`，子工具仍按顺序执行。所有异步工具调用必须 `await`，程序结束时未完成的调用会被取消并等待收尾。
- **收尾与不回滚**：取消、超时或提前返回后，插件仍会等待运行时、在途子调用、日志及已开始的全文保存结束（`timeoutMs` 不包含这些收尾耗时）。已发生的文件写入或外部请求不会因报错或超时而回滚。
- **严格遵守作用域与沙箱**：仅绑定当前代理可见且可执行的工具，始终排除 CodeBridge 自身工具与 `run_code`；Node 文件、网络与子进程操作受当前会话宿主策略约束（`process.env` 启动时为空；Windows 后端可能报告 `partial`）。

## 详细文档

- [工具参考与用法](https://github.com/MUKAPP/dsh-codebridge/blob/main/docs/tools-reference.md)：完整参数与返回结构、REPL 语法约束、大输出预览与全文取回、只读环境诊断、取消收尾、失败定位与 Web GUI 输入展示。
- [状态管理、重启恢复与运行时配置](https://github.com/MUKAPP/dsh-codebridge/blob/main/docs/state-and-recovery.md)：共享/隔离/重置状态模型、动态状态提示、JSON 快照追踪与失效规则、`cordis.patch.yml` 命名隔离、`codebridge-runtime` 限额与单文件宿主适配。
- [本地开发、验证与发布](https://github.com/MUKAPP/dsh-codebridge/blob/main/docs/development-and-release.md)：本地构建、`link:` 调试注意事项、`verification/run.mjs` 独立集成验证（含 `--electron` / `--restart`），以及 npm 与 GitHub Releases 发布流程。
- [项目开发约定](https://github.com/MUKAPP/dsh-codebridge/blob/main/AGENTS.md)：面向贡献者与 AI 编码代理的架构约束、代码入口与提交规范。

## 许可证

[MIT](https://github.com/MUKAPP/dsh-codebridge/blob/main/LICENSE) © MUKAPP
