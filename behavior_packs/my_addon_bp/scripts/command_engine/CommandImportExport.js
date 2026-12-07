import { ENGINE_VERSION, STORAGE_SCHEMA_VERSION, generateId, isPlainObject } from "./types.js";

export class CommandImportExport {
  /**
   * @param {{
   *   commandManager: import('./CommandManager.js').CommandManager,
   *   aliasManager: import('./AliasManager.js').AliasManager,
   *   macroManager: import('./MacroManager.js').MacroManager
   * }} deps
   */
  constructor(deps) {
    this.commandManager = deps.commandManager;
    this.aliasManager = deps.aliasManager;
    this.macroManager = deps.macroManager;
  }

  /**
   * Export commands and optional configuration as a JSON string.
   * Note: Bedrock Script API does not provide local filesystem access;
   * outputs are returned as validated JSON strings.
   */
  exportJson({
    scope = "all", // 'all' | 'category' | 'favorites' | 'full'
    categoryId = null,
    includeCategories = true,
    includeAliases = false,
    includeMacros = false,
    pretty = true,
  } = {}) {
    let commands = [];
    if (scope === "favorites") {
      commands = this.commandManager.getFavorites();
    } else if (scope === "category") {
      if (!categoryId) {
        return { ok: false, error: "categoryId is required when scope is 'category'." };
      }
      commands = this.commandManager.listCommands({ categoryId });
    } else {
      commands = this.commandManager.listCommands();
    }

    const shouldIncludeCategories = includeCategories || scope === "full";
    const shouldIncludeAliases = includeAliases || scope === "full";
    const shouldIncludeMacros = includeMacros || scope === "full";

    const usedCategoryIds = new Set(commands.map((c) => c.categoryId));
    const categories = shouldIncludeCategories
      ? this.commandManager
          .listCategories()
          .filter((cat) => scope === "all" || scope === "full" || usedCategoryIds.has(cat.id))
      : [];

    const aliases = shouldIncludeAliases ? this.aliasManager.listAliases() : [];
    const macros = shouldIncludeMacros ? this.macroManager.listMacros() : [];

    const payload = {
      format: "qol_plus_command_pack",
      schemaVersion: STORAGE_SCHEMA_VERSION,
      engineVersion: ENGINE_VERSION,
      exportedAt: Date.now(),
      scope,
      categories,
      commands,
      aliases,
      macros,
    };

    const json = pretty ? JSON.stringify(payload, null, 2) : JSON.stringify(payload);
    return {
      ok: true,
      json,
      stats: {
        commands: commands.length,
        categories: categories.length,
        aliases: aliases.length,
        macros: macros.length,
      },
    };
  }

  _parseAndValidate(jsonString) {
    if (typeof jsonString !== "string" || !jsonString.trim()) {
      return { ok: false, error: "Import payload must be a non-empty JSON string." };
    }

    let parsed;
    try {
      parsed = JSON.parse(jsonString);
    } catch (err) {
      return { ok: false, error: `Invalid JSON syntax: ${err?.message ?? String(err)}` };
    }

    if (!isPlainObject(parsed) || parsed.format !== "qol_plus_command_pack") {
      return {
        ok: false,
        error: 'Unsupported import structure: missing format "qol_plus_command_pack".',
      };
    }

    if (
      typeof parsed.schemaVersion !== "number" ||
      parsed.schemaVersion > STORAGE_SCHEMA_VERSION
    ) {
      return {
        ok: false,
        error: `Incompatible schemaVersion (${parsed.schemaVersion}).`,
      };
    }

    if (!Array.isArray(parsed.commands)) {
      return { ok: false, error: 'Import payload "commands" must be an array.' };
    }

    const validationErrors = [];
    for (let i = 0; i < parsed.commands.length; i++) {
      const cmd = parsed.commands[i];
      if (
        !isPlainObject(cmd) ||
        typeof cmd.name !== "string" ||
        !cmd.name.trim() ||
        typeof cmd.command !== "string" ||
        !cmd.command.trim()
      ) {
        validationErrors.push(`commands[${i}] is missing required "name" or "command".`);
      }
    }

    if (parsed.categories !== undefined && !Array.isArray(parsed.categories)) {
      validationErrors.push('"categories" must be an array when provided.');
    }
    if (parsed.aliases !== undefined && !Array.isArray(parsed.aliases)) {
      validationErrors.push('"aliases" must be an array when provided.');
    }
    if (parsed.macros !== undefined && !Array.isArray(parsed.macros)) {
      validationErrors.push('"macros" must be an array when provided.');
    }

    if (validationErrors.length > 0) {
      return { ok: false, error: validationErrors.join("; "), validationErrors };
    }

    return { ok: true, payload: parsed };
  }

  previewImport(jsonString) {
    const validated = this._parseAndValidate(jsonString);
    if (!validated.ok) return validated;

    const { payload } = validated;
    const duplicateIds = [];
    const nameCollisions = [];

    for (const cmd of payload.commands) {
      if (cmd.id && this.commandManager.commands.has(cmd.id)) {
        duplicateIds.push(cmd.id);
      }
      if (this.commandManager.isNameOrAliasTaken(cmd.name)) {
        nameCollisions.push(cmd.name);
      }
    }

    return {
      ok: true,
      summary: {
        schemaVersion: payload.schemaVersion,
        commands: payload.commands.length,
        categories: Array.isArray(payload.categories) ? payload.categories.length : 0,
        aliases: Array.isArray(payload.aliases) ? payload.aliases.length : 0,
        macros: Array.isArray(payload.macros) ? payload.macros.length : 0,
        duplicateIds,
        nameCollisions,
      },
      preview: {
        commands: payload.commands.map((c) => ({
          id: c.id ?? null,
          name: c.name,
          command: c.command,
          categoryId: c.categoryId ?? "general",
        })),
      },
    };
  }

  /**
   * Import JSON string using either 'merge' (keep existing) or 'overwrite' (replace).
   */
  importJson(
    jsonString,
    { mode = "merge", regenerateDuplicateIds = true } = {}
  ) {
    if (mode !== "merge" && mode !== "overwrite") {
      return { ok: false, error: 'Import mode must be "merge" or "overwrite".' };
    }

    const validated = this._parseAndValidate(jsonString);
    if (!validated.ok) return validated;

    const { payload } = validated;
    const report = {
      mode,
      addedCommands: 0,
      skippedCommands: 0,
      addedCategories: 0,
      addedAliases: 0,
      addedMacros: 0,
      warnings: [],
    };

    if (mode === "overwrite") {
      const replaceRes = this.commandManager.replaceAll({
        categories: payload.categories ?? [],
        commands: payload.commands ?? [],
      });
      report.addedCommands = replaceRes.commandCount;
      report.addedCategories = replaceRes.categoryCount;

      const aliasRes = this.aliasManager.replaceAll(payload.aliases ?? []);
      if (!aliasRes.ok) {
        report.warnings.push(aliasRes.error);
      } else {
        report.addedAliases = aliasRes.count;
      }

      this.macroManager.macros.clear();
      for (const macro of payload.macros ?? []) {
        const res = this.macroManager.createMacro(macro);
        if (res.ok) report.addedMacros++;
        else report.warnings.push(res.error);
      }
      this.macroManager.save();

      return { ok: true, report };
    }

    // Merge mode: preserve existing data and resolve duplicate IDs safely
    for (const cat of payload.categories ?? []) {
      if (isPlainObject(cat) && cat.id && cat.name) {
        if (!this.commandManager.getCategory(cat.id)) {
          const res = this.commandManager.createCategory(cat);
          if (res.ok) report.addedCategories++;
        }
      }
    }

    for (const cmd of payload.commands) {
      const nextCmd = { ...cmd };
      if (!nextCmd.id || this.commandManager.commands.has(nextCmd.id)) {
        if (regenerateDuplicateIds) {
          nextCmd.id = generateId("cmd");
        } else {
          report.skippedCommands++;
          report.warnings.push(`Skipped duplicate command ID "${nextCmd.id}".`);
          continue;
        }
      }

      // Ensure category exists before registering
      if (nextCmd.categoryId && !this.commandManager.getCategory(nextCmd.categoryId)) {
        nextCmd.categoryId = "general";
      }

      const res = this.commandManager.registerCommand(nextCmd);
      if (res.ok) {
        report.addedCommands++;
      } else {
        report.skippedCommands++;
        report.warnings.push(res.error);
      }
    }

    for (const alias of payload.aliases ?? []) {
      const res = this.aliasManager.registerAlias(alias);
      if (res.ok) report.addedAliases++;
      else report.warnings.push(res.error);
    }

    for (const macro of payload.macros ?? []) {
      const nextMacro = { ...macro };
      if (!nextMacro.id || this.macroManager.getMacro(nextMacro.id)) {
        if (regenerateDuplicateIds) {
          nextMacro.id = generateId("macro");
        }
      }
      const res = this.macroManager.createMacro(nextMacro);
      if (res.ok) report.addedMacros++;
      else report.warnings.push(res.error);
    }

    return { ok: true, report };
  }
}
