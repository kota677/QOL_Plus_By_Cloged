import { cloneData, generateId } from "./types.js";

const DEFAULT_MAX_ACTIVE_TASKS = 32;

export class CommandScheduler {
  /**
   * @param {{
   *   system: {
   *     runTimeout: (cb: () => void, ticks?: number) => number,
   *     runInterval: (cb: () => void, ticks?: number) => number,
   *     clearRun: (id: number) => void
   *   },
   *   executor: import('./CommandExecutor.js').CommandExecutor,
   *   maxActiveTasks?: number
   * }} deps
   */
  constructor(deps) {
    this.system = deps.system;
    this.executor = deps.executor;
    this.maxActiveTasks = deps.maxActiveTasks ?? DEFAULT_MAX_ACTIVE_TASKS;
    this.tasks = new Map();
  }

  setSystem(system) {
    this.system = system;
  }

  _countActiveTasks() {
    let count = 0;
    for (const task of this.tasks.values()) {
      if (task.status === "scheduled" || task.status === "running" || task.status === "paused") {
        count++;
      }
    }
    return count;
  }

  _clearHandles(task) {
    if (!this.system || typeof this.system.clearRun !== "function") return;
    if (task.timeoutId !== null) {
      try {
        this.system.clearRun(task.timeoutId);
      } catch {
        // Ignore already-cleared timer
      }
      task.timeoutId = null;
    }
    if (task.intervalId !== null) {
      try {
        this.system.clearRun(task.intervalId);
      } catch {
        // Ignore already-cleared timer
      }
      task.intervalId = null;
    }
  }

  _runTaskTick(taskId) {
    const task = this.tasks.get(taskId);
    if (!task) return;
    if (task.status !== "scheduled" && task.status !== "running") {
      return;
    }

    if (
      task.maxExecutions !== null &&
      task.executionCount >= task.maxExecutions
    ) {
      this._completeTask(task);
      return;
    }

    task.status = "running";
    task.executionCount += 1;
    task.lastExecutedAt = Date.now();

    const result = this.executor.executeCommand(task.commandIdOrRaw, {
      player: task.context.player,
      dimension: task.context.dimension,
      variables: task.variables,
      confirmed: task.context.confirmed,
      bypassPermission: task.context.bypassPermission,
      source: task.type === "delay" ? "scheduler_delay" : "scheduler_interval",
      dedupeKey: `${task.id}:run:${task.executionCount}`,
    });

    task.lastResult = result;
    task.lastError = result.ok ? null : result.error ?? result.reason ?? "Execution failed.";

    if (!result.ok && task.onError === "stop") {
      this._clearHandles(task);
      task.status = "stopped";
      task.finishedAt = Date.now();
      return;
    }

    if (task.type === "delay") {
      this._completeTask(task);
      return;
    }

    if (
      task.maxExecutions !== null &&
      task.executionCount >= task.maxExecutions
    ) {
      this._completeTask(task);
    }
  }

  _completeTask(task) {
    this._clearHandles(task);
    task.status = "completed";
    task.finishedAt = Date.now();
  }

  scheduleDelay({
    name,
    commandIdOrRaw,
    commandId,
    rawCommand,
    delayTicks = 20,
    variables = {},
    player = null,
    dimension = null,
    confirmed = false,
    bypassPermission = false,
  } = {}) {
    const target = commandIdOrRaw ?? commandId ?? rawCommand;
    if (!target || typeof target !== "string") {
      return { ok: false, error: "Scheduled command target is required." };
    }

    const ticks = Math.max(1, Math.floor(Number(delayTicks) || 1));
    if (this._countActiveTasks() >= this.maxActiveTasks) {
      return {
        ok: false,
        error: `Active schedule limit reached (${this.maxActiveTasks}).`,
      };
    }

    if (!this.system || typeof this.system.runTimeout !== "function") {
      return { ok: false, error: "Minecraft system.runTimeout API is unavailable." };
    }

    const id = generateId("sched");
    const task = {
      id,
      name: name ?? `Delayed: ${target}`,
      type: "delay",
      commandIdOrRaw: target,
      variables: cloneData(variables),
      delayTicks: ticks,
      initialDelayTicks: ticks,
      intervalTicks: null,
      maxExecutions: 1,
      executionCount: 0,
      onError: "stop",
      status: "scheduled",
      lastResult: null,
      lastError: null,
      timeoutId: null,
      intervalId: null,
      context: { player, dimension, confirmed, bypassPermission },
      createdAt: Date.now(),
      lastExecutedAt: null,
      finishedAt: null,
    };

    this.tasks.set(id, task);
    task.timeoutId = this.system.runTimeout(() => {
      task.timeoutId = null;
      this._runTaskTick(id);
    }, ticks);

    return { ok: true, scheduleId: id, schedule: this.getSchedule(id) };
  }

  scheduleInterval({
    name,
    commandIdOrRaw,
    commandId,
    rawCommand,
    intervalTicks = 20,
    initialDelayTicks = 0,
    maxExecutions = null,
    onError = "continue",
    variables = {},
    player = null,
    dimension = null,
    confirmed = false,
    bypassPermission = false,
  } = {}) {
    const target = commandIdOrRaw ?? commandId ?? rawCommand;
    if (!target || typeof target !== "string") {
      return { ok: false, error: "Scheduled command target is required." };
    }

    const interval = Math.max(1, Math.floor(Number(intervalTicks) || 1));
    const initialDelay = Math.max(0, Math.floor(Number(initialDelayTicks) || 0));
    const maxRuns =
      maxExecutions === null || maxExecutions === undefined
        ? null
        : Math.max(1, Math.floor(Number(maxExecutions) || 1));

    if (this._countActiveTasks() >= this.maxActiveTasks) {
      return {
        ok: false,
        error: `Active schedule limit reached (${this.maxActiveTasks}).`,
      };
    }

    if (
      !this.system ||
      typeof this.system.runInterval !== "function" ||
      typeof this.system.runTimeout !== "function"
    ) {
      return {
        ok: false,
        error: "Minecraft system interval APIs are unavailable.",
      };
    }

    const id = generateId("sched");
    const task = {
      id,
      name: name ?? `Interval: ${target}`,
      type: "interval",
      commandIdOrRaw: target,
      variables: cloneData(variables),
      delayTicks: null,
      initialDelayTicks: initialDelay,
      intervalTicks: interval,
      maxExecutions: maxRuns,
      executionCount: 0,
      onError: onError === "stop" ? "stop" : "continue",
      status: "scheduled",
      lastResult: null,
      lastError: null,
      timeoutId: null,
      intervalId: null,
      context: { player, dimension, confirmed, bypassPermission },
      createdAt: Date.now(),
      lastExecutedAt: null,
      finishedAt: null,
    };

    this.tasks.set(id, task);
    this._armIntervalTask(task, initialDelay);

    return { ok: true, scheduleId: id, schedule: this.getSchedule(id) };
  }

  _armIntervalTask(task, delayBeforeFirstRun) {
    this._clearHandles(task);

    const startRepeating = () => {
      if (task.status !== "scheduled" && task.status !== "running") return;
      // Execute immediately at interval start if initialDelayTicks > 0 triggered first run
      this._runTaskTick(task.id);
      if (task.status === "completed" || task.status === "stopped") return;

      task.intervalId = this.system.runInterval(() => {
        this._runTaskTick(task.id);
      }, task.intervalTicks);
    };

    if (delayBeforeFirstRun > 0) {
      task.timeoutId = this.system.runTimeout(() => {
        task.timeoutId = null;
        startRepeating();
      }, delayBeforeFirstRun);
    } else {
      task.intervalId = this.system.runInterval(() => {
        this._runTaskTick(task.id);
      }, task.intervalTicks);
    }
  }

  pauseSchedule(scheduleId) {
    const task = this.tasks.get(scheduleId);
    if (!task) return { ok: false, error: `Schedule "${scheduleId}" not found.` };
    if (task.status !== "scheduled" && task.status !== "running") {
      return { ok: false, error: `Cannot pause schedule in status "${task.status}".` };
    }
    this._clearHandles(task);
    task.status = "paused";
    return { ok: true, schedule: this.getSchedule(scheduleId) };
  }

  resumeSchedule(scheduleId) {
    const task = this.tasks.get(scheduleId);
    if (!task) return { ok: false, error: `Schedule "${scheduleId}" not found.` };
    if (task.status !== "paused") {
      return { ok: false, error: `Schedule "${scheduleId}" is not paused.` };
    }
    task.status = "scheduled";
    if (task.type === "delay") {
      task.timeoutId = this.system.runTimeout(() => {
        task.timeoutId = null;
        this._runTaskTick(task.id);
      }, task.delayTicks);
    } else {
      this._armIntervalTask(task, 0);
    }
    return { ok: true, schedule: this.getSchedule(scheduleId) };
  }

  stopSchedule(scheduleId) {
    const task = this.tasks.get(scheduleId);
    if (!task) return { ok: false, error: `Schedule "${scheduleId}" not found.` };
    this._clearHandles(task);
    if (task.status !== "completed") {
      task.status = "stopped";
      task.finishedAt = Date.now();
    }
    return { ok: true, schedule: this.getSchedule(scheduleId) };
  }

  stopAll() {
    let stopped = 0;
    for (const task of this.tasks.values()) {
      if (task.status === "scheduled" || task.status === "running" || task.status === "paused") {
        this._clearHandles(task);
        task.status = "stopped";
        task.finishedAt = Date.now();
        stopped++;
      }
    }
    return { ok: true, stoppedCount: stopped };
  }

  getSchedule(scheduleId) {
    const task = this.tasks.get(scheduleId);
    if (!task) return null;
    return cloneData({
      id: task.id,
      name: task.name,
      type: task.type,
      commandIdOrRaw: task.commandIdOrRaw,
      delayTicks: task.delayTicks,
      initialDelayTicks: task.initialDelayTicks,
      intervalTicks: task.intervalTicks,
      maxExecutions: task.maxExecutions,
      executionCount: task.executionCount,
      onError: task.onError,
      status: task.status,
      lastResult: task.lastResult,
      lastError: task.lastError,
      createdAt: task.createdAt,
      lastExecutedAt: task.lastExecutedAt,
      finishedAt: task.finishedAt,
    });
  }

  listSchedules({ activeOnly = false } = {}) {
    let list = Array.from(this.tasks.keys()).map((id) => this.getSchedule(id));
    if (activeOnly) {
      list = list.filter(
        (s) => s.status === "scheduled" || s.status === "running" || s.status === "paused"
      );
    }
    return list;
  }
}
