import type { WriteTarget } from "./types";

/** 产出标题可能重名，实际文件名在写入时决定。先占用当前会话的输出目录。 */
export function artifactDirectory(sessionId: string) {
  const scope = /^[a-zA-Z0-9_-]+$/.test(sessionId) ? sessionId : Buffer.from(sessionId).toString("base64url");
  return `output/${scope}`;
}

export function artifactTarget(sessionId: string): WriteTarget {
  return { raw: artifactDirectory(sessionId), includeDescendants: true };
}
