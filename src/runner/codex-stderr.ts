/** Runner 实时分类与历史事件投影共用。正文走 argv，stdin 为 /dev/null，Codex 读额外输入时立即得到 EOF。
 *  只去掉已知的两种完整启动行，保留同一段 stderr 中的诊断和带额外说明的相似行。 */
export function stripCodexStdinHint(stderr: string): string {
  return stderr.replace(/^Reading additional input from stdin(?:\.\.\.|\. Close stdin to start the turn\.)[ \t]*\r?(?:\n|$)/gm, "");
}
