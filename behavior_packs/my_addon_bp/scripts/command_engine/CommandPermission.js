import { stripLeadingSlash } from "./types.js";

const DANGEROUS_COMMAND_PREFIXES = new Set([
  "kill",
  "fill",
  "setblock",
  "clone",
  "clear",
  "ban",
  "kick",
  "op",
  "deop",
  "gamerule",
  "stop",
  "reload",
  "structure",
  "tickingarea",
  "summon",
  "spreadplayers",
  "difficulty",
]);

const ROLE_WEIGHT = {
  member: 0,
  moderator: 1,
  admin: 2,
};

export function isDangerousCommand(commandString) {
  const cleaned = stripLeadingSlash(commandString).toLowerCase();
  if (!cleaned) return false;

  const firstToken = cleaned.split(/\s+/)[0];
  if (DANGEROUS_COMMAND_PREFIXES.has(firstToken)) {
    return true;
  }

  // Broad target selectors on destructive/movement commands
  if (
    (firstToken === "tp" || firstToken === "teleport" || firstToken === "give") &&
    /@[ae]\b/.test(cleaned)
  ) {
    return true;
  }

  if (firstToken === "execute") {
    return true;
  }

  return false;
}

export function validateRawCommandSafety(rawCommand) {
  if (typeof rawCommand !== "string") {
    return { ok: false, error: "Command must be a string." };
  }

  // Reject control chars, NUL bytes, and newlines that could cause injection
  if (/[\r\n\0\x01-\x1f\x7f]/.test(rawCommand)) {
    return {
      ok: false,
      error: "Command contains forbidden control or newline characters.",
    };
  }

  const stripped = stripLeadingSlash(rawCommand);
  if (!stripped) {
    return { ok: false, error: "Command cannot be empty." };
  }

  if (stripped.length > 4096) {
    return { ok: false, error: "Command exceeds maximum safe length (4096 chars)." };
  }

  const rootCmd = stripped.split(/\s+/)[0];
  if (!/^[a-zA-Z_][a-zA-Z0-9_:-]*$/.test(rootCmd)) {
    return {
      ok: false,
      error: `Invalid root command token "${rootCmd}".`,
    };
  }

  return { ok: true, command: stripped };
}

export class CommandPermission {
  /**
   * @param {{
   *   CommandPermissionLevel?: Record<string, number>,
   *   adminTag?: string,
   *   modTag?: string,
   *   provider?: { canExecute: (ctx: any) => { allowed: boolean, reason?: string } }
   * }} options
   */
  constructor(options = {}) {
    this.CommandPermissionLevel = options.CommandPermissionLevel ?? {
      Any: 0,
      GameDirectors: 1,
      Admin: 2,
      Host: 3,
      Owner: 4,
    };
    this.adminTag = options.adminTag ?? "qol:admin";
    this.modTag = options.modTag ?? "qol:mod";
    this.externalProvider = options.provider ?? null;
  }

  /**
   * Connect a future player permission management system without changing callers.
   */
  setProvider(provider) {
    if (provider !== null && typeof provider?.canExecute !== "function") {
      throw new Error("Permission provider must implement canExecute(context).");
    }
    this.externalProvider = provider;
  }

  getPlayerRole(player) {
    if (!player) return "admin"; // System / server-initiated context

    const hasTag = (tag) =>
      typeof player.hasTag === "function" ? Boolean(player.hasTag(tag)) : false;

    const cmdLevel =
      typeof player.commandPermissionLevel === "number"
        ? player.commandPermissionLevel
        : 0;

    const adminLevel = this.CommandPermissionLevel.Admin ?? 2;
    const gameDirectorLevel = this.CommandPermissionLevel.GameDirectors ?? 1;

    if (cmdLevel >= adminLevel || hasTag(this.adminTag)) {
      return "admin";
    }
    if (cmdLevel >= gameDirectorLevel || hasTag(this.modTag)) {
      return "moderator";
    }
    return "member";
  }

  /**
   * @param {{
   *   player?: any,
   *   command?: { id?: string, name?: string, permissionLevel?: string },
   *   requiredLevel?: 'member' | 'moderator' | 'admin',
   *   source?: string
   * }} context
   */
  canExecute(context = {}) {
    const requiredLevel =
      context.requiredLevel ?? context.command?.permissionLevel ?? "member";

    if (this.externalProvider) {
      try {
        const decision = this.externalProvider.canExecute({
          ...context,
          requiredLevel,
        });
        if (decision && typeof decision.allowed === "boolean") {
          return decision;
        }
      } catch (err) {
        // Fail closed if permission provider throws
        return {
          allowed: false,
          reason: `Permission provider error: ${err?.message ?? String(err)}`,
        };
      }
    }

    // System execution without a player actor is permitted unless caller passes player
    if (!context.player) {
      return { allowed: true, role: "system" };
    }

    const playerRole = this.getPlayerRole(context.player);
    const playerWeight = ROLE_WEIGHT[playerRole] ?? 0;
    const requiredWeight = ROLE_WEIGHT[requiredLevel] ?? ROLE_WEIGHT.admin;

    if (playerWeight >= requiredWeight) {
      return { allowed: true, role: playerRole };
    }

    return {
      allowed: false,
      role: playerRole,
      reason: `Permission denied: requires "${requiredLevel}" permission (current: "${playerRole}").`,
    };
  }
}
