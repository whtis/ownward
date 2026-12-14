import { join } from "path";

export function kernelSessionsFile(dataRoot: string): string {
  return join(dataRoot, "kernel", "sessions.json");
}
