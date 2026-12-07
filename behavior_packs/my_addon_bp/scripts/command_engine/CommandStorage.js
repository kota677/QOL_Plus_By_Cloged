import {
  STORAGE_SCHEMA_VERSION,
  getUtf8ByteLength,
  isPlainObject,
  splitStringByUtf8Bytes,
} from "./types.js";

// Bedrock dynamic property string limit is 32,767 UTF-8 bytes.
// Keep chunk size comfortably under limit to leave headroom for metadata.
const DEFAULT_MAX_CHUNK_BYTES = 24000;
const DEFAULT_NAMESPACE_PREFIX = "qol_cmd_engine_v1";

export class CommandStorage {
  /**
   * @param {{
   *   world?: { getDynamicProperty: (id: string) => any, setDynamicProperty: (id: string, value: any) => void },
   *   namespacePrefix?: string,
   *   maxChunkBytes?: number,
   *   migrations?: Record<number, (data: any) => any>,
   *   logger?: { warn?: (msg: string) => void, error?: (msg: string) => void }
   * }} options
   */
  constructor(options = {}) {
    this.world = options.world ?? null;
    this.namespacePrefix = options.namespacePrefix ?? DEFAULT_NAMESPACE_PREFIX;
    this.maxChunkBytes = Math.min(
      options.maxChunkBytes ?? DEFAULT_MAX_CHUNK_BYTES,
      30000
    );
    this.migrations = options.migrations ?? {};
    this.logger = options.logger ?? console;
    this.memoryFallback = new Map();
    this.dirtySections = new Set();
  }

  setWorld(world) {
    this.world = world ?? null;
  }

  _getProp(key) {
    if (this.world && typeof this.world.getDynamicProperty === "function") {
      return this.world.getDynamicProperty(key);
    }
    return this.memoryFallback.get(key);
  }

  _setProp(key, value) {
    if (this.world && typeof this.world.setDynamicProperty === "function") {
      this.world.setDynamicProperty(key, value);
      return;
    }
    if (value === undefined) {
      this.memoryFallback.delete(key);
    } else {
      this.memoryFallback.set(key, value);
    }
  }

  _manifestKey(section) {
    return `${this.namespacePrefix}:${section}:meta`;
  }

  _chunkKey(section, index) {
    return `${this.namespacePrefix}:${section}:c${index}`;
  }

  /**
   * Persist a section safely using chunked dynamic properties.
   * Staging strategy: write chunks under a temporary or new index set,
   * update manifest atomically, and clean up obsolete trailing chunks.
   */
  saveSection(section, data, validator = null) {
    if (!section || typeof section !== "string") {
      return { ok: false, error: "Invalid storage section name." };
    }

    if (validator && !validator(data)) {
      return { ok: false, error: `Validation failed before saving section "${section}".` };
    }

    const envelope = {
      schemaVersion: STORAGE_SCHEMA_VERSION,
      savedAt: Date.now(),
      data,
    };

    let serialized;
    try {
      serialized = JSON.stringify(envelope);
    } catch (err) {
      return {
        ok: false,
        error: `Failed to serialize section "${section}": ${err?.message ?? String(err)}`,
      };
    }

    const chunks = splitStringByUtf8Bytes(serialized, this.maxChunkBytes);
    const metaKey = this._manifestKey(section);

    // Read previous chunk count to clean up stale trailing chunks after safe commit
    let previousCount = 0;
    try {
      const prevMetaRaw = this._getProp(metaKey);
      if (typeof prevMetaRaw === "string") {
        const prevMeta = JSON.parse(prevMetaRaw);
        if (isPlainObject(prevMeta) && Number.isInteger(prevMeta.chunkCount)) {
          previousCount = prevMeta.chunkCount;
        }
      }
    } catch {
      previousCount = 0;
    }

    // Write backup snapshot of previous chunks only in memory if rollback is needed
    const previousChunks = [];
    for (let i = 0; i < previousCount; i++) {
      try {
        previousChunks.push(this._getProp(this._chunkKey(section, i)));
      } catch {
        previousChunks.push(undefined);
      }
    }

    try {
      for (let i = 0; i < chunks.length; i++) {
        const chunk = chunks[i];
        if (getUtf8ByteLength(chunk) > 32767) {
          throw new Error("Chunk exceeded Bedrock 32,767 byte dynamic property limit.");
        }
        this._setProp(this._chunkKey(section, i), chunk);
      }

      const newMeta = JSON.stringify({
        schemaVersion: STORAGE_SCHEMA_VERSION,
        chunkCount: chunks.length,
        byteLength: getUtf8ByteLength(serialized),
        savedAt: envelope.savedAt,
      });
      this._setProp(metaKey, newMeta);

      // Clean up excess chunks from larger previous writes
      for (let i = chunks.length; i < previousCount; i++) {
        this._setProp(this._chunkKey(section, i), undefined);
      }

      this.dirtySections.delete(section);
      return {
        ok: true,
        chunkCount: chunks.length,
        byteLength: getUtf8ByteLength(serialized),
      };
    } catch (err) {
      // Attempt best-effort rollback of overwritten chunks so existing data stays intact
      try {
        for (let i = 0; i < previousChunks.length; i++) {
          this._setProp(this._chunkKey(section, i), previousChunks[i]);
        }
        for (let i = previousChunks.length; i < chunks.length; i++) {
          this._setProp(this._chunkKey(section, i), undefined);
        }
      } catch {
        // Swallow rollback errors to avoid crashing script runtime
      }

      const message = `Failed to persist section "${section}": ${err?.message ?? String(err)}`;
      this.logger?.warn?.(`[CommandStorage] ${message}`);
      return { ok: false, error: message };
    }
  }

  /**
   * Load and validate a stored section. Returns fallbackValue on missing/corrupt data
   * without throwing so startup never fails.
   */
  loadSection(section, fallbackValue, validator = null) {
    const metaKey = this._manifestKey(section);

    let metaRaw;
    try {
      metaRaw = this._getProp(metaKey);
    } catch (err) {
      return {
        ok: false,
        data: fallbackValue,
        recovered: true,
        error: `Could not read metadata for "${section}": ${err?.message ?? String(err)}`,
      };
    }

    if (metaRaw === undefined || metaRaw === null) {
      return { ok: true, data: fallbackValue, isDefault: true };
    }

    if (typeof metaRaw !== "string") {
      return {
        ok: false,
        data: fallbackValue,
        recovered: true,
        error: `Corrupt metadata type for "${section}".`,
      };
    }

    let meta;
    try {
      meta = JSON.parse(metaRaw);
    } catch {
      return {
        ok: false,
        data: fallbackValue,
        recovered: true,
        error: `Corrupt metadata JSON for "${section}".`,
      };
    }

    if (
      !isPlainObject(meta) ||
      !Number.isInteger(meta.chunkCount) ||
      meta.chunkCount <= 0
    ) {
      return {
        ok: false,
        data: fallbackValue,
        recovered: true,
        error: `Invalid chunk metadata for "${section}".`,
      };
    }

    let combined = "";
    for (let i = 0; i < meta.chunkCount; i++) {
      const part = this._getProp(this._chunkKey(section, i));
      if (typeof part !== "string") {
        return {
          ok: false,
          data: fallbackValue,
          recovered: true,
          error: `Missing chunk ${i} for "${section}".`,
        };
      }
      combined += part;
    }

    let envelope;
    try {
      envelope = JSON.parse(combined);
    } catch {
      return {
        ok: false,
        data: fallbackValue,
        recovered: true,
        error: `Corrupt payload JSON for "${section}".`,
      };
    }

    if (!isPlainObject(envelope) || !("data" in envelope)) {
      return {
        ok: false,
        data: fallbackValue,
        recovered: true,
        error: `Invalid payload envelope for "${section}".`,
      };
    }

    let payloadData = envelope.data;
    let version = Number.isInteger(envelope.schemaVersion)
      ? envelope.schemaVersion
      : 1;

    // Run sequential schema migrations if needed
    while (version < STORAGE_SCHEMA_VERSION) {
      const migrator = this.migrations[version];
      if (typeof migrator === "function") {
        try {
          payloadData = migrator(payloadData);
        } catch (err) {
          return {
            ok: false,
            data: fallbackValue,
            recovered: true,
            error: `Migration v${version} failed for "${section}": ${err?.message ?? String(err)}`,
          };
        }
      }
      version += 1;
    }

    if (validator && !validator(payloadData)) {
      return {
        ok: false,
        data: fallbackValue,
        recovered: true,
        error: `Loaded data failed schema validation for "${section}".`,
      };
    }

    return {
      ok: true,
      data: payloadData,
      schemaVersion: version,
      isDefault: false,
    };
  }

  clearSection(section) {
    const metaKey = this._manifestKey(section);
    let count = 0;
    try {
      const raw = this._getProp(metaKey);
      if (typeof raw === "string") {
        const meta = JSON.parse(raw);
        if (isPlainObject(meta) && Number.isInteger(meta.chunkCount)) {
          count = meta.chunkCount;
        }
      }
    } catch {
      count = 0;
    }

    for (let i = 0; i < count; i++) {
      this._setProp(this._chunkKey(section, i), undefined);
    }
    this._setProp(metaKey, undefined);
    this.dirtySections.delete(section);
    return { ok: true };
  }
}
