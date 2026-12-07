import { CommandPermissionLevel, system, world } from "@minecraft/server";
import { CommandEngine } from "./command_engine/CommandEngine.js";

const commandEngine = new CommandEngine({
  world,
  system,
  CommandPermissionLevel,
});

world.afterEvents.worldLoad.subscribe(() => {
  const initResult = commandEngine.initialize();
  if (!initResult.ok && initResult.errors.length > 0) {
    console.warn(
      `[QOL+ CommandEngine] Loaded with recovery warnings: ${initResult.errors.join(" | ")}`
    );
  }
});

// Expose engine instance for future Data / World-Edit / UI engines without coupling UI here
globalThis.__QOL_PLUS_COMMAND_ENGINE__ = commandEngine;

export { commandEngine, CommandEngine };
