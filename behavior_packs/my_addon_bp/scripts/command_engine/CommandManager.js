import { isDangerousCommand, validateRawCommandSafety } from "./CommandPermission.js";
import {
  DEFAULT_CATEGORIES,
  DEFAULT_CATEGORY_ID,
  cloneData,
  generateId,
  isPlainObject,
  normalizeCommandName,
  stripLeadingSlash,
} from "./types.js";

const COMMANDS_SECTION = "commands";
const CATEGORIES_SECTION = "categories";

export class CommandManager {
  /**
   * @param {{
   *   storage?: import('./CommandStorage.js').CommandStorage,
   *   aliasChecker?: (name: string) => boolean
   * }} options
   */
  constructor(options = {}) {
    this.storage = options.storage ?? null;
    this.externalAliasChecker = options.aliasChecker ?? (() => false);
    this.commands = new Map();
    this.categories = new Map();
    this._seedDefaultCategories();
  }

  setExternalAliasChecker(fn) {
    this.externalAliasChecker = typeof fn === "function" ? fn : () => false;
  }

  _seedDefaultCategories() {
    for (const cat of DEFAULT_CATEGORIES) {
      if (!this.categories.has(cat.id)) {
        this.categories.set(cat.id, cloneData(cat));
      }
    }
  }

  load() {
    let ok = true;
    const errors = [];

    if (this.storage) {
      const catRes = this.storage.loadSection(CATEGORIES_SECTION, [], (data) =>
        Array.isArray(data)
      );
      this.categories.clear();
      this._seedDefaultCategories();
      if (Array.isArray(catRes.data)) {
        for (const item of catRes.data) {
          if (isPlainObject(item) && typeof item.id === "string" && item.name) {
            this.categories.set(item.id, {
              id: item.id,
              name: String(item.name).trim(),
              description: typeof item.description === "string" ? item.description : "",
              color: typeof item.color === "string" ? item.color : "gray",
              createdAt: Number(item.createdAt) || 0,
              updatedAt: Number(item.updatedAt) || 0,
            });
          }
        }
      }
      if (!catRes.ok) {
        ok = false;
        if (catRes.error) errors.push(catRes.error);
      }

      const cmdRes = this.storage.loadSection(COMMANDS_SECTION, [], (data) =>
        Array.isArray(data)
      );
      this.commands.clear();
      if (Array.isArray(cmdRes.data)) {
        for (const item of cmdRes.data) {
          if (
            isPlainObject(item) &&
            typeof item.id === "string" &&
            typeof item.name === "string" &&
            typeof item.command === "string"
          ) {
            this.commands.set(item.id, this._normalizeCommandRecord(item));
          }
        }
      }
      if (!cmdRes.ok) {
        ok = false;
        if (cmdRes.error) errors.push(cmdRes.error);
      }
    }

    return {
      ok,
      commandCount: this.commands.size,
      categoryCount: this.categories.size,
      errors,
    };
  }

  saveCommands() {
    if (!this.storage) return { ok: true };
    return this.storage.saveSection(
      COMMANDS_SECTION,
      Array.from(this.commands.values()),
      (arr) => Array.isArray(arr)
    );
  }

  saveCategories() {
    if (!this.storage) return { ok: true };
    return this.storage.saveSection(
      CATEGORIES_SECTION,
      Array.from(this.categories.values()),
      (arr) => Array.isArray(arr)
    );
  }

  _normalizeCommandRecord(item) {
    const now = Date.now();
    const cleanedCmd = stripLeadingSlash(item.command);
    const categoryId = this.categories.has(item.categoryId)
      ? item.categoryId
      : DEFAULT_CATEGORY_ID;

    const rawAliases = Array.isArray(item.aliases) ? item.aliases : [];
    const aliases = [];
    const seen = new Set();
    for (const a of rawAliases) {
      const normalized = normalizeCommandName(a);
      if (normalized && !seen.has(normalized)) {
        seen.add(normalized);
        aliases.push(normalized);
      }
    }

    return {
      id: String(item.id),
      name: String(item.name).trim(),
      description: typeof item.description === "string" ? item.description.trim() : "",
      command: cleanedCmd,
      categoryId,
      favorite: Boolean(item.favorite),
      aliases,
      enabled: item.enabled !== false,
      requiresConfirmation:
        typeof item.requiresConfirmation === "boolean"
          ? item.requiresConfirmation
          : isDangerousCommand(cleanedCmd),
      permissionLevel: ["member", "moderator", "admin"].includes(item.permissionLevel)
        ? item.permissionLevel
        : "admin",
      executionTarget: item.executionTarget === "player" ? "player" : "dimension",
      variables: Array.isArray(item.variables) ? cloneData(item.variables) : [],
      lastUsedAt: typeof item.lastUsedAt === "number" ? item.lastUsedAt : null,
      useCount: typeof item.useCount === "number" ? item.useCount : 0,
      createdAt: typeof item.createdAt === "number" ? item.createdAt : now,
      updatedAt: typeof item.updatedAt === "number" ? item.updatedAt : now,
    };
  }

  isNameOrAliasTaken(token, excludeCommandId = null) {
    const normalized = normalizeCommandName(token);
    if (!normalized) return false;

    for (const cmd of this.commands.values()) {
      if (excludeCommandId && cmd.id === excludeCommandId) continue;
      if (normalizeCommandName(cmd.name) === normalized) return true;
      if (cmd.aliases.some((a) => normalizeCommandName(a) === normalized)) return true;
    }

    return false;
  }

  _validateCommandTokens(name, aliases, excludeCommandId = null) {
    const normName = normalizeCommandName(name);
    if (!normName) {
      return { ok: false, error: "Command name cannot be empty." };
    }

    if (this.isNameOrAliasTaken(normName, excludeCommandId)) {
      return {
        ok: false,
        error: `Command name "${name}" conflicts with an existing command or alias.`,
      };
    }

    if (this.externalAliasChecker(normName)) {
      return {
        ok: false,
        error: `Command name "${name}" conflicts with an existing global alias.`,
      };
    }

    const cleanAliases = [];
    const seen = new Set([normName]);
    for (const rawAlias of aliases ?? []) {
      const normAlias = normalizeCommandName(rawAlias);
      if (!normAlias) continue;
      if (/\s/.test(normAlias)) {
        return {
          ok: false,
          error: `Command alias "${rawAlias}" cannot contain whitespace.`,
        };
      }
      if (seen.has(normAlias)) {
        return {
          ok: false,
          error: `Duplicate alias "${rawAlias}" within command definition.`,
        };
      }
      if (this.isNameOrAliasTaken(normAlias, excludeCommandId)) {
        return {
          ok: false,
          error: `Alias "${rawAlias}" is already used by another command.`,
        };
      }
      if (this.externalAliasChecker(normAlias)) {
        return {
          ok: false,
          error: `Alias "${rawAlias}" conflicts with an existing global alias.`,
        };
      }
      seen.add(normAlias);
      cleanAliases.push(normAlias);
    }

    return { ok: true, cleanAliases };
  }

  registerCommand(input = {}) {
    if (!isPlainObject(input)) {
      return { ok: false, error: "Command input must be an object." };
    }

    const safety = validateRawCommandSafety(input.command);
    if (!safety.ok) {
      return safety;
    }

    const tokenCheck = this._validateCommandTokens(
      input.name,
      input.aliases ?? [],
      null
    );
    if (!tokenCheck.ok) {
      return tokenCheck;
    }

    const id = input.id ? String(input.id).trim() : generateId("cmd");
    if (this.commands.has(id)) {
      return { ok: false, error: `Command ID "${id}" already exists.` };
    }

    const categoryId = input.categoryId ?? DEFAULT_CATEGORY_ID;
    if (!this.categories.has(categoryId)) {
      return { ok: false, error: `Category "${categoryId}" does not exist.` };
    }

    const now = Date.now();
    const record = this._normalizeCommandRecord({
      ...input,
      id,
      command: safety.command,
      aliases: tokenCheck.cleanAliases,
      categoryId,
      createdAt: now,
      updatedAt: now,
    });

    this.commands.set(id, record);
    this.saveCommands();
    return { ok: true, command: cloneData(record) };
  }

  updateCommand(id, patch = {}) {
    const existing = this.commands.get(id);
    if (!existing) {
      return { ok: false, error: `Command "${id}" not found.` };
    }
    if (!isPlainObject(patch)) {
      return { ok: false, error: "Patch must be an object." };
    }

    const nextName = patch.name !== undefined ? patch.name : existing.name;
    const nextAliases = patch.aliases !== undefined ? patch.aliases : existing.aliases;
    const tokenCheck = this._validateCommandTokens(nextName, nextAliases, id);
    if (!tokenCheck.ok) {
      return tokenCheck;
    }

    let nextCommand = existing.command;
    if (patch.command !== undefined) {
      const safety = validateRawCommandSafety(patch.command);
      if (!safety.ok) return safety;
      nextCommand = safety.command;
    }

    const nextCategoryId =
      patch.categoryId !== undefined ? patch.categoryId : existing.categoryId;
    if (!this.categories.has(nextCategoryId)) {
      return { ok: false, error: `Category "${nextCategoryId}" does not exist.` };
    }

    const updated = this._normalizeCommandRecord({
      ...existing,
      ...patch,
      id: existing.id,
      name: String(nextName).trim(),
      command: nextCommand,
      aliases: tokenCheck.cleanAliases,
      categoryId: nextCategoryId,
      createdAt: existing.createdAt,
      updatedAt: Date.now(),
    });

    this.commands.set(id, updated);
    this.saveCommands();
    return { ok: true, command: cloneData(updated) };
  }

  deleteCommand(id) {
    if (!this.commands.has(id)) {
      return { ok: false, error: `Command "${id}" not found.` };
    }
    this.commands.delete(id);
    this.saveCommands();
    return { ok: true };
  }

  setFavorite(id, favorite) {
    return this.updateCommand(id, { favorite: Boolean(favorite) });
  }

  toggleFavorite(id) {
    const cmd = this.commands.get(id);
    if (!cmd) return { ok: false, error: `Command "${id}" not found.` };
    return this.setFavorite(id, !cmd.favorite);
  }

  setEnabled(id, enabled) {
    return this.updateCommand(id, { enabled: Boolean(enabled) });
  }

  toggleEnabled(id) {
    const cmd = this.commands.get(id);
    if (!cmd) return { ok: false, error: `Command "${id}" not found.` };
    return this.setEnabled(id, !cmd.enabled);
  }

  markCommandUsed(id, timestamp = Date.now()) {
    const cmd = this.commands.get(id);
    if (!cmd) return { ok: false, error: `Command "${id}" not found.` };
    cmd.lastUsedAt = timestamp;
    cmd.useCount = (cmd.useCount || 0) + 1;
    this.saveCommands();
    return { ok: true, command: cloneData(cmd) };
  }

  getCommand(idOrName) {
    if (!idOrName) return null;
    const direct = this.commands.get(idOrName);
    if (direct) return cloneData(direct);

    const normalized = normalizeCommandName(idOrName);
    for (const cmd of this.commands.values()) {
      if (
        normalizeCommandName(cmd.name) === normalized ||
        cmd.aliases.some((a) => normalizeCommandName(a) === normalized)
      ) {
        return cloneData(cmd);
      }
    }
    return null;
  }

  listCommands(filters = {}) {
    let list = Array.from(this.commands.values());
    if (filters.categoryId) {
      list = list.filter((c) => c.categoryId === filters.categoryId);
    }
    if (filters.favoriteOnly) {
      list = list.filter((c) => c.favorite);
    }
    if (filters.enabledOnly) {
      list = list.filter((c) => c.enabled);
    }
    return list.map(cloneData);
  }

  getFavorites() {
    return this.listCommands({ favoriteOnly: true });
  }

  getRecentlyUsedCommands(limit = 10) {
    return Array.from(this.commands.values())
      .filter((c) => typeof c.lastUsedAt === "number")
      .sort((a, b) => (b.lastUsedAt ?? 0) - (a.lastUsedAt ?? 0))
      .slice(0, Math.max(1, limit))
      .map(cloneData);
  }

  searchCommands(query = "", filters = {}) {
    const q = String(query ?? "").trim().toLowerCase();
    const list = this.listCommands(filters);
    if (!q) return list;

    return list.filter(
      (cmd) =>
        cmd.name.toLowerCase().includes(q) ||
        cmd.description.toLowerCase().includes(q) ||
        cmd.command.toLowerCase().includes(q) ||
        cmd.aliases.some((a) => a.toLowerCase().includes(q))
    );
  }

  // --- Category Management ---

  createCategory({ id, name, description = "", color = "gray" } = {}) {
    const trimmedName = String(name ?? "").trim();
    if (!trimmedName) {
      return { ok: false, error: "Category name cannot be empty." };
    }

    const catId = id ? String(id).trim() : generateId("cat");
    if (this.categories.has(catId)) {
      return { ok: false, error: `Category ID "${catId}" already exists.` };
    }

    for (const cat of this.categories.values()) {
      if (cat.name.toLowerCase() === trimmedName.toLowerCase()) {
        return {
          ok: false,
          error: `Category name "${trimmedName}" already exists.`,
        };
      }
    }

    const now = Date.now();
    const record = {
      id: catId,
      name: trimmedName,
      description: String(description ?? "").trim(),
      color: String(color ?? "gray").trim() || "gray",
      createdAt: now,
      updatedAt: now,
    };

    this.categories.set(catId, record);
    this.saveCategories();
    return { ok: true, category: cloneData(record) };
  }

  updateCategory(id, patch = {}) {
    const existing = this.categories.get(id);
    if (!existing) {
      return { ok: false, error: `Category "${id}" not found.` };
    }

    const nextName =
      patch.name !== undefined ? String(patch.name).trim() : existing.name;
    if (!nextName) {
      return { ok: false, error: "Category name cannot be empty." };
    }

    for (const cat of this.categories.values()) {
      if (cat.id !== id && cat.name.toLowerCase() === nextName.toLowerCase()) {
        return {
          ok: false,
          error: `Category name "${nextName}" already exists.`,
        };
      }
    }

    const updated = {
      ...existing,
      name: nextName,
      description:
        patch.description !== undefined
          ? String(patch.description).trim()
          : existing.description,
      color:
        patch.color !== undefined
          ? String(patch.color).trim() || "gray"
          : existing.color,
      updatedAt: Date.now(),
    };

    this.categories.set(id, updated);
    this.saveCategories();
    return { ok: true, category: cloneData(updated) };
  }

  deleteCategory(id, { reassignToCategoryId = DEFAULT_CATEGORY_ID } = {}) {
    if (id === DEFAULT_CATEGORY_ID) {
      return { ok: false, error: "Cannot delete the default 'general' category." };
    }
    if (!this.categories.has(id)) {
      return { ok: false, error: `Category "${id}" not found.` };
    }
    if (!this.categories.has(reassignToCategoryId) || reassignToCategoryId === id) {
      return {
        ok: false,
        error: `Valid reassignment category "${reassignToCategoryId}" is required.`,
      };
    }

    for (const cmd of this.commands.values()) {
      if (cmd.categoryId === id) {
        cmd.categoryId = reassignToCategoryId;
        cmd.updatedAt = Date.now();
      }
    }

    this.categories.delete(id);
    this.saveCategories();
    this.saveCommands();
    return { ok: true };
  }

  getCategory(id) {
    const cat = this.categories.get(id);
    return cat ? cloneData(cat) : null;
  }

  listCategories() {
    return Array.from(this.categories.values()).map(cloneData);
  }

  replaceAll({ commands = [], categories = [] } = {}) {
    this.categories.clear();
    this._seedDefaultCategories();
    for (const cat of categories) {
      if (isPlainObject(cat) && cat.id && cat.name) {
        this.categories.set(String(cat.id), {
          id: String(cat.id),
          name: String(cat.name).trim(),
          description: typeof cat.description === "string" ? cat.description : "",
          color: typeof cat.color === "string" ? cat.color : "gray",
          createdAt: Number(cat.createdAt) || Date.now(),
          updatedAt: Number(cat.updatedAt) || Date.now(),
        });
      }
    }

    this.commands.clear();
    for (const cmd of commands) {
      if (isPlainObject(cmd) && cmd.name && cmd.command) {
        const normalized = this._normalizeCommandRecord({
          ...cmd,
          id: cmd.id ? String(cmd.id) : generateId("cmd"),
        });
        this.commands.set(normalized.id, normalized);
      }
    }

    this.saveCategories();
    this.saveCommands();
    return {
      ok: true,
      commandCount: this.commands.size,
      categoryCount: this.categories.size,
    };
  }
}
