const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const Module = require("node:module");
const { EventEmitter } = require("node:events");
const { PassThrough } = require("node:stream");

function loadPluginModule() {
  const originalLoad = Module._load;
  Module._load = function load(request, parent, isMain) {
    if (request !== "obsidian") return originalLoad.call(this, request, parent, isMain);

    class Plugin {}
    class ItemView {}
    class Modal {}
    class TFile {}
    return {
      ItemView,
      Modal,
      Notice: class Notice {},
      Platform: { isDesktopApp: true },
      Plugin,
      TFile,
      normalizePath: (value) => String(value || "").replace(/\\/g, "/"),
    };
  };

  try {
    const entry = require.resolve("./main.js");
    delete require.cache[entry];
    return require(entry);
  } finally {
    Module._load = originalLoad;
  }
}

const PluginClass = loadPluginModule();
const helpers = PluginClass.__test || {};

test("normalizes Codex RPC quota windows into dashboard quota", () => {
  assert.equal(typeof helpers.normalizeCodexRpcQuota, "function");
  const now = Date.parse("2026-07-15T04:00:00.000Z");
  const quota = helpers.normalizeCodexRpcQuota({
    rateLimitsByLimitId: {
      codex: {
        primary: {
          usedPercent: 24,
          resetsAt: Math.floor((now + 60 * 60 * 1000) / 1000),
          windowDurationMins: 300,
        },
        secondary: {
          usedPercent: 41,
          resetsAt: Math.floor((now + 2 * 24 * 60 * 60 * 1000) / 1000),
          windowDurationMins: 10080,
        },
      },
    },
  }, now);

  assert.equal(quota.source, "rpc");
  assert.equal(quota.primary.usedPercent, 24);
  assert.equal(quota.primary.label, "5h");
  assert.equal(quota.secondary.usedPercent, 41);
  assert.equal(quota.secondary.label, "1w");
  assert.equal(quota.stale, false);
});

test("places a weekly-only RPC primary window in the weekly dashboard slot", () => {
  const now = Date.parse("2026-07-15T04:00:00.000Z");
  const quota = helpers.normalizeCodexRpcQuota({
    rateLimits: {
      primary: {
        usedPercent: 8,
        windowDurationMins: 10080,
      },
    },
  }, now);

  assert.equal(quota.primary, null);
  assert.equal(quota.secondary.label, "1w");
  assert.equal(quota.secondary.usedPercent, 8);
});

test("selects the weekly quota window from either RPC slot", () => {
  assert.equal(typeof helpers.getCodexWeeklyQuotaWindow, "function");
  const primaryWeekly = { primary: { label: "1w", usedPercent: 8 }, secondary: null };
  const secondaryWeekly = { primary: null, secondary: { label: "1w", usedPercent: 9 } };

  assert.equal(helpers.getCodexWeeklyQuotaWindow(primaryWeekly).usedPercent, 8);
  assert.equal(helpers.getCodexWeeklyQuotaWindow(secondaryWeekly).usedPercent, 9);
});

test("does not substitute a five-hour window for weekly quota", () => {
  assert.equal(typeof helpers.getCodexWeeklyQuotaWindow, "function");
  assert.equal(helpers.getCodexWeeklyQuotaWindow({
    primary: { label: "5h", usedPercent: 20 },
    secondary: null,
  }), null);
});

test("builds a single weekly quota view model", () => {
  assert.equal(typeof helpers.buildCodexWeeklyQuotaViewModel, "function");
  const model = helpers.buildCodexWeeklyQuotaViewModel({
    primary: null,
    secondary: { label: "1w", usedPercent: 4, resetText: "重置 6.76d 后" },
  });

  assert.deepEqual(model, {
    available: true,
    label: "1w",
    usedPercent: 4,
    remainingPercent: 96,
    resetText: "6.76 天后",
  });
});

test("builds an unavailable view model when weekly quota is absent", () => {
  assert.equal(typeof helpers.buildCodexWeeklyQuotaViewModel, "function");
  assert.deepEqual(helpers.buildCodexWeeklyQuotaViewModel({
    primary: { label: "5h", usedPercent: 20 },
  }), { available: false });
});

test("prefers a valid RPC quota and falls back to the log snapshot", () => {
  assert.equal(typeof helpers.chooseCodexQuota, "function");
  const logQuota = { source: "log", primary: { usedPercent: 70 }, secondary: null };
  const rpcQuota = { source: "rpc", primary: { usedPercent: 12 }, secondary: { usedPercent: 20 } };

  assert.equal(helpers.chooseCodexQuota(rpcQuota, logQuota), rpcQuota);
  assert.equal(helpers.chooseCodexQuota(null, logQuota), logQuota);
  assert.equal(helpers.chooseCodexQuota({ source: "rpc", primary: null, secondary: null }, logQuota), logQuota);
});

test("reads Codex quota through the app-server JSON-RPC flow", async () => {
  assert.equal(typeof helpers.readCodexQuotaRpc, "function");
  const child = new EventEmitter();
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  child.kill = () => child.emit("close", 0);
  const rpcMethods = [];
  child.stdin = {
    write(line) {
      const message = JSON.parse(line);
      rpcMethods.push(message.method);
      if (message.id == null) return;
      let result = {};
      if (message.method === "account/rateLimits/read") {
        result = {
          rateLimits: {
            primary: { usedPercent: 10, windowDurationMins: 300 },
            secondary: { usedPercent: 20, windowDurationMins: 10080 },
          },
        };
      } else if (message.method === "account/read") {
        result = { account: { planType: "plus" } };
      }
      queueMicrotask(() => child.stdout.write(`${JSON.stringify({ id: message.id, result })}\n`));
    },
  };

  let spawnInvocation = null;
  const quota = await helpers.readCodexQuotaRpc({
    commands: ["codex"],
    env: { PATH: "/custom/bin", HOME: "/custom/home" },
    spawn: (command, args, options) => {
      spawnInvocation = { command, args, options };
      return child;
    },
    timeoutMs: 100,
    now: () => Date.parse("2026-07-15T04:00:00.000Z"),
  });

  assert.equal(spawnInvocation.command, "codex");
  assert.deepEqual(spawnInvocation.args, ["app-server"]);
  assert.equal(spawnInvocation.options.cwd, "/custom/home");
  assert.match(spawnInvocation.options.env.PATH, /^\/custom\/bin:/);
  assert.match(spawnInvocation.options.env.PATH, /\/usr\/bin/);
  assert.deepEqual(rpcMethods, ["initialize", "initialized", "account/rateLimits/read"]);
  assert.equal(quota.source, "rpc");
  assert.equal(quota.primary.usedPercent, 10);
  assert.equal(quota.secondary.usedPercent, 20);
});

test("reads live Codex quota when explicitly enabled", {
  skip: process.env.LIVE_CODEX_RPC !== "1",
}, async () => {
  const quota = await helpers.readCodexQuotaRpc();
  if (process.env.SHOW_LIVE_CODEX_RPC === "1") {
    process.stdout.write(`# live quota ${JSON.stringify(quota)}\n`);
  }
  assert.equal(quota.source, "rpc");
  assert.equal(Boolean(quota.primary || quota.secondary), true);
});

test("only Codex JSONL changes trigger a usage refresh", () => {
  assert.equal(typeof helpers.isCodexSessionPath, "function");
  assert.equal(helpers.isCodexSessionPath("/tmp/.codex/sessions/2026/07/15/session.jsonl"), true);
  assert.equal(helpers.isCodexSessionPath("/tmp/.codex/sessions/2026/07/15/session.jsonl.tmp"), false);
  assert.equal(helpers.isCodexSessionPath("/tmp/.codex/config.toml"), false);
});

test("collectCodexUsage reports scan duration and bytes read", (t) => {
  assert.equal(typeof helpers.collectCodexUsage, "function");
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "ganwan-codex-usage-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const dayDir = path.join(root, "2026", "07", "15");
  fs.mkdirSync(dayDir, { recursive: true });
  const contents = [
    JSON.stringify({
      timestamp: "2026-07-15T03:00:00.000Z",
      type: "session_meta",
      payload: { cwd: "/tmp/project" },
    }),
    JSON.stringify({
      timestamp: "2026-07-15T03:01:00.000Z",
      type: "event_msg",
      payload: {
        type: "token_count",
        info: {
          last_token_usage: {
            input_tokens: 100,
            cached_input_tokens: 60,
            output_tokens: 20,
            total_tokens: 120,
          },
        },
      },
    }),
  ].join("\n");
  fs.writeFileSync(path.join(dayDir, "session.jsonl"), contents);

  const result = helpers.collectCodexUsage(root, Date.parse("2026-07-15T04:00:00.000Z"), new Map());

  assert.equal(result.today.totalTokens, 120);
  assert.equal(result.scan.bytesRead, Buffer.byteLength(contents));
  assert.equal(result.scan.filesParsed, 1);
  assert.equal(Number.isFinite(result.scan.durationMs), true);
});

test("session parsing prefers last_token_usage over cumulative totals", (t) => {
  assert.equal(typeof helpers.parseCodexSessionFile, "function");
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "ganwan-codex-session-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const filePath = path.join(root, "session.jsonl");
  fs.writeFileSync(filePath, JSON.stringify({
    timestamp: "2026-07-15T03:01:00.000Z",
    type: "event_msg",
    payload: {
      type: "token_count",
      info: {
        total_token_usage: { input_tokens: 900, output_tokens: 100, total_tokens: 1000 },
        last_token_usage: { input_tokens: 90, output_tokens: 10, total_tokens: 100 },
      },
    },
  }));

  const parsed = helpers.parseCodexSessionFile(filePath);

  assert.equal(parsed.events.length, 1);
  assert.equal(parsed.events[0].usage.totalTokens, 100);
});

test("session parsing skips a damaged line and continues", (t) => {
  assert.equal(typeof helpers.parseCodexSessionFile, "function");
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "ganwan-codex-damaged-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const filePath = path.join(root, "session.jsonl");
  fs.writeFileSync(filePath, [
    "{not-json",
    JSON.stringify({
      timestamp: "2026-07-15T03:01:00.000Z",
      type: "event_msg",
      payload: {
        type: "token_count",
        info: { last_token_usage: { input_tokens: 10, output_tokens: 2, total_tokens: 12 } },
      },
    }),
  ].join("\n"));

  const parsed = helpers.parseCodexSessionFile(filePath);

  assert.equal(parsed.badJsonLines, 1);
  assert.equal(parsed.events.length, 1);
  assert.equal(parsed.events[0].usage.totalTokens, 12);
});

test("session parsing records only successful apply_patch file changes", (t) => {
  assert.equal(typeof helpers.parseCodexSessionFile, "function");
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "ganwan-codex-patches-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const filePath = path.join(root, "session.jsonl");
  fs.writeFileSync(filePath, [
    JSON.stringify({
      timestamp: "2026-07-17T02:00:00.000Z",
      type: "session_meta",
      payload: { id: "child-thread", parent_thread_id: "main-thread", cwd: "/tmp/project" },
    }),
    JSON.stringify({
      timestamp: "2026-07-17T02:01:00.000Z",
      type: "event_msg",
      payload: {
        type: "patch_apply_end",
        success: true,
        changes: {
          "/vault/03.项目/项目日志.md": { type: "update" },
          "/vault/03.项目/新笔记.md": { type: "add" },
        },
      },
    }),
    JSON.stringify({
      timestamp: "2026-07-17T02:02:00.000Z",
      type: "event_msg",
      payload: {
        type: "patch_apply_end",
        success: false,
        changes: { "/vault/03.项目/不应记录.md": { type: "add" } },
      },
    }),
  ].join("\n"));

  const parsed = helpers.parseCodexSessionFile(filePath);

  assert.deepEqual(parsed.fileChanges, [
    {
      filePath: "/vault/03.项目/项目日志.md",
      type: "updated",
      timestampMs: Date.parse("2026-07-17T02:01:00.000Z"),
      threadId: "main-thread",
    },
    {
      filePath: "/vault/03.项目/新笔记.md",
      type: "created",
      timestampMs: Date.parse("2026-07-17T02:01:00.000Z"),
      threadId: "main-thread",
    },
  ]);
});

test("parses Codex thread names and keeps the latest valid name", () => {
  assert.equal(typeof helpers.parseCodexThreadIndex, "function");
  const names = helpers.parseCodexThreadIndex([
    JSON.stringify({ id: "thread-1", thread_name: "旧名称", updated_at: "2026-07-16T00:00:00Z" }),
    "{broken",
    JSON.stringify({ id: "thread-1", thread_name: "仪表盘线程归属", updated_at: "2026-07-17T00:00:00Z" }),
  ].join("\n"));

  assert.equal(names.get("thread-1"), "仪表盘线程归属");
});

test("attributes a file only when path, change type, and timestamp all confirm the thread", () => {
  assert.equal(typeof helpers.matchConfirmedThread, "function");
  const timestampMs = Date.parse("2026-07-17T02:01:08.000Z");
  const item = {
    path: "03.项目/项目日志.md",
    type: "updated",
    timestampMs,
  };
  const threadNames = new Map([["thread-1", "仪表盘线程归属"]]);
  const baseChange = {
    filePath: "/vault/03.项目/项目日志.md",
    type: "updated",
    timestampMs: Date.parse("2026-07-17T02:01:00.000Z"),
    threadId: "thread-1",
  };

  assert.equal(helpers.matchConfirmedThread(item, [baseChange], threadNames, "/vault"), "仪表盘线程归属");
  assert.equal(helpers.matchConfirmedThread(item, [{ ...baseChange, filePath: "/vault/03.项目/其他.md" }], threadNames, "/vault"), "--");
  assert.equal(helpers.matchConfirmedThread(item, [{ ...baseChange, type: "created" }], threadNames, "/vault"), "--");
  assert.equal(helpers.matchConfirmedThread(item, [{ ...baseChange, timestampMs: timestampMs - 31_000 }], threadNames, "/vault"), "--");
  assert.equal(helpers.matchConfirmedThread(item, [{ ...baseChange, threadId: "unknown" }], threadNames, "/vault"), "--");
});

test("resolves the installed plugin entry without relying on Obsidian eval __filename", () => {
  assert.equal(
    helpers.resolvePluginEntryPath("/vault", ".obsidian", "ganwan-agent-dashboard"),
    path.join("/vault", ".obsidian", "plugins", "ganwan-agent-dashboard", "main.js")
  );
});

test("parses only appended Codex session bytes after the first scan", (t) => {
  assert.equal(typeof helpers.parseCachedCodexSessionFile, "function");
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "ganwan-codex-append-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const file = path.join(root, "session.jsonl");
  const initial = [
    JSON.stringify({
      timestamp: "2026-07-31T03:00:00.000Z",
      type: "session_meta",
      payload: { id: "append-thread", cwd: "/tmp/append-project" },
    }),
    JSON.stringify({
      timestamp: "2026-07-31T03:01:00.000Z",
      type: "event_msg",
      payload: {
        type: "token_count",
        info: { last_token_usage: { input_tokens: 80, output_tokens: 20, total_tokens: 100 } },
      },
    }),
  ].join("\n") + "\n";
  fs.writeFileSync(file, initial);
  const cache = new Map();
  const first = helpers.parseCachedCodexSessionFile(file, fs.statSync(file), cache);
  assert.equal(first.events.length, 1);
  assert.equal(first.bytesRead, Buffer.byteLength(initial));

  const appended = JSON.stringify({
    timestamp: "2026-07-31T03:02:00.000Z",
    type: "event_msg",
    payload: {
      type: "token_count",
      info: { last_token_usage: { input_tokens: 40, output_tokens: 10, total_tokens: 50 } },
    },
  }) + "\n";
  fs.appendFileSync(file, appended);
  const second = helpers.parseCachedCodexSessionFile(file, fs.statSync(file), cache);

  assert.equal(second.events.length, 2);
  assert.equal(second.bytesRead, Buffer.byteLength(appended));
  assert.equal(second.incremental, true);
});

test("ignores a damaged persistent Codex index", (t) => {
  assert.equal(typeof helpers.loadCodexFileIndex, "function");
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "ganwan-codex-index-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const indexPath = path.join(root, "index.json");
  fs.writeFileSync(indexPath, "{damaged");
  const cache = helpers.loadCodexFileIndex(indexPath, "/tmp/sessions");
  assert.equal(cache.size, 0);
});

test("persists Codex file summaries across child process restarts", async (t) => {
  assert.equal(typeof helpers.createCodexWorkerBridge, "function");
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "ganwan-codex-worker-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const indexPath = path.join(root, "persistent-index.json");
  const dayDir = path.join(root, "2026", "07", "31");
  fs.mkdirSync(dayDir, { recursive: true });
  const sessionFile = path.join(dayDir, "session.jsonl");
  fs.writeFileSync(sessionFile, [
    JSON.stringify({
      timestamp: "2026-07-31T03:00:00.000Z",
      type: "session_meta",
      payload: { id: "worker-thread", cwd: "/tmp/worker-project" },
    }),
    JSON.stringify({
      timestamp: "2026-07-31T03:01:00.000Z",
      type: "event_msg",
      payload: {
        type: "token_count",
        info: { last_token_usage: { input_tokens: 80, output_tokens: 20, total_tokens: 100 } },
      },
    }),
  ].join("\n") + "\n");

  const bridge = helpers.createCodexWorkerBridge(path.join(__dirname, "main.js"), { indexPath });
  assert.equal(bridge.transport, "child_process");
  let callerYielded = false;
  const scanPromise = bridge.run("usage", {
    root,
    now: Date.parse("2026-07-31T04:00:00.000Z"),
  });
  await new Promise((resolve) => setImmediate(() => {
    callerYielded = true;
    resolve();
  }));
  const result = await scanPromise;

  assert.equal(callerYielded, true);
  assert.equal(result.today.totalTokens, 100);
  assert.equal(result.scan.filesParsed, 1);
  await bridge.terminate();

  const restartedBridge = helpers.createCodexWorkerBridge(path.join(__dirname, "main.js"), { indexPath });
  t.after(() => restartedBridge.terminate());
  const cachedResult = await restartedBridge.run("usage", {
    root,
    now: Date.parse("2026-07-31T04:00:01.000Z"),
  });
  assert.equal(cachedResult.scan.cacheHits, 1);
  assert.equal(cachedResult.scan.filesParsed, 0);
  assert.equal(cachedResult.scan.bytesRead, 0);
  assert.equal(cachedResult.today.totalTokens, 100);
  assert.equal(cachedResult.recentEvent.totalTokens, 100);

  const appended = JSON.stringify({
    timestamp: "2026-07-31T04:02:00.000Z",
    type: "event_msg",
    payload: {
      type: "token_count",
      info: { last_token_usage: { input_tokens: 40, output_tokens: 10, total_tokens: 50 } },
    },
  }) + "\n";
  fs.appendFileSync(sessionFile, appended);
  const incrementalResult = await restartedBridge.run("usage", {
    root,
    now: Date.parse("2026-07-31T04:03:00.000Z"),
  });
  assert.equal(incrementalResult.scan.filesParsed, 1);
  assert.equal(incrementalResult.scan.bytesRead, Buffer.byteLength(appended));
  assert.equal(incrementalResult.today.totalTokens, 150);
});
