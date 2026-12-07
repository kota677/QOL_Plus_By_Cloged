import { cloneData, generateId } from "./types.js";

const DEFAULT_MAX_CHAIN_DEPTH = 16;
const DEFAULT_MAX_STEPS_PER_JOB = 100;

export class CommandQueue {
  /**
   * @param {{
   *   system: { runTimeout: (cb: () => void, ticks?: number) => number, clearRun: (id: number) => void },
   *   executor: import('./CommandExecutor.js').CommandExecutor,
   *   maxChainDepth?: number,
   *   maxStepsPerJob?: number
   * }} deps
   */
  constructor(deps) {
    this.system = deps.system;
    this.executor = deps.executor;
    this.maxChainDepth = deps.maxChainDepth ?? DEFAULT_MAX_CHAIN_DEPTH;
    this.maxStepsPerJob = deps.maxStepsPerJob ?? DEFAULT_MAX_STEPS_PER_JOB;
    this.jobs = new Map();
  }

  setSystem(system) {
    this.system = system;
  }

  /**
   * Enqueues a sequential batch/chain/macro job.
   * Each step waits for the previous step's synchronous execution result before proceeding.
   *
   * @param {Array<{
   *   commandIdOrRaw: string,
   *   variables?: Record<string, any>,
   *   delayAfterTicks?: number,
   *   label?: string,
   *   confirmed?: boolean,
   *   onSuccessNext?: { commandIdOrRaw: string, variables?: Record<string, any>, delayAfterTicks?: number, confirmed?: boolean },
   *   onFailureNext?: { commandIdOrRaw: string, variables?: Record<string, any>, delayAfterTicks?: number, confirmed?: boolean }
   * }>} steps
   * @param {{
   *   name?: string,
   *   source?: string,
   *   onError?: 'stop' | 'continue',
   *   player?: any,
   *   dimension?: any,
   *   confirmed?: boolean,
   *   bypassPermission?: boolean,
   *   maxChainDepth?: number,
   *   onComplete?: (job: any) => void
   * }} options
   */
  enqueueBatch(steps = [], options = {}) {
    if (!Array.isArray(steps) || steps.length === 0) {
      return { ok: false, error: "Queue batch must contain at least one step." };
    }
    if (steps.length > this.maxStepsPerJob) {
      return {
        ok: false,
        error: `Batch exceeds maximum allowed steps (${this.maxStepsPerJob}).`,
      };
    }

    const jobId = generateId("job");
    const job = {
      id: jobId,
      name: options.name ?? "Batch Execution",
      source: options.source ?? "queue",
      onError: options.onError === "continue" ? "continue" : "stop",
      steps: steps.map((s, idx) => ({
        index: idx,
        commandIdOrRaw: s.commandIdOrRaw ?? s.rawCommand ?? s.commandId,
        variables: s.variables ?? {},
        delayAfterTicks: Math.max(0, Number(s.delayAfterTicks) || 0),
        label: s.label ?? null,
        confirmed: s.confirmed,
        onSuccessNext: s.onSuccessNext ?? null,
        onFailureNext: s.onFailureNext ?? null,
        chainDepth: Number(s.chainDepth) || 0,
      })),
      cursor: 0,
      status: "queued", // queued | running | paused | completed | failed | cancelled
      results: [],
      errors: [],
      timerId: null,
      maxChainDepth: Math.min(
        options.maxChainDepth ?? this.maxChainDepth,
        DEFAULT_MAX_CHAIN_DEPTH * 2
      ),
      totalExecutedSteps: 0,
      context: {
        player: options.player ?? null,
        dimension: options.dimension ?? null,
        confirmed: Boolean(options.confirmed),
        bypassPermission: Boolean(options.bypassPermission),
      },
      onComplete: typeof options.onComplete === "function" ? options.onComplete : null,
      createdAt: Date.now(),
      updatedAt: Date.now(),
      finishedAt: null,
    };

    this.jobs.set(jobId, job);
    this._scheduleNext(jobId, 0);

    return { ok: true, jobId, job: this.getJob(jobId) };
  }

  _clearTimer(job) {
    if (job.timerId !== null && this.system && typeof this.system.clearRun === "function") {
      try {
        this.system.clearRun(job.timerId);
      } catch {
        // Ignore already-cleared timer errors
      }
      job.timerId = null;
    }
  }

  _scheduleNext(jobId, delayTicks) {
    const job = this.jobs.get(jobId);
    if (!job) return;
    if (job.status === "paused" || job.status === "cancelled" || job.status === "completed" || job.status === "failed") {
      return;
    }

    if (!this.system || typeof this.system.runTimeout !== "function") {
      // Fallback synchronous step execution if no scheduler API injected
      this._executeCurrentStep(jobId);
      return;
    }

    this._clearTimer(job);
    job.status = "running";
    job.updatedAt = Date.now();
    // Run on at least next tick (1) when delayTicks > 0, or 0/1 tick to preserve async step boundary
    const ticks = Math.max(1, Number(delayTicks) || 1);
    job.timerId = this.system.runTimeout(() => {
      job.timerId = null;
      this._executeCurrentStep(jobId);
    }, ticks);
  }

  _finishJob(job, finalStatus) {
    this._clearTimer(job);
    job.status = finalStatus;
    job.updatedAt = Date.now();
    job.finishedAt = Date.now();
    if (job.onComplete) {
      try {
        job.onComplete(this.getJob(job.id));
      } catch {
        // Never allow user callback error to crash queue manager
      }
    }
  }

  _executeCurrentStep(jobId) {
    const job = this.jobs.get(jobId);
    if (!job) return;
    if (job.status === "paused" || job.status === "cancelled" || job.status === "completed" || job.status === "failed") {
      return;
    }

    if (job.cursor >= job.steps.length) {
      this._finishJob(job, job.errors.length > 0 && job.onError === "stop" ? "failed" : "completed");
      return;
    }

    const step = job.steps[job.cursor];
    job.status = "running";
    job.totalExecutedSteps += 1;

    const execResult = this.executor.executeCommand(step.commandIdOrRaw, {
      player: job.context.player,
      dimension: job.context.dimension,
      variables: step.variables,
      confirmed: step.confirmed !== undefined ? step.confirmed : job.context.confirmed,
      bypassPermission: job.context.bypassPermission,
      source: job.source,
      dedupeKey: `${job.id}:step:${job.cursor}`,
    });

    job.results.push({
      stepIndex: job.cursor,
      label: step.label,
      command: step.commandIdOrRaw,
      chainDepth: step.chainDepth,
      ...execResult,
    });

    // Check chaining instructions (success/failure follow-ups) with infinite-loop protection
    const chainTarget = execResult.ok ? step.onSuccessNext : step.onFailureNext;
    if (chainTarget && chainTarget.commandIdOrRaw) {
      const nextDepth = step.chainDepth + 1;
      if (nextDepth > job.maxChainDepth) {
        const loopErr = `Command chain exceeded maximum depth (${job.maxChainDepth}); halted to prevent infinite loop.`;
        job.errors.push({ stepIndex: job.cursor, error: loopErr });
        this._finishJob(job, "failed");
        return;
      }

      // Insert chained step immediately after current step so order is preserved
      job.steps.splice(job.cursor + 1, 0, {
        index: job.steps.length,
        commandIdOrRaw: chainTarget.commandIdOrRaw,
        variables: chainTarget.variables ?? {},
        delayAfterTicks: Math.max(0, Number(chainTarget.delayAfterTicks) || 0),
        label: chainTarget.label ?? `chain:${nextDepth}`,
        confirmed: chainTarget.confirmed,
        onSuccessNext: chainTarget.onSuccessNext ?? null,
        onFailureNext: chainTarget.onFailureNext ?? null,
        chainDepth: nextDepth,
      });
    }

    if (!execResult.ok) {
      job.errors.push({
        stepIndex: job.cursor,
        command: step.commandIdOrRaw,
        error: execResult.error ?? execResult.reason ?? "Step failed.",
      });

      // If error policy is "stop" and no failure chain handled it, stop right here
      if (job.onError === "stop" && !(step.onFailureNext && step.onFailureNext.commandIdOrRaw)) {
        this._finishJob(job, "failed");
        return;
      }
    }

    job.cursor += 1;
    job.updatedAt = Date.now();

    if (job.cursor >= job.steps.length) {
      this._finishJob(job, "completed");
      return;
    }

    this._scheduleNext(jobId, step.delayAfterTicks);
  }

  pauseJob(jobId) {
    const job = this.jobs.get(jobId);
    if (!job) return { ok: false, error: `Job "${jobId}" not found.` };
    if (job.status !== "running" && job.status !== "queued") {
      return { ok: false, error: `Cannot pause job in status "${job.status}".` };
    }
    this._clearTimer(job);
    job.status = "paused";
    job.updatedAt = Date.now();
    return { ok: true, job: this.getJob(jobId) };
  }

  resumeJob(jobId) {
    const job = this.jobs.get(jobId);
    if (!job) return { ok: false, error: `Job "${jobId}" not found.` };
    if (job.status !== "paused") {
      return { ok: false, error: `Job "${jobId}" is not paused (status: "${job.status}").` };
    }
    job.status = "running";
    this._scheduleNext(jobId, 1);
    return { ok: true, job: this.getJob(jobId) };
  }

  cancelJob(jobId) {
    const job = this.jobs.get(jobId);
    if (!job) return { ok: false, error: `Job "${jobId}" not found.` };
    if (job.status === "completed" || job.status === "cancelled" || job.status === "failed") {
      return { ok: false, error: `Job "${jobId}" already finished (${job.status}).` };
    }
    this._finishJob(job, "cancelled");
    return { ok: true, job: this.getJob(jobId) };
  }

  cancelAll() {
    let cancelledCount = 0;
    for (const job of this.jobs.values()) {
      if (job.status === "queued" || job.status === "running" || job.status === "paused") {
        this._finishJob(job, "cancelled");
        cancelledCount++;
      }
    }
    return { ok: true, cancelledCount };
  }

  getJob(jobId) {
    const job = this.jobs.get(jobId);
    if (!job) return null;
    return cloneData({
      id: job.id,
      name: job.name,
      source: job.source,
      onError: job.onError,
      cursor: job.cursor,
      totalSteps: job.steps.length,
      totalExecutedSteps: job.totalExecutedSteps,
      status: job.status,
      results: job.results,
      errors: job.errors,
      createdAt: job.createdAt,
      updatedAt: job.updatedAt,
      finishedAt: job.finishedAt,
    });
  }

  listJobs() {
    return Array.from(this.jobs.keys()).map((id) => this.getJob(id));
  }
}
