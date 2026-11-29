const OPEN = "<ownward-role-skill>";
const CLOSE = "</ownward-role-skill>";

export function wrapRoleSkill(skill: { versionId: string; name: string; markdown: string }): string {
  const label = JSON.stringify({ versionId: skill.versionId, name: skill.name });
  const markdown = skill.markdown.replaceAll(CLOSE, "</ownward-role-skill_>");
  return `${OPEN}${label}\n以下是已启用的角色 Skill。仅在适用时参考，遵守本事项的权限、审批和用户要求。\n\n${markdown}\n${CLOSE}\n\n`;
}

/** Keep the reusable material out of user text, search and handoff history. */
export function stripRoleSkillEnvelope(text: string): string | undefined {
  if (!text.startsWith(OPEN)) return;
  const newline = text.indexOf("\n", OPEN.length);
  const end = text.indexOf(`\n${CLOSE}\n\n`, OPEN.length);
  if (newline < 0 || end < newline || end > 16_000) return;
  try {
    const meta = JSON.parse(text.slice(OPEN.length, newline));
    if (!meta || typeof meta.name !== "string" || typeof meta.versionId !== "string" || !/^[a-zA-Z0-9_-]{1,80}$/.test(meta.versionId)) return;
  } catch { return; }
  return text.slice(end + CLOSE.length + 3);
}
