import { WorkflowEngine } from "./workflow-engine";

/** 公开类名和构造签名保持兼容。所有入口共享同一个引擎、调度器和写锁表。 */
export class SubagentOrchestrator extends WorkflowEngine {}
