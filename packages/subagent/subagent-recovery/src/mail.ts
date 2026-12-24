import { randomUUID } from "node:crypto";
import { db, tx } from "../../../storage/src/db";
import { SubagentRequestError } from "../../subagent-contract/src/task-contract";
import type { TaskOwner } from "./ownership-claim";

export type LetterKind = "message" | "question" | "reply";

/** 收发双方均从当前会话解析。父端只允许使用空端点，不能传入任意任务作为别名。 */
function assertTask(owner: TaskOwner, id: string) {
  if (!db().prepare(`SELECT 1 FROM subagent_tasks t JOIN sessions s ON t.session_id=s.id
    WHERE t.id=? AND s.id=? AND s.user_id=?`).get(id, owner.sessionId, owner.userId)) {
    throw new SubagentRequestError("协作分支不存在", 404);
  }
}

export function postLetter(owner: TaskOwner, sender: string | null, recipient: string | null,
  kind: LetterKind, text: string, replyTo?: unknown) {
  return tx(() => {
    if (sender) assertTask(owner, sender);
    if (recipient) assertTask(owner, recipient);
    if (kind === "reply") {
      if (typeof replyTo !== "string" || !db().prepare(`SELECT 1 FROM subagent_mail m
        WHERE m.session_id=? AND m.id=? AND m.kind='question' AND m.sender IS ? AND m.recipient IS ?
        AND NOT EXISTS(SELECT 1 FROM subagent_mail r WHERE r.reply_to=m.id)`)
        .get(owner.sessionId, replyTo, recipient, sender)) throw new SubagentRequestError("问题不存在、身份不符或已答复", 409);
    } else if (replyTo !== undefined) throw new SubagentRequestError("只有答复可以指定原问题");
    const id = randomUUID();
    db().prepare(`INSERT INTO subagent_mail(id,session_id,sender,recipient,reply_to,kind,body,created_at)
      VALUES(?,?,?,?,?,?,?,?)`).run(id, owner.sessionId, sender, recipient, typeof replyTo === "string" ? replyTo : null, kind, text, Date.now());
    return id;
  });
}

/** 领取按 ID 幂等记录。历史读取不等于实际收件，不触发自动重投。 */
export function receiveLetter(owner: TaskOwner, id: string, recipient: string | null) {
  db().prepare(`UPDATE subagent_mail SET received_at=? WHERE id=? AND session_id=? AND recipient IS ?
    AND received_at IS NULL AND EXISTS(SELECT 1 FROM sessions WHERE id=? AND user_id=?)`)
    .run(Date.now(), id, owner.sessionId, recipient, owner.sessionId, owner.userId);
}

export function mailHistory(owner: TaskOwner, id: string) {
  assertTask(owner, id);
  return db().prepare(`SELECT id,sender,recipient,kind,reply_to AS replyTo,body AS text,created_at AS createdAt,
    received_at AS receivedAt FROM subagent_mail WHERE session_id=? AND (sender=? OR recipient=?) ORDER BY created_at,rowid`)
    .all(owner.sessionId, id, id);
}
