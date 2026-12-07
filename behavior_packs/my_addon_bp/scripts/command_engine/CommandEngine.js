import { AliasManager } from "./AliasManager.js";
import { CommandExecutor } from "./CommandExecutor.js";
import { CommandHistory } from "./CommandHistory.js";
import { CommandImportExport } from "./CommandImportExport.js";
import { CommandManager } from "./CommandManager.js";
import { CommandPermission } from "./CommandPermission.js";
import { CommandQueue } from "./CommandQueue.js";
import { CommandScheduler } from "./CommandScheduler.js";
import { CommandStorage } from "./CommandStorage.js";
import { CommandTemplate } from "./CommandTemplate.js";
import { MacroManager } from "./MacroManager.js";
import { ENGINE_VERSION } from "./types.js";

/**
 * Unified Command Engine facade.
 * Designed as an independent foundation engine for UI, Data, and World-Edit engines.
 */
export class CommandEngine {
  /**
   * @param {{
   *   world?: any,
   *   system?: any,
   *   CommandPermissionLevel?: Record<string, number>,
   *   storagePrefix?: string,
   *   maxHistoryEntries?: number,
   *   maxActiveSchedules?: number,
   *   logger?: { warn?: (msg: string) => void, error?: (msg: string) => void }
   * }} options
   */
  constructor(options = {}) {
    this.world = options.world ?? null;
    this.system = options.system ?? null;
    this.logger = options.logger ?? console;
    this.initialized = false;

    this.storage = new CommandStorage({
      world: this.world,
      namespacePrefix: options.storagePrefix,
      logger: this.logger,
    });

    this.permission = new CommandPermission({
      CommandPermissionLevel: options.CommandPermissionLevel,
    });

    this.template = new CommandTemplate();

    this.aliases = new AliasManager({
      storage: this.storage,
    });

    this.commands = new CommandManager({
      storage: this.storage,
    });

    // Cross-wire duplicate name checks between commands and standalone aliases
    this.aliases.setCommandNameChecker((name) =>
      this.commands.isNameOrAliasTaken(name)
    );
    this.commands.setExternalAliasChecker((name) =>
      Boolean(this.aliases.getAlias(name))
    );

    this.history = new CommandHistory({
      storage: this.storage,
      maxEntries: options.maxHistoryEntries,
    });

    this.executor = new CommandExecutor({
      world: this.world,
      commandManager: this.commands,
      aliasManager: this.aliases,
      templateEngine: this.template,
      permissionManager: this.permission,
      historyManager: this.history,
    });

    this.queue = new CommandQueue({
      system: this.system,
      executor: this.executor,
    });

    this.scheduler = new CommandScheduler({
      system: this.system,
      executor: this.executor,
      maxActiveTasks: options.maxActiveSchedules,
    });

    this.macros = new MacroManager({
      storage: this.storage,
      commandManager: this.commands,
      queue: this.queue,
    });

    this.importExport = new CommandImportExport({
      commandManager: this.commands,
      aliasManager: this.aliases,
      macroManager: this.macros,
    });
  }

  attachMinecraftRuntime({ world, system, CommandPermissionLevel } = {}) {
    if (world) {
      this.world = world;
      this.storage.setWorld(world);
      this.executor.setWorld(world);
    }
    if (system) {
      this.system = system;
      this.queue.setSystem(system);
      this.scheduler.setSystem(system);
    }
    if (CommandPermissionLevel) {
      this.permission.CommandPermissionLevel = CommandPermissionLevel;
    }
  }

  initialize() {
    const cmdLoad = this.commands.load();
    const aliasLoad = this.aliases.load();
    const macroLoad = this.macros.load();
    const histLoad = this.history.load();

    this.initialized = true;
    return {
      ok: cmdLoad.ok && aliasLoad.ok && macroLoad.ok && histLoad.ok,
      version: ENGINE_VERSION,
      loaded: {
        commands: cmdLoad.commandCount,
        categories: cmdLoad.categoryCount,
        aliases: aliasLoad.count,
        macros: macroLoad.count,
        history: histLoad.count,
      },
      errors: [
        ...(cmdLoad.errors ?? []),
        ...(aliasLoad.error ? [aliasLoad.error] : []),
        ...(macroLoad.error ? [macroLoad.error] : []),
        ...(histLoad.error ? [histLoad.error] : []),
      ],
    };
  }

  dispose() {
    this.queue.cancelAll();
    this.scheduler.stopAll();
    this.initialized = false;
    return { ok: true };
  }

  // --- Clean Public API for Future UI / External Engines ---

  getCommands(filters) {
    return this.commands.listCommands(filters);
  }

  searchCommands(query, filters) {
    return this.commands.searchCommands(query, filters);
  }

  getCommand(idOrName) {
    return this.commands.getCommand(idOrName);
  }

  registerCommand(input) {
    return this.commands.registerCommand(input);
  }

  updateCommand(id, patch) {
    return this.commands.updateCommand(id, patch);
  }

  deleteCommand(id) {
    return this.commands.deleteCommand(id);
  }

  getFavorites() {
    return this.commands.getFavorites();
  }

  toggleFavorite(id) {
    return this.commands.toggleFavorite(id);
  }

  getRecentlyUsedCommands(limit) {
    return this.commands.getRecentlyUsedCommands(limit);
  }

  setCommandEnabled(id, enabled) {
    return this.commands.setEnabled(id, enabled);
  }

  getCategories() {
    return this.commands.listCategories();
  }

  createCategory(input) {
    return this.commands.createCategory(input);
  }

  updateCategory(id, patch) {
    return this.commands.updateCategory(id, patch);
  }

  deleteCategory(id, options) {
    return this.commands.deleteCategory(id, options);
  }

  executeCommand(commandIdOrRaw, context) {
    return this.executor.executeCommand(commandIdOrRaw, context);
  }

  confirmExecution(token, context) {
    return this.executor.confirmExecution(token, context);
  }

  cancelConfirmation(token) {
    return this.executor.cancelConfirmation(token);
  }

  getPendingConfirmations() {
    return this.executor.listPendingConfirmations();
  }

  executeSequence(steps, options) {
    return this.queue.enqueueBatch(steps, options);
  }

  pauseExecution(jobId) {
    return this.queue.pauseJob(jobId);
  }

  resumeExecution(jobId) {
    return this.queue.resumeJob(jobId);
  }

  stopExecution(jobId) {
    return this.queue.cancelJob(jobId);
  }

  getExecutionJob(jobId) {
    return this.queue.getJob(jobId);
  }

  getExecutionJobs() {
    return this.queue.listJobs();
  }

  scheduleDelay(options) {
    return this.scheduler.scheduleDelay(options);
  }

  scheduleInterval(options) {
    return this.scheduler.scheduleInterval(options);
  }

  pauseSchedule(scheduleId) {
    return this.scheduler.pauseSchedule(scheduleId);
  }

  resumeSchedule(scheduleId) {
    return this.scheduler.resumeSchedule(scheduleId);
  }

  stopSchedule(scheduleId) {
    return this.scheduler.stopSchedule(scheduleId);
  }

  getSchedules(filters) {
    return this.scheduler.listSchedules(filters);
  }

  previewGroup(options) {
    return this.macros.previewGroupExecution(options);
  }

  executeGroup(options, context) {
    return this.macros.executeGroup(options, context);
  }

  getMacros() {
    return this.macros.listMacros();
  }

  createMacro(input) {
    return this.macros.createMacro(input);
  }

  updateMacro(id, patch) {
    return this.macros.updateMacro(id, patch);
  }

  deleteMacro(id) {
    return this.macros.deleteMacro(id);
  }

  executeMacro(macroId, context) {
    return this.macros.playMacro(macroId, context);
  }

  getAliases() {
    return this.aliases.listAliases();
  }

  registerAlias(input) {
    return this.aliases.registerAlias(input);
  }

  updateAlias(alias, patch) {
    return this.aliases.updateAlias(alias, patch);
  }

  deleteAlias(alias) {
    return this.aliases.deleteAlias(alias);
  }

  searchAliases(query) {
    return this.aliases.searchAliases(query);
  }

  resolveAlias(input) {
    return this.aliases.resolve(input);
  }

  getHistory(options) {
    return this.history.listHistory(options);
  }

  getRecentHistory(limit) {
    return this.history.getRecentHistory(limit);
  }

  searchHistory(query, filters) {
    return this.history.searchHistory(query, filters);
  }

  deleteHistoryEntry(id) {
    return this.history.deleteHistoryEntry(id);
  }

  clearHistory() {
    return this.history.clearHistory();
  }

  setHistoryMaxEntries(limit) {
    return this.history.setMaxEntries(limit);
  }

  setPermissionProvider(provider) {
    this.permission.setProvider(provider);
  }

  exportCommands(options) {
    return this.importExport.exportJson(options);
  }

  previewImport(jsonString) {
    return this.importExport.previewImport(jsonString);
  }

  importCommands(jsonString, options) {
    return this.importExport.importJson(jsonString, options);
  }
}
