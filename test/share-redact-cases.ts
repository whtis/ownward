// 分享图脱敏的共享预期表（规则 12：几端各一份实现，就用同一张表）。
// web 那一列：web/src/share/redact.test.ts 测 share/redact.ts（V2 旧 web 的 share-card.test.ts 那一列随旧 web 在 V3 删掉）。
// 移动端以后做分享图，照这张表加一列——改了一边的规则，另一边跟着红。只放数据，不放断言逻辑。

/** [输入, 期望输出]：逐字相等 */
export const REDACT_EXACT: [string, string][] = [
  // 本机路径
  ["/Users/alice/code/app", "~/code/app"],
  ["/home/bob/.ssh/id_rsa", "~/.ssh/id_rsa"],
  ["看 /usr/local/bin 和 /tmp/x", "看 /usr/local/bin 和 /tmp/x"],   // 不是个人目录不动
  ["/root/.config/x", "~/.config/x"],
  ["cd /root && ls", "cd ~ && ls"],
  ["/rootfs/a", "/rootfs/a"],
  ["/private/var/folders/7k/abcd1234ef/T/ownward-x/a.log", "$TMPDIR/ownward-x/a.log"],
  ["/var/folders/7k/abcd1234ef/T/x", "$TMPDIR/x"],
  ["/private/var/root/.zshrc", "~/.zshrc"],
  ["C:\\Users\\alice\\proj\\a.ts", "~\\proj\\a.ts"],
  ["d:/Users/bob/x", "~/x"],
  // 密钥形态
  ["sk-ant-abcdefghijklmnopqrstu", "••••••"],
  ["ANTHROPIC_KEY_sk-ant-abcdefghijklmnopqrstu", "ANTHROPIC_KEY_••••••"],
  ["ghp_abcdefghijklmnopqrstuvwxyz0123", "••••••"],
  ["github_pat_abcdefghijklmnopqrstuvwx", "••••••"],
  ["glpat-abcdefghij0123456789", "••••••"],
  ["xoxb-1234567890-abc", "••••••"],
  ["AKIAABCDEFGHIJKLMNOP", "••••••"],
  ["AIza" + "a".repeat(32), "••••••"],
  ["eyJabcdefghij.eyJabcdefghij.sigabcdefgh", "••••••"],
  ["Bearer abcdefghijklmnop==", "Bearer ••••••"],
  ["Authorization: Basic dXNlcjpwYXNzd29yZA==", "Authorization: Basic ••••••"],
  ["-----BEGIN OPENSSH PRIVATE KEY-----\nb3BlbnNzaC1rZXktdjEAAAAA\nAAAAAAAB\n-----END OPENSSH PRIVATE KEY-----", "••••••"],
  ["key:\n-----BEGIN RSA PRIVATE KEY-----\nMIIEow", "key:\n••••••"],   // 截断了没有 END 也遮到底
  ["postgres://app:s3cret-pass@db.internal:5432/x", "postgres://app:••••••@db.internal:5432/x"],
  ["https://user:tok@github.com/o/r.git", "https://user:••••••@github.com/o/r.git"],
  ["https://hooks.slack.com/services/T000/B000/XXXXXXXXXXXX", "https://hooks.slack.com/services/••••••"],
  ['api_key: "abcdef123456"', 'api_key: "••••••"'],
  ['password: "correct horse battery"', 'password: "••••••"'],
  ["secret='a b c d e'", "secret='••••••'"],
  ["token=abcdef123", "token=••••••"],
  ["SECRET = xyz123456", "SECRET = ••••••"],
  // 短的不遮（避免把普通词当密钥）
  ["token=abc", "token=abc"],
  ["sk-short", "sk-short"],
  ["Bearer short", "Bearer short"],
  ["Basic auth", "Basic auth"],
  ["password: \"ab\"", "password: \"ab\""],
  ["看 https://example.com/a:b@c 这个", "看 https://example.com/a:b@c 这个"],   // 冒号不在 host 前不算凭据
];

/** 一整句里的多种形态：输出里不许再出现 mustHide 的任何一项，必须出现 mustKeep */
export const REDACT_SENTENCE = {
  input: "cd /Users/alice/x && export OPENAI_API_KEY=sk-abcdefghijklmnopqrstuv; Authorization: Bearer abcdefghijklmnop123; password: hunter2hunter",
  mustHide: ["alice", "sk-abcdefghijklmnopqrstuv", "abcdefghijklmnop123", "hunter2hunter"],
  mustKeep: ["~/x"],
};
