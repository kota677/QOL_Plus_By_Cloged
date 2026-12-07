import assert from "node:assert/strict";
import { CommandEngine } from "../behavior_packs/my_addon_bp/scripts/command_engine/CommandEngine.js";
import { getUtf8ByteLength } from "../behavior_packs/my_addon_bp/scripts/command_engine/types.js";

const CommandPermissionLevel = {
  Any: 0,
  GameDirectors: 1,
  Admin: 2,
  Host: 3,
  Owner: 4,
};

function createMockBedrockEnv(initialDynamicProps = new Map()) {
  const dynamicProps = initialDynamicProps;
  const executedCommands = [];

  class MockSystem {
    constructor() {
      this.currentTick = 0;
      this.nextRunId = 1;
      this.timers = new Map();
    }
    runTimeout(cb, tickDelay = 1) {
      const id = this.nextRunId++;
      this.timers.set(id, {
        id,
        type: "timeout",
        targetTick: this.currentTick + Math.max(1, tickDelay),
        interval: 0,
        cb,
      });
      return id;
    }
    runInterval(cb, tickInterval = 1) {
      const id = this.nextRunId++;
      const step = Math.max(1, tickInterval);
      this.timers.set(id, {
        id,
        type: "interval",
        targetTick: this.currentTick + step,
        interval: step,
        cb,
      });
      return id;
    }
    clearRun(id) {
      this.timers.delete(id);
    }
    advanceTicks(count = 1) {
      for (let t = 0; t < count; t++) {
        this.currentTick += 1;
        // Snapshot keys scheduled for this tick
        const due = Array.from(this.timers.values()).filter(
          (entry) => entry.targetTick <= this.currentTick
        );
        for (const entry of due) {
          if (!this.timers.has(entry.id)) continue;
          if (entry.type === "timeout") {
            this.timers.delete(entry.id);
          } else {
            entry.targetTick = this.currentTick + entry.interval;
          }
          entry.cb();
        }
      }
    }
    activeTimerCount() {
      return this.timers.size;
    }
  }

  const system = new MockSystem();

  const overworld = {
    id: "minecraft:overworld",
    runCommand(cmd) {
      if (cmd.startsWith("/")) {
        throw new Error("Command must not start with '/'");
      }
      if (cmd.includes("invalid_cmd") || cmd.includes("fail_step")) {
        throw new Error(`Syntax error in command: ${cmd}`);
      }
      executedCommands.push({ target: "overworld", cmd });
      return { successCount: 1 };
    },
  };

  const world = {
    getDimension(name) {
      if (name === "overworld") return overworld;
      throw new Error(`Unknown dimension: ${name}`);
    },
    getDynamicProperty(key) {
      return dynamicProps.get(key);
    },
    setDynamicProperty(key, value) {
      if (value === undefined) {
        dynamicProps.delete(key);
        return;
      }
      if (typeof value === "string" && getUtf8ByteLength(value) > 32767) {
        throw new Error("Maximum string size exceeded (32767 bytes)");
      }
      dynamicProps.set(key, value);
    },
  };

  function createPlayer({ name, id, permissionLevel = CommandPermissionLevel.Any, tags = [] }) {
    const tagSet = new Set(tags);
    return {
      name,
      id,
      dimension: overworld,
      commandPermissionLevel: permissionLevel,
      hasTag: (t) => tagSet.has(t),
      runCommand(cmd) {
        if (cmd.startsWith("/")) {
          throw new Error("Command must not start with '/'");
        }
        if (cmd.includes("invalid_cmd")) {
          throw new Error(`Player command error: ${cmd}`);
        }
        executedCommands.push({ target: `player:${name}`, cmd });
        return { successCount: 1 };
      },
    };
  }

  return {
    world,
    system,
    CommandPermissionLevel,
    dynamicProps,
    executedCommands,
    createPlayer,
  };
}

function runAllTests() {
  const env = createMockBedrockEnv();
  const engine = new CommandEngine({
    world: env.world,
    system: env.system,
    CommandPermissionLevel: env.CommandPermissionLevel,
  });
  const init = engine.initialize();
  assert.equal(init.ok, true, "Engine initializes cleanly");

  const admin = env.createPlayer({
    name: "AdminUser",
    id: "p_admin",
    permissionLevel: CommandPermissionLevel.Admin,
  });
  const member = env.createPlayer({
    name: "MemberUser",
    id: "p_member",
    permissionLevel: CommandPermissionLevel.Any,
  });

  // 1. コマンドの登録・編集・削除
  const regRes = engine.registerCommand({
    name: "daytime",
    description: "Set time to noon",
    command: "/time set noon",
    categoryId: "world",
    aliases: ["noon"],
    permissionLevel: "member",
  });
  assert.equal(regRes.ok, true);
  assert.equal(regRes.command.command, "time set noon");
  assert.equal(regRes.command.requiresConfirmation, false);

  const dupNameRes = engine.registerCommand({
    name: "daytime",
    command: "time set day",
  });
  assert.equal(dupNameRes.ok, false, "Duplicate command name rejected");

  const dupAliasRes = engine.registerCommand({
    name: "other_noon",
    command: "time set day",
    aliases: ["noon"],
  });
  assert.equal(dupAliasRes.ok, false, "Duplicate alias across commands rejected");

  const editRes = engine.updateCommand(regRes.command.id, {
    description: "Set world time to day",
    command: "time set day",
  });
  assert.equal(editRes.ok, true);
  assert.equal(editRes.command.command, "time set day");

  const tempCmd = engine.registerCommand({
    name: "temp_del",
    command: "say temp",
  });
  assert.equal(engine.deleteCommand(tempCmd.command.id).ok, true);
  assert.equal(engine.getCommand("temp_del"), null);

  // 2. お気に入りの保存
  assert.equal(engine.toggleFavorite(regRes.command.id).command.favorite, true);
  assert.equal(engine.getFavorites().length, 1);

  // 3. カテゴリの分類 & CRUD
  const customCat = engine.createCategory({
    name: "Builder",
    description: "Building utilities",
    color: "purple",
  });
  assert.equal(customCat.ok, true);
  assert.equal(
    engine.updateCategory(customCat.category.id, { name: "Builders" }).ok,
    true
  );
  const builderCmd = engine.registerCommand({
    name: "weather_clear",
    description: "Clear weather",
    command: "weather clear",
    categoryId: customCat.category.id,
    permissionLevel: "member",
  });
  assert.equal(
    engine.getCommands({ categoryId: customCat.category.id }).length,
    1
  );

  // 4. 検索結果の正確性
  const searchHits = engine.searchCommands("noon");
  assert.equal(searchHits.length, 1);
  assert.equal(searchHits[0].id, regRes.command.id);
  assert.equal(engine.searchCommands("weather clear").length, 1);

  // 5. ワンクリック実行 & 最近使用したコマンド
  const exec1 = engine.executeCommand(regRes.command.id, { player: member });
  assert.equal(exec1.ok, true);
  assert.equal(exec1.resolvedCommand, "time set day");
  assert.equal(engine.getRecentlyUsedCommands(5)[0].id, regRes.command.id);

  // 6. 複数コマンドの実行順序
  env.executedCommands.length = 0;
  const seqJob = engine.executeSequence(
    [
      { commandIdOrRaw: "say step1" },
      { commandIdOrRaw: "say step2" },
      { commandIdOrRaw: "say step3" },
    ],
    { player: admin }
  );
  assert.equal(seqJob.ok, true);
  env.system.advanceTicks(5);
  assert.deepEqual(
    env.executedCommands.map((e) => e.cmd),
    ["say step1", "say step2", "say step3"]
  );
  assert.equal(engine.getExecutionJob(seqJob.jobId).status, "completed");

  // 7. コマンド連鎖の成功・失敗処理 & 無限ループ防止
  env.executedCommands.length = 0;
  const chainJob = engine.executeSequence(
    [
      {
        commandIdOrRaw: "say root",
        onSuccessNext: {
          commandIdOrRaw: "say chained_ok",
          onSuccessNext: { commandIdOrRaw: "fail_step" },
        },
      },
    ],
    { player: admin, onError: "stop" }
  );
  env.system.advanceTicks(10);
  const chainState = engine.getExecutionJob(chainJob.jobId);
  assert.equal(chainState.status, "failed");
  assert.deepEqual(
    env.executedCommands.map((e) => e.cmd),
    ["say root", "say chained_ok"]
  );

  // Continue policy check
  env.executedCommands.length = 0;
  const continueJob = engine.executeSequence(
    [
      { commandIdOrRaw: "fail_step" },
      { commandIdOrRaw: "say after_fail" },
    ],
    { player: admin, onError: "continue" }
  );
  env.system.advanceTicks(10);
  assert.equal(engine.getExecutionJob(continueJob.jobId).status, "completed");
  assert.equal(engine.getExecutionJob(continueJob.jobId).errors.length, 1);
  assert.deepEqual(
    env.executedCommands.map((e) => e.cmd),
    ["say after_fail"]
  );

  // Infinite chain depth limit check
  const deepChain = { commandIdOrRaw: "say loop" };
  deepChain.onSuccessNext = deepChain; // self-referential infinite chain
  const loopJob = engine.executeSequence([deepChain], {
    player: admin,
    maxChainDepth: 3,
  });
  env.system.advanceTicks(20);
  const loopState = engine.getExecutionJob(loopJob.jobId);
  assert.equal(loopState.status, "failed");
  assert.ok(loopState.totalExecutedSteps <= 4);

  // 8. 遅延実行
  env.executedCommands.length = 0;
  const delayRes = engine.scheduleDelay({
    rawCommand: "say delayed_hello",
    delayTicks: 5,
    player: admin,
  });
  assert.equal(delayRes.ok, true);
  env.system.advanceTicks(4);
  assert.equal(env.executedCommands.length, 0);
  env.system.advanceTicks(1);
  assert.deepEqual(env.executedCommands.map((e) => e.cmd), ["say delayed_hello"]);
  assert.equal(engine.getSchedules().find((s) => s.id === delayRes.scheduleId).status, "completed");

  // 9. 定期実行と停止
  env.executedCommands.length = 0;
  const intRes = engine.scheduleInterval({
    rawCommand: "say tick_pulse",
    initialDelayTicks: 2,
    intervalTicks: 3,
    maxExecutions: 4,
    player: admin,
  });
  assert.equal(intRes.ok, true);
  env.system.advanceTicks(2); // fires #1
  env.system.advanceTicks(3); // fires #2
  assert.equal(env.executedCommands.length, 2);
  engine.stopSchedule(intRes.scheduleId);
  env.system.advanceTicks(10);
  assert.equal(env.executedCommands.length, 2, "Interval stopped cleanly");
  assert.equal(env.system.activeTimerCount(), 0, "No leaked timers after stop");

  // 10. マクロの再生とキャンセル
  const macroRes = engine.createMacro({
    name: "Morning Routine",
    steps: [
      { rawCommand: "time set day", delayAfterTicks: 2 },
      { rawCommand: "weather clear", delayAfterTicks: 2 },
      { rawCommand: "say morning_done", delayAfterTicks: 2 },
    ],
  });
  assert.equal(macroRes.ok, true);
  assert.equal(engine.macros.reorderStep(macroRes.macro.id, 0, 1).ok, true);
  env.executedCommands.length = 0;
  const macroPlay = engine.executeMacro(macroRes.macro.id, { player: admin });
  env.system.advanceTicks(1);
  assert.equal(env.executedCommands.length, 1);
  engine.stopExecution(macroPlay.jobId);
  env.system.advanceTicks(10);
  assert.equal(env.executedCommands.length, 1, "Macro cancelled mid-flight");
  assert.equal(engine.getExecutionJob(macroPlay.jobId).status, "cancelled");
  assert.equal(env.system.activeTimerCount(), 0);

  // 11. テンプレートの入力値検証
  const tplCmd = engine.registerCommand({
    name: "buff_speed",
    command: "effect give {{player}} speed {{duration}} {{amplifier}}",
    permissionLevel: "admin",
    variables: [
      { name: "player", type: "player", required: true },
      { name: "duration", type: "integer", min: 1, max: 600, required: true },
      { name: "amplifier", type: "integer", min: 0, max: 255, defaultValue: 1 },
    ],
  });
  assert.equal(tplCmd.ok, true);
  const badTplMissing = engine.executeCommand(tplCmd.command.id, {
    player: admin,
    variables: { player: "Steve" }, // missing duration
  });
  assert.equal(badTplMissing.ok, false);
  assert.equal(badTplMissing.status, "validation_error");

  const badTplInjection = engine.executeCommand(tplCmd.command.id, {
    player: admin,
    variables: { player: "Steve\nkill @a", duration: 30 },
  });
  assert.equal(badTplInjection.ok, false);
  assert.equal(badTplInjection.status, "validation_error");

  const goodTpl = engine.executeCommand(tplCmd.command.id, {
    player: admin,
    variables: { player: "Steve", duration: 30 },
  });
  assert.equal(goodTpl.ok, true);
  assert.equal(goodTpl.resolvedCommand, "effect give Steve speed 30 1");

  // 12. エイリアスの重複・循環参照防止
  assert.equal(
    engine.registerAlias({ alias: "night", target: "time set midnight" }).ok,
    true
  );
  assert.equal(
    engine.registerAlias({ alias: "night", target: "time set day" }).ok,
    false,
    "Duplicate alias rejected"
  );
  assert.equal(
    engine.registerAlias({ alias: "a1", target: "a2" }).ok,
    true
  );
  assert.equal(
    engine.registerAlias({ alias: "a2", target: "a1" }).ok,
    false,
    "Direct/indirect circular alias rejected"
  );
  assert.equal(engine.resolveAlias("night").resolved, "time set midnight");

  // 13. 権限のないプレイヤーの実行拒否 + 拡張権限プロバイダ
  const denied = engine.executeCommand(tplCmd.command.id, {
    player: member,
    variables: { player: "Steve", duration: 10 },
  });
  assert.equal(denied.ok, false);
  assert.equal(denied.status, "permission_denied");

  // 14. 実行確認の動作
  const dangerousCmd = engine.registerCommand({
    name: "nuke_items",
    command: "kill @e[type=item]",
    permissionLevel: "admin",
  });
  assert.equal(dangerousCmd.command.requiresConfirmation, true);
  env.executedCommands.length = 0;
  const needsConfirm = engine.executeCommand(dangerousCmd.command.id, {
    player: admin,
  });
  assert.equal(needsConfirm.ok, false);
  assert.equal(needsConfirm.status, "confirmation_required");
  assert.equal(env.executedCommands.length, 0, "Did not auto-execute before confirmation");
  const confirmedRun = engine.confirmExecution(needsConfirm.confirmationToken, {
    player: admin,
  });
  assert.equal(confirmedRun.ok, true);
  assert.deepEqual(env.executedCommands.map((e) => e.cmd), ["kill @e[type=item]"]);

  // 15. 履歴の保存と読み込み & 上限
  assert.equal(engine.setHistoryMaxEntries(5).ok, true);
  assert.ok(engine.getHistory().length <= 5);
  assert.ok(engine.searchHistory("kill").length >= 1);

  // 16. JSONのインポート・エクスポート
  const exported = engine.exportCommands({ scope: "full" });
  assert.equal(exported.ok, true);
  const badImport = engine.importCommands("{not-json");
  assert.equal(badImport.ok, false);
  const preview = engine.previewImport(exported.json);
  assert.equal(preview.ok, true);
  assert.ok(preview.summary.duplicateIds.length >= 1);

  // 17. ワールド再起動後のデータ保持 (and chunking test > 32KB)
  // Add enough commands to force multi-chunk storage (>24KB)
  for (let i = 0; i < 120; i++) {
    engine.registerCommand({
      name: `bulk_cmd_${i}`,
      description: "A".repeat(220),
      command: `say bulk_${i}`,
      categoryId: "general",
    });
  }
  const restartEngine = new CommandEngine({
    world: env.world,
    system: env.system,
    CommandPermissionLevel: env.CommandPermissionLevel,
  });
  const reInit = restartEngine.initialize();
  assert.equal(reInit.ok, true);
  assert.ok(reInit.loaded.commands >= 123);
  assert.equal(restartEngine.getFavorites().length, 1);
  assert.equal(restartEngine.getAliases().some((a) => a.alias === "night"), true);
  assert.equal(restartEngine.getMacros().length, 1);
  assert.ok(restartEngine.getHistory().length >= 1);

  // 18. 不正なコマンド・空コマンドのエラー処理
  const emptyErr = restartEngine.executeCommand("   ", { player: admin });
  assert.equal(emptyErr.ok, false);
  const badCmdErr = restartEngine.executeCommand("invalid_cmd", { player: admin });
  assert.equal(badCmdErr.ok, false);
  assert.equal(badCmdErr.status, "execution_error");

  // Group preview & execution via shared queue
  const grpPreview = restartEngine.previewGroup({
    commandIds: [regRes.command.id, builderCmd.command.id],
  });
  assert.equal(grpPreview.totalCount, 2);
  env.executedCommands.length = 0;
  const grpRun = restartEngine.executeGroup(
    { commandIds: [builderCmd.command.id, regRes.command.id] },
    { player: member }
  );
  assert.equal(grpRun.ok, true);
  env.system.advanceTicks(5);
  assert.deepEqual(
    env.executedCommands.map((e) => e.cmd),
    ["weather clear", "time set day"]
  );

  // Dispose cleanup check
  restartEngine.dispose();
  assert.equal(env.system.activeTimerCount(), 0);

  console.log("ALL 18 COMMAND ENGINE TESTS PASSED");
}

runAllTests();
