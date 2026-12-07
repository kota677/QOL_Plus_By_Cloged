import {
  cloneData,
  isPlainObject,
  normalizeCommandName,
  stripLeadingSlash,
} from "./types.js";

const STORAGE_SECTION = "aliases";
const MAX_ALIAS_CHAIN_DEPTH = 16;

export class AliasManager {
  /**
   * @param {{
   *   storage?: import('./CommandStorage.js').CommandStorage,
   *   isCommandNameTaken?: (name: string) => boolean
   * }} options
   */
  constructor(options = {}) {
    this.storage = options.storage ?? null;
    this.isCommandNameTaken = options.isCommandNameTaken ?? (() => false);
    this.aliases = new Map();
  }

  setCommandNameChecker(fn) {
    this.isCommandNameTaken = typeof fn === "function" ? fn : () => false;
  }

  load() {
    if (!this.storage) return { ok: true, count: this.aliases.size };
    const loaded = this.storage.loadSection(STORAGE_SECTION, [], (data) =>
      Array.isArray(data)
    );
    this.aliases.clear();

    if (Array.isArray(loaded.data)) {
      for (const item of loaded.data) {
        if (
          isPlainObject(item) &&
          typeof item.alias === "string" &&
          typeof item.target === "string"
        ) {
          const key = normalizeCommandName(item.alias);
          if (key) {
            this.aliases.set(key, {
              alias: key,
              target: stripLeadingSlash(item.target),
              description: typeof item.description === "string" ? item.description : "",
              createdAt: Number(item.createdAt) || Date.now(),
              updatedAt: Number(item.updatedAt) || Date.now(),
            });
          }
        }
      }
    }

    return { ok: loaded.ok, count: this.aliases.size, error: loaded.error };
  }

  save() {
    if (!this.storage) return { ok: true };
    return this.storage.saveSection(
      STORAGE_SECTION,
      Array.from(this.aliases.values()),
      (arr) => Array.isArray(arr)
    );
  }

  _extractLeadingToken(commandStr) {
    const stripped = stripLeadingSlash(commandStr);
    const parts = stripped.split(/\s+/);
    return {
      token: normalizeCommandName(parts[0] ?? ""),
      rest: parts.slice(1).join(" "),
    };
  }

  /**
   * Detects whether mapping `aliasKey -> target` creates a cycle (e.g. a -> b -> a).
   */
  _wouldCreateCycle(aliasKey, targetCommand) {
    const visited = new Set([aliasKey]);
    let currentTarget = stripLeadingSlash(targetCommand);

    for (let depth = 0; depth < MAX_ALIAS_CHAIN_DEPTH; depth++) {
      const { token } = this._extractLeadingToken(currentTarget);
      if (!token) return false;
      if (visited.has(token)) {
        return true;
      }
      visited.add(token);

      const nextAlias = this.aliases.get(token);
      if (!nextAlias) {
        return false;
      }
      currentTarget = nextAlias.target;
    }

    // Exceeding chain depth is treated as unsafe/cyclic
    return true;
  }

  registerAlias({ alias, target, description = "" }) {
    const key = normalizeCommandName(alias);
    const cleanTarget = stripLeadingSlash(target);

    if (!key || /\s/.test(key)) {
      return {
        ok: false,
        error: "Alias must be a non-empty single word without spaces.",
      };
    }

    if (!cleanTarget) {
      return { ok: false, error: "Alias target command cannot be empty." };
    }

    if (this.aliases.has(key)) {
      return { ok: false, error: `Alias "${key}" already exists.` };
    }

    if (this.isCommandNameTaken(key)) {
      return {
        ok: false,
        error: `Alias "${key}" conflicts with an existing registered command or alias.`,
      };
    }

    if (this._wouldCreateCycle(key, cleanTarget)) {
      return {
        ok: false,
        error: `Circular alias reference detected for "${key}" -> "${cleanTarget}".`,
      };
    }

    const now = Date.now();
    const record = {
      alias: key,
      target: cleanTarget,
      description: String(description ?? "").trim(),
      createdAt: now,
      updatedAt: now,
    };

    this.aliases.set(key, record);
    this.save();
    return { ok: true, alias: cloneData(record) };
  }

  updateAlias(alias, patch = {}) {
    const key = normalizeCommandName(alias);
    const existing = this.aliases.get(key);
    if (!existing) {
      return { ok: false, error: `Alias "${key}" not found.` };
    }

    const nextKey =
      patch.alias !== undefined ? normalizeCommandName(patch.alias) : key;
    const nextTarget =
      patch.target !== undefined
        ? stripLeadingSlash(patch.target)
        : existing.target;
    const nextDescription =
      patch.description !== undefined
        ? String(patch.description).trim()
        : existing.description;

    if (!nextKey || /\s/.test(nextKey)) {
      return {
        ok: false,
        error: "Alias must be a non-empty single word without spaces.",
      };
    }

    if (!nextTarget) {
      return { ok: false, error: "Alias target command cannot be empty." };
    }

    if (nextKey !== key) {
      if (this.aliases.has(nextKey)) {
        return { ok: false, error: `Alias "${nextKey}" already exists.` };
      }
      if (this.isCommandNameTaken(nextKey)) {
        return {
          ok: false,
          error: `Alias "${nextKey}" conflicts with an existing command.`,
        };
      }
    }

    // Temporarily evaluate cycle check without old key shadowing
    const snapshot = this.aliases.get(key);
    this.aliases.delete(key);
    const hasCycle = this._wouldCreateCycle(nextKey, nextTarget);
    if (hasCycle) {
      this.aliases.set(key, snapshot);
      return {
        ok: false,
        error: `Circular alias reference detected for "${nextKey}" -> "${nextTarget}".`,
      };
    }

    const updated = {
      alias: nextKey,
      target: nextTarget,
      description: nextDescription,
      createdAt: existing.createdAt,
      updatedAt: Date.now(),
    };

    this.aliases.set(nextKey, updated);
    this.save();
    return { ok: true, alias: cloneData(updated) };
  }

  deleteAlias(alias) {
    const key = normalizeCommandName(alias);
    if (!this.aliases.has(key)) {
      return { ok: false, error: `Alias "${key}" not found.` };
    }
    this.aliases.delete(key);
    this.save();
    return { ok: true };
  }

  getAlias(alias) {
    const key = normalizeCommandName(alias);
    const entry = this.aliases.get(key);
    return entry ? cloneData(entry) : null;
  }

  listAliases() {
    return Array.from(this.aliases.values()).map(cloneData);
  }

  searchAliases(query = "") {
    const q = String(query ?? "").trim().toLowerCase();
    if (!q) return this.listAliases();
    return this.listAliases().filter(
      (item) =>
        item.alias.includes(q) ||
        item.target.toLowerCase().includes(q) ||
        item.description.toLowerCase().includes(q)
    );
  }

  /**
   * Resolves a command or alias string to its base command, preserving trailing args.
   * Guards against circular references at runtime as well.
   */
  resolve(input) {
    const stripped = stripLeadingSlash(input);
    if (!stripped) {
      return { ok: false, error: "Empty command input." };
    }

    const visited = new Set();
    let current = stripped;
    const chain = [];

    for (let depth = 0; depth < MAX_ALIAS_CHAIN_DEPTH; depth++) {
      const { token, rest } = this._extractLeadingToken(current);
      const entry = this.aliases.get(token);
      if (!entry) {
        return {
          ok: true,
          resolved: current,
          wasAliased: chain.length > 0,
          chain,
        };
      }

      if (visited.has(token)) {
        return {
          ok: false,
          error: `Circular alias reference detected while resolving "${token}".`,
        };
      }

      visited.add(token);
      chain.push(token);
      current = rest ? `${entry.target} ${rest}` : entry.target;
    }

    return {
      ok: false,
      error: `Alias resolution exceeded max depth (${MAX_ALIAS_CHAIN_DEPTH}).`,
    };
  }

  replaceAll(items = []) {
    this.aliases.clear();
    for (const item of items) {
      if (isPlainObject(item) && item.alias && item.target) {
        const res = this.registerAlias(item);
        if (!res.ok) {
          return res;
        }
      }
    }
    this.save();
    return { ok: true, count: this.aliases.size };
  }
}
