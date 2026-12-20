export const TOOL_LOCALE = 'codebridge.tool'

export const toolZh = {
  execute: '执行代码',
  lookup: '查询工具',
  browse: '全部可用工具',
  diagnostics: '环境诊断',
  input: '输入',
  options: '参数',
  output: '输出',
  failed: '调用失败',
  stopped: '已取消',
  unformatted: '未格式化，显示原始代码',
  longSource: '代码较长，显示原文',
  loading: '正在加载图片…',
  imageFailed: '图片加载失败',
  image: '预览输出图片',
  close: '关闭',
  expand: '展开输出',
  collapse: '收起输出',
  copyText: '复制文本',
  inspect: '查看',
  copy: '复制',
  copied: '已复制',
  code: '代码',
  wrap: '自动换行',
  unwrap: '取消自动换行',
}

export type ToolLocaleKey = keyof typeof toolZh

export const toolEn: Record<ToolLocaleKey, string> = {
  execute: 'Run code',
  lookup: 'Look up tools',
  browse: 'All available tools',
  diagnostics: 'Environment diagnostics',
  input: 'IN',
  options: 'Options',
  output: 'OUT',
  failed: 'Call failed',
  stopped: 'Cancelled',
  unformatted: 'Formatting unavailable; showing original code',
  longSource: 'Long input; showing original code',
  loading: 'Loading image…',
  imageFailed: 'Image unavailable',
  image: 'Preview output image',
  close: 'Close',
  expand: 'Expand output',
  collapse: 'Collapse output',
  copyText: 'Copy text',
  inspect: 'Inspect',
  copy: 'Copy',
  copied: 'Copied',
  code: 'Code',
  wrap: 'Wrap lines',
  unwrap: 'Unwrap lines',
}

declare module '@deepseek-ai/dsh-client-ui-slots' {
  interface LocaleNamespaceMap {
    'codebridge.tool': ToolLocaleKey
  }
}
