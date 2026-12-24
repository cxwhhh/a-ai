import type { LLMProvider } from "../../../llm/src/types";
import type { TaskWatchdog } from "../../subagent-contract/src/progress-blockers";
import type { ResearchContext } from "../../subagent-recovery/src/runtime-types";

export interface CapacityLimits {
  global: number;
  user: number;
  session: number;
  provider: number;
  commands: number;
}

type Ticket = { keys: string[]; priority: number; arrived: number; grant(): void };
type ModelLimits = Omit<CapacityLimits, "commands">;

/** 按实际请求占用额度。所有维度同时满足才领取，避免先占一个额度再排队等另一个。 */
export class ChildCapacity {
  private readonly limits: CapacityLimits;
  private readonly used = new Map<string, number>();
  private readonly queue = new Set<Ticket>();
  private readonly pressure = new Map<string, { limit: number; successes: number }>();
  private readonly served = new Map<string, number>();
  private round = 0;

  constructor(overrides: Partial<CapacityLimits> = {}) {
    this.limits = { global: 24, user: 16, session: 10, provider: 12, commands: 2, ...overrides };
    for (const n of Object.values(this.limits)) {
      if (!Number.isSafeInteger(n) || n < 1) throw new RangeError("并发额度必须为正整数");
    }
  }

  /** 调低时不抢占在途请求，调高时立即唤醒。命令调用沿用既有配置。 */
  resize(changes: Partial<ModelLimits>) {
    for (const [name, n] of Object.entries(changes)) {
      if (!["global", "user", "session", "provider"].includes(name) || !Number.isSafeInteger(n) || n < 1) {
        throw new RangeError("模型并发额度必须为正整数");
      }
    }
    Object.assign(this.limits, changes);
    if (changes.provider) this.pressure.clear();
    this.pump();
  }

  private ceiling(key: string) {
    if (key.startsWith("provider:")) return this.pressure.get(key)?.limit ?? this.limits.provider;
    if (key.startsWith("session:")) return this.limits.session;
    if (key.startsWith("user:")) return this.limits.user;
    return key === "commands" ? this.limits.commands : this.limits.global;
  }

  /** 只根据真实的限流/过载状态收缩该模型。连续四次完整流成功后逐级恢复。 */
  private feedback(key: string, error?: unknown) {
    const state = this.pressure.get(key);
    if (error !== undefined) {
      const status = (error as { status?: number } | null)?.status;
      if (status === 429 || status === 503) {
        this.pressure.set(key, { limit: Math.max(1, Math.floor(this.ceiling(key) / 2)), successes: 0 });
      } else if (state) state.successes = 0;
    } else if (state && ++state.successes >= 4) {
      if (++state.limit >= this.limits.provider) this.pressure.delete(key);
      else state.successes = 0;
    }
  }

  /** 在有资格的用户间轮转，再轮转会话。同会话优先高优先级，每等四次领取提升一级。 */
  private pump() {
    while (this.queue.size) {
      let ticket: Ticket | undefined;
      const rank = (t: Ticket) => [
        this.served.get(t.keys[1]) ?? t.arrived - 1, this.served.get(t.keys[2]) ?? t.arrived - 1,
        -t.priority - Math.floor((this.round - t.arrived) / 4),
      ];
      for (const next of this.queue) {
        if (next.keys.some((key) => (this.used.get(key) ?? 0) >= this.ceiling(key))) continue;
        if (!ticket) ticket = next;
        else {
          const a = rank(next), b = rank(ticket);
          const i = a.findIndex((value, index) => value !== b[index]);
          if (i >= 0 && a[i] < b[i]) ticket = next;
        }
      }
      if (!ticket) return;
      this.queue.delete(ticket);
      if (ticket.keys.length > 1) {
        this.served.set(ticket.keys[1], ++this.round);
        this.served.set(ticket.keys[2], this.round);
      }
      for (const key of ticket.keys) this.used.set(key, (this.used.get(key) ?? 0) + 1);
      ticket.grant();
    }
  }

  private acquire(keys: Ticket["keys"], signal: AbortSignal, watchdog: TaskWatchdog, priority = 0) {
    signal.throwIfAborted();
    const resume = watchdog.pause();
    return new Promise<() => void>((resolve, reject) => {
      const cancel = () => {
        this.queue.delete(ticket);
        for (const key of keys) if (this.served.has(key) && !this.used.has(key) &&
          ![...this.queue].some((t) => t.keys.includes(key))) this.served.delete(key);
        resume();
        reject(signal.reason);
      };
      const ticket: Ticket = { keys, priority, arrived: this.round, grant: () => {
        signal.removeEventListener("abort", cancel);
        resume();
        let active = true;
        const release = () => {
          if (!active) return;
          active = false;
          signal.removeEventListener("abort", release);
          for (const key of keys) {
            const left = this.used.get(key)! - 1;
            if (left) this.used.set(key, left);
            else {
              this.used.delete(key);
              if (this.served.has(key) && ![...this.queue].some((t) => t.keys.includes(key))) this.served.delete(key);
            }
          }
          this.pump();
          if (!this.queue.size && !this.used.size) this.served.clear();
        };
        // 驱动可能忽略取消。这里限制受运行时管理的请求，迟到的响应仍由执行器丢弃。
        signal.addEventListener("abort", release, { once: true });
        resolve(release);
      } };
      signal.addEventListener("abort", cancel, { once: true });
      this.queue.add(ticket);
      this.pump();
    });
  }

  /** 普通推理、压缩和复核共享模型配额。工具和协作等待发生在模型流释放后。 */
  bind(ctx: ResearchContext, signal: AbortSignal, watchdog: TaskWatchdog, priority = 0): ResearchContext {
    const { provider, userId, sessionId } = ctx;
    const feedback = this.feedback.bind(this);
    const providerKey = "provider:" + provider.id;
    const acquire = this.acquire.bind(this);
    const limited: LLMProvider = {
      id: provider.id,
      requestOptions: provider.requestOptions?.bind(provider),
      async *stream(request) {
        const current = request.signal ?? signal;
        const release = await acquire(["global", "user:" + userId, "session:" + sessionId, providerKey], current, watchdog, priority);
        try {
          current.throwIfAborted();
          let done = false;
          for await (const chunk of provider.stream(request)) {
            if (chunk.type === "done") done = true;
            yield chunk;
          }
          if (!current.aborted) feedback(providerKey, done ? undefined : null);
        } catch (error) {
          if (!current.aborted) feedback(providerKey, error ?? null);
          throw error;
        } finally { release(); }
      },
    };
    return { ...ctx, provider: limited, acquireCommand: () => acquire(["commands"], signal, watchdog) };
  }
}
