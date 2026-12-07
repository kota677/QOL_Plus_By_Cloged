import { isDangerousCommand, validateRawCommandSafety } from "./CommandPermission.js";
import { cloneData, generateId, stripLeadingSlash } from "./types.js";

const DEFAULT_CONFIRMATION_TTL_MS = 60_000;

export class CommandExecutor {
  /**
   * @param {{
   *   world?: any,
   *   commandManager: import('./CommandManager.js').CommandManager,
   *   aliasManager: import('./AliasManager.js').AliasManager,
   *   templateEngine: import('./CommandTemplate.js').CommandTemplate,
   *   permissionManager: import('./CommandPermission.js').CommandPermission,
   *   historyManager: import('./CommandHistory.js').CommandHistory,
   *   confirmationTtlMs?: number
   * }} deps
   */
  constructor(deps) {
    this.world = deps.world ?? null;
    this.commandManager = deps.commandManager;
    this.aliasManager = deps.aliasManager;
    this.templateEngine = deps.templateEngine;
    this.permissionManager = deps.permissionManager;
    this.historyManager = deps.historyManager;
    this.confirmationTtlMs = deps.confirmationTtlMs ?? DEFAULT_CONFIRMATION_TTL_MS;

    this.pendingConfirmations = new Map();
    this.inFlightKeys = new Set();
  }

  setWorld(world) {
    this.world = world ?? null;
  }

  _purgeExpiredConfirmations() {
    const now = Date.now();
    for (const [token, entry] of this.pendingConfirmations.entries()) {
      if (now > entry.expiresAt) {
        this.pendingConfirmations.delete(token);
      }
    }
  }

  _resolveExecutionTarget(context = {}, commandRecord = null) {
    const preferredTarget =
      context.executionTarget ?? commandRecord?.executionTarget ?? "dimension";

    if (
      preferredTarget === "player" &&
      context.player &&
      typeof context.player.runCommand === "function"
    ) {
      return { runner: context.player, targetType: "player" };
    }

    if (context.dimension && typeof context.dimension.runCommand === "function") {
      return { runner: context.dimension, targetType: "dimension" };
    }

    if (
      context.player?.dimension &&
      typeof context.player.dimension.runCommand === "function"
    ) {
      return { runner: context.player.dimension, targetType: "dimension" };
    }

    if (this.world && typeof this.world.getDimension === "function") {
      try {
        const overworld = this.world.getDimension("overworld");
        if (overworld && typeof overworld.runCommand === "function") {
          return { runner: overworld, targetType: "dimension" };
        }
      } catch {
        // Fallback below
      }
    }

    if (context.player && typeof context.player.runCommand === "function") {
      return { runner: context.player, targetType: "player" };
    }

    return null;
  }

  _recordFailure({
    commandRecord,
    commandName,
    resolvedCommand,
    context,
    error,
  }) {
    if (context.skipHistory) return;
    this.historyManager.addEntry({
      commandId: commandRecord?.id ?? null,
      commandName: commandRecord?.name ?? commandName ?? "raw",
      resolvedCommand: resolvedCommand ?? "",
      playerName: context.player?.name ?? "System",
      playerId: context.player?.id ?? null,
      success: false,
      error,
      result: null,
      source: context.source ?? "direct",
    });
  }

  /**
   * Prepare and execute a registered command (by ID/name) or raw command/alias string.
   */
  executeCommand(commandIdOrRaw, context = {}) {
    this._purgeExpiredConfirmations();

    let commandRecord = null;
    let rawTemplate = "";
    let requiredLevel = context.requiredLevel ?? "admin";
    let requiresConfirmation = false;
    let variableDefs = context.variableDefinitions ?? [];

    if (typeof commandIdOrRaw !== "string" || !commandIdOrRaw.trim()) {
      const error = "Command input cannot be empty.";
      this._recordFailure({
        commandRecord: null,
        commandName: "empty",
        resolvedCommand: "",
        context,
        error,
      });
      return { ok: false, status: "error", error };
    }

    // Look up registered command first unless caller explicitly passes raw mode
    if (!context.rawOnly) {
      commandRecord = this.commandManager.getCommand(commandIdOrRaw);
    }

    if (commandRecord) {
      if (!commandRecord.enabled) {
        const error = `Command "${commandRecord.name}" is disabled.`;
        this._recordFailure({
          commandRecord,
          commandName: commandRecord.name,
          resolvedCommand: commandRecord.command,
          context,
          error,
        });
        return { ok: false, status: "disabled", error };
      }
      rawTemplate = commandRecord.command;
      requiredLevel = commandRecord.permissionLevel;
      requiresConfirmation = Boolean(commandRecord.requiresConfirmation);
      variableDefs = commandRecord.variables ?? [];
    } else {
      // Try alias resolution on raw input
      const aliasRes = this.aliasManager.resolve(commandIdOrRaw);
      if (!aliasRes.ok) {
        this._recordFailure({
          commandRecord: null,
          commandName: stripLeadingSlash(commandIdOrRaw),
          resolvedCommand: stripLeadingSlash(commandIdOrRaw),
          context,
          error: aliasRes.error,
        });
        return { ok: false, status: "error", error: aliasRes.error };
      }
      rawTemplate = aliasRes.resolved;
      requiresConfirmation = isDangerousCommand(rawTemplate);
      // If resolved alias points to a registered command name, adopt its metadata
      const resolvedCmdRecord = this.commandManager.getCommand(rawTemplate);
      if (resolvedCmdRecord && !rawTemplate.includes(" ")) {
        commandRecord = resolvedCmdRecord;
        if (!commandRecord.enabled) {
          const error = `Command "${commandRecord.name}" is disabled.`;
          return { ok: false, status: "disabled", error };
        }
        rawTemplate = commandRecord.command;
        requiredLevel = commandRecord.permissionLevel;
        requiresConfirmation = Boolean(commandRecord.requiresConfirmation);
        variableDefs = commandRecord.variables ?? [];
      }
    }

    // Check permission before template rendering or execution
    if (!context.bypassPermission) {
      const perm = this.permissionManager.canExecute({
        player: context.player,
        command: commandRecord ?? { name: stripLeadingSlash(commandIdOrRaw), permissionLevel: requiredLevel },
        requiredLevel,
        source: context.source ?? "direct",
      });
      if (!perm.allowed) {
        const error = perm.reason ?? "Permission denied.";
        this._recordFailure({
          commandRecord,
          commandName: commandRecord?.name ?? stripLeadingSlash(commandIdOrRaw),
          resolvedCommand: rawTemplate,
          context,
          error,
        });
        return { ok: false, status: "permission_denied", error };
      }
    }

    // Template variable interpolation & strict validation
    let resolvedCommand = rawTemplate;
    if (this.templateEngine.hasPlaceholders(rawTemplate)) {
      const rendered = this.templateEngine.render(
        rawTemplate,
        context.variables ?? {},
        variableDefs
      );
      if (!rendered.ok) {
        const error = rendered.errors.join("; ");
        this._recordFailure({
          commandRecord,
          commandName: commandRecord?.name ?? "template",
          resolvedCommand: rawTemplate,
          context,
          error,
        });
        return {
          ok: false,
          status: "validation_error",
          error,
          validationErrors: rendered.errors,
        };
      }
      resolvedCommand = rendered.command;
    }

    // Final safety validation on resolved command string
    const safety = validateRawCommandSafety(resolvedCommand);
    if (!safety.ok) {
      this._recordFailure({
        commandRecord,
        commandName: commandRecord?.name ?? "raw",
        resolvedCommand,
        context,
        error: safety.error,
      });
      return { ok: false, status: "validation_error", error: safety.error };
    }
    resolvedCommand = safety.command;

    // Confirmation requirement check (never auto-execute without confirmation!)
    if (requiresConfirmation && !context.confirmed && !context.skipConfirmation) {
      const token = generateId("confirm");
      this.pendingConfirmations.set(token, {
        token,
        commandIdOrRaw,
        commandId: commandRecord?.id ?? null,
        commandName: commandRecord?.name ?? resolvedCommand.split(/\s+/)[0],
        resolvedCommand,
        playerId: context.player?.id ?? null,
        contextSnapshot: {
          ...context,
          confirmed: true,
        },
        createdAt: Date.now(),
        expiresAt: Date.now() + this.confirmationTtlMs,
      });
      return {
        ok: false,
        status: "confirmation_required",
        confirmationToken: token,
        commandId: commandRecord?.id ?? null,
        commandName: commandRecord?.name ?? resolvedCommand.split(/\s+/)[0],
        resolvedCommand,
        reason: "Command requires explicit confirmation before execution.",
      };
    }

    // Duplicate in-flight execution lock
    const lockKey =
      context.dedupeKey ??
      `${context.player?.id ?? "system"}:${commandRecord?.id ?? resolvedCommand}`;

    if (this.inFlightKeys.has(lockKey)) {
      return {
        ok: false,
        status: "duplicate_blocked",
        error: `Command "${resolvedCommand}" is already executing.`,
      };
    }

    const targetInfo = this._resolveExecutionTarget(context, commandRecord);
    if (!targetInfo) {
      const error = "No valid Minecraft Dimension or Entity runner available.";
      this._recordFailure({
        commandRecord,
        commandName: commandRecord?.name ?? "raw",
        resolvedCommand,
        context,
        error,
      });
      return { ok: false, status: "error", error };
    }

    this.inFlightKeys.add(lockKey);
    try {
      const rawResult = targetInfo.runner.runCommand(resolvedCommand);
      const normalizedResult = {
        successCount:
          typeof rawResult?.successCount === "number" ? rawResult.successCount : 1,
      };

      if (commandRecord) {
        this.commandManager.markCommandUsed(commandRecord.id);
      }

      if (!context.skipHistory) {
        this.historyManager.addEntry({
          commandId: commandRecord?.id ?? null,
          commandName: commandRecord?.name ?? resolvedCommand.split(/\s+/)[0],
          resolvedCommand,
          playerName: context.player?.name ?? "System",
          playerId: context.player?.id ?? null,
          success: true,
          error: null,
          result: normalizedResult,
          source: context.source ?? "direct",
        });
      }

      return {
        ok: true,
        status: "executed",
        commandId: commandRecord?.id ?? null,
        commandName: commandRecord?.name ?? resolvedCommand.split(/\s+/)[0],
        resolvedCommand,
        targetType: targetInfo.targetType,
        result: normalizedResult,
      };
    } catch (err) {
      const errorMessage = err?.message ?? String(err);
      this._recordFailure({
        commandRecord,
        commandName: commandRecord?.name ?? resolvedCommand.split(/\s+/)[0],
        resolvedCommand,
        context,
        error: errorMessage,
      });
      return {
        ok: false,
        status: "execution_error",
        commandId: commandRecord?.id ?? null,
        resolvedCommand,
        error: errorMessage,
      };
    } finally {
      this.inFlightKeys.delete(lockKey);
    }
  }

  getPendingConfirmation(token) {
    this._purgeExpiredConfirmations();
    const pending = this.pendingConfirmations.get(token);
    if (!pending) return null;
    return {
      token: pending.token,
      commandId: pending.commandId,
      commandName: pending.commandName,
      resolvedCommand: pending.resolvedCommand,
      createdAt: pending.createdAt,
      expiresAt: pending.expiresAt,
    };
  }

  listPendingConfirmations() {
    this._purgeExpiredConfirmations();
    return Array.from(this.pendingConfirmations.values()).map((p) => ({
      token: p.token,
      commandId: p.commandId,
      commandName: p.commandName,
      resolvedCommand: p.resolvedCommand,
      playerId: p.playerId,
      createdAt: p.createdAt,
      expiresAt: p.expiresAt,
    }));
  }

  confirmExecution(token, overrideContext = {}) {
    this._purgeExpiredConfirmations();
    const pending = this.pendingConfirmations.get(token);
    if (!pending) {
      return {
        ok: false,
        status: "confirmation_invalid",
        error: "Confirmation token is invalid or expired.",
      };
    }

    if (
      pending.playerId &&
      overrideContext.player?.id &&
      pending.playerId !== overrideContext.player.id
    ) {
      return {
        ok: false,
        status: "permission_denied",
        error: "Confirmation token belongs to a different player.",
      };
    }

    this.pendingConfirmations.delete(token);
    return this.executeCommand(pending.commandIdOrRaw, {
      ...pending.contextSnapshot,
      ...overrideContext,
      confirmed: true,
    });
  }

  cancelConfirmation(token) {
    const existed = this.pendingConfirmations.delete(token);
    return { ok: existed };
  }

  clonePendingSnapshot(token) {
    const p = this.pendingConfirmations.get(token);
    return p ? cloneData({ token: p.token, resolvedCommand: p.resolvedCommand }) : null;
  }
}
