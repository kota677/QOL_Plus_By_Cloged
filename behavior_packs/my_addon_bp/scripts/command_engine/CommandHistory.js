import { cloneData, generateId, isPlainObject } from "./types.js";

const HISTORY_SECTION = "history";
const DEFAULT_MAX_ENTRIES = 100;
const MAX_STRING_FIELD_LEN = 512;

function truncate(str, maxLen = MAX_STRING_FIELD_LEN) {
  if (typeof str !== "string") return "";
  return str.length > maxLen ? `${str.slice(0, maxLen - 3)}...` : str;
}

export class CommandHistory {
  /**
   * @param {{
   *   storage?: import('./CommandStorage.js').CommandStorage,
   *   maxEntries?: number
   * }} options
   */
  constructor(options = {}) {
    this.storage = options.storage ?? null;
    this.maxEntries = Math.max(1, Math.min(options.maxEntries ?? DEFAULT_MAX_ENTRIES, 500));
    this.entries = [];
  }

  load() {
    if (!this.storage) return { ok: true, count: this.entries.length };
    const res = this.storage.loadSection(HISTORY_SECTION, [], (data) =>
      Array.isArray(data)
    );
    this.entries = [];
    if (Array.isArray(res.data)) {
      for (const item of res.data) {
        if (isPlainObject(item) && typeof item.resolvedCommand === "string") {
          this.entries.push(item);
        }
      }
    }
    this._enforceCap();
    return { ok: res.ok, count: this.entries.length, error: res.error };
  }

  save() {
    if (!this.storage) return { ok: true };
    return this.storage.saveSection(HISTORY_SECTION, this.entries, (arr) =>
      Array.isArray(arr)
    );
  }

  _enforceCap() {
    if (this.entries.length > this.maxEntries) {
      // Entries are stored newest-first
      this.entries = this.entries.slice(0, this.maxEntries);
    }
  }

  setMaxEntries(limit) {
    const parsed = Number(limit);
    if (!Number.isInteger(parsed) || parsed < 1 || parsed > 500) {
      return { ok: false, error: "History maxEntries must be an integer between 1 and 500." };
    }
    this.maxEntries = parsed;
    this._enforceCap();
    this.save();
    return { ok: true, maxEntries: this.maxEntries };
  }

  addEntry(input = {}) {
    const entry = {
      id: generateId("hist"),
      executedAt: typeof input.executedAt === "number" ? input.executedAt : Date.now(),
      commandId: input.commandId ? String(input.commandId) : null,
      commandName: truncate(input.commandName ?? "raw", 128),
      resolvedCommand: truncate(input.resolvedCommand ?? "", MAX_STRING_FIELD_LEN),
      playerName: input.playerName ? truncate(String(input.playerName), 64) : "System",
      playerId: input.playerId ? String(input.playerId) : null,
      success: Boolean(input.success),
      error: input.error ? truncate(String(input.error), MAX_STRING_FIELD_LEN) : null,
      result: input.result ? cloneData(input.result) : null,
      source: input.source ? String(input.source) : "direct",
    };

    this.entries.unshift(entry);
    this._enforceCap();
    this.save();
    return cloneData(entry);
  }

  listHistory({ limit = 50, offset = 0 } = {}) {
    const safeOffset = Math.max(0, Number(offset) || 0);
    const safeLimit = Math.max(1, Math.min(Number(limit) || 50, this.maxEntries));
    return this.entries.slice(safeOffset, safeOffset + safeLimit).map(cloneData);
  }

  getRecentHistory(limit = 20) {
    return this.listHistory({ limit, offset: 0 });
  }

  searchHistory(query = "", filters = {}) {
    const q = String(query ?? "").trim().toLowerCase();
    return this.entries
      .filter((item) => {
        if (typeof filters.success === "boolean" && item.success !== filters.success) {
          return false;
        }
        if (filters.playerName && item.playerName.toLowerCase() !== String(filters.playerName).toLowerCase()) {
          return false;
        }
        if (filters.commandId && item.commandId !== filters.commandId) {
          return false;
        }
        if (!q) return true;
        return (
          item.commandName.toLowerCase().includes(q) ||
          item.resolvedCommand.toLowerCase().includes(q) ||
          item.playerName.toLowerCase().includes(q) ||
          (item.error && item.error.toLowerCase().includes(q))
        );
      })
      .map(cloneData);
  }

  deleteHistoryEntry(id) {
    const before = this.entries.length;
    this.entries = this.entries.filter((e) => e.id !== id);
    if (this.entries.length === before) {
      return { ok: false, error: `History entry "${id}" not found.` };
    }
    this.save();
    return { ok: true };
  }

  clearHistory() {
    this.entries = [];
    this.save();
    return { ok: true };
  }
}
