import type { CapacitySample, ChatRequest, LLMProvider, StreamChunk } from "../../../llm/src/types";
import { DEFAULT_FIRST_TOKEN_TIMEOUT_MS } from "../../subagent-contract/src/role-budget";
import { waitForCleanup, type TaskWatchdog } from "../../subagent-contract/src/progress-blockers";
import { abortable, type ResearchContext } from "../../subagent-recovery/src/runtime-types";

const SLOW_FIRST_TOKEN_MS = 30_000;
const STREAM_TIMEOUT_MS = Symbol("streamTimeoutMs");
const capacityBoundProviders = new WeakSet<LLMProvider>();

/** 为受容量队列管控的请求附加“拿到额度后再起算”的响应超时，避免排队时间吃掉模型思考预算。 */
export function withStreamTimeout(request: ChatRequest, timeoutMs: number): ChatRequest {
  return Object.assign(request, { [STREAM_TIMEOUT_MS]: timeoutMs });
}

/** 判断 provider 是否由 ChildCapacity 包装，若是则超时应在 acquire 之后启动。 */
export function isCapacityBound(provider: LLMProvider): boolean {
  return capacityBoundProviders.has(provider);
}

export interface CapacityLimits {
  global: number;
  user: number;
  session: number;
  provider: number;
  commands: number;
}

type Ticket = { maxConcurrency?: number; keys: string[]; priority: number; arrived: number; grant(): void };
type ModelLimits = Omit<CapacityLimits, "commands">;

/** 按实际请求占用额度。所有维度同时满足才领取，避免先占一个额度再排队等另一个。 */
export class ChildCapacity {
  private readonly limits: CapacityLimits;
  private readonly used = new Map<string, number>();
  private readonly queue = new Set<Ticket>();
  private readonly pressure = new Map<string, { limit: number; successes: number; slow: number }>();
  private readonly served = new Map<string, number>();
  private round = 0;
  private providerCap?: number;

  constructor(overrides: Partial<CapacityLimits> = {}) {
    this.providerCap = overrides.provider;
    this.limits = { global: 24, user: 16, session: 10, provider: 6, commands: 2, ...overrides };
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
    if (changes.provider) {
      this.providerCap = changes.provider;
      this.pressure.clear();
    }
    this.pump();
  }

  /** 连接可覆盖默认值，管理员显式指定的进程上限始终生效。 */
  private connectionLimit(maxConcurrency?: number) {
    return typeof maxConcurrency === "number" && Number.isSafeInteger(maxConcurrency) && maxConcurrency > 0
      ? Math.min(this.providerCap ?? Infinity, maxConcurrency) : this.limits.provider;
  }

  private ceiling(key: string, maxConcurrency?: number) {
    if (key.startsWith("provider:")) return Math.min(this.connectionLimit(maxConcurrency), this.pressure.get(key)?.limit ?? Infinity);
    if (key.startsWith("session:")) return this.limits.session;
    if (key.startsWith("user:")) return this.limits.user;
    return key === "commands" ? this.limits.commands : this.limits.global;
  }

  /** 只对对应连接背压。首片耗时不含本地排队，慢首片在到达时即反馈，恢复须等整条流成功。 */
  private feedback(key: string, maxConcurrency: number | undefined, sample: "busy" | "slow" | "fast" | "error") {
    const cap = this.connectionLimit(maxConcurrency);
    const state = this.pressure.get(key) ?? { limit: cap, successes: 0, slow: 0 };
    state.slow = sample === "slow" ? state.slow + 1 : 0;
    state.successes = sample === "fast" ? state.successes + 1 : 0;
    if (sample === "busy" || state.slow >= 2) {
      state.limit = Math.max(1, Math.floor(Math.min(cap, state.limit) / 2));
      state.slow = 0;
    } else if (state.successes >= 4) {
      state.limit++;
      state.successes = 0;
    }
    if (state.limit >= cap && !state.slow) this.pressure.delete(key);
    else this.pressure.set(key, state);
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
        if (next.keys.some((key) => (this.used.get(key) ?? 0) >= this.ceiling(key, next.maxConcurrency))) continue;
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

  private acquire(keys: Ticket["keys"], signal: AbortSignal, watchdog: TaskWatchdog, priority = 0, onWait?: () => () => void, maxConcurrency?: number, onCapacity?: (sample: CapacitySample) => void) {
    signal.throwIfAborted();
    const arrivedAt = performance.now();
    let queued = false;
    const resume = watchdog.pause();
    return new Promise<() => void>((resolve, reject) => {
      let wake: (() => void) | undefined;
      const cancel = () => {
        this.queue.delete(ticket);
        for (const key of keys) if (this.served.has(key) && !this.used.has(key) &&
          ![...this.queue].some((t) => t.keys.includes(key))) this.served.delete(key);
        resume();
        try { wake?.(); } catch (error) { reject(error); return; }
        reject(signal.reason);
      };
      const ticket: Ticket = { maxConcurrency, keys, priority, arrived: this.round, grant: () => {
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
        // 模型流由 abortable 抢先退出并在归还槽位前反馈降额。命令沿用原来的即时归还路径。
        if (keys[0] === "commands") signal.addEventListener("abort", release, { once: true });
        try {
          // pump 在同一轮可以连续发放多个槽位，必须在 grant 同步采样。
          const key = keys[keys.length - 1];
          onCapacity?.({ queued, queueMs: performance.now() - arrivedAt,
            active: this.used.get(key)!, limit: this.ceiling(key, maxConcurrency) });
          wake?.();
        } catch (error) { release(); reject(error); return; }
        resolve(release);
      } };
      signal.addEventListener("abort", cancel, { once: true });
      this.queue.add(ticket);
      this.pump();
      // 同步拿到额度时没有发生等待，避免为每轮流式响应制造两条空事件。
      queued = this.queue.has(ticket);
      if (queued && onWait) {
        try { wake = onWait(); }
        catch (error) {
          this.queue.delete(ticket);
          signal.removeEventListener("abort", cancel);
          resume();
          reject(error);
        }
      }
    });
  }

  /** 普通推理、压缩和复核共享模型配额。工具和协作等待发生在模型流释放后。 */
  bind(ctx: ResearchContext, signal: AbortSignal, watchdog: TaskWatchdog, priority = 0, onWait?: () => () => void): ResearchContext {
    const { provider, userId, sessionId } = ctx;
    const feedback = this.feedback.bind(this);
    const providerKey = "provider:" + (provider.connectionId ? JSON.stringify([userId, provider.connectionId]) : provider.id);
    const { maxConcurrency } = provider;
    const acquire = this.acquire.bind(this);
    const limited: LLMProvider = {
      id: provider.id,
      requestOptions: provider.requestOptions?.bind(provider),
      async *stream(request) {
        const current = request.signal && request.signal !== signal ? AbortSignal.any([signal, request.signal]) : signal;
        const { onCapacity, ...outbound } = request;
        let sample: CapacitySample | undefined;
        const release = await acquire(["global", "user:" + userId, "session:" + sessionId, providerKey], current, watchdog, priority, onWait, maxConcurrency,
          onCapacity && ((value) => { sample = value; onCapacity(value); }));
        const timeoutMs = (request as ChatRequest & { [STREAM_TIMEOUT_MS]?: number })[STREAM_TIMEOUT_MS];
        // 首包超时只取消本次请求，保留任务信号供退避重试。维护请求仍受独立总时限约束。
        const first = new AbortController();
        const firstMs = watchdog.firstTokenTimeoutMs ?? DEFAULT_FIRST_TOKEN_TIMEOUT_MS;
        const signals = [current, first.signal];
        if (timeoutMs && timeoutMs > 0) signals.push(AbortSignal.timeout(timeoutMs));
        const effective = AbortSignal.any(signals);
        const resume = watchdog.pause();
        const started = performance.now();
        const expire = () => first.abort(new DOMException(
          `等待首个有效模型片段超过 ${firstMs} 毫秒`, "FirstTokenTimeoutError"));
        const timer = setTimeout(expire, firstMs);
        timer.unref();
        let ttft: number | undefined;
        let finished = false;
        let stream: AsyncIterator<StreamChunk> | undefined;
        try {
          effective.throwIfAborted();
          stream = provider.stream({ ...outbound, signal: effective })[Symbol.asyncIterator]();
          let done = false;
          while (true) {
            // 个别驱动不会主动结束挂起的 next，必须允许取消信号抢先返回。
            effective.throwIfAborted();
            const next = await abortable(stream.next(), effective);
            // 定时器可能被同步工作推迟，不能把过期首片误当作成功。
            if (ttft === undefined && performance.now() - started >= firstMs) expire();
            effective.throwIfAborted();
            if (next.done) { finished = true; break; }
            const chunk = next.value;
            if (ttft === undefined && (chunk.type === "tool_call" || ("delta" in chunk && chunk.delta.trim()))) {
              ttft = performance.now() - started;
              if (sample) sample.firstTokenMs = ttft;
              clearTimeout(timer);
              resume();
              if (ttft > SLOW_FIRST_TOKEN_MS) feedback(providerKey, maxConcurrency, "slow");
            }
            if (chunk.type === "done") done = true;
            yield chunk;
          }
          if (!done) feedback(providerKey, maxConcurrency, "busy");
          else if (ttft === undefined) feedback(providerKey, maxConcurrency, "error");
          else if (ttft <= SLOW_FIRST_TOKEN_MS) feedback(providerKey, maxConcurrency, "fast");
        } catch (error) {
          const failure = effective.aborted ? effective.reason : error;
          const e = failure as { name?: string; status?: number; statusCode?: number; code?: string; cause?: { code?: string } } | null;
          const timeout = ["TimeoutError", "FirstTokenTimeoutError", "IdleTimeoutError", "APIConnectionTimeoutError"].includes(e?.name ?? "");
          if (!current.aborted || timeout) {
            const busy = timeout || e?.name === "ModelStreamInterrupted" || e?.name === "APIConnectionError" || [429, 503, 504].includes(e?.status ?? e?.statusCode ?? 0)
              || ["ECONNRESET", "ETIMEDOUT", "EPIPE", "UND_ERR_SOCKET", "UND_ERR_BODY_TIMEOUT"].includes(e?.code ?? e?.cause?.code ?? "");
            feedback(providerKey, maxConcurrency, busy ? "busy" : "error");
          }
          throw failure;
        } finally {
          clearTimeout(timer);
          if (ttft === undefined) resume();
          // 取消后驱动可能仍卡在 next，逻辑槽位先归还，关闭迭代器最多等待既有宽限期。
          if (effective.aborted) release();
          try {
            if (!finished && stream?.return) await waitForCleanup(stream.return().catch(() => {}), effective);
          } finally { release(); }
        }
      },
    };
    capacityBoundProviders.add(limited);
    return { ...ctx, provider: limited, acquireCommand: () => acquire(["commands"], signal, watchdog) };
  }
}
