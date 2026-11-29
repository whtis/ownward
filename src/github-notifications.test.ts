import { expect, test } from "bun:test";
import { githubNotificationCommands, heartbeatGithubCommands, parseGithubNotifications } from "./github-notifications.ts";
test("repository watch queries only explicit repository endpoints", () => { const commands = githubNotificationCommands(["acme/ownward-fork"]); expect(commands).toHaveLength(1); expect(commands[0]).toContain("repos/acme/ownward-fork/notifications"); expect(commands[0]).not.toContain("notifications"); expect(commands[0]).toContain("GET"); });
test("existing account-wide default remains and malformed repository configuration fails closed", () => { expect(githubNotificationCommands()[0][2]).toBe("notifications"); for (const invalid of ["owner/repo", ["../secrets"], ["owner/repo/extra"], ["owner/repo?all=1"], [null]]) expect(() => githubNotificationCommands(invalid)).toThrow(); });
test("pagination slurp is flattened without dropping flat payload", () => { expect(parseGithubNotifications('[[{"id":"1"}],[{"id":"2"}]]')).toHaveLength(2); expect(parseGithubNotifications('[{"id":"1"}]')).toHaveLength(1); expect(() => parseGithubNotifications('{}')).toThrow(); });

test("heartbeat honors canonical disabled and never revives a legacy enabled source", () => {
  expect(heartbeatGithubCommands({ sources: { github: { enabled: true, repositories: ["legacy/repo"] } }, connectors: { github: { enabled: false } } })).toEqual([]);
  const cmds = heartbeatGithubCommands({ sources: { github: { enabled: false, repositories: ["legacy/repo"] } }, connectors: { github: { enabled: true, repositories: ["acme/ownward-fork"] } } });
  expect(cmds[0][2]).toBe("repos/acme/ownward-fork/notifications");
});
