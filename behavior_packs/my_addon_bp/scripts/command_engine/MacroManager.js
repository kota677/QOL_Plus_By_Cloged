import { cloneData, generateId, isPlainObject } from "./types.js";

const MACROS_SECTION = "macros";

export class MacroManager {
  /**
   * @param {{
   *   storage?: import('./CommandStorage.js').CommandStorage,
   *   commandManager: import('./CommandManager.js').CommandManager,
   *   queue: import('./CommandQueue.js').CommandQueue
   * }} deps
   */
  constructor(deps) {
    this.storage = deps.storage ?? null;
    this.commandManager = deps.commandManager;
    this.queue = deps.queue;
    this.macros = new Map();
  }

  load() {
    if (!this.storage) return { ok: true, count: this.macros.size };
    const res = this.storage.loadSection(MACROS_SECTION, [], (data) =>
      Array.isArray(data)
    );
    this.macros.clear();
    if (Array.isArray(res.data)) {
      for (const item of res.data) {
        if (isPlainObject(item) && item.id && item.name) {
          this.macros.set(item.id, this._normalizeMacro(item));
        }
      }
    }
    return { ok: res.ok, count: this.macros.size, error: res.error };
  }

  save() {
    if (!this.storage) return { ok: true };
    return this.storage.saveSection(
      MACROS_SECTION,
      Array.from(this.macros.values()),
      (arr) => Array.isArray(arr)
    );
  }

  _normalizeStep(step) {
    return {
      id: step.id ? String(step.id) : generateId("step"),
      commandId: step.commandId ? String(step.commandId) : null,
      rawCommand: step.rawCommand ? String(step.rawCommand).trim() : null,
      label: typeof step.label === "string" ? step.label.trim() : "",
      variables: isPlainObject(step.variables) ? cloneData(step.variables) : {},
      delayAfterTicks: Math.max(0, Number(step.delayAfterTicks) || 0),
      confirmed: typeof step.confirmed === "boolean" ? step.confirmed : undefined,
    };
  }

  _normalizeMacro(item) {
    const now = Date.now();
    const steps = Array.isArray(item.steps)
      ? item.steps
          .filter((s) => isPlainObject(s) && (s.commandId || s.rawCommand))
          .map((s) => this._normalizeStep(s))
      : [];

    return {
      id: String(item.id),
      name: String(item.name).trim(),
      description: typeof item.description === "string" ? item.description.trim() : "",
      onError: item.onError === "continue" ? "continue" : "stop",
      enabled: item.enabled !== false,
      steps,
      createdAt: Number(item.createdAt) || now,
      updatedAt: Number(item.updatedAt) || now,
    };
  }

  // --- Macro CRUD ---

  createMacro({ id, name, description = "", onError = "stop", enabled = true, steps = [] } = {}) {
    const trimmed = String(name ?? "").trim();
    if (!trimmed) {
      return { ok: false, error: "Macro name cannot be empty." };
    }

    const macroId = id ? String(id).trim() : generateId("macro");
    if (this.macros.has(macroId)) {
      return { ok: false, error: `Macro ID "${macroId}" already exists.` };
    }

    for (const m of this.macros.values()) {
      if (m.name.toLowerCase() === trimmed.toLowerCase()) {
        return { ok: false, error: `Macro name "${trimmed}" already exists.` };
      }
    }

    const record = this._normalizeMacro({
      id: macroId,
      name: trimmed,
      description,
      onError,
      enabled,
      steps,
    });

    this.macros.set(macroId, record);
    this.save();
    return { ok: true, macro: cloneData(record) };
  }

  updateMacro(id, patch = {}) {
    const existing = this.macros.get(id);
    if (!existing) {
      return { ok: false, error: `Macro "${id}" not found.` };
    }

    const nextName =
      patch.name !== undefined ? String(patch.name).trim() : existing.name;
    if (!nextName) {
      return { ok: false, error: "Macro name cannot be empty." };
    }

    for (const m of this.macros.values()) {
      if (m.id !== id && m.name.toLowerCase() === nextName.toLowerCase()) {
        return { ok: false, error: `Macro name "${nextName}" already exists.` };
      }
    }

    const updated = this._normalizeMacro({
      ...existing,
      ...patch,
      id: existing.id,
      name: nextName,
      createdAt: existing.createdAt,
      updatedAt: Date.now(),
    });

    this.macros.set(id, updated);
    this.save();
    return { ok: true, macro: cloneData(updated) };
  }

  deleteMacro(id) {
    if (!this.macros.has(id)) {
      return { ok: false, error: `Macro "${id}" not found.` };
    }
    this.macros.delete(id);
    this.save();
    return { ok: true };
  }

  getMacro(id) {
    const macro = this.macros.get(id);
    return macro ? cloneData(macro) : null;
  }

  listMacros() {
    return Array.from(this.macros.values()).map(cloneData);
  }

  // --- Macro Step Editing ---

  addStep(macroId, stepInput, index = null) {
    const macro = this.macros.get(macroId);
    if (!macro) return { ok: false, error: `Macro "${macroId}" not found.` };
    if (!isPlainObject(stepInput) || (!stepInput.commandId && !stepInput.rawCommand)) {
      return { ok: false, error: "Step must define commandId or rawCommand." };
    }

    const step = this._normalizeStep(stepInput);
    if (typeof index === "number" && index >= 0 && index <= macro.steps.length) {
      macro.steps.splice(index, 0, step);
    } else {
      macro.steps.push(step);
    }
    macro.updatedAt = Date.now();
    this.save();
    return { ok: true, macro: cloneData(macro) };
  }

  removeStep(macroId, stepIdOrIndex) {
    const macro = this.macros.get(macroId);
    if (!macro) return { ok: false, error: `Macro "${macroId}" not found.` };

    const idx =
      typeof stepIdOrIndex === "number"
        ? stepIdOrIndex
        : macro.steps.findIndex((s) => s.id === stepIdOrIndex);

    if (idx < 0 || idx >= macro.steps.length) {
      return { ok: false, error: "Macro step not found." };
    }

    macro.steps.splice(idx, 1);
    macro.updatedAt = Date.now();
    this.save();
    return { ok: true, macro: cloneData(macro) };
  }

  reorderStep(macroId, fromIndex, toIndex) {
    const macro = this.macros.get(macroId);
    if (!macro) return { ok: false, error: `Macro "${macroId}" not found.` };

    if (
      fromIndex < 0 ||
      fromIndex >= macro.steps.length ||
      toIndex < 0 ||
      toIndex >= macro.steps.length
    ) {
      return { ok: false, error: "Step index out of range." };
    }

    const [moved] = macro.steps.splice(fromIndex, 1);
    macro.steps.splice(toIndex, 0, moved);
    macro.updatedAt = Date.now();
    this.save();
    return { ok: true, macro: cloneData(macro) };
  }

  // --- Shared Execution via CommandQueue ---

  playMacro(macroId, context = {}) {
    const macro = this.macros.get(macroId);
    if (!macro) {
      return { ok: false, error: `Macro "${macroId}" not found.` };
    }
    if (!macro.enabled) {
      return { ok: false, error: `Macro "${macro.name}" is disabled.` };
    }
    if (macro.steps.length === 0) {
      return { ok: false, error: `Macro "${macro.name}" has no steps.` };
    }

    const queueSteps = macro.steps.map((step) => ({
      commandIdOrRaw: step.commandId ?? step.rawCommand,
      variables: step.variables,
      delayAfterTicks: step.delayAfterTicks,
      label: step.label || step.commandId || step.rawCommand,
      confirmed: step.confirmed,
    }));

    return this.queue.enqueueBatch(queueSteps, {
      name: `Macro: ${macro.name}`,
      source: "macro",
      onError: context.onError ?? macro.onError,
      player: context.player,
      dimension: context.dimension,
      confirmed: Boolean(context.confirmed),
      bypassPermission: Boolean(context.bypassPermission),
      onComplete: context.onComplete,
    });
  }

  pauseMacro(jobId) {
    return this.queue.pauseJob(jobId);
  }

  resumeMacro(jobId) {
    return this.queue.resumeJob(jobId);
  }

  stopMacro(jobId) {
    return this.queue.cancelJob(jobId);
  }

  // --- Group Execution (Category or Selected Commands) via CommandQueue ---

  previewGroupExecution({ categoryId, commandIds, order } = {}) {
    let selected = [];

    if (Array.isArray(commandIds) && commandIds.length > 0) {
      for (const id of commandIds) {
        const cmd = this.commandManager.getCommand(id);
        if (cmd) selected.push(cmd);
      }
    } else if (categoryId) {
      selected = this.commandManager.listCommands({ categoryId });
    }

    if (Array.isArray(order) && order.length > 0) {
      const orderMap = new Map(order.map((id, idx) => [id, idx]));
      selected.sort((a, b) => {
        const idxA = orderMap.has(a.id) ? orderMap.get(a.id) : Number.MAX_SAFE_INTEGER;
        const idxB = orderMap.has(b.id) ? orderMap.get(b.id) : Number.MAX_SAFE_INTEGER;
        return idxA - idxB;
      });
    }

    return {
      ok: true,
      totalCount: selected.length,
      requiresConfirmationCount: selected.filter((c) => c.requiresConfirmation).length,
      disabledCount: selected.filter((c) => !c.enabled).length,
      steps: selected.map((cmd, idx) => ({
        order: idx + 1,
        commandId: cmd.id,
        name: cmd.name,
        command: cmd.command,
        enabled: cmd.enabled,
        requiresConfirmation: cmd.requiresConfirmation,
      })),
    };
  }

  executeGroup(
    { categoryId, commandIds, order, delayBetweenTicks = 1, onError = "stop", confirmed = false },
    context = {}
  ) {
    const preview = this.previewGroupExecution({ categoryId, commandIds, order });
    const runnable = preview.steps.filter((s) => s.enabled);

    if (runnable.length === 0) {
      return {
        ok: false,
        error: "No enabled commands matched the selected group.",
        preview,
      };
    }

    if (
      runnable.some((s) => s.requiresConfirmation) &&
      !confirmed &&
      !context.confirmed
    ) {
      return {
        ok: false,
        status: "confirmation_required",
        error: "Group contains commands requiring confirmation. Pass confirmed=true after reviewing preview.",
        preview,
      };
    }

    const queueSteps = runnable.map((s) => ({
      commandIdOrRaw: s.commandId,
      delayAfterTicks: delayBetweenTicks,
      label: s.name,
      confirmed: true,
    }));

    return this.queue.enqueueBatch(queueSteps, {
      name: categoryId ? `Group Category: ${categoryId}` : "Selected Command Group",
      source: "group",
      onError,
      player: context.player,
      dimension: context.dimension,
      confirmed: true,
      bypassPermission: Boolean(context.bypassPermission),
      onComplete: context.onComplete,
    });
  }
}
