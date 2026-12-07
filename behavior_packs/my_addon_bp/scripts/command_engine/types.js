export const ENGINE_VERSION = "1.0.0";
export const STORAGE_SCHEMA_VERSION = 1;

export const DEFAULT_CATEGORY_ID = "general";

export const DEFAULT_CATEGORIES = [
  {
    id: "general",
    name: "General",
    description: "General utility and uncategorized commands",
    color: "gray",
    createdAt: 0,
    updatedAt: 0,
  },
  {
    id: "teleport",
    name: "Teleport",
    description: "Location and player movement commands",
    color: "emerald",
    createdAt: 0,
    updatedAt: 0,
  },
  {
    id: "world",
    name: "World",
    description: "Time, weather, gamerules, and environment controls",
    color: "sky",
    createdAt: 0,
    updatedAt: 0,
  },
  {
    id: "moderation",
    name: "Moderation",
    description: "Administrative and player management commands",
    color: "amber",
    createdAt: 0,
    updatedAt: 0,
  },
];

let idCounter = 0;

export function generateId(prefix = "id") {
  idCounter = (idCounter + 1) % 1000000;
  const timePart = Date.now().toString(36);
  const randPart = Math.random().toString(36).slice(2, 8);
  const countPart = idCounter.toString(36);
  return `${prefix}_${timePart}_${randPart}_${countPart}`;
}

export function getUtf8ByteLength(str) {
  let bytes = 0;
  for (let i = 0; i < str.length; i++) {
    const code = str.charCodeAt(i);
    if (code <= 0x7f) {
      bytes += 1;
    } else if (code <= 0x7ff) {
      bytes += 2;
    } else if (code >= 0xd800 && code <= 0xdbff) {
      // Surrogate pair represents 4-byte UTF-8 character
      bytes += 4;
      i++;
    } else {
      bytes += 3;
    }
  }
  return bytes;
}

export function splitStringByUtf8Bytes(str, maxBytes) {
  if (maxBytes <= 0) {
    throw new Error("maxBytes must be greater than 0");
  }
  const chunks = [];
  let current = "";
  let currentBytes = 0;

  for (let i = 0; i < str.length; i++) {
    const code = str.charCodeAt(i);
    let charLen = 1;
    let charStr = str[i];

    if (code <= 0x7f) {
      charLen = 1;
    } else if (code <= 0x7ff) {
      charLen = 2;
    } else if (code >= 0xd800 && code <= 0xdbff && i + 1 < str.length) {
      charLen = 4;
      charStr = str.slice(i, i + 2);
      i++;
    } else {
      charLen = 3;
    }

    if (currentBytes + charLen > maxBytes && current.length > 0) {
      chunks.push(current);
      current = "";
      currentBytes = 0;
    }

    current += charStr;
    currentBytes += charLen;
  }

  if (current.length > 0 || chunks.length === 0) {
    chunks.push(current);
  }

  return chunks;
}

export function normalizeCommandName(name) {
  return String(name ?? "").trim().toLowerCase();
}

export function stripLeadingSlash(command) {
  const trimmed = String(command ?? "").trim();
  return trimmed.startsWith("/") ? trimmed.slice(1).trim() : trimmed;
}

export function isPlainObject(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function cloneData(value) {
  return JSON.parse(JSON.stringify(value));
}
