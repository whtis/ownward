/** Runner 实时分类与历史事件投影共用。正文走 argv，stdin 为 /dev/null，Codex 读额外输入时立即得到 EOF。
 *  只去掉已知的两种完整启动行，保留同一段 stderr 中的诊断和带额外说明的相似行。 */
export function stripCodexStdinHint(stderr: string): string {
  return stderr.replace(/^Reading additional input from stdin(?:\.\.\.|\. Close stdin to start the turn\.)[ \t]*\r?(?:\n|$)/gm, "");
}

/** 模型目录刷新超时与推理请求超时不同。只认 Codex 的完整 tracing 行，不能按 timeout 关键词过滤。 */
export function stripCodexModelRefreshTimeout(stderr: string): string {
  return stderr.replace(/^(?:\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z[ \t]+)?ERROR[ \t]+codex_models_manager::manager: failed to refresh available models: request timed out[ \t]*\r?(?:\n|$)/gm, "");
}

/** 工具结果已交还模型。命令文本里也可能有 HTTP 状态码、认证关键词等，必须在分类前整行移除。 */
export function stripCodexToolRouter(stderr: string): string {
  return stderr.replace(/^(?:\d{4}-\d{2}-\d{2}T[\d:.]+Z[ \t]+)?(?:ERROR|WARN|INFO)[ \t]+codex_core::tools::router:.*(?:\r?\n|$)/gm, "");
}

/** stderr 还包含微秒时间戳、行号和耗时。即使 429 是独立数字，也需要 HTTP 状态上下文。 */
export function isCodexRateLimit(stderr: string): boolean {
  return /\b(?:http(?:\/\d+(?:\.\d+)?)?(?:[ \t]+error)?|status(?:[ _-]?code)?["']?)(?:[ \t]+|[ \t]*[:=][ \t]*["']?)429\b/i.test(stderr)
    || /\btoo many requests\b|\brate[ _-]?limit(?:ed|[ _-]?(?:exceeded|reached|hit|error))\b/i.test(stderr)
    || /\brate[ _-]?limit[ \t]*(?:$|[.!]|:[ \t]*(?:retry|try again)\b)/im.test(stderr);
}
