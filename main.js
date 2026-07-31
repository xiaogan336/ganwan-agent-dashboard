const {
  ItemView,
  Modal,
  Notice,
  Platform,
  Plugin,
  TFile,
  normalizePath,
} = require("obsidian");
const { spawn } = require("child_process");
const fs = require("fs");
const os = require("os");
const path = require("path");

const VIEW_TYPE = "ganwan-agent-dashboard-view";
const DEFAULT_DATA_PATH = "00.系统/首页仪表盘/data.json";
const DEFAULT_CONFIG_PATH = "00.系统/首页仪表盘/dashboard-config.json";
const CODEX_USAGE_CACHE_TTL_MS = 5_000;
const CODEX_USAGE_FALLBACK_REFRESH_MS = 5 * 60 * 1_000;
const CODEX_USAGE_WATCH_DEBOUNCE_MS = 1_500;
const CODEX_USAGE_FOCUS_REFRESH_COOLDOWN_MS = 60 * 1_000;
const CODEX_QUOTA_AUTO_REFRESH_MS = 60 * 1_000;
const CODEX_QUOTA_CACHE_TTL_MS = 60 * 1_000;
const CODEX_RPC_TIMEOUT_MS = 5_000;
const CODEX_RATE_LIMIT_STALE_MS = 30 * 60 * 1_000;
const CODEX_FILE_ATTRIBUTION_TOLERANCE_MS = 30 * 1_000;
const CODEX_WORKER_TIMEOUT_MS = 2 * 60 * 1_000;
const CODEX_INDEX_SCHEMA_VERSION = 1;
const DASHBOARD_MODEL_CACHE_TTL_MS = 30_000;
const LIVE_DASHBOARD_REFRESH_DEBOUNCE_MS = 1_500;
const DASHBOARD_SNAPSHOT_AUTO_REFRESH_AGE_MS = 30 * 60 * 1_000;
const DASHBOARD_SNAPSHOT_REFRESH_CHECK_MS = 5 * 60 * 1_000;
const DAY_MS = 24 * 60 * 60 * 1_000;
const DEFAULT_REFRESH_SCRIPT_PATH = "00.系统/首页仪表盘/refresh-dashboard-local.sh";
const DEFAULT_SETTINGS = {
  dataPath: DEFAULT_DATA_PATH,
  configPath: DEFAULT_CONFIG_PATH,
  heatmapMode: "mtime",
  refreshScriptPath: DEFAULT_REFRESH_SCRIPT_PATH,
  codexSessionsRoot: "",
  refreshOnStartup: true,
};
const RANGE_OPTIONS = [
  { id: "today", label: "今日", statKey: "updated24h", title: "活动脉冲", note: "今天", days: 1 },
  { id: "7 days", label: "7 天", statKey: "updated7d", title: "活动脉冲", note: "最近 7 天", days: 7 },
  { id: "30 days", label: "30 天", statKey: "updated30d", title: "活动脉冲", note: "最近 30 天", days: 30 },
];

class GanwanAgentDashboardView extends ItemView {
  constructor(leaf, plugin) {
    super(leaf);
    this.plugin = plugin;
    this.range = "today";
    this.toastEl = null;
    this.codexPanelEl = null;
    this.codexInterval = null;
    this.codexFocusRefreshRegistered = false;
    this.lastCodexFocusRefreshMs = 0;
    this.currentModel = null;
    this.rangeButtons = new Map();
    this.rangeIndexKickerEl = null;
    this.rangeIndexNumberEl = null;
    this.rangeIndexSubEl = null;
    this.dateHeadMetaEl = null;
    this.dateListEl = null;
    this.dateTooltipEl = null;
    this.heatmapMetaEl = null;
    this.statsEl = null;
    this.snapshotStatusEl = null;
    this.heatmapCellEls = new Map();
  }

  getViewType() {
    return VIEW_TYPE;
  }

  getDisplayText() {
    return "应无所住，而生其心";
  }

  getIcon() {
    return "layout-dashboard";
  }

  async onOpen() {
    await this.render();
    this.registerCodexFocusRefresh();
    this.refreshCodexUsage({ force: true });
    if (!this.codexInterval) {
      const ownerWindow = this.containerEl.ownerDocument.defaultView || window;
      this.codexInterval = this.registerInterval(
        ownerWindow.setInterval(() => {
          this.refreshCodexUsage();
        }, CODEX_USAGE_FALLBACK_REFRESH_MS)
      );
    }
  }

  async render(options = {}) {
    const container = this.containerEl.children[1];
    container.empty();
    this.resetRenderRefs();
    const root = container.createDiv({ cls: "ganwan-dashboard" });

    if (this.containerEl.clientWidth < 760) {
      root.addClass("ganwan-dashboard-compact");
    }

    const shell = root.createDiv({ cls: "ganwan-dashboard-shell" });
    const model = await this.plugin.loadDashboardModel(this.range, options);
    this.currentModel = model;

    this.renderToolbar(shell, model);
    this.renderTop(shell, model);
    this.renderCodexUsage(shell, model.codexUsage);
    this.renderStats(shell, model);
    this.renderHeatmap(shell, model);
    this.renderBottom(shell, model);
  }

  resetRenderRefs() {
    this.rangeButtons = new Map();
    this.rangeIndexKickerEl = null;
    this.rangeIndexNumberEl = null;
    this.rangeIndexSubEl = null;
    this.dateHeadMetaEl = null;
    this.dateListEl = null;
    this.dateTooltipEl = null;
    this.heatmapMetaEl = null;
    this.statsEl = null;
    this.snapshotStatusEl = null;
    this.heatmapCellEls = new Map();
  }

  registerCodexFocusRefresh() {
    if (this.codexFocusRefreshRegistered) return;
    this.codexFocusRefreshRegistered = true;
    const ownerDocument = this.containerEl.ownerDocument;
    const ownerWindow = ownerDocument.defaultView || window;
    const refresh = () => this.refreshCodexUsage({ force: true, respectCooldown: true });
    this.registerDomEvent(ownerWindow, "focus", refresh);
    this.registerDomEvent(ownerDocument, "visibilitychange", () => {
      if (!ownerDocument.hidden) refresh();
    });
    this.registerEvent(this.app.workspace.on("active-leaf-change", (leaf) => {
      if (leaf?.view === this) refresh();
    }));
  }

  refreshCodexUsage(options = {}) {
    if (!this.codexPanelEl || !this.codexPanelEl.isConnected) return;
    if (options.force && options.respectCooldown) {
      const now = Date.now();
      if (now - this.lastCodexFocusRefreshMs < CODEX_USAGE_FOCUS_REFRESH_COOLDOWN_MS) return;
      this.lastCodexFocusRefreshMs = now;
    }
    this.plugin.refreshCodexUsageInBackground(undefined, { force: Boolean(options.force) });
    this.plugin.refreshCodexQuotaInBackground({ force: Boolean(options.force) });
  }

  updateCodexUsage(usage) {
    if (!this.codexPanelEl || !this.codexPanelEl.isConnected) return;
    if (this.currentModel) this.currentModel.codexUsage = usage;
    this.codexPanelEl.empty();
    this.renderCodexUsageContent(this.codexPanelEl, usage);
  }

  async updateRange(rangeId) {
    if (this.range === rangeId) return;
    this.range = rangeId;
    this.updateRangeButtons();
    const model = await this.plugin.loadDashboardRangeModel(
      this.range,
      this.currentModel?.codexUsage || this.plugin.getCachedCodexUsage()
    );
    this.currentModel = model;
    await this.updateRangePanels(model);
  }

  async refreshLiveDashboard() {
    const model = await this.plugin.loadDashboardRangeModel(
      this.range,
      this.currentModel?.codexUsage || this.plugin.getCachedCodexUsage(),
      { skipSnapshotRefresh: true }
    );
    this.currentModel = model;
    await this.updateRangePanels(model);
  }

  updateRangeButtons() {
    for (const [rangeId, button] of this.rangeButtons.entries()) {
      const active = rangeId === this.range;
      button.classList.toggle("is-active", active);
      button.setAttr("aria-pressed", active ? "true" : "false");
    }
  }

  async updateRangePanels(model) {
    if (!this.rangeIndexNumberEl || !this.rangeIndexSubEl || !this.dateListEl || !this.heatmapMetaEl) {
      await this.render();
      return;
    }
    if (this.rangeIndexKickerEl) this.rangeIndexKickerEl.setText(model.range.title);
    this.renderSnapshotStatus(model.snapshot);
    this.rangeIndexNumberEl.setText(formatNumber(model.range.updateCount));
    this.rangeIndexSubEl.setText(
      `${model.range.note}总更新 · 右侧按日期展开 · 共 ${formatNumber(model.stats.notes)} 篇笔记`
    );
    if (this.dateHeadMetaEl) this.dateHeadMetaEl.setText(`${model.range.note} · 每日更新数`);
    this.dateListEl.empty();
    this.dateListEl.setAttr("aria-label", `${model.range.note}每日更新数`);
    this.dateListEl.classList.toggle("is-dense", model.range.days.length > 14);
    const max = Math.max(...model.range.days.map((day) => day.count), 1);
    model.range.days.forEach((day) => this.renderDateRow(this.dateListEl, day, max));
    this.heatmapMetaEl.setText(
      `365 天视图 · 当前范围 ${formatNumber(model.range.updateCount)} 次更新 · ${model.heatmap.rangeLabel}`
    );
    this.updateHeatmapCells(model.heatmap);
    if (this.statsEl) {
      this.statsEl.empty();
      this.renderStatCards(this.statsEl, model);
    }
  }

  updateHeatmapCells(heatmap) {
    for (const cell of heatmap.cells) {
      const button = this.heatmapCellEls.get(cell.date);
      if (!button) continue;
      button.dataset.count = String(cell.count);
      button.className = `ganwan-dashboard-cell ${cell.level > 0 ? `is-level-${cell.level}` : ""}`;
      button.setAttr("aria-label", `${cell.date}, ${cell.count} 篇笔记更新`);
    }
  }

  renderToolbar(parent, model) {
    const toolbar = parent.createDiv({ cls: "ganwan-dashboard-toolbar" });
    const brand = toolbar.createDiv({ cls: "ganwan-dashboard-brand" });
    brand.createDiv({ cls: "ganwan-dashboard-mark", text: "∞", attr: { "aria-hidden": "true" } });
    const titleWrap = brand.createDiv();
    titleWrap.createDiv({ cls: "ganwan-dashboard-kicker", text: "敢玩 Obsidian 系统" });
    titleWrap.createDiv({ cls: "ganwan-dashboard-title", text: "应无所住，而生其心" });

    const segmented = toolbar.createDiv({ cls: "ganwan-dashboard-segmented", attr: { "aria-label": "时间范围" } });
    RANGE_OPTIONS.forEach((range) => {
      const button = segmented.createEl("button", {
        cls: `ganwan-dashboard-button ${this.range === range.id ? "is-active" : ""}`,
        text: range.label,
        attr: { type: "button", "aria-pressed": this.range === range.id ? "true" : "false" },
      });
      this.rangeButtons.set(range.id, button);
      this.registerDomEvent(button, "click", () => {
        this.updateRange(range.id);
      });
    });
    this.snapshotStatusEl = toolbar.createDiv({ cls: "ganwan-dashboard-sync-status" });
    this.renderSnapshotStatus(model.snapshot);
  }

  renderSnapshotStatus(snapshot) {
    if (!this.snapshotStatusEl) return;
    const stale = Boolean(snapshot?.stale);
    this.snapshotStatusEl.classList.toggle("is-stale", stale);
    this.snapshotStatusEl.classList.toggle("is-current", !stale);
    this.snapshotStatusEl.setText(
      stale ? `静态数据 ${snapshot?.ageText || "未知"} · 待刷新` : `静态数据 ${snapshot?.ageText || "未知"}`
    );
  }

  renderTop(parent, model) {
    const grid = parent.createDiv({ cls: "ganwan-dashboard-top-grid" });
    const index = grid.createDiv({ cls: "ganwan-dashboard-panel ganwan-dashboard-index" });
    this.rangeIndexKickerEl = index.createDiv({ cls: "ganwan-dashboard-kicker", text: model.range.title });
    this.rangeIndexNumberEl = index.createDiv({ cls: "ganwan-dashboard-index-number", text: formatNumber(model.range.updateCount) });
    this.rangeIndexSubEl = index.createDiv({
      cls: "ganwan-dashboard-index-sub",
      text: `${model.range.note}总更新 · 右侧按日期展开 · 共 ${formatNumber(model.stats.notes)} 篇笔记`,
    });

    this.renderDatePulse(grid, model);
  }

  renderDatePulse(parent, model) {
    const panel = parent.createDiv({ cls: "ganwan-dashboard-panel ganwan-dashboard-date-panel" });
    const head = panel.createDiv({ cls: "ganwan-dashboard-date-head" });
    head.createDiv({ cls: "ganwan-dashboard-kicker", text: "日期分布" });
    this.dateHeadMetaEl = head.createSpan({ text: `${model.range.note} · 每日更新数` });
    const list = panel.createDiv({
      cls: `ganwan-dashboard-date-list ${model.range.days.length > 14 ? "is-dense" : ""}`,
      attr: { "aria-label": `${model.range.note}每日更新数` },
    });
    this.dateListEl = list;
    this.bindDateListEvents(list);
    this.dateTooltipEl = panel.createDiv({
      cls: "ganwan-dashboard-date-tooltip",
      attr: { "aria-hidden": "true" },
    });
    const max = Math.max(...model.range.days.map((day) => day.count), 1);
    model.range.days.forEach((day) => this.renderDateRow(list, day, max));
  }

  renderDateRow(parent, day, max) {
    const row = parent.createEl("button", {
      cls: "ganwan-dashboard-date-row",
      attr: {
        type: "button",
        "data-date": day.date,
        "data-count": String(day.count),
      },
    });
    row.createDiv({ cls: "ganwan-dashboard-date-label", text: day.label });
    const track = row.createDiv({ cls: "ganwan-dashboard-bar-track" });
    track.createDiv({
      cls: "ganwan-dashboard-bar-fill",
      attr: { style: `width:${day.count > 0 ? Math.max(4, Math.round((day.count / max) * 100)) : 0}%` },
    });
    row.createDiv({ cls: "ganwan-dashboard-bar-value", text: formatNumber(day.count) });
  }

  bindDateListEvents(list) {
    this.registerDomEvent(list, "click", (event) => {
      const row = this.getDateRowFromEvent(event, list);
      if (!row) return;
      this.openDateDetails(row.dataset.date);
    });
    this.registerDomEvent(list, "pointerover", (event) => {
      const row = this.getDateRowFromEvent(event, list);
      if (!row || row.contains(event.relatedTarget)) return;
      this.showDateTooltip(row);
    });
    this.registerDomEvent(list, "pointerout", (event) => {
      const row = this.getDateRowFromEvent(event, list);
      if (!row || row.contains(event.relatedTarget)) return;
      this.hideDateTooltip();
    });
    this.registerDomEvent(list, "focusin", (event) => {
      const row = this.getDateRowFromEvent(event, list);
      if (row) this.showDateTooltip(row);
    });
    this.registerDomEvent(list, "focusout", (event) => {
      const row = this.getDateRowFromEvent(event, list);
      if (!row || row.contains(event.relatedTarget)) return;
      this.hideDateTooltip();
    });
  }

  getDateRowFromEvent(event, list) {
    const target = event.target;
    if (!target || !target.closest) return null;
    const row = target.closest(".ganwan-dashboard-date-row");
    if (!row || !list.contains(row)) return null;
    return row;
  }

  showDateTooltip(row) {
    if (!this.dateTooltipEl || !row?.dataset?.date) return;
    const overview = this.plugin.getDateFileOverview(row.dataset.date);
    const rowCount = Number(row.dataset.count || overview.total || 0);
    this.dateTooltipEl.empty();
    this.dateTooltipEl.createDiv({ cls: "ganwan-dashboard-date-tooltip-title", text: overview.label });
    const metrics = this.dateTooltipEl.createDiv({ cls: "ganwan-dashboard-date-tooltip-metrics" });
    [
      ["每日更新数", rowCount],
      ["新建文件", overview.created.length],
      ["更新文件", overview.updated.length],
    ].forEach(([label, value]) => {
      const metric = metrics.createDiv();
      metric.createSpan({ text: label });
      metric.createEl("strong", { text: formatNumber(value) });
    });
    const recent = overview.all.slice(0, 3);
    if (recent.length) {
      const list = this.dateTooltipEl.createDiv({ cls: "ganwan-dashboard-date-tooltip-list" });
      list.createDiv({ cls: "ganwan-dashboard-date-tooltip-section", text: "最近文件" });
      recent.forEach((item) => {
        list.createDiv({ cls: "ganwan-dashboard-date-tooltip-file", text: item.name });
      });
    } else {
      this.dateTooltipEl.createDiv({ cls: "ganwan-dashboard-date-tooltip-empty", text: "当天暂无 Markdown 文件更新。" });
    }
    this.positionDateTooltip(row);
    this.dateTooltipEl.addClass("is-visible");
    this.dateTooltipEl.setAttr("aria-hidden", "false");
  }

  positionDateTooltip(row) {
    if (!this.dateTooltipEl) return;
    const panel = row.closest(".ganwan-dashboard-date-panel");
    if (!panel) return;
    const panelRect = panel.getBoundingClientRect();
    const rowRect = row.getBoundingClientRect();
    const width = 286;
    const height = this.dateTooltipEl.offsetHeight || 160;
    const left = clamp(rowRect.right - panelRect.left - width, 12, Math.max(12, panelRect.width - width - 12));
    let rawTop = rowRect.top - panelRect.top + rowRect.height + 8;
    if (rawTop + height > panelRect.height - 10) rawTop = rowRect.top - panelRect.top - height - 8;
    const top = clamp(rawTop, 12, Math.max(12, panelRect.height - height - 12));
    this.dateTooltipEl.style.left = `${left}px`;
    this.dateTooltipEl.style.top = `${top}px`;
  }

  hideDateTooltip() {
    if (!this.dateTooltipEl) return;
    this.dateTooltipEl.removeClass("is-visible");
    this.dateTooltipEl.setAttr("aria-hidden", "true");
  }

  openDateDetails(date) {
    if (!date) return;
    this.hideDateTooltip();
    new GanwanDateDetailModal(this.app, this.plugin, date).open();
  }

  renderStats(parent, model) {
    const stats = parent.createDiv({ cls: "ganwan-dashboard-stats" });
    this.statsEl = stats;
    this.renderStatCards(stats, model);
  }

  renderStatCards(parent, model) {
    const inboxRows = this.plugin.getFolderFileRows("01.Inbox", 6);
    this.renderStat(parent, "收件箱待处理", model.stats.inbox, model.knowledgeHealth.inbox?.label || "临时输入可控", "", "green", traySvg(), false, {
      preview: inboxRows.slice(0, 3).map((row) => row.name),
      onOpen: () => this.openDrilldown(this.buildInboxDrilldown()),
    });
    this.renderStat(parent, "未完成待办", model.todo.open, "来自项目待办与会议纪要", "", "amber", traySvg(), true, {
      preview: (model.todo.focus || []).slice(0, 3).map((item) => item.text),
      onOpen: () => this.openDrilldown(this.buildTodoDrilldown(model)),
    });
    this.renderStat(parent, "发芽种子", model.stats.sproutSeeds, `已形成 ${model.stats.sproutReports} 份发芽报告`, "", "orange", nodesSvg(), false, {
      preview: (model.sprout.latestReports || []).slice(0, 3).map((item) => item.name),
      onOpen: () => this.openDrilldown(this.buildSproutDrilldown(model)),
    });
    this.renderStat(parent, "自动化", model.stats.activeAutomations, "日志 / 发芽 / 体检 / 工具检查", "", "blue", flowSvg(), false, {
      preview: (model.automations || []).slice(0, 3).map((item) => `${item.label} · ${formatStatus(item.status)}`),
      onOpen: () => this.openDrilldown(this.buildAutomationDrilldown(model)),
    });
  }

  renderCodexUsage(parent, usage) {
    const panel = parent.createDiv({ cls: "ganwan-dashboard-panel ganwan-dashboard-codex" });
    this.codexPanelEl = panel;
    this.renderCodexUsageContent(panel, usage);
  }

  renderCodexUsageContent(panel, usage) {
    const header = panel.createDiv({ cls: "ganwan-dashboard-codex-head" });
    const title = header.createDiv();
    title.createDiv({ cls: "ganwan-dashboard-kicker", text: "Codex 用量" });
    title.createDiv({ cls: "ganwan-dashboard-codex-title", text: "Token 与额度窗口" });
    const scanText = usage?.scan && Number.isFinite(usage.scan.durationMs)
      ? ` · ${usage.scan.durationMs}ms`
      : "";
    const readMode = usage?.scan?.cacheHits > 0
      ? usage.scan.filesParsed > 0
        ? "增量读取"
        : "索引读取"
      : "本地读取";
    const meta = header.createDiv({
      cls: "ganwan-dashboard-panel-meta",
      text: usage?.available
        ? `${readMode} ${usage.sourceRootDisplay || "~/.codex/sessions"} · 更新于 ${usage.generatedAt}${scanText}`
        : usage?.message || "未读取到 Codex session 数据",
    });
    if (usage?.scan) {
      meta.setAttr(
        "title",
        `发现 ${usage.scan.filesDiscovered || 0} 个文件，解析 ${usage.scan.filesParsed || 0} 个，缓存 ${usage.scan.cacheHits || 0} 个，读取 ${formatFileSize(usage.scan.bytesRead || 0)}`
      );
    }

    if (!usage?.available) {
      const empty = panel.createDiv({ cls: "ganwan-dashboard-codex-empty" });
      empty.createDiv({ cls: "ganwan-dashboard-codex-empty-title", text: "暂无 Codex 数据" });
      empty.createDiv({
        cls: "ganwan-dashboard-row-sub",
        text: usage?.message || "打开 Codex 产生一次对话后，这里会自动显示本地 token 与额度快照。",
      });
      return;
    }

    const grid = panel.createDiv({ cls: "ganwan-dashboard-codex-grid" });
    this.renderCodexQuota(grid, usage);
    this.renderCodexTokenSummary(grid, usage);
    this.renderCodexRecent(grid, usage);
  }

  renderCodexQuota(parent, usage) {
    const card = parent.createDiv({ cls: "ganwan-dashboard-codex-card ganwan-dashboard-codex-quota" });
    const quota = usage.quota || {};
    const weekly = buildCodexWeeklyQuotaViewModel(quota);
    card.createDiv({ cls: "ganwan-dashboard-kicker", text: "周剩余额度" });
    if (weekly.available) {
      const body = card.createDiv({ cls: "ganwan-dashboard-codex-quota-body" });
      this.renderCodexRing(body, weekly, "1w", "var(--gd-green)");
      this.renderCodexQuotaFacts(body, weekly);
    } else {
      const empty = card.createDiv({ cls: "ganwan-dashboard-codex-quota-empty" });
      empty.createDiv({ cls: "ganwan-dashboard-codex-quota-empty-title", text: "周额度暂不可用" });
      empty.createDiv({ cls: "ganwan-dashboard-codex-quota-empty-note", text: "等待 Codex 返回新的周额度数据" });
    }
    const observedAgeMs = quota.observedAtMs
      ? Math.max(0, Date.now() - quota.observedAtMs)
      : quota.observedAgeMs;
    const stale = observedAgeMs == null || observedAgeMs >= CODEX_RATE_LIMIT_STALE_MS;
    const observedAgeText = observedAgeMs == null ? "--" : humanDuration(observedAgeMs, true);
    const meta = card.createDiv({ cls: `ganwan-dashboard-codex-meta${stale ? " is-stale" : ""}` });
    const staleText = stale ? " · 观测较旧" : "";
    const sourceText = quota.sourceLabel || (quota.source === "rpc" ? "实时额度" : "日志观测");
    meta.createSpan({ text: `显示剩余 · ${sourceText} ${observedAgeText}${staleText} · ${quota.selectedLimitId || "codex"}` });
  }

  renderCodexRing(parent, window, fallbackLabel, color) {
    const hasWindow = Number.isFinite(Number(window?.usedPercent));
    const used = hasWindow ? clamp(Number(window.usedPercent), 0, 100) : 0;
    const remaining = hasWindow ? clamp(100 - used, 0, 100) : 0;
    const ringColor = hasWindow ? codexRemainingColor(remaining) : color;
    const item = parent.createDiv({ cls: "ganwan-dashboard-codex-ring-item" });
    const ring = item.createDiv({
      cls: "ganwan-dashboard-codex-ring",
      attr: { style: `--ring-angle:${remaining * 3.6}deg;--ring-color:${ringColor};` },
    });
    const core = ring.createDiv({ cls: "ganwan-dashboard-codex-ring-core" });
    core.createDiv({ cls: "ganwan-dashboard-codex-ring-label", text: window?.label || fallbackLabel });
    core.createDiv({ cls: "ganwan-dashboard-codex-ring-value", text: hasWindow ? formatPercent(remaining) : "--%" });
  }

  renderCodexQuotaFacts(parent, weekly) {
    const facts = parent.createDiv({ cls: "ganwan-dashboard-codex-quota-facts" });
    const usedFact = facts.createDiv({ cls: "ganwan-dashboard-codex-quota-fact" });
    usedFact.createDiv({ cls: "ganwan-dashboard-codex-quota-fact-label", text: "本周已用" });
    usedFact.createDiv({ cls: "ganwan-dashboard-codex-quota-fact-value", text: formatPercent(weekly.usedPercent) });
    const resetFact = facts.createDiv({ cls: "ganwan-dashboard-codex-quota-fact" });
    resetFact.createDiv({ cls: "ganwan-dashboard-codex-quota-fact-label", text: "额度重置" });
    resetFact.createDiv({
      cls: "ganwan-dashboard-codex-quota-fact-value is-muted",
      text: weekly.resetText,
    });
  }

  renderCodexTokenSummary(parent, usage) {
    const card = parent.createDiv({ cls: "ganwan-dashboard-codex-card ganwan-dashboard-codex-tokens" });
    card.createDiv({ cls: "ganwan-dashboard-kicker", text: "今日 Token" });
    card.createDiv({
      cls: "ganwan-dashboard-codex-token-total",
      text: formatCompactNumber(usage.today?.totalTokens || 0),
    });
    card.createDiv({
      cls: "ganwan-dashboard-codex-token-note",
      text: `7 天 ${formatCompactNumber(usage.last7?.totalTokens || 0)} · 30 天 ${formatCompactNumber(usage.last30?.totalTokens || 0)}`,
    });
    const metrics = card.createDiv({ cls: "ganwan-dashboard-codex-metrics" });
    [
      ["Input", usage.today?.inputTokens || 0],
      ["Cache", usage.today?.cachedInputTokens || 0],
      ["Output", usage.today?.outputTokens || 0],
      ["Reasoning", usage.today?.reasoningOutputTokens || 0],
    ].forEach(([label, value]) => {
      const metric = metrics.createDiv({ cls: "ganwan-dashboard-codex-metric" });
      metric.createSpan({ text: label });
      metric.createEl("strong", { text: formatCompactNumber(value) });
    });
    card.createDiv({
      cls: "ganwan-dashboard-codex-cache",
      text: `Cache hit ${formatPercent((usage.today?.cacheHitRate || 0) * 100)}`,
    });
  }

  renderCodexRecent(parent, usage) {
    const card = parent.createDiv({ cls: "ganwan-dashboard-codex-card ganwan-dashboard-codex-recent" });
    card.createDiv({ cls: "ganwan-dashboard-kicker", text: "最近一次" });
    const recent = usage.recentEvent;
    if (!recent) {
      card.createDiv({ cls: "ganwan-dashboard-row-sub", text: "暂无 token_count 事件。" });
      return;
    }
    card.createDiv({ cls: "ganwan-dashboard-codex-recent-total", text: `+${formatCompactNumber(recent.totalTokens)}` });
    card.createDiv({ cls: "ganwan-dashboard-codex-token-note", text: `${recent.timeText} · ${recent.project || "Codex session"}` });
    const list = card.createDiv({ cls: "ganwan-dashboard-codex-projects" });
    usage.topProjects.slice(0, 3).forEach((project) => {
      const row = list.createDiv({ cls: "ganwan-dashboard-codex-project" });
      row.createSpan({ text: project.name });
      row.createEl("strong", { text: formatCompactNumber(project.totalTokens) });
    });
  }

  renderStat(parent, label, value, note, fallbackNote, color, svg, small = false, options = {}) {
    const colors = {
      green: ["var(--gd-green)", "rgba(120,217,151,0.22)"],
      amber: ["var(--gd-amber)", "rgba(242,195,107,0.2)"],
      orange: ["var(--gd-orange)", "rgba(239,138,94,0.23)"],
      blue: ["var(--gd-blue)", "rgba(149,204,255,0.2)"],
    };
    const [cardColor, glow] = colors[color];
    const card = parent.createDiv({
      cls: `ganwan-dashboard-panel ganwan-dashboard-stat ${options.onOpen ? "ganwan-dashboard-drill-card" : ""}`,
      attr: options.onOpen
        ? { style: `--card-color:${cardColor};--card-glow:${glow};`, role: "button", tabindex: "0" }
        : { style: `--card-color:${cardColor};--card-glow:${glow};` },
    });
    if (options.onOpen) {
      this.registerDomEvent(card, "click", options.onOpen);
      this.registerDomEvent(card, "keydown", (event) => this.handleKeyboardOpen(event, options.onOpen));
    }
    card.createDiv({ cls: "ganwan-dashboard-kicker", text: label });
    card.createDiv({ cls: `ganwan-dashboard-stat-value ${small ? "is-small" : ""}`, text: formatNumber(value) });
    card.createDiv({ cls: "ganwan-dashboard-stat-note", text: note || fallbackNote });
    if (options.preview?.length) {
      const preview = card.createDiv({ cls: "ganwan-dashboard-drill-preview" });
      preview.createDiv({ cls: "ganwan-dashboard-drill-preview-title", text: "预览" });
      options.preview.slice(0, 3).forEach((item) => preview.createDiv({ text: item }));
    }
    const icon = card.createDiv({ cls: "ganwan-dashboard-stat-icon", attr: { "aria-hidden": "true" } });
    icon.innerHTML = svg;
  }

  openDrilldown(detail) {
    new GanwanDrilldownModal(this.app, this.plugin, detail).open();
  }

  buildInboxDrilldown() {
    const rows = this.plugin.getFolderFileRows("01.Inbox", 200);
    return buildFileDrilldown({
      title: "收件箱待处理",
      kicker: "数据详情",
      chips: [["文件", rows.length], ["位置", "01.Inbox"]],
      rows,
    });
  }

  buildProjectDrilldown(project) {
    const folder = `03.项目/${project.name}`;
    const rows = this.plugin.getFolderFileRows(folder, 300);
    return buildFileDrilldown({
      title: project.name,
      kicker: "活跃项目",
      chips: [["更新", project.rangeUpdates || project.updated7d || 0], ["笔记", project.count || rows.length], ["状态", project.levelText || formatStatus(project.level)]],
      rows,
    });
  }

  buildTodoDrilldown(model) {
    const rows = (model.todo.focus || []).map((item) => ({
      title: item.text,
      source: item.name || "",
      path: item.rel,
      parent: item.parent || "",
      line: item.line ? String(item.line) : "",
      priority: "待办",
    }));
    return {
      kicker: "数据详情",
      title: "未完成待办",
      chips: [["打开", model.todo.open || rows.length], ["抽样", rows.length]],
      layout: "todo",
      columns: [
        { key: "priority", label: "类型" },
        { key: "title", label: "待办" },
        { key: "source", label: "来源" },
        { key: "parent", label: "路径" },
        { key: "line", label: "行" },
      ],
      rows,
    };
  }

  buildSproutDrilldown(model) {
    const reports = model.sprout.latestReports || [];
    const rows = reports.map((item) => ({
      title: item.name,
      path: item.rel,
      parent: item.parent || "",
      time: item.time || "",
      age: item.age || "",
      type: "报告",
    }));
    const statuses = model.sprout.statuses || {};
    Object.entries(statuses).forEach(([status, count]) => {
      rows.push({
        title: status,
        type: "状态",
        parent: "05.🌱发芽",
        time: formatNumber(count),
        age: "",
      });
    });
    return {
      kicker: "数据详情",
      title: "发芽种子",
      chips: [["种子", model.stats.sproutSeeds], ["报告", model.stats.sproutReports], ["待确认", model.sprout.awaitingUserConfirmation || 0]],
      columns: [
        { key: "type", label: "类型" },
        { key: "title", label: "名称" },
        { key: "parent", label: "路径" },
        { key: "time", label: "时间/数量" },
        { key: "age", label: "距今" },
      ],
      rows,
    };
  }

  buildAutomationDrilldown(model) {
    const rows = (model.automations || []).map((item) => ({
      title: item.label,
      type: item.kind || "",
      schedule: item.schedule || "",
      status: formatStatus(item.status),
      id: item.id || "",
    }));
    return {
      kicker: "数据详情",
      title: "自动化",
      chips: [["运行中", model.stats.activeAutomations], ["总数", rows.length]],
      layout: "automation",
      columns: [
        { key: "status", label: "状态" },
        { key: "title", label: "名称" },
        { key: "type", label: "类型" },
        { key: "schedule", label: "频率" },
        { key: "id", label: "ID" },
      ],
      rows,
    };
  }

  renderHeatmap(parent, model) {
    const panel = parent.createDiv({ cls: "ganwan-dashboard-panel ganwan-dashboard-heatmap" });
    const head = panel.createDiv({ cls: "ganwan-dashboard-panel-head" });
    head.createDiv({ cls: "ganwan-dashboard-kicker", text: "年度活动热力图" });
    this.heatmapMetaEl = head.createDiv({
      cls: "ganwan-dashboard-panel-meta",
      text: `365 天视图 · 当前范围 ${formatNumber(model.range.updateCount)} 次更新 · ${model.heatmap.rangeLabel}`,
    });
    const tooltip = panel.createDiv({
      cls: "ganwan-dashboard-heat-tooltip",
      attr: { role: "status", "aria-live": "polite" },
    });

    const wrap = panel.createDiv({ cls: "ganwan-dashboard-heatmap-wrap" });
    const days = wrap.createDiv({ cls: "ganwan-dashboard-days", attr: { "aria-hidden": "true" } });
    ["日", "一", "二", "三", "四", "五", "六"].forEach((day) => days.createSpan({ text: day }));
    const main = wrap.createDiv({ cls: "ganwan-dashboard-heat-main" });
    const months = main.createDiv({ cls: "ganwan-dashboard-months", attr: { "aria-hidden": "true" } });
    model.heatmap.months.forEach((month) => {
      months.createSpan({
        cls: "ganwan-dashboard-month",
        text: month.label,
        attr: { style: `grid-column:${month.week + 1}` },
      });
    });
    const grid = main.createDiv({ cls: "ganwan-dashboard-heat-grid", attr: { role: "grid", "aria-label": "年度活动热力图" } });
    this.heatmapCellEls = new Map();
    model.heatmap.cells.forEach((cell) => {
      const button = grid.createEl("button", {
        cls: `ganwan-dashboard-cell ${cell.level > 0 ? `is-level-${cell.level}` : ""}`,
        attr: {
          type: "button",
          role: "gridcell",
          "aria-label": `${cell.date}, ${cell.count} 篇笔记更新`,
        },
      });
      button.dataset.date = cell.date;
      button.dataset.count = String(cell.count);
      this.heatmapCellEls.set(cell.date, button);
      const getCell = () => ({ date: button.dataset.date || cell.date, count: Number(button.dataset.count || 0) });
      this.registerDomEvent(button, "click", () => {
        const current = getCell();
        this.setToast(`${current.date}: ${current.count} 篇笔记更新`);
      });
      this.registerDomEvent(button, "mouseenter", (event) => this.showHeatTooltip(tooltip, panel, button, getCell(), event));
      this.registerDomEvent(button, "mousemove", (event) => this.showHeatTooltip(tooltip, panel, button, getCell(), event));
      this.registerDomEvent(button, "focus", (event) => this.showHeatTooltip(tooltip, panel, button, getCell(), event));
      this.registerDomEvent(button, "mouseleave", () => tooltip.removeClass("is-visible"));
      this.registerDomEvent(button, "blur", () => tooltip.removeClass("is-visible"));
    });
    const footer = panel.createDiv({ cls: "ganwan-dashboard-heat-footer" });
    footer.createSpan({ text: "按笔记最后修改时间统计，颜色越亮表示当天更新越多。" });
    const legend = footer.createDiv({ cls: "ganwan-dashboard-legend" });
    legend.createSpan({ text: "少" });
    for (let i = 1; i <= 4; i += 1) legend.createEl("i", { cls: `ganwan-dashboard-cell is-level-${i}` });
    legend.createSpan({ text: "多" });
  }

  showHeatTooltip(tooltip, panel, target, cell, event) {
    const panelRect = panel.getBoundingClientRect();
    const targetRect = target.getBoundingClientRect();
    const hasPointer = typeof event.clientX === "number" && typeof event.clientY === "number";
    const rawX = hasPointer ? event.clientX - panelRect.left + 12 : targetRect.left - panelRect.left + targetRect.width / 2;
    const rawY = hasPointer ? event.clientY - panelRect.top + 12 : targetRect.top - panelRect.top - 12;
    const maxX = Math.max(12, panel.clientWidth - 210);
    const maxY = Math.max(12, panel.clientHeight - 46);
    const x = clamp(rawX, 12, maxX);
    const y = clamp(rawY, 12, maxY);
    tooltip.setText(`${cell.date} · ${formatNumber(cell.count)} 篇笔记更新`);
    tooltip.setAttr("style", `left:${x}px;top:${y}px;`);
    tooltip.addClass("is-visible");
  }

  renderBottom(parent, model) {
    const grid = parent.createDiv({ cls: "ganwan-dashboard-bottom-grid" });
    this.renderActionQueue(grid, model);
    const side = grid.createDiv({ cls: "ganwan-dashboard-bottom-side" });
    this.renderProjects(side, model);
    this.renderRuns(side, model);
  }

  renderActionQueue(parent, model) {
    const panel = parent.createDiv({ cls: "ganwan-dashboard-panel ganwan-dashboard-list-panel" });
    panel.createDiv({ cls: "ganwan-dashboard-kicker", text: "优先处理" });
    const actions = model.actions.length ? model.actions : [{ title: "暂无高优先级事项", reason: "当前知识库状态平稳。", priority: "" }];
    actions.slice(0, 4).forEach((action) => {
      this.renderRow(panel, action.title, action.reason || action.nextStep || action.source || "", action.priority || "", false, {
        path: action.source,
      });
    });
  }

  renderProjects(parent, model) {
    const panel = parent.createDiv({ cls: "ganwan-dashboard-panel ganwan-dashboard-list-panel" });
    panel.createDiv({ cls: "ganwan-dashboard-kicker", text: "活跃项目" });
    const list = panel.createDiv({ cls: "ganwan-dashboard-project-mini", attr: { "aria-label": "活跃项目" } });
    model.projects.slice(0, 6).forEach((project) => {
      const card = list.createDiv({
        cls: "ganwan-dashboard-project-card ganwan-dashboard-project-drill",
        attr: { role: "button", tabindex: "0" },
      });
      const open = () => this.openDrilldown(this.buildProjectDrilldown(project));
      this.registerDomEvent(card, "click", open);
      this.registerDomEvent(card, "keydown", (event) => this.handleKeyboardOpen(event, open));
      const head = card.createDiv({ cls: "ganwan-dashboard-project-head" });
      head.createEl("strong", { text: project.name });
      head.createEl("em", { text: project.levelText || formatStatus(project.level || "active") });
      card.createSpan({
        cls: "ganwan-dashboard-project-meta",
        text: `${formatNumber(project.rangeUpdates)} 次更新 · ${project.count || 0} 篇笔记 · 最近：${project.latestName || "无记录"} · ${project.latestAge || ""}`,
      });
    });
  }

  renderRuns(parent, model) {
    const panel = parent.createDiv({ cls: "ganwan-dashboard-panel ganwan-dashboard-list-panel" });
    panel.createDiv({ cls: "ganwan-dashboard-kicker", text: "自动化与最近笔记" });
    model.automations.slice(0, 2).forEach((automation) => {
      this.renderRow(panel, automation.label, `${automation.schedule || ""} · ${automation.kind || ""}`, formatStatus(automation.status), true);
    });
    model.recent.slice(0, 1).forEach((recent) => {
      this.renderRow(panel, `最近：${recent.name}`, `${recent.parent || ""} · ${recent.time || ""}`, recent.age || "", false, {
        path: recent.rel,
      });
    });
    const actions = panel.createDiv({ cls: "ganwan-dashboard-actions" });
    [
      ["重载", "refresh-dashboard"],
      ["收件箱", "open-inbox"],
      ["体检 SOP", "open-health-sop"],
      ["Agent 入口", "open-agent-entry"],
    ].forEach(([label, actionId]) => this.createActionButton(actions, label, actionId, "ganwan-dashboard-action"));
    this.toastEl = panel.createDiv({
      cls: "ganwan-dashboard-toast",
      text: "已就绪。页面读取 data.json、热力图读取 vault 文件时间，只执行白名单动作。",
    });
  }

  renderRow(parent, title, sub, side, complete = false, options = {}) {
    const row = options.path
      ? parent.createDiv({ cls: "ganwan-dashboard-row ganwan-dashboard-row-drill", attr: { role: "button", tabindex: "0" } })
      : parent.createDiv({ cls: "ganwan-dashboard-row" });
    if (options.path) {
      const open = () => this.plugin.openPath(options.path);
      this.registerDomEvent(row, "click", open);
      this.registerDomEvent(row, "keydown", (event) => this.handleKeyboardOpen(event, open));
    }
    const left = row.createDiv();
    left.createDiv({ cls: "ganwan-dashboard-row-title", text: title });
    left.createDiv({ cls: "ganwan-dashboard-row-sub", text: sub });
    row.createDiv({ cls: `ganwan-dashboard-row-side ${complete ? "ganwan-dashboard-complete" : ""}`, text: side });
  }

  handleKeyboardOpen(event, open) {
    if (event.key !== "Enter" && event.key !== " ") return;
    event.preventDefault();
    open();
  }

  createActionButton(parent, label, actionId, extraClass) {
    const button = parent.createEl("button", {
      cls: `ganwan-dashboard-button ${extraClass}`,
      text: label,
      attr: { type: "button", "aria-label": label },
    });
    this.registerDomEvent(button, "click", () => this.plugin.runAction(actionId, this));
    return button;
  }

  setToast(message) {
    if (this.toastEl) this.toastEl.setText(message);
    else new Notice(message);
  }
}

class GanwanDateDetailModal extends Modal {
  constructor(app, plugin, date) {
    super(app);
    this.plugin = plugin;
    this.date = date;
    this.detail = null;
    this.searchInputEl = null;
    this.summaryEl = null;
    this.tableEl = null;
    this.searchTimer = null;
    this.closed = false;
    this.rootEl = null;
    this.detailLoadVersion = 0;
    this.domCleanups = [];
  }

  async onOpen() {
    this.closed = false;
    this.modalEl.addClass("ganwan-dashboard-detail-modal");
    this.contentEl.addClass("ganwan-dashboard-detail-content");
    try {
      this.renderShell();
      this.detail = Object.assign({ summariesLoading: true }, this.plugin.getDateFileOverview(this.date));
      this.renderSummary();
      this.renderTable();
      this.focusContentRoot();
      this.loadSummariesInBackground();
    } catch (error) {
      this.renderFatalError(error);
    }
  }

  onClose() {
    this.closed = true;
    this.domCleanups.forEach((cleanup) => cleanup());
    this.domCleanups = [];
    if (this.searchTimer) {
      const ownerWindow = this.contentEl.ownerDocument.defaultView || window;
      ownerWindow.clearTimeout(this.searchTimer);
      this.searchTimer = null;
    }
    this.contentEl.empty();
  }

  renderShell() {
    this.contentEl.empty();
    const root = this.contentEl.createDiv({ cls: "ganwan-dashboard-detail", attr: { tabindex: "-1" } });
    this.rootEl = root;
    const head = root.createDiv({ cls: "ganwan-dashboard-detail-head" });
    const title = head.createDiv();
    title.createDiv({ cls: "ganwan-dashboard-kicker", text: "数据详情" });
    title.createDiv({ cls: "ganwan-dashboard-detail-title", text: formatDateLabel(this.date) });
    const side = head.createDiv({ cls: "ganwan-dashboard-detail-side" });
    this.summaryEl = side.createDiv({ cls: "ganwan-dashboard-detail-summary" });

    const searchWrap = side.createDiv({ cls: "ganwan-dashboard-detail-search" });
    searchWrap.createSpan({ text: "筛选" });
    this.searchInputEl = searchWrap.createEl("input", {
      attr: {
        type: "search",
        placeholder: "线程 / 文件名 / 路径 / 摘要",
        "aria-label": "搜索线程、文件名、路径或摘要",
      },
    });

    this.tableEl = root.createDiv({ cls: "ganwan-dashboard-detail-table-wrap" });
    this.bindDomEvent(this.searchInputEl, "input", () => {
      const ownerWindow = this.contentEl.ownerDocument.defaultView || window;
      if (this.searchTimer) ownerWindow.clearTimeout(this.searchTimer);
      this.searchTimer = ownerWindow.setTimeout(() => {
        this.searchTimer = null;
        this.renderTable();
      }, 120);
    });
    this.bindDomEvent(this.tableEl, "click", async (event) => {
      const target = event.target;
      if (!target || !target.closest) return;
      const link = target.closest(".ganwan-dashboard-detail-link");
      if (!link) return;
      const filePath = link.dataset.path;
      if (!filePath) return;
      event.preventDefault();
      this.close();
      await this.plugin.openPath(filePath);
    });
  }

  bindDomEvent(target, type, handler) {
    if (!target) return;
    if (typeof this.registerDomEvent === "function") {
      this.registerDomEvent(target, type, handler);
      return;
    }
    target.addEventListener(type, handler);
    this.domCleanups.push(() => target.removeEventListener(type, handler));
  }

  renderFatalError(error) {
    this.contentEl.empty();
    const root = this.contentEl.createDiv({ cls: "ganwan-dashboard-detail ganwan-dashboard-detail-error" });
    root.createDiv({ cls: "ganwan-dashboard-kicker", text: "数据详情" });
    root.createDiv({ cls: "ganwan-dashboard-detail-title", text: formatDateLabel(this.date) });
    root.createDiv({
      cls: "ganwan-dashboard-detail-state",
      text: `表格初始化失败：${error?.message || "未知错误"}`,
    });
  }

  async loadSummariesInBackground() {
    const version = this.detailLoadVersion + 1;
    this.detailLoadVersion = version;
    try {
      const detail = await this.plugin.loadDateFileDetails(this.date);
      if (this.closed || version !== this.detailLoadVersion) return;
      this.detail = Object.assign({ summariesLoading: false }, detail);
      this.renderSummary();
      this.renderTable();
    } catch {
      if (!this.closed && version === this.detailLoadVersion && this.detail) {
        this.detail = Object.assign({}, this.detail, { summariesLoading: false, summariesFailed: true });
        this.renderTable();
      }
    }
  }

  focusContentRoot() {
    if (!this.rootEl) return;
    const ownerWindow = this.contentEl.ownerDocument.defaultView || window;
    ownerWindow.setTimeout(() => {
      if (!this.closed && this.rootEl) this.rootEl.focus({ preventScroll: true });
    }, 0);
  }

  renderSummary() {
    if (!this.summaryEl || !this.detail) return;
    this.summaryEl.empty();
    [
      ["全部", this.detail.total],
      ["新建", this.detail.created.length],
      ["更新", this.detail.updated.length],
    ].forEach(([label, value]) => {
      const chip = this.summaryEl.createDiv({ cls: "ganwan-dashboard-detail-chip" });
      chip.createSpan({ text: label });
      chip.createEl("strong", { text: formatNumber(value) });
    });
    if (this.detail.summariesLoading) {
      const chip = this.summaryEl.createDiv({ cls: "ganwan-dashboard-detail-chip is-muted" });
      chip.createSpan({ text: "摘要" });
      chip.createEl("strong", { text: "读取中" });
    }
  }

  renderLoading() {
    if (!this.tableEl) return;
    this.tableEl.empty();
    const loading = this.tableEl.createDiv({ cls: "ganwan-dashboard-detail-loading" });
    loading.createDiv();
    loading.createDiv();
    loading.createDiv();
    this.tableEl.createDiv({ cls: "ganwan-dashboard-detail-state", text: "正在读取当天文件摘要..." });
  }

  renderError() {
    if (!this.tableEl) return;
    this.tableEl.empty();
    this.tableEl.createDiv({ cls: "ganwan-dashboard-detail-state", text: "读取当天文件详情失败。" });
  }

  renderTable() {
    if (!this.tableEl || !this.detail) return;
    const query = String(this.searchInputEl?.value || "").trim().toLowerCase();
    const rows = this.detail.all.filter((item) => this.matchesQuery(item, query));
    this.tableEl.empty();
    if (!rows.length) {
      this.tableEl.createDiv({ cls: "ganwan-dashboard-detail-state", text: query ? "没有匹配的文件。" : "当天暂无 Markdown 文件更新。" });
      return;
    }

    const table = this.tableEl.createEl("table", { cls: "ganwan-dashboard-detail-table" });
    const thead = table.createEl("thead");
    const headRow = thead.createEl("tr");
    ["时间", "类型", "线程", "文件名", "路径", "摘要"].forEach((label) => headRow.createEl("th", { text: label }));

    const tbody = table.createEl("tbody");
    rows.forEach((item) => {
      const row = tbody.createEl("tr");
      row.createEl("td", { text: item.time });
      const typeCell = row.createEl("td");
      typeCell.createSpan({
        cls: `ganwan-dashboard-detail-type ${item.type === "created" ? "is-created" : "is-updated"}`,
        text: item.type === "created" ? "新建" : "更新",
      });
      row.createEl("td", {
        cls: `ganwan-dashboard-detail-thread${!item.thread || item.thread === "--" ? " is-unconfirmed" : ""}`,
        text: item.thread || "--",
        attr: { title: item.thread && item.thread !== "--" ? item.thread : "未发现可确认的 Codex 修改记录" },
      });
      const nameCell = row.createEl("td");
      nameCell.createEl("button", {
        cls: "ganwan-dashboard-detail-link",
        text: item.name,
        attr: {
          type: "button",
          "data-path": item.path,
          "aria-label": `打开 ${item.name}`,
        },
      });
      row.createEl("td", { cls: "ganwan-dashboard-detail-path", text: item.parent || "/" });
      row.createEl("td", { cls: "ganwan-dashboard-detail-abstract", text: this.getSummaryText(item) });
    });
  }

  getSummaryText(item) {
    if (item.summary) return item.summary;
    if (this.detail?.summariesFailed) return "摘要读取失败，点击文件名可直接打开。";
    if (this.detail?.summariesLoading) return "摘要读取中...";
    return "暂无可提取摘要。";
  }

  matchesQuery(item, query) {
    if (!query) return true;
    return [item.thread, item.name, item.path, item.parent, item.summary]
      .some((value) => String(value || "").toLowerCase().includes(query));
  }
}

class GanwanDrilldownModal extends Modal {
  constructor(app, plugin, detail) {
    super(app);
    this.plugin = plugin;
    this.detail = detail || {};
    this.searchInputEl = null;
    this.tableEl = null;
    this.domCleanups = [];
    this.searchTimer = null;
  }

  onOpen() {
    this.modalEl.addClass("ganwan-dashboard-detail-modal");
    this.contentEl.addClass("ganwan-dashboard-detail-content");
    this.render();
  }

  onClose() {
    this.domCleanups.forEach((cleanup) => cleanup());
    this.domCleanups = [];
    if (this.searchTimer) {
      const ownerWindow = this.contentEl.ownerDocument.defaultView || window;
      ownerWindow.clearTimeout(this.searchTimer);
      this.searchTimer = null;
    }
    this.contentEl.empty();
  }

  render() {
    this.contentEl.empty();
    const root = this.contentEl.createDiv({ cls: "ganwan-dashboard-detail" });
    const head = root.createDiv({ cls: "ganwan-dashboard-detail-head" });
    const title = head.createDiv();
    title.createDiv({ cls: "ganwan-dashboard-kicker", text: this.detail.kicker || "数据详情" });
    title.createDiv({ cls: "ganwan-dashboard-detail-title", text: this.detail.title || "详情" });

    const side = head.createDiv({ cls: "ganwan-dashboard-detail-side" });
    const summary = side.createDiv({ cls: "ganwan-dashboard-detail-summary" });
    (this.detail.chips || [["记录", this.detail.rows?.length || 0]]).forEach(([label, value]) => {
      const chip = summary.createDiv({ cls: "ganwan-dashboard-detail-chip" });
      chip.createSpan({ text: label });
      chip.createEl("strong", { text: typeof value === "number" ? formatNumber(value) : String(value || "--") });
    });

    const searchWrap = side.createDiv({ cls: "ganwan-dashboard-detail-search" });
    searchWrap.createSpan({ text: "筛选" });
    this.searchInputEl = searchWrap.createEl("input", {
      attr: {
        type: "search",
        placeholder: "名称 / 路径 / 状态",
      },
    });
    this.tableEl = root.createDiv({ cls: "ganwan-dashboard-detail-table-wrap" });
    this.bindDomEvent(this.searchInputEl, "input", () => {
      const ownerWindow = this.contentEl.ownerDocument.defaultView || window;
      if (this.searchTimer) ownerWindow.clearTimeout(this.searchTimer);
      this.searchTimer = ownerWindow.setTimeout(() => {
        this.searchTimer = null;
        this.renderTable();
      }, 120);
    });
    this.bindDomEvent(this.tableEl, "click", async (event) => {
      const target = event.target;
      if (!target || !target.closest) return;
      const link = target.closest(".ganwan-dashboard-detail-link");
      if (!link?.dataset?.path) return;
      event.preventDefault();
      this.close();
      await this.plugin.openPath(link.dataset.path);
    });
    this.renderTable();
  }

  bindDomEvent(target, type, handler) {
    if (!target) return;
    target.addEventListener(type, handler);
    this.domCleanups.push(() => target.removeEventListener(type, handler));
  }

  renderTable() {
    if (!this.tableEl) return;
    const columns = this.detail.columns || [];
    const query = String(this.searchInputEl?.value || "").trim().toLowerCase();
    const rows = (this.detail.rows || []).filter((row) => this.matchesQuery(row, query));
    this.tableEl.empty();
    if (!rows.length) {
      this.tableEl.createDiv({ cls: "ganwan-dashboard-detail-state", text: query ? "没有匹配记录。" : "暂无记录。" });
      return;
    }
    const layoutClass = this.detail.layout ? ` is-layout-${this.detail.layout}` : "";
    const table = this.tableEl.createEl("table", { cls: `ganwan-dashboard-detail-table ganwan-dashboard-drill-table${layoutClass}` });
    const thead = table.createEl("thead");
    const headRow = thead.createEl("tr");
    columns.forEach((column) => headRow.createEl("th", { text: column.label }));
    const tbody = table.createEl("tbody");
    rows.forEach((item) => {
      const row = tbody.createEl("tr");
      columns.forEach((column) => {
        const cell = row.createEl("td");
        const value = this.cellText(item, column.key);
        if (item.path && (column.key === "name" || column.key === "title")) {
          cell.createEl("button", {
            cls: "ganwan-dashboard-detail-link",
            text: value || "打开",
            attr: { type: "button", "data-path": item.path },
          });
        } else {
          cell.setText(value || "--");
        }
      });
    });
  }

  cellText(item, key) {
    return String(item?.[key] ?? "");
  }

  matchesQuery(item, query) {
    if (!query) return true;
    return Object.values(item || {}).some((value) => String(value || "").toLowerCase().includes(query));
  }
}

function codexWorkerMain() {
  const Module = require("module");
  const originalLoad = Module._load;
  Module._load = function load(request, parent, isMain) {
    if (request !== "obsidian") return originalLoad.call(this, request, parent, isMain);
    class EmptyObsidianClass {}
    return {
      ItemView: EmptyObsidianClass,
      Modal: EmptyObsidianClass,
      Notice: EmptyObsidianClass,
      Platform: { isDesktopApp: true },
      Plugin: EmptyObsidianClass,
      TFile: EmptyObsidianClass,
      normalizePath: (value) => String(value || "").replace(/\\\\/g, "/"),
    };
  };

  const PluginClass = require(process.env.GANWAN_CODEX_PLUGIN_PATH);
  Module._load = originalLoad;
  const helpers = PluginClass.__test || {};
  const indexPath = process.env.GANWAN_CODEX_INDEX_PATH || "";
  let indexedRoot = "";
  let fileCache = new Map();

  const ensureIndex = (root) => {
    if (indexedRoot === root) return;
    indexedRoot = root;
    fileCache = helpers.loadCodexFileIndex(indexPath, root);
  };

  const persistIndex = () => {
    if (!indexPath || !indexedRoot) return;
    helpers.saveCodexFileIndex(indexPath, indexedRoot, fileCache);
  };

  const handleMessage = (message) => {
    const { id, type, payload = {} } = message || {};
    try {
      let result;
      if (type === "usage") {
        ensureIndex(payload.root);
        result = helpers.collectCodexUsage(payload.root, payload.now, fileCache);
        if (result.scan?.filesParsed) persistIndex();
      } else if (type === "attributions") {
        ensureIndex(payload.root);
        const attributions = helpers.collectConfirmedThreadAttributions(
          payload.root,
          payload.date,
          payload.items,
          payload.vaultRoot,
          fileCache
        );
        result = [...attributions.entries()];
        persistIndex();
      } else {
        throw new Error(`Unknown Codex worker task: ${type}`);
      }
      process.stdout.write(`${JSON.stringify({ id, result })}\n`);
    } catch (error) {
      process.stdout.write(`${JSON.stringify({ id, error: error?.message || String(error) })}\n`);
    }
  };

  let inputBuffer = "";
  process.stdin.setEncoding("utf8");
  process.stdin.on("data", (chunk) => {
    inputBuffer += chunk;
    let newlineIndex;
    while ((newlineIndex = inputBuffer.indexOf("\n")) >= 0) {
      const line = inputBuffer.slice(0, newlineIndex).trim();
      inputBuffer = inputBuffer.slice(newlineIndex + 1);
      if (!line) continue;
      try {
        handleMessage(JSON.parse(line));
      } catch (error) {
        process.stdout.write(`${JSON.stringify({ id: null, error: error?.message || String(error) })}\n`);
      }
    }
  });
}

function resolveNodeExecutable() {
  const candidates = [
    process.env.GANWAN_NODE_PATH,
    path.join(os.homedir(), ".local", "bin", "node"),
    path.join(os.homedir(), ".hermes", "node", "bin", "node"),
    "/opt/homebrew/bin/node",
    "/usr/local/bin/node",
    "/usr/bin/node",
  ].filter(Boolean);
  return candidates.find((candidate) => fs.existsSync(candidate)) || "node";
}

function resolvePluginEntryPath(vaultBasePath, configDir, pluginId) {
  const configRoot = path.isAbsolute(configDir)
    ? configDir
    : path.join(vaultBasePath, configDir || ".obsidian");
  return path.join(configRoot, "plugins", pluginId, "main.js");
}

function resolveCodexIndexPath(sessionsRoot) {
  return path.join(path.dirname(sessionsRoot), "ganwan-dashboard", "session-index-v1.json");
}

function createCodexWorkerBridge(pluginPath, options = {}) {
  const spawnImpl = options.spawnImpl || spawn;
  const timeoutMs = options.timeoutMs || CODEX_WORKER_TIMEOUT_MS;
  const child = spawnImpl(options.executable || resolveNodeExecutable(), ["-e", `(${codexWorkerMain.toString()})()`], {
    env: {
      ...process.env,
      ELECTRON_RUN_AS_NODE: "1",
      GANWAN_CODEX_PLUGIN_PATH: pluginPath,
      GANWAN_CODEX_INDEX_PATH: options.indexPath || "",
    },
    stdio: ["pipe", "pipe", "pipe"],
  });
  const pending = new Map();
  let nextId = 1;
  let closed = false;
  let outputBuffer = "";
  let stderrBuffer = "";

  const rejectAll = (error) => {
    for (const request of pending.values()) {
      clearTimeout(request.timer);
      request.reject(error);
    }
    pending.clear();
  };

  const handleOutput = (line) => {
    let message;
    try {
      message = JSON.parse(line);
    } catch (_error) {
      return;
    }
    const request = pending.get(message?.id);
    if (!request) return;
    pending.delete(message.id);
    clearTimeout(request.timer);
    if (message.error) request.reject(new Error(message.error));
    else request.resolve(message.result);
  };

  child.stdout.setEncoding("utf8");
  child.stdout.on("data", (chunk) => {
    outputBuffer += chunk;
    let newlineIndex;
    while ((newlineIndex = outputBuffer.indexOf("\n")) >= 0) {
      const line = outputBuffer.slice(0, newlineIndex).trim();
      outputBuffer = outputBuffer.slice(newlineIndex + 1);
      if (line) handleOutput(line);
    }
  });
  child.stderr.setEncoding("utf8");
  child.stderr.on("data", (chunk) => {
    stderrBuffer = `${stderrBuffer}${chunk}`.slice(-4_000);
  });
  child.on("error", (error) => {
    closed = true;
    rejectAll(error);
  });
  child.on("exit", (code, signal) => {
    closed = true;
    const detail = stderrBuffer.trim();
    const reason = signal ? `signal ${signal}` : `code ${code}`;
    rejectAll(new Error(`Codex worker exited with ${reason}${detail ? `: ${detail}` : ""}`));
  });

  return {
    transport: "child_process",
    run(type, payload) {
      if (closed) return Promise.reject(new Error("Codex worker is not available"));
      const id = nextId;
      nextId += 1;
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          pending.delete(id);
          reject(new Error(`Codex worker timed out after ${timeoutMs}ms`));
        }, timeoutMs);
        pending.set(id, { resolve, reject, timer });
        child.stdin.write(`${JSON.stringify({ id, type, payload })}\n`);
      });
    },
    terminate() {
      if (closed) return Promise.resolve();
      closed = true;
      rejectAll(new Error("Codex worker terminated"));
      child.stdin.end();
      child.kill();
      return Promise.resolve();
    },
  };
}

module.exports = class GanwanAgentDashboardPlugin extends Plugin {
  async onload() {
    this.settings = Object.assign({}, DEFAULT_SETTINGS, await this.loadData());
    this.codexUsageCache = null;
    this.codexUsageRefreshPromise = null;
    this.codexFileUsageCache = new Map();
    this.codexWorkerBridge = null;
    this.codexQuotaCache = null;
    this.codexQuotaRefreshPromise = null;
    this.codexQuotaLastError = null;
    this.codexSessionWatcher = null;
    this.codexWatchRefreshTimer = null;
    this.dateOverviewCache = new Map();
    this.fileSummaryCache = new Map();
    this.dashboardModelCache = null;
    this.dashboardRefreshPromise = null;
    this.liveDashboardRefreshTimer = null;
    this.fullViewRefreshTimer = null;
    this.ownerWindow = this.app.workspace.containerEl.ownerDocument.defaultView || window;
    this.registerView(VIEW_TYPE, (leaf) => new GanwanAgentDashboardView(leaf, this));
    this.registerVaultEvents();
    this.registerSnapshotRefreshMonitor();
    this.registerCodexMonitors();
    this.app.workspace.onLayoutReady(() => {
      if (this.settings.refreshOnStartup !== false) {
        this.refreshDashboard({ silent: true }).catch(() => {});
      }
      this.refreshCodexQuotaInBackground({ force: true })
        .then(() => this.refreshCodexUsageInBackground(undefined, { force: true }))
        .catch(() => {});
    });
    this.register(() => {
      this.clearLiveDashboardRefreshTimer();
      this.clearFullViewRefreshTimer();
      this.clearCodexWatchRefreshTimer();
      if (this.codexWorkerBridge) this.codexWorkerBridge.terminate().catch(() => {});
      this.codexWorkerBridge = null;
      if (this.codexSessionWatcher) this.codexSessionWatcher.close();
      this.codexSessionWatcher = null;
    });

    this.addRibbonIcon("layout-dashboard", "打开应无所住，而生其心", () => {
      this.activateView();
    });

    this.addCommand({
      id: "open-agent-dashboard",
      name: "打开应无所住，而生其心",
      callback: () => this.activateView(),
    });

    this.addCommand({
      id: "refresh-dashboard-data",
      name: "刷新仪表盘快照",
      callback: async () => {
        await this.refreshDashboard();
        await this.refreshCodexQuotaInBackground({ force: true });
        await this.refreshCodexUsageInBackground(undefined, { force: true });
      },
    });
  }

  async onunload() {}

  registerVaultEvents() {
    this.registerEvent(this.app.vault.on("create", (file) => this.handleVaultChange(file)));
    this.registerEvent(this.app.vault.on("modify", (file) => this.handleVaultChange(file)));
    this.registerEvent(this.app.vault.on("delete", (file) => this.handleVaultChange(file)));
    this.registerEvent(this.app.vault.on("rename", (file, oldPath) => this.handleVaultChange(file, oldPath)));
  }

  handleVaultChange(file, oldPath = "") {
    const kind = this.dashboardChangeKind(file, oldPath);
    if (!kind) return;
    this.dashboardModelCache = null;
    this.dateOverviewCache.clear();
    this.fileSummaryCache.clear();
    if (kind === "snapshot") {
      this.scheduleFullViewRefresh();
    } else {
      this.scheduleLiveDashboardRefresh();
    }
  }

  registerSnapshotRefreshMonitor() {
    this.registerInterval(this.ownerWindow.setInterval(() => {
      this.checkSnapshotRefresh().catch(() => {});
    }, DASHBOARD_SNAPSHOT_REFRESH_CHECK_MS));
    this.checkSnapshotRefresh().catch(() => {});
  }

  registerCodexMonitors() {
    if (!Platform.isDesktopApp) return;
    this.registerCodexSessionWatcher();
    this.registerInterval(this.ownerWindow.setInterval(() => {
      if (this.app.workspace.getLeavesOfType(VIEW_TYPE).length > 0) {
        this.refreshCodexQuotaInBackground();
      }
    }, CODEX_QUOTA_AUTO_REFRESH_MS));
  }

  registerCodexSessionWatcher() {
    const root = resolveCodexSessionsRoot(this.settings.codexSessionsRoot);
    if (!fs.existsSync(root)) return;
    try {
      this.codexSessionWatcher = fs.watch(root, { recursive: true }, (_eventType, filename) => {
        if (!filename) return;
        const changedPath = path.join(root, String(filename));
        if (isCodexSessionPath(changedPath)) this.scheduleCodexUsageRefresh();
      });
      this.codexSessionWatcher.on("error", () => {
        if (this.codexSessionWatcher) this.codexSessionWatcher.close();
        this.codexSessionWatcher = null;
      });
    } catch {
      this.codexSessionWatcher = null;
    }
  }

  scheduleCodexUsageRefresh() {
    if (this.app.workspace.getLeavesOfType(VIEW_TYPE).length === 0) return;
    this.clearCodexWatchRefreshTimer();
    this.codexWatchRefreshTimer = this.ownerWindow.setTimeout(async () => {
      this.codexWatchRefreshTimer = null;
      await this.refreshCodexQuotaInBackground({ force: true });
      await this.refreshCodexUsageInBackground(undefined, { force: true });
    }, CODEX_USAGE_WATCH_DEBOUNCE_MS);
  }

  clearCodexWatchRefreshTimer() {
    if (!this.codexWatchRefreshTimer) return;
    this.ownerWindow.clearTimeout(this.codexWatchRefreshTimer);
    this.codexWatchRefreshTimer = null;
  }

  async checkSnapshotRefresh() {
    if (this.dashboardRefreshPromise) return;
    const dataMeta = await this.readJsonWithMeta(this.settings.dataPath);
    if (dataMeta.mtimeMs) this.maybeRefreshDashboardSnapshot(dataMeta.mtimeMs);
  }

  dashboardChangeKind(file, oldPath = "") {
    const paths = [file?.path || "", oldPath || ""].filter(Boolean).map((item) => normalizePath(item));
    const dataPath = normalizePath(this.settings.dataPath);
    const configPath = normalizePath(this.settings.configPath);
    if (paths.some((item) => item === dataPath || item === configPath)) return "snapshot";
    if (paths.some((item) => item.endsWith(".md"))) return "live";
    return "";
  }

  scheduleLiveDashboardRefresh() {
    this.clearLiveDashboardRefreshTimer();
    this.liveDashboardRefreshTimer = this.ownerWindow.setTimeout(async () => {
      this.liveDashboardRefreshTimer = null;
      await this.refreshLiveDashboardViews();
    }, LIVE_DASHBOARD_REFRESH_DEBOUNCE_MS);
  }

  clearLiveDashboardRefreshTimer() {
    if (!this.liveDashboardRefreshTimer) return;
    this.ownerWindow.clearTimeout(this.liveDashboardRefreshTimer);
    this.liveDashboardRefreshTimer = null;
  }

  scheduleFullViewRefresh() {
    this.clearFullViewRefreshTimer();
    this.fullViewRefreshTimer = this.ownerWindow.setTimeout(async () => {
      this.fullViewRefreshTimer = null;
      await this.refreshOpenViews({ skipSnapshotRefresh: true });
    }, LIVE_DASHBOARD_REFRESH_DEBOUNCE_MS);
  }

  clearFullViewRefreshTimer() {
    if (!this.fullViewRefreshTimer) return;
    this.ownerWindow.clearTimeout(this.fullViewRefreshTimer);
    this.fullViewRefreshTimer = null;
  }

  async activateView() {
    const leaf = this.app.workspace.getLeaf(true);
    await leaf.setViewState({ type: VIEW_TYPE, active: true });
    this.app.workspace.revealLeaf(leaf);
  }

  async loadDashboardModel(rangeId, options = {}) {
    const codexUsage = await this.loadCodexUsage();
    return this.loadDashboardRangeModel(rangeId, codexUsage, options);
  }

  async loadDashboardRangeModel(rangeId, codexUsage, options = {}) {
    const base = await this.loadDashboardBaseModel(options);
    const activity = this.buildRangeActivityFromCounts(base.activityCounts, rangeId);
    const model = normalizeDashboardModel(base.data, base.config, base.heatmap, rangeId, activity, codexUsage);
    const snapshotAgeMs = base.snapshotMtimeMs ? Math.max(0, Date.now() - base.snapshotMtimeMs) : null;
    model.snapshot = {
      generatedAt: base.data?.generatedAt || "",
      ageMs: snapshotAgeMs,
      ageText: snapshotAgeMs == null ? "未知" : humanDuration(snapshotAgeMs, true),
      stale: snapshotAgeMs == null || snapshotAgeMs >= DASHBOARD_SNAPSHOT_AUTO_REFRESH_AGE_MS,
    };
    return model;
  }

  async loadDashboardBaseModel(options = {}) {
    const now = Date.now();
    const cacheKey = `${this.settings.dataPath}|${this.settings.configPath}|${this.settings.heatmapMode}`;
    if (
      this.dashboardModelCache &&
      this.dashboardModelCache.key === cacheKey &&
      now - this.dashboardModelCache.generatedMs < DASHBOARD_MODEL_CACHE_TTL_MS
    ) {
      return this.dashboardModelCache.value;
    }

    const dataMeta = await this.readJsonWithMeta(this.settings.dataPath);
    const data = dataMeta.value;
    const config = await this.readJson(this.settings.configPath);
    const activityCounts = this.buildActivityCounts(this.settings.heatmapMode);
    const heatmap = this.buildHeatmapFromCounts(activityCounts);
    const live = this.buildLiveVaultSummary(activityCounts, now);
    const value = {
      data: mergeLiveDashboardData(data, live),
      config,
      activityCounts,
      heatmap,
      snapshotMtimeMs: dataMeta.mtimeMs,
    };
    this.dashboardModelCache = { key: cacheKey, generatedMs: now, value };
    if (!options.skipSnapshotRefresh) this.maybeRefreshDashboardSnapshot(dataMeta.mtimeMs, now);
    return value;
  }

  async loadCodexUsage() {
    if (!Platform.isDesktopApp) {
      return {
        available: false,
        generatedAt: formatClock(new Date()),
        message: "Codex 用量读取仅支持 Obsidian 桌面端。",
      };
    }
    const now = Date.now();
    const root = resolveCodexSessionsRoot(this.settings.codexSessionsRoot);
    const cached = this.getCachedCodexUsage(root);
    if (!this.codexUsageCache || this.codexUsageCache.root !== root || now - this.codexUsageCache.generatedMs >= CODEX_USAGE_CACHE_TTL_MS) {
      this.refreshCodexUsageInBackground(root);
    }
    return cached;
  }

  getCachedCodexUsage(root = resolveCodexSessionsRoot(this.settings.codexSessionsRoot)) {
    if (!Platform.isDesktopApp) {
      return {
        available: false,
        generatedAt: formatClock(new Date()),
        message: "Codex 用量读取仅支持 Obsidian 桌面端。",
      };
    }
    if (this.codexUsageCache && this.codexUsageCache.root === root) {
      return this.codexUsageCache.value;
    }
    return {
      available: false,
      generatedAt: formatClock(new Date()),
      sourceRootDisplay: displayHomePath(root),
      message: `正在后台读取 ${displayHomePath(root)}。`,
    };
  }

  runCodexWorkerTask(type, payload) {
    if (!this.codexWorkerBridge) {
      const pluginPath = resolvePluginEntryPath(
        this.app.vault.adapter?.basePath || "",
        this.app.vault.configDir || ".obsidian",
        this.manifest?.id || "ganwan-agent-dashboard"
      );
      const sessionsRoot = payload?.root || resolveCodexSessionsRoot(this.settings.codexSessionsRoot);
      this.codexWorkerBridge = createCodexWorkerBridge(pluginPath, {
        indexPath: resolveCodexIndexPath(sessionsRoot),
      });
    }
    return this.codexWorkerBridge.run(type, payload).catch((error) => {
      if (this.codexWorkerBridge) this.codexWorkerBridge.terminate().catch(() => {});
      this.codexWorkerBridge = null;
      throw error;
    });
  }

  refreshCodexUsageInBackground(root = resolveCodexSessionsRoot(this.settings.codexSessionsRoot), options = {}) {
    if (!Platform.isDesktopApp) return Promise.resolve(this.getCachedCodexUsage(root));
    if (this.codexUsageRefreshPromise) return this.codexUsageRefreshPromise;
    if (options.force) this.codexUsageCache = null;

    const ownerWindow = this.app.workspace.containerEl.ownerDocument.defaultView || window;
    this.codexUsageRefreshPromise = new Promise((resolve) => {
      ownerWindow.setTimeout(resolve, 0);
    }).then(async () => {
        const generatedMs = Date.now();
        let value;
        try {
          value = await this.runCodexWorkerTask("usage", { root, now: generatedMs });
          value.quota = chooseCodexQuota(this.getCachedCodexQuota(generatedMs), value.quota);
        } catch {
          value = {
            available: false,
            generatedAt: formatClock(new Date(generatedMs)),
            sourceRootDisplay: displayHomePath(root),
            message: "读取 Codex 用量失败，稍后会自动重试。",
          };
        }
        this.codexUsageCache = { root, generatedMs, value };
        this.refreshCodexPanels(value);
        return value;
    }).finally(() => {
      this.codexUsageRefreshPromise = null;
    });

    return this.codexUsageRefreshPromise;
  }

  getCachedCodexQuota(now = Date.now()) {
    if (!this.codexQuotaCache) return null;
    if (now - this.codexQuotaCache.generatedMs >= CODEX_RATE_LIMIT_STALE_MS) return null;
    return this.codexQuotaCache.value;
  }

  refreshCodexQuotaInBackground(options = {}) {
    if (!Platform.isDesktopApp) return Promise.resolve(null);
    if (this.codexQuotaRefreshPromise) return this.codexQuotaRefreshPromise;
    const now = Date.now();
    if (!options.force && this.codexQuotaCache && now - this.codexQuotaCache.generatedMs < CODEX_QUOTA_CACHE_TTL_MS) {
      return Promise.resolve(this.codexQuotaCache.value);
    }

    this.codexQuotaRefreshPromise = readCodexQuotaRpc()
      .then((quota) => {
        if (!quota) return null;
        this.codexQuotaLastError = null;
        this.codexQuotaCache = { generatedMs: Date.now(), value: quota };
        if (this.codexUsageCache?.value) {
          const value = {
            ...this.codexUsageCache.value,
            quota: chooseCodexQuota(quota, this.codexUsageCache.value.quota),
          };
          this.codexUsageCache = { ...this.codexUsageCache, value };
          this.refreshCodexPanels(value);
        }
        return quota;
      })
      .catch((error) => {
        this.codexQuotaLastError = error;
        console.warn("[Ganwan dashboard] Codex real-time quota unavailable; using log observation.", error);
        return null;
      })
      .finally(() => {
        this.codexQuotaRefreshPromise = null;
      });
    return this.codexQuotaRefreshPromise;
  }

  refreshCodexPanels(usage) {
    for (const leaf of this.app.workspace.getLeavesOfType(VIEW_TYPE)) {
      const view = leaf.view;
      if (view instanceof GanwanAgentDashboardView) view.updateCodexUsage(usage);
    }
  }

  async refreshLiveDashboardViews() {
    this.dashboardModelCache = null;
    for (const leaf of this.app.workspace.getLeavesOfType(VIEW_TYPE)) {
      const view = leaf.view;
      if (view instanceof GanwanAgentDashboardView) await view.refreshLiveDashboard();
    }
  }

  async readJson(path) {
    return (await this.readJsonWithMeta(path)).value;
  }

  async readJsonWithMeta(path) {
    const normalized = normalizePath(path);
    const file = this.app.vault.getAbstractFileByPath(normalized);
    if (!(file instanceof TFile)) return { value: null, file: null, mtimeMs: 0 };
    try {
      return { value: JSON.parse(await this.app.vault.read(file)), file, mtimeMs: file.stat.mtime };
    } catch (error) {
      new Notice(`Failed to read ${normalized}`);
      return { value: null, file, mtimeMs: file.stat.mtime };
    }
  }

  buildLiveVaultSummary(activityCounts, now = Date.now()) {
    const files = this.app.vault.getMarkdownFiles();
    const updated24h = countSince(activityCounts, now, 1);
    const updated7d = countSince(activityCounts, now, 7);
    const updated30d = countSince(activityCounts, now, 30);
    const recent = files
      .slice()
      .sort((a, b) => b.stat.mtime - a.stat.mtime)
      .slice(0, 12)
      .map((file) => ({
        name: file.name,
        rel: file.path,
        parent: file.parent?.path || "",
        time: formatClock(new Date(file.stat.mtime)),
        age: humanDuration(now - file.stat.mtime, true),
        mtimeMs: file.stat.mtime,
      }));
    const todayUpdatedFiles = recent.filter((file) => now - file.mtimeMs <= DAY_MS);
    return {
      notes: files.length,
      updated24h,
      updated7d,
      updated30d,
      inbox: files.filter((file) => file.path.startsWith("01.Inbox/")).length,
      recent,
      todayUpdatedFiles,
      todaySummary: `今天知识库有 ${updated24h} 个 Markdown 文件更新。`,
    };
  }

  buildActivityCounts(mode) {
    const counts = new Map();
    for (const file of this.app.vault.getMarkdownFiles()) {
      const time = mode === "ctime" ? file.stat.ctime : file.stat.mtime;
      const date = formatDate(new Date(time));
      counts.set(date, (counts.get(date) || 0) + 1);
    }
    return counts;
  }

  buildHeatmapFromCounts(counts) {
    const now = new Date();
    const year = now.getFullYear();
    const yearStart = new Date(year, 0, 1);
    const yearEnd = new Date(year, 11, 31);
    const start = startOfWeek(yearStart);
    const end = endOfWeek(yearEnd);

    const cells = [];
    const monthMarkers = [];
    let currentMonth = "";
    let max = 0;
    const dayCount = daysBetween(start, end) + 1;
    for (let i = 0; i < dayCount; i += 1) {
      const dateObj = addDays(start, i);
      const date = formatDate(dateObj);
      const inYear = dateObj.getFullYear() === year;
      const count = inYear ? counts.get(date) || 0 : 0;
      max = Math.max(max, count);
      const month = dateObj.toLocaleString("zh-CN", { month: "short" });
      const week = Math.floor(i / 7);
      if (inYear && month !== currentMonth) {
        currentMonth = month;
        monthMarkers.push({ label: month, week });
      }
      cells.push({ date, count, level: 0 });
    }
    for (const cell of cells) cell.level = heatLevel(cell.count, max);
    return {
      cells,
      months: monthMarkers,
      rangeLabel: `${year} 年 1 月 - 12 月`,
    };
  }

  buildRangeActivityFromCounts(counts, rangeId) {
    const range = getRangeOption(rangeId);
    const today = new Date();
    today.setHours(0, 0, 0, 0);
    const start = addDays(today, -(range.days - 1));

    const days = [];
    let total = 0;
    for (let i = 0; i < range.days; i += 1) {
      const dateObj = addDays(start, i);
      const date = formatDate(dateObj);
      const count = counts.get(date) || 0;
      total += count;
      days.push({
        date,
        count,
        label: formatShortDate(dateObj),
      });
    }
    return { days, total };
  }

  getDateFileOverview(date) {
    const normalizedDate = String(date || "");
    if (this.dateOverviewCache.has(normalizedDate)) return this.dateOverviewCache.get(normalizedDate);
    const created = [];
    const updated = [];
    for (const file of this.app.vault.getMarkdownFiles()) {
      const createdDate = formatDate(new Date(file.stat.ctime));
      const modifiedDate = formatDate(new Date(file.stat.mtime));
      if (createdDate === normalizedDate) created.push(toDateFileMeta(file, "created", file.stat.ctime));
      if (modifiedDate === normalizedDate && createdDate !== normalizedDate) updated.push(toDateFileMeta(file, "updated", file.stat.mtime));
    }
    created.sort(sortDateFileMeta);
    updated.sort(sortDateFileMeta);
    const all = created.concat(updated).sort(sortDateFileMeta);
    const overview = {
      date: normalizedDate,
      label: formatDateLabel(normalizedDate),
      created,
      updated,
      all,
      total: all.length,
    };
    this.dateOverviewCache.set(normalizedDate, overview);
    return overview;
  }

  async loadDateFileDetails(date) {
    const overview = this.getDateFileOverview(date);
    const threads = await this.getConfirmedThreadNames(date, overview.all);
    const withThread = (item) => Object.assign({}, item, {
      thread: threads.get(dateFileMetaKey(item)) || "--",
    });
    const created = await mapLimit(overview.created, 6, async (item) => this.withFileSummary(withThread(item)));
    const updated = await mapLimit(overview.updated, 6, async (item) => this.withFileSummary(withThread(item)));
    const all = created.concat(updated).sort(sortDateFileMeta);
    return Object.assign({}, overview, { created, updated, all, total: all.length });
  }

  async getConfirmedThreadNames(date, items) {
    if (!Platform.isDesktopApp || !items.length) return new Map();
    const vaultRoot = this.app.vault.adapter?.getBasePath?.() || this.app.vault.adapter?.basePath || "";
    if (!vaultRoot) return new Map();
    const sessionsRoot = resolveCodexSessionsRoot(this.settings.codexSessionsRoot);
    try {
      const entries = await this.runCodexWorkerTask("attributions", {
        root: sessionsRoot,
        date,
        items,
        vaultRoot,
      });
      return new Map(entries);
    } catch {
      return new Map();
    }
  }

  async withFileSummary(item) {
    return Object.assign({}, item, { summary: await this.readFileSummary(item.path) });
  }

  getFolderFileRows(folderPath, limit = 200) {
    const folder = normalizePath(String(folderPath || "")).replace(/\/$/, "");
    if (!folder) return [];
    return this.app.vault.getMarkdownFiles()
      .filter((file) => file.path === folder || file.path.startsWith(`${folder}/`))
      .sort((a, b) => b.stat.mtime - a.stat.mtime || a.path.localeCompare(b.path))
      .slice(0, limit)
      .map((file) => ({
        type: "笔记",
        name: file.basename || file.name.replace(/\.md$/i, ""),
        path: file.path,
        parent: file.parent?.path || "",
        time: formatClock(new Date(file.stat.mtime)),
        age: humanDuration(Date.now() - file.stat.mtime, true),
        size: formatFileSize(file.stat.size || 0),
      }));
  }

  async readFileSummary(filePath) {
    const normalized = normalizePath(filePath);
    const file = this.app.vault.getAbstractFileByPath(normalized);
    if (!(file instanceof TFile)) return "文件已移动或删除。";
    const cacheKey = `${file.path}|${file.stat.mtime}|${file.stat.size || 0}`;
    if (this.fileSummaryCache.has(cacheKey)) return this.fileSummaryCache.get(cacheKey);

    const frontmatter = this.app.metadataCache.getFileCache(file)?.frontmatter || {};
    const frontmatterSummary = pickFrontmatterSummary(frontmatter);
    if (frontmatterSummary) {
      this.fileSummaryCache.set(cacheKey, frontmatterSummary);
      return frontmatterSummary;
    }

    let summary = "";
    try {
      const content = typeof this.app.vault.cachedRead === "function"
        ? await this.app.vault.cachedRead(file)
        : await this.app.vault.read(file);
      summary = summarizeMarkdownContent(content);
    } catch {
      summary = "";
    }
    const value = summary || "暂无可提取摘要。";
    this.fileSummaryCache.set(cacheKey, value);
    return value;
  }

  async runAction(actionId, view) {
    const actions = {
      "refresh-dashboard": async () => {
        await this.refreshDashboard();
      },
      "open-home": () => this.openEntry("home", "00.系统/首页.md"),
      "open-inbox": () => this.openEntry("inbox", "01.Inbox"),
      "open-health-sop": () => this.openEntry("health", "00.系统/知识库体检SOP.md"),
      "open-agent-entry": () => this.openPath("00.系统/Agent 启动入口.md"),
      "open-sprout-pool": () => this.openEntry("sprout", "05.🌱发芽/CMNT 录音分析/CMNT 种子池.md"),
      "open-project-overview": () => this.openPath("03.项目/项目总览.md"),
    };
    const action = actions[actionId];
    if (!action) {
      new Notice(`不允许的动作：${actionId}`);
      return;
    }
    await action();
    if (view && actionId !== "refresh-dashboard") view.setToast(`${actionId} 已完成`);
  }

  async refreshDashboard(options = {}) {
    const silent = options.silent === true;
    if (!Platform.isDesktopApp) {
      if (!silent) new Notice("仪表盘快照刷新仅支持 Obsidian 桌面端。");
      return { ok: false, error: "desktop_only" };
    }
    if (this.dashboardRefreshPromise) {
      if (!silent) new Notice("仪表盘快照正在刷新。");
      return this.dashboardRefreshPromise;
    }

    const scriptPath = this.resolveRefreshScriptPath();
    if (!fs.existsSync(scriptPath)) {
      if (!silent) new Notice(`未找到刷新脚本：${displayHomePath(scriptPath)}`);
      return { ok: false, error: "refresh_script_missing" };
    }

    this.dashboardRefreshPromise = runDashboardRefreshScript(scriptPath)
      .then(async (result) => {
        if (result.ok) {
          this.dashboardModelCache = null;
          await this.refreshOpenViews({ skipSnapshotRefresh: true });
          if (!silent) new Notice("仪表盘快照已刷新。");
        } else {
          if (!silent) new Notice(`仪表盘快照刷新失败：${result.stderr || result.stdout || result.code}`);
        }
        return result;
      })
      .finally(() => {
        this.dashboardRefreshPromise = null;
      });
    return this.dashboardRefreshPromise;
  }

  resolveRefreshScriptPath() {
    const configured = String(this.settings.refreshScriptPath || DEFAULT_REFRESH_SCRIPT_PATH).trim();
    const expanded = configured.replace(/^~/, os.homedir());
    if (path.isAbsolute(expanded)) return expanded;
    const basePath = this.app.vault.adapter?.basePath;
    return path.join(basePath || "", normalizePath(expanded));
  }

  maybeRefreshDashboardSnapshot(snapshotMtimeMs, now = Date.now()) {
    if (!snapshotMtimeMs || now - snapshotMtimeMs < DASHBOARD_SNAPSHOT_AUTO_REFRESH_AGE_MS) return;
    this.refreshDashboard({ silent: true });
  }

  async refreshOpenViews(options = {}) {
    for (const leaf of this.app.workspace.getLeavesOfType(VIEW_TYPE)) {
      const view = leaf.view;
      if (view instanceof GanwanAgentDashboardView) await view.render(options);
    }
  }

  async openPath(path) {
    const normalized = normalizePath(path);
    const target = this.app.vault.getAbstractFileByPath(normalized);
    if (target instanceof TFile) {
      const leaf = this.app.workspace.getLeaf(false);
      await leaf.openFile(target);
      return;
    }
    new Notice(`请在库中打开此路径：${normalized}`);
  }

  async openEntry(key, fallbackPath) {
    const config = await this.readJson(this.settings.configPath);
    const path = config?.entryLinks?.[key] || fallbackPath;
    await this.openPath(path);
  }
};

function runDashboardRefreshScript(scriptPath) {
  return new Promise((resolve) => {
    const startedAt = Date.now();
    let child;
    try {
      child = spawn(scriptPath, [], {
        cwd: path.dirname(scriptPath),
        shell: false,
        env: Object.assign({}, process.env),
      });
    } catch (error) {
      resolve({ ok: false, code: -1, stdout: "", stderr: error.message, elapsedMs: Date.now() - startedAt });
      return;
    }

    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => {
      stdout += chunk.toString();
    });
    child.stderr.on("data", (chunk) => {
      stderr += chunk.toString();
    });
    child.on("error", (error) => {
      resolve({ ok: false, code: -1, stdout: stdout.slice(-1200), stderr: error.message, elapsedMs: Date.now() - startedAt });
    });
    child.on("close", (code) => {
      resolve({
        ok: code === 0,
        code,
        stdout: stdout.slice(-1200),
        stderr: stderr.slice(-1200),
        elapsedMs: Date.now() - startedAt,
      });
    });
  });
}

function normalizeDashboardModel(data, config, heatmap, rangeId, activity, codexUsage) {
  const stats = data?.stats || {};
  const range = getRangeOption(rangeId);
  const sections = (data?.sections || [])
    .map((section) => withRangeUpdates(section, range.statKey))
    .sort((a, b) => b.rangeUpdates - a.rangeUpdates || b.count - a.count);
  const projects = (data?.projects || [])
    .map((project) => withRangeUpdates(project, range.statKey))
    .sort((a, b) => b.rangeUpdates - a.rangeUpdates || b.count - a.count);
  const updateCount = activity?.total ?? stats[range.statKey] ?? 0;
  return {
    generatedAt: data?.generatedAt || "",
    stats: {
      notes: stats.notes || 0,
      updated24h: stats.updated24h || 0,
      updated7d: stats.updated7d || 0,
      updated30d: stats.updated30d || 0,
      inbox: stats.inbox || 0,
      sproutSeeds: stats.sproutSeeds || 0,
      sproutReports: stats.sproutReports || 0,
      activeAutomations: stats.activeAutomations || (data?.automations || []).length,
    },
    todo: {
      total: data?.todo?.total || 0,
      open: data?.todo?.open || 0,
      focus: data?.todo?.focus || [],
      centerPath: data?.todo?.centerPath || "",
    },
    actions: data?.actions || [],
    sections,
    projects,
    automations: data?.automations || [],
    recent: data?.recent || data?.today?.updatedFiles || [],
    inboxFiles: data?.inboxFiles || [],
    sprout: data?.sprout || {},
    knowledgeHealth: data?.knowledgeHealth || {},
    config: config || {},
    range: {
      ...range,
      updateCount,
      days: activity?.days || [],
      sectionUpdates: sections.reduce((total, section) => total + section.rangeUpdates, 0),
      projectUpdates: projects.reduce((total, project) => total + project.rangeUpdates, 0),
    },
    heatmap,
    codexUsage,
  };
}

function buildFileDrilldown({ title, kicker, chips, rows }) {
  return {
    title,
    kicker: kicker || "数据详情",
    chips: chips || [["文件", rows.length]],
    columns: [
      { key: "time", label: "时间" },
      { key: "type", label: "类型" },
      { key: "name", label: "名称" },
      { key: "parent", label: "路径" },
      { key: "age", label: "距今" },
      { key: "size", label: "大小" },
    ],
    rows,
  };
}

function mergeLiveDashboardData(data, live) {
  const source = data || {};
  const today = Object.assign({}, source.today || {}, {
    updatedFiles: live.todayUpdatedFiles,
    summary: live.todaySummary,
  });
  return Object.assign({}, source, {
    stats: Object.assign({}, source.stats || {}, {
      notes: live.notes,
      updated24h: live.updated24h,
      updated7d: live.updated7d,
      updated30d: live.updated30d,
      inbox: live.inbox,
    }),
    recent: live.recent,
    today,
  });
}

function toDateFileMeta(file, type, timestampMs) {
  return {
    type,
    name: file.name,
    path: file.path,
    parent: file.parent?.path || "",
    time: formatClock(new Date(timestampMs)),
    timestampMs,
    size: file.stat.size || 0,
  };
}

function dateFileMetaKey(item) {
  return `${item.type}|${item.path}|${item.timestampMs}`;
}

function sortDateFileMeta(a, b) {
  return (b.timestampMs || 0) - (a.timestampMs || 0) || String(a.path || "").localeCompare(String(b.path || ""));
}

async function mapLimit(items, limit, mapper) {
  const result = new Array(items.length);
  let index = 0;
  const workerCount = Math.min(Math.max(1, limit || 1), items.length || 1);
  const workers = Array.from({ length: workerCount }, async () => {
    while (index < items.length) {
      const current = index;
      index += 1;
      result[current] = await mapper(items[current], current);
    }
  });
  await Promise.all(workers);
  return result;
}

function pickFrontmatterSummary(frontmatter) {
  const keys = ["summary", "description", "abstract", "摘要"];
  for (const key of keys) {
    const value = frontmatter?.[key];
    if (Array.isArray(value)) {
      const text = value.map((item) => String(item || "").trim()).filter(Boolean).join("；");
      if (text) return truncateText(text, 120);
    } else if (value !== undefined && value !== null) {
      const text = String(value).trim();
      if (text) return truncateText(text, 120);
    }
  }
  return "";
}

function summarizeMarkdownContent(content) {
  const body = stripFrontmatter(String(content || ""));
  const lines = body.split(/\r?\n/);
  const paragraph = [];
  let inFence = false;
  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (line.startsWith("```") || line.startsWith("~~~")) {
      inFence = !inFence;
      continue;
    }
    if (inFence) continue;
    if (!line) {
      if (paragraph.length) break;
      continue;
    }
    if (line.startsWith("#") || line.startsWith("|") || line.startsWith("%%") || line.startsWith("![")) continue;
    const cleaned = cleanMarkdownLine(line);
    if (!cleaned) continue;
    paragraph.push(cleaned);
    if (paragraph.join(" ").length >= 96) break;
  }
  return truncateText(paragraph.join(" "), 120);
}

function stripFrontmatter(content) {
  if (!content.startsWith("---")) return content;
  const end = content.indexOf("\n---", 3);
  if (end < 0) return content;
  const after = content.indexOf("\n", end + 4);
  return after >= 0 ? content.slice(after + 1) : "";
}

function cleanMarkdownLine(line) {
  return line
    .replace(/^>\s*/, "")
    .replace(/^[-*+]\s+/, "")
    .replace(/^\d+\.\s+/, "")
    .replace(/!\[\[([^\]]+)\]\]/g, "")
    .replace(/\[\[([^\]|]+)\|([^\]]+)\]\]/g, "$2")
    .replace(/\[\[([^\]]+)\]\]/g, (_match, value) => String(value || "").split("|").pop().split("/").pop())
    .replace(/\[([^\]]+)\]\([^)]+\)/g, "$1")
    .replace(/[*_`~]/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

function truncateText(text, maxLength) {
  const normalized = String(text || "").replace(/\s+/g, " ").trim();
  if (normalized.length <= maxLength) return normalized;
  return `${normalized.slice(0, Math.max(0, maxLength - 1)).trim()}…`;
}

function countSince(counts, now, days) {
  const today = startOfLocalDay(new Date(now));
  const start = addDays(today, -(days - 1));
  let total = 0;
  for (let i = 0; i < days; i += 1) {
    total += counts.get(formatDate(addDays(start, i))) || 0;
  }
  return total;
}

function resolveCodexSessionsRoot(configuredRoot) {
  if (configuredRoot && String(configuredRoot).trim()) {
    return String(configuredRoot).trim().replace(/^~/, os.homedir());
  }
  const codexHome = (typeof process !== "undefined" && process.env?.CODEX_HOME) || path.join(os.homedir(), ".codex");
  return path.join(codexHome, "sessions");
}

function collectCodexUsage(root, now = Date.now(), fileCache = null) {
  const scanStartedAt = Date.now();
  const sourceRootDisplay = displayHomePath(root);
  if (!fs.existsSync(root)) {
    return {
      available: false,
      generatedAt: formatClock(new Date(now)),
      sourceRootDisplay,
      message: `未找到 ${sourceRootDisplay}`,
    };
  }

  const start30 = startOfLocalDay(addDays(new Date(now), -29)).getTime();
  const start7 = startOfLocalDay(addDays(new Date(now), -6)).getTime();
  const oldestScan = startOfLocalDay(addDays(new Date(now), -45)).getTime();
  const todayKey = formatDate(new Date(now));
  const files = walkCodexJsonl(root);
  const activeFiles = new Set(files);
  const events = [];
  const recentEvents = [];
  const rateEvents = [];
  let badJsonLines = 0;
  let cacheHits = 0;
  let parsedFiles = 0;
  let bytesRead = 0;

  for (const filePath of files) {
    let stat;
    try {
      stat = fs.statSync(filePath);
    } catch {
      continue;
    }
    if (!shouldScanCodexFile(filePath, stat, oldestScan)) continue;
    const parsed = parseCachedCodexSessionFile(filePath, stat, fileCache);
    if (parsed.cacheHit) cacheHits += 1;
    else {
      parsedFiles += 1;
      bytesRead += parsed.bytesRead || 0;
    }
    badJsonLines += parsed.badJsonLines;
    events.push(...parsed.events);
    if (parsed.recentEvent) recentEvents.push(parsed.recentEvent);
    rateEvents.push(...parsed.rateEvents);
  }
  pruneCodexFileCache(fileCache, activeFiles);

  const today = emptyCodexUsageTotal();
  const last7 = emptyCodexUsageTotal();
  const last30 = emptyCodexUsageTotal();
  const byDay = new Map();
  const byProject = new Map();

  for (const event of events) {
    if (event.timestampMs >= start30) {
      addCodexUsage(last30, event.usage);
      const day = event.day;
      if (!byDay.has(day)) byDay.set(day, emptyCodexUsageTotal());
      addCodexUsage(byDay.get(day), event.usage);
      const project = event.project || "unknown";
      if (!byProject.has(project)) byProject.set(project, emptyCodexUsageTotal());
      addCodexUsage(byProject.get(project), event.usage);
    }
    if (event.timestampMs >= start7) addCodexUsage(last7, event.usage);
    if (event.day === todayKey) addCodexUsage(today, event.usage);
  }

  finishCodexTotal(today);
  finishCodexTotal(last7);
  finishCodexTotal(last30);

  const recentEvent = recentEvents
    .slice()
    .sort((a, b) => b.timestampMs - a.timestampMs)[0];
  const daily = buildCodexDailySeries(start30, now, byDay);
  const topProjects = [...byProject.entries()]
    .map(([name, total]) => ({ name, ...finishCodexTotal(total) }))
    .sort((a, b) => b.totalTokens - a.totalTokens)
    .slice(0, 5);
  const quota = summarizeCodexRateLimits(rateEvents, now);

  return {
    available: events.length > 0 || rateEvents.length > 0,
    generatedAt: formatClock(new Date(now)),
    sourceRoot: root,
    sourceRootDisplay,
    filesScanned: files.length,
    filesParsed: parsedFiles,
    fileCacheHits: cacheHits,
    badJsonLines,
    scan: {
      durationMs: Math.max(0, Date.now() - scanStartedAt),
      filesDiscovered: files.length,
      filesParsed: parsedFiles,
      cacheHits,
      bytesRead,
      badJsonLines,
    },
    today,
    last7,
    last30,
    daily,
    topProjects,
    recentEvent: recentEvent
      ? {
          timeText: formatClock(new Date(recentEvent.timestampMs)),
          totalTokens: recentEvent.usage.totalTokens,
          inputTokens: recentEvent.usage.inputTokens,
          cachedInputTokens: recentEvent.usage.cachedInputTokens,
          outputTokens: recentEvent.usage.outputTokens,
          project: recentEvent.project,
        }
      : null,
    quota,
    message: events.length || rateEvents.length
      ? ""
      : `没有在 ${sourceRootDisplay} 读到最近的 token_count 事件。`,
  };
}

function walkCodexJsonl(dir, out = []) {
  let entries = [];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const entry of entries) {
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      walkCodexJsonl(fullPath, out);
    } else if (entry.isFile() && entry.name.endsWith(".jsonl")) {
      out.push(fullPath);
    }
  }
  return out;
}

function loadCodexFileIndex(indexPath, root) {
  if (!indexPath) return new Map();
  try {
    const stored = JSON.parse(fs.readFileSync(indexPath, "utf8"));
    if (
      stored?.schemaVersion !== CODEX_INDEX_SCHEMA_VERSION
      || path.normalize(stored.root || "") !== path.normalize(root || "")
      || !Array.isArray(stored.files)
    ) {
      return new Map();
    }
    const cache = new Map();
    for (const item of stored.files) {
      if (!item?.path || !item.parsed) continue;
      cache.set(item.path, {
        size: Number(item.size || 0),
        mtimeMs: Number(item.mtimeMs || 0),
        birthtimeMs: Number(item.birthtimeMs || 0),
        ino: Number(item.ino || 0),
        parsed: deserializeCodexParsedFile(item.parsed),
      });
    }
    return cache;
  } catch {
    return new Map();
  }
}

function saveCodexFileIndex(indexPath, root, fileCache) {
  if (!indexPath || !fileCache) return false;
  const directory = path.dirname(indexPath);
  const temporaryPath = `${indexPath}.${process.pid}.${Date.now()}.tmp`;
  try {
    fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
    const files = [...fileCache.entries()].map(([filePath, item]) => ({
      path: filePath,
      size: Number(item.size || 0),
      mtimeMs: Number(item.mtimeMs || 0),
      birthtimeMs: Number(item.birthtimeMs || 0),
      ino: Number(item.ino || 0),
      parsed: serializeCodexParsedFile(item.parsed),
    }));
    const payload = JSON.stringify({
      schemaVersion: CODEX_INDEX_SCHEMA_VERSION,
      root,
      generatedAt: new Date().toISOString(),
      files,
    });
    fs.writeFileSync(temporaryPath, payload, { mode: 0o600 });
    fs.renameSync(temporaryPath, indexPath);
    fs.chmodSync(indexPath, 0o600);
    return true;
  } catch {
    try {
      fs.rmSync(temporaryPath, { force: true });
    } catch {}
    return false;
  }
}

function serializeCodexParsedFile(parsed = {}) {
  const events = parsed.events || [];
  const recentEvent = parsed.recentEvent || events
    .slice()
    .sort((a, b) => b.timestampMs - a.timestampMs)[0] || null;
  return {
    events: compactCodexEvents(events),
    recentEvent,
    rateEvents: compactCodexRateEvents(parsed.rateEvents || []),
    fileChanges: parsed.fileChanges || [],
    badJsonLines: Number(parsed.badJsonLines || 0),
    parserState: parsed.parserState || {},
  };
}

function deserializeCodexParsedFile(parsed = {}) {
  const fileChanges = Array.isArray(parsed.fileChanges) ? parsed.fileChanges : [];
  const fileChangesByDay = new Map();
  for (const change of fileChanges) {
    const day = formatDate(new Date(change.timestampMs));
    if (!fileChangesByDay.has(day)) fileChangesByDay.set(day, []);
    fileChangesByDay.get(day).push(change);
  }
  return {
    events: Array.isArray(parsed.events) ? parsed.events : [],
    recentEvent: parsed.recentEvent || null,
    rateEvents: Array.isArray(parsed.rateEvents) ? parsed.rateEvents : [],
    fileChanges,
    fileChangesByDay,
    badJsonLines: Number(parsed.badJsonLines || 0),
    bytesRead: 0,
    parserState: parsed.parserState || {},
  };
}

function compactCodexEvents(events) {
  const buckets = new Map();
  for (const event of events) {
    const key = `${event.day || ""}\u0000${event.project || "unknown"}`;
    if (!buckets.has(key)) {
      buckets.set(key, {
        timestampMs: Number(event.timestampMs || 0),
        day: event.day || "",
        project: event.project || "unknown",
        usage: emptyCodexUsageTotal(),
      });
    }
    const bucket = buckets.get(key);
    bucket.timestampMs = Math.max(bucket.timestampMs, Number(event.timestampMs || 0));
    addCodexUsage(bucket.usage, event.usage || {});
  }
  return [...buckets.values()].map((bucket) => ({
    ...bucket,
    usage: finishCodexTotal(bucket.usage),
  }));
}

function compactCodexRateEvents(rateEvents) {
  const latestByLimit = new Map();
  for (const event of rateEvents) {
    const key = event.limitId || "codex";
    const current = latestByLimit.get(key);
    if (!current || Number(event.timestampMs || 0) >= Number(current.timestampMs || 0)) {
      latestByLimit.set(key, event);
    }
  }
  return [...latestByLimit.values()];
}

function parseCachedCodexSessionFile(filePath, stat, fileCache) {
  if (fileCache) {
    const cached = fileCache.get(filePath);
    if (cached && cached.size === stat.size && cached.mtimeMs === stat.mtimeMs) {
      return { ...cached.parsed, bytesRead: 0, cacheHit: true };
    }
    const sameFile = cached && (
      cached.ino && stat.ino
        ? cached.ino === stat.ino
        : cached.birthtimeMs === stat.birthtimeMs
    );
    const canContinue = (
      sameFile
      && cached.size < stat.size
      && cached.parsed?.parserState?.endsWithNewline !== false
    );
    if (canContinue) {
      const parsed = parseCodexSessionFile(filePath, {
        startOffset: cached.size,
        previousParsed: cached.parsed,
      });
      fileCache.set(filePath, {
        size: stat.size,
        mtimeMs: stat.mtimeMs,
        birthtimeMs: stat.birthtimeMs,
        ino: stat.ino,
        parsed,
      });
      return { ...parsed, cacheHit: false, incremental: true };
    }
  }
  const parsed = parseCodexSessionFile(filePath);
  if (fileCache) {
    fileCache.set(filePath, {
      size: stat.size,
      mtimeMs: stat.mtimeMs,
      birthtimeMs: stat.birthtimeMs,
      ino: stat.ino,
      parsed,
    });
  }
  return { ...parsed, cacheHit: false };
}

function pruneCodexFileCache(fileCache, activeFiles) {
  if (!fileCache) return;
  for (const filePath of fileCache.keys()) {
    if (!activeFiles.has(filePath)) fileCache.delete(filePath);
  }
}

function shouldScanCodexFile(filePath, stat, oldestScan) {
  if (stat.mtimeMs >= oldestScan) return true;
  const date = codexDateFromPath(filePath);
  return date ? new Date(`${date}T23:59:59`).getTime() >= oldestScan : false;
}

function codexDateFromPath(filePath) {
  const normalized = filePath.replace(/\\/g, "/");
  const match = normalized.match(/sessions\/(\d{4})\/(\d{2})\/(\d{2})\//);
  return match ? `${match[1]}-${match[2]}-${match[3]}` : null;
}

function collectConfirmedThreadAttributions(root, date, items, vaultRoot, fileCache = null) {
  const result = new Map();
  const selectedDate = parseLocalDate(date);
  if (!selectedDate || !fs.existsSync(root)) return result;
  const dayStart = selectedDate.getTime();
  const dayEnd = addDays(selectedDate, 1).getTime();
  const attributionDays = [
    formatDate(addDays(selectedDate, -1)),
    date,
    formatDate(addDays(selectedDate, 1)),
  ];
  const files = fileCache?.size ? [...fileCache.keys()] : walkCodexJsonl(root);
  const changesByFile = new Map();

  for (const filePath of files) {
    let stat;
    try {
      stat = fs.statSync(filePath);
    } catch {
      continue;
    }
    const sessionDate = codexDateFromPath(filePath);
    if (sessionDate && sessionDate > date) continue;
    if (stat.mtimeMs < dayStart - CODEX_FILE_ATTRIBUTION_TOLERANCE_MS) continue;
    const parsed = parseCachedCodexSessionFile(filePath, stat, fileCache);
    const relevantChanges = parsed.fileChangesByDay
      ? attributionDays.flatMap((day) => parsed.fileChangesByDay.get(day) || [])
      : parsed.fileChanges || [];
    for (const change of relevantChanges) {
      if (
        change.timestampMs < dayStart - CODEX_FILE_ATTRIBUTION_TOLERANCE_MS
        || change.timestampMs >= dayEnd + CODEX_FILE_ATTRIBUTION_TOLERANCE_MS
      ) {
        continue;
      }
      const key = `${change.type}|${path.normalize(change.filePath)}`;
      if (!changesByFile.has(key)) changesByFile.set(key, []);
      changesByFile.get(key).push(change);
    }
  }

  const threadNames = readCodexThreadNames(path.join(path.dirname(root), "session_index.jsonl"));
  for (const item of items) {
    const absolutePath = path.normalize(path.resolve(vaultRoot, item.path));
    const candidates = changesByFile.get(`${item.type}|${absolutePath}`) || [];
    result.set(
      dateFileMetaKey(item),
      matchConfirmedThread(item, candidates, threadNames, vaultRoot)
    );
  }
  return result;
}

function readCodexThreadNames(indexPath) {
  try {
    return parseCodexThreadIndex(fs.readFileSync(indexPath, "utf8"));
  } catch {
    return new Map();
  }
}

function parseCodexThreadIndex(text) {
  const names = new Map();
  const updatedAt = new Map();
  for (const line of String(text || "").split("\n")) {
    if (!line.trim()) continue;
    let entry;
    try {
      entry = JSON.parse(line);
    } catch {
      continue;
    }
    const id = String(entry.id || "").trim();
    const name = String(entry.thread_name || "").trim();
    if (!id || !name) continue;
    const timestampMs = Date.parse(entry.updated_at || "");
    const comparableTime = Number.isFinite(timestampMs) ? timestampMs : 0;
    if (!updatedAt.has(id) || comparableTime >= updatedAt.get(id)) {
      names.set(id, name);
      updatedAt.set(id, comparableTime);
    }
  }
  return names;
}

function matchConfirmedThread(
  item,
  fileChanges,
  threadNames,
  vaultRoot,
  toleranceMs = CODEX_FILE_ATTRIBUTION_TOLERANCE_MS
) {
  const itemPath = path.normalize(path.resolve(vaultRoot, item.path));
  const candidates = fileChanges
    .filter((change) => (
      path.isAbsolute(change.filePath)
      && path.normalize(change.filePath) === itemPath
      && change.type === item.type
      && Math.abs(change.timestampMs - item.timestampMs) <= toleranceMs
      && threadNames.has(change.threadId)
    ))
    .map((change) => ({
      change,
      distance: Math.abs(change.timestampMs - item.timestampMs),
    }))
    .sort((a, b) => a.distance - b.distance || b.change.timestampMs - a.change.timestampMs);
  if (!candidates.length) return "--";
  if (
    candidates.length > 1
    && candidates[0].distance === candidates[1].distance
    && candidates[0].change.threadId !== candidates[1].change.threadId
  ) {
    return "--";
  }
  return threadNames.get(candidates[0].change.threadId) || "--";
}

function parseCodexSessionFile(filePath, options = {}) {
  const previous = options.previousParsed || {};
  const events = [...(previous.events || [])];
  const rateEvents = [...(previous.rateEvents || [])];
  const fileChanges = [...(previous.fileChanges || [])];
  let recentEvent = previous.recentEvent || null;
  const fileChangesByDay = new Map(
    [...(previous.fileChangesByDay || new Map()).entries()]
      .map(([day, changes]) => [day, [...changes]])
  );
  let badJsonLines = Number(previous.badJsonLines || 0);
  const parserState = Object.assign({
    previousTotalUsage: null,
    cwd: "",
    model: "",
    threadId: "",
    sessionTimestamp: "",
    endsWithNewline: true,
  }, previous.parserState || {});
  const startOffset = Math.max(0, Number(options.startOffset || 0));
  let bytesRead = 0;
  let text = "";

  try {
    const chunk = readCodexSessionRange(filePath, startOffset);
    text = chunk.text;
    bytesRead = chunk.bytesRead;
  } catch {
    return {
      events,
      rateEvents,
      fileChanges,
      fileChangesByDay,
      badJsonLines: badJsonLines + 1,
      bytesRead,
      parserState,
      recentEvent,
    };
  }

  for (const line of text.split("\n")) {
    if (!line.trim()) continue;
    let entry;
    try {
      entry = JSON.parse(line);
    } catch {
      badJsonLines += 1;
      continue;
    }

    if (entry.type === "session_meta") {
      parserState.cwd = entry.payload?.cwd || parserState.cwd;
      parserState.model = extractCodexModel(entry.payload) || parserState.model;
      parserState.threadId = (
        entry.payload?.parent_thread_id
        || entry.payload?.id
        || entry.payload?.session_id
        || parserState.threadId
      );
      parserState.sessionTimestamp = (
        entry.timestamp
        || entry.payload?.timestamp
        || parserState.sessionTimestamp
      );
      continue;
    }

    if (entry.type === "turn_context") {
      parserState.cwd = entry.payload?.cwd || parserState.cwd;
      parserState.model = extractCodexModel(entry.payload) || parserState.model;
      continue;
    }

    if (entry.type !== "event_msg") continue;
    const payload = entry.payload || {};
    if (payload.type === "patch_apply_end" && payload.success === true && parserState.threadId) {
      const timestampMs = Date.parse(
        entry.timestamp || payload.timestamp || parserState.sessionTimestamp
      );
      if (Number.isFinite(timestampMs)) {
        for (const [changedPath, change] of Object.entries(payload.changes || {})) {
          const changeType = change?.type === "add"
            ? "created"
            : change?.type === "update"
              ? "updated"
              : "";
          if (changeType && path.isAbsolute(changedPath)) {
            const fileChange = {
              filePath: changedPath,
              type: changeType,
              timestampMs,
              threadId: parserState.threadId,
            };
            const day = formatDate(new Date(timestampMs));
            fileChanges.push(fileChange);
            if (!fileChangesByDay.has(day)) fileChangesByDay.set(day, []);
            fileChangesByDay.get(day).push(fileChange);
          }
        }
      }
      continue;
    }
    if (payload.type !== "token_count") continue;

    const timestampText = entry.timestamp || payload.timestamp || parserState.sessionTimestamp;
    const timestampMs = Date.parse(timestampText);
    if (!Number.isFinite(timestampMs)) continue;

    const info = payload.info || {};
    parserState.model = extractCodexModel(info) || parserState.model;
    let usage = null;
    if (info.last_token_usage) {
      usage = normalizeCodexTokenUsage(info.last_token_usage);
    } else if (info.total_token_usage) {
      const current = normalizeCodexTokenUsage(info.total_token_usage);
      usage = diffCodexUsage(current, parserState.previousTotalUsage);
    }
    if (info.total_token_usage) {
      parserState.previousTotalUsage = normalizeCodexTokenUsage(info.total_token_usage);
    }
    if (usage) {
      finishCodexTotal(usage);
      if (hasCodexUsage(usage)) {
        const event = {
          timestampMs,
          day: formatDate(new Date(timestampMs)),
          usage,
          project: projectNameFromCwd(parserState.cwd),
          cwd: parserState.cwd,
          model: parserState.model,
          file: path.basename(filePath),
        };
        events.push(event);
        if (!recentEvent || event.timestampMs >= recentEvent.timestampMs) recentEvent = event;
      }
    }

    if (payload.rate_limits) {
      const rate = normalizeCodexRateLimits(payload.rate_limits, timestampMs);
      if (rate) {
        rateEvents.push(rate);
      }
    }
  }
  parserState.endsWithNewline = text.endsWith("\n");
  return {
    events,
    rateEvents,
    fileChanges,
    fileChangesByDay,
    badJsonLines,
    bytesRead,
    parserState,
    recentEvent,
  };
}

function readCodexSessionRange(filePath, startOffset = 0) {
  if (!startOffset) {
    const buffer = fs.readFileSync(filePath);
    return { text: buffer.toString("utf8"), bytesRead: buffer.length };
  }
  const stat = fs.statSync(filePath);
  const length = Math.max(0, stat.size - startOffset);
  if (!length) return { text: "", bytesRead: 0 };
  const buffer = Buffer.allocUnsafe(length);
  const fd = fs.openSync(filePath, "r");
  let totalRead = 0;
  try {
    while (totalRead < length) {
      const read = fs.readSync(
        fd,
        buffer,
        totalRead,
        length - totalRead,
        startOffset + totalRead
      );
      if (!read) break;
      totalRead += read;
    }
  } finally {
    fs.closeSync(fd);
  }
  return {
    text: buffer.subarray(0, totalRead).toString("utf8"),
    bytesRead: totalRead,
  };
}

function normalizeCodexTokenUsage(raw = {}) {
  const inputTokens = Number(raw.input_tokens || 0);
  const cachedInputTokens = Number(raw.cached_input_tokens || 0);
  const outputTokens = Number(raw.output_tokens || 0);
  const reasoningOutputTokens = Number(raw.reasoning_output_tokens || 0);
  const totalTokens = Number(raw.total_tokens || inputTokens + outputTokens || 0);
  return {
    events: 1,
    inputTokens,
    cachedInputTokens,
    uncachedInputTokens: Math.max(0, inputTokens - cachedInputTokens),
    outputTokens,
    reasoningOutputTokens,
    totalTokens,
    cacheHitRate: 0,
  };
}

function diffCodexUsage(current, previous) {
  if (!previous) return Object.assign({}, current);
  const reset = current.totalTokens < previous.totalTokens;
  const diff = (key) => reset
    ? Number(current[key] || 0)
    : Math.max(0, Number(current[key] || 0) - Number(previous[key] || 0));
  return {
    events: 1,
    inputTokens: diff("inputTokens"),
    cachedInputTokens: diff("cachedInputTokens"),
    uncachedInputTokens: diff("uncachedInputTokens"),
    outputTokens: diff("outputTokens"),
    reasoningOutputTokens: diff("reasoningOutputTokens"),
    totalTokens: diff("totalTokens"),
    cacheHitRate: 0,
  };
}

function hasCodexUsage(usage) {
  return [
    "inputTokens",
    "cachedInputTokens",
    "outputTokens",
    "reasoningOutputTokens",
    "totalTokens",
  ].some((key) => Number(usage[key] || 0) > 0);
}

function emptyCodexUsageTotal() {
  return {
    events: 0,
    inputTokens: 0,
    cachedInputTokens: 0,
    uncachedInputTokens: 0,
    outputTokens: 0,
    reasoningOutputTokens: 0,
    totalTokens: 0,
    cacheHitRate: 0,
  };
}

function addCodexUsage(target, usage) {
  target.events += usage.events || 1;
  target.inputTokens += usage.inputTokens || 0;
  target.cachedInputTokens += usage.cachedInputTokens || 0;
  target.uncachedInputTokens += usage.uncachedInputTokens || Math.max(0, (usage.inputTokens || 0) - (usage.cachedInputTokens || 0));
  target.outputTokens += usage.outputTokens || 0;
  target.reasoningOutputTokens += usage.reasoningOutputTokens || 0;
  target.totalTokens += usage.totalTokens || 0;
  return target;
}

function finishCodexTotal(total) {
  total.uncachedInputTokens = Math.max(0, total.inputTokens - total.cachedInputTokens);
  total.cacheHitRate = total.inputTokens ? total.cachedInputTokens / total.inputTokens : 0;
  return total;
}

function buildCodexDailySeries(startMs, now, byDay) {
  const start = new Date(startMs);
  const end = new Date(now);
  const days = [];
  const count = daysBetween(start, end) + 1;
  for (let i = 0; i < count; i += 1) {
    const dateObj = addDays(start, i);
    const date = formatDate(dateObj);
    const total = finishCodexTotal(byDay.get(date) || emptyCodexUsageTotal());
    days.push({ date, totalTokens: total.totalTokens, events: total.events });
  }
  return days;
}

function normalizeCodexRateLimits(rateLimits, timestampMs) {
  const primary = normalizeCodexRateWindow(rateLimits.primary || rateLimits.primary_window);
  const secondary = normalizeCodexRateWindow(rateLimits.secondary || rateLimits.secondary_window);
  if (!primary && !secondary) return null;
  return {
    timestampMs,
    limitId: rateLimits.limit_id || rateLimits.limitId || "unknown",
    limitName: rateLimits.limit_name || rateLimits.limitName || "",
    planType: rateLimits.plan_type || rateLimits.planType || "",
    primary,
    secondary,
  };
}

function normalizeCodexRateWindow(window) {
  if (!window) return null;
  const usedPercent = Number(window.used_percent ?? window.usedPercent);
  const windowMinutes = Number(
    window.windowDurationMins
    ?? window.window_duration_mins
    ?? window.window_minutes
    ?? (window.limit_window_seconds ? window.limit_window_seconds / 60 : 0)
  );
  if (!Number.isFinite(usedPercent)) return null;
  const resetAtMs = normalizeEpochMs(window.resetsAt ?? window.resets_at ?? window.resetAt ?? window.reset_at);
  const resetAfterSeconds = Number(window.resetAfterSeconds ?? window.reset_after_seconds ?? 0);
  return {
    usedPercent,
    windowMinutes: Number.isFinite(windowMinutes) ? windowMinutes : 0,
    resetAtMs: resetAtMs || (resetAfterSeconds > 0 ? Date.now() + resetAfterSeconds * 1000 : null),
  };
}

function normalizeEpochMs(value) {
  if (value == null) return null;
  const number = Number(value);
  if (!Number.isFinite(number) || number <= 0) return null;
  return number > 1e12 ? number : number * 1000;
}

function summarizeCodexRateLimits(rateEvents, now) {
  const fallback = {
    selectedLimitId: "codex",
    source: "log",
    sourceLabel: "日志观测",
    observedAgeText: "--",
    observedAgeMs: null,
    stale: true,
    primary: null,
    secondary: null,
  };
  if (!rateEvents.length) return fallback;
  const preferred = rateEvents.filter((event) => event.limitId === "codex");
  const selectedEvents = preferred.length ? preferred : rateEvents;
  const latest = selectedEvents.slice().sort((a, b) => b.timestampMs - a.timestampMs)[0];
  if (!latest) return fallback;
  const sameLimit = rateEvents.filter((event) => event.limitId === latest.limitId);
  const observedAgeMs = Math.max(0, now - latest.timestampMs);
  return {
    selectedLimitId: latest.limitId,
    source: "log",
    sourceLabel: "日志观测",
    observedAtMs: latest.timestampMs,
    observedAgeText: humanDuration(observedAgeMs, true),
    observedAgeMs,
    stale: observedAgeMs >= CODEX_RATE_LIMIT_STALE_MS,
    primary: summarizeCodexWindow(sameLimit, latest, "primary", now),
    secondary: summarizeCodexWindow(sameLimit, latest, "secondary", now),
  };
}

function summarizeCodexWindow(events, latest, key, now) {
  const latestWindow = latest[key];
  if (!latestWindow) return null;
  const sameWindow = events.filter((event) => {
    const window = event[key];
    return window && window.resetAtMs === latestWindow.resetAtMs;
  });
  const maxUsed = sameWindow.reduce((max, event) => Math.max(max, event[key]?.usedPercent || 0), latestWindow.usedPercent || 0);
  return {
    label: codexWindowLabel(latestWindow.windowMinutes, key),
    usedPercent: maxUsed,
    latestUsedPercent: latestWindow.usedPercent,
    resetAtMs: latestWindow.resetAtMs,
    resetText: latestWindow.resetAtMs ? `重置 ${humanDuration(latestWindow.resetAtMs - now)}` : "重置时间未知",
    samples: sameWindow.length,
  };
}

function codexWindowLabel(windowMinutes, key) {
  if (windowMinutes && windowMinutes <= 5 * 60 + 5) return "5h";
  if (windowMinutes && windowMinutes <= 7 * 24 * 60 + 5) return "1w";
  if (windowMinutes && windowMinutes > 7 * 24 * 60) return "1mo";
  return key === "primary" ? "5h" : "1w";
}

function codexRemainingColor(remainingPercent) {
  const remaining = clamp(Number(remainingPercent || 0), 0, 100);
  if (remaining > 60) return "var(--gd-green)";
  if (remaining >= 30) return "var(--gd-blue)";
  if (remaining >= 15) return "var(--gd-orange)";
  return "var(--gd-red)";
}

function isCodexSessionPath(filePath) {
  return String(filePath || "").toLowerCase().endsWith(".jsonl");
}

function chooseCodexQuota(rpcQuota, logQuota) {
  if (rpcQuota?.primary || rpcQuota?.secondary) return rpcQuota;
  return logQuota || rpcQuota || null;
}

function getCodexWeeklyQuotaWindow(quota) {
  return [quota?.primary, quota?.secondary]
    .find((window) => window?.label === "1w" && Number.isFinite(Number(window.usedPercent))) || null;
}

function buildCodexWeeklyQuotaViewModel(quota) {
  const weekly = getCodexWeeklyQuotaWindow(quota);
  if (!weekly) return { available: false };
  const usedPercent = clamp(Number(weekly.usedPercent), 0, 100);
  const resetText = String(weekly.resetText || "重置时间未知")
    .replace(/^重置\s*/, "")
    .replace(/(\d+(?:\.\d+)?)d(?=\s|$)/, "$1 天")
    .replace(/\s+后$/, "后");
  return {
    available: true,
    label: "1w",
    usedPercent,
    remainingPercent: clamp(100 - usedPercent, 0, 100),
    resetText,
  };
}

function normalizeCodexRpcQuota(payload = {}, now = Date.now()) {
  const byId = payload.rateLimitsByLimitId || payload.rate_limits_by_limit_id || {};
  const direct = payload.rateLimits || payload.rate_limits || {};
  const snapshot = byId.codex || direct.codex || direct;
  const rawPrimary = normalizeCodexRpcWindow(snapshot.primary || snapshot.primary_window, "primary", now);
  const rawSecondary = normalizeCodexRpcWindow(snapshot.secondary || snapshot.secondary_window, "secondary", now);
  const windows = [rawPrimary, rawSecondary].filter(Boolean);
  if (!windows.length) return null;
  const primary = windows.find((window) => window.label === "5h") || null;
  const secondary = windows.find((window) => window.label !== "5h") || null;
  return {
    selectedLimitId: "codex",
    source: "rpc",
    sourceLabel: "实时额度",
    observedAtMs: now,
    observedAgeMs: 0,
    observedAgeText: humanDuration(0, true),
    stale: false,
    primary,
    secondary,
  };
}

function normalizeCodexRpcWindow(window, key, now) {
  if (!window) return null;
  const normalized = normalizeCodexRateWindow(window);
  if (!normalized) return null;
  return {
    label: codexWindowLabel(normalized.windowMinutes, key),
    usedPercent: clamp(normalized.usedPercent, 0, 100),
    latestUsedPercent: clamp(normalized.usedPercent, 0, 100),
    resetAtMs: normalized.resetAtMs,
    resetText: normalized.resetAtMs ? `重置 ${humanDuration(normalized.resetAtMs - now)}` : "重置时间未知",
    samples: 1,
  };
}

function codexCommandCandidates(options = {}) {
  const env = options.env || process.env;
  const candidates = options.commands || [
    env.CODEX_BINARY,
    "/Applications/ChatGPT.app/Contents/Resources/codex",
    "/Applications/Codex.app/Contents/Resources/codex",
    "codex",
  ];
  return [...new Set(candidates.map((value) => String(value || "").trim()).filter(Boolean))]
    .filter((command) => !path.isAbsolute(command) || fs.existsSync(command));
}

function createCodexJsonRpcClient(child, timeoutMs) {
  let nextId = 1;
  let buffer = "";
  let closed = false;
  const pending = new Map();

  const rejectAll = (error) => {
    for (const request of pending.values()) {
      clearTimeout(request.timer);
      request.reject(error);
    }
    pending.clear();
  };

  child.stdout.on("data", (chunk) => {
    buffer += chunk.toString();
    let newlineIndex;
    while ((newlineIndex = buffer.indexOf("\n")) !== -1) {
      const line = buffer.slice(0, newlineIndex).trim();
      buffer = buffer.slice(newlineIndex + 1);
      if (!line) continue;
      let message;
      try {
        message = JSON.parse(line);
      } catch {
        continue;
      }
      const request = pending.get(message.id);
      if (!request) continue;
      clearTimeout(request.timer);
      pending.delete(message.id);
      if (message.error) request.reject(new Error(message.error.message || "Codex RPC failed"));
      else request.resolve(message.result);
    }
  });
  child.on("error", (error) => {
    closed = true;
    rejectAll(error);
  });
  child.on("close", (code) => {
    closed = true;
    rejectAll(new Error(`Codex app-server exited ${code}`));
  });

  return {
    send(method, params) {
      if (closed) return Promise.reject(new Error("Codex app-server is closed"));
      const id = nextId++;
      const message = params === undefined ? { method, id } : { method, id, params };
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          pending.delete(id);
          reject(new Error(`${method} timed out`));
        }, timeoutMs);
        pending.set(id, { resolve, reject, timer });
        child.stdin.write(`${JSON.stringify(message)}\n`);
      });
    },
    notify(method, params) {
      if (closed) return;
      const message = params === undefined ? { method } : { method, params };
      child.stdin.write(`${JSON.stringify(message)}\n`);
    },
  };
}

async function readCodexQuotaRpc(options = {}) {
  const commands = codexCommandCandidates(options);
  const spawnProcess = options.spawn || spawn;
  const timeoutMs = Number(options.timeoutMs || CODEX_RPC_TIMEOUT_MS);
  const now = options.now || Date.now;
  let lastError = null;

  for (const command of commands) {
    let child;
    try {
      const baseEnv = options.env || process.env;
      const fallbackPaths = [
        path.dirname(command),
        "/opt/homebrew/bin",
        "/usr/local/bin",
        "/usr/bin",
        "/bin",
        "/usr/sbin",
        "/sbin",
      ];
      const rpcEnv = {
        ...baseEnv,
        HOME: baseEnv.HOME || os.homedir(),
        PATH: [...String(baseEnv.PATH || "").split(path.delimiter), ...fallbackPaths]
          .filter(Boolean)
          .filter((item, index, values) => values.indexOf(item) === index)
          .join(path.delimiter),
      };
      child = spawnProcess(command, ["app-server"], {
        cwd: options.cwd || rpcEnv.HOME,
        env: rpcEnv,
        stdio: ["pipe", "pipe", "pipe"],
      });
      const rpc = createCodexJsonRpcClient(child, timeoutMs);
      await rpc.send("initialize", {
        clientInfo: { name: "ganwan-agent-dashboard", title: "Ganwan agent dashboard", version: "1.0.0" },
      });
      rpc.notify("initialized", {});
      const rateLimitResult = await rpc.send("account/rateLimits/read");
      const quota = normalizeCodexRpcQuota(rateLimitResult, now());
      if (!quota) throw new Error("Codex RPC returned no quota windows");
      return quota;
    } catch (error) {
      lastError = error;
    } finally {
      if (child) {
        try {
          child.kill("SIGTERM");
        } catch {}
      }
    }
  }
  throw lastError || new Error("Codex CLI not found");
}

function extractCodexModel(value, depth = 0) {
  if (!value || depth > 4) return "";
  if (typeof value.model === "string") return value.model;
  if (typeof value.model_name === "string") return value.model_name;
  if (typeof value.modelName === "string") return value.modelName;
  for (const key of ["metadata", "info", "payload"]) {
    if (value[key]) {
      const found = extractCodexModel(value[key], depth + 1);
      if (found) return found;
    }
  }
  return "";
}

function projectNameFromCwd(cwd) {
  if (!cwd) return "unknown";
  const clean = String(cwd).replace(/\/$/, "");
  return path.basename(clean) || clean;
}

function displayHomePath(value) {
  const home = os.homedir();
  if (value === home) return "~";
  return value.startsWith(`${home}${path.sep}`)
    ? `~${path.sep}${path.relative(home, value)}`
    : value;
}

function getRangeOption(rangeId) {
  return RANGE_OPTIONS.find((range) => range.id === rangeId) || RANGE_OPTIONS[0];
}

function withRangeUpdates(item, statKey) {
  return Object.assign({}, item, { rangeUpdates: item?.[statKey] || 0 });
}

function heatLevel(count, max) {
  if (count <= 0) return 0;
  if (max <= 1) return 1;
  const ratio = count / max;
  if (ratio >= 0.75) return 4;
  if (ratio >= 0.45) return 3;
  if (ratio >= 0.2) return 2;
  return 1;
}

function startOfWeek(date) {
  const copy = new Date(date);
  copy.setHours(0, 0, 0, 0);
  copy.setDate(copy.getDate() - copy.getDay());
  return copy;
}

function endOfWeek(date) {
  const copy = new Date(date);
  copy.setHours(0, 0, 0, 0);
  copy.setDate(copy.getDate() + (6 - copy.getDay()));
  return copy;
}

function daysBetween(start, end) {
  const msPerDay = 24 * 60 * 60 * 1000;
  return Math.round((end.getTime() - start.getTime()) / msPerDay);
}

function addDays(date, days) {
  const copy = new Date(date);
  copy.setDate(copy.getDate() + days);
  return copy;
}

function startOfLocalDay(date) {
  const copy = new Date(date);
  copy.setHours(0, 0, 0, 0);
  return copy;
}

function formatDate(date) {
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const day = String(date.getDate()).padStart(2, "0");
  return `${year}-${month}-${day}`;
}

function formatShortDate(date) {
  const month = date.getMonth() + 1;
  const day = date.getDate();
  const weekdays = ["周日", "周一", "周二", "周三", "周四", "周五", "周六"];
  return `${month}/${day} ${weekdays[date.getDay()]}`;
}

function formatDateLabel(dateText) {
  const date = parseLocalDate(dateText);
  if (!date) return dateText || "--";
  return `${formatShortDate(date)} · ${dateText}`;
}

function parseLocalDate(dateText) {
  const parts = String(dateText || "").split("-").map((part) => Number(part));
  if (parts.length !== 3 || parts.some((part) => !Number.isFinite(part))) return null;
  const date = new Date(parts[0], parts[1] - 1, parts[2]);
  if (date.getFullYear() !== parts[0] || date.getMonth() !== parts[1] - 1 || date.getDate() !== parts[2]) return null;
  return date;
}

function formatNumber(value) {
  return new Intl.NumberFormat("en-US").format(value || 0);
}

function formatCompactNumber(value) {
  const number = Number(value || 0);
  const abs = Math.abs(number);
  if (abs >= 1_000_000_000) return `${trimNumber(number / 1_000_000_000)}B`;
  if (abs >= 1_000_000) return `${trimNumber(number / 1_000_000)}M`;
  if (abs >= 1_000) return `${trimNumber(number / 1_000)}K`;
  return formatNumber(number);
}

function formatPercent(value) {
  const number = Number(value || 0);
  return `${trimNumber(number)}%`;
}

function formatClock(date) {
  return `${String(date.getHours()).padStart(2, "0")}:${String(date.getMinutes()).padStart(2, "0")}:${String(date.getSeconds()).padStart(2, "0")}`;
}

function formatFileSize(bytes) {
  const size = Number(bytes || 0);
  if (size >= 1024 * 1024) return `${trimNumber(size / 1024 / 1024)} MB`;
  if (size >= 1024) return `${trimNumber(size / 1024)} KB`;
  return `${formatNumber(size)} B`;
}

function trimNumber(value) {
  const number = Number(value || 0);
  if (Math.abs(number) >= 100) return number.toFixed(0);
  if (Math.abs(number) >= 10) return number.toFixed(1).replace(/\.0$/, "");
  return number.toFixed(2).replace(/\.0+$/, "").replace(/(\.\d)0$/, "$1");
}

function humanDuration(ms, ago = false) {
  const clamped = Math.max(0, Number(ms || 0));
  const seconds = clamped / 1000;
  let text;
  if (seconds < 60) {
    text = `${Math.max(1, Math.round(seconds))}s`;
  } else if (seconds < 3600) {
    text = `${Math.round(seconds / 60)}m`;
  } else if (seconds < 86400) {
    text = `${trimNumber(seconds / 3600)}h`;
  } else {
    text = `${trimNumber(seconds / 86400)}d`;
  }
  return ago ? `${text} 前` : `${text} 后`;
}

function clamp(value, min, max) {
  return Math.min(Math.max(value, min), max);
}

function formatStatus(status) {
  const normalized = String(status || "active").toLowerCase();
  const labels = {
    active: "运行中",
    complete: "完成",
    completed: "完成",
    hot: "活跃",
    warm: "有推进",
    quiet: "安静",
    blocked: "阻塞",
  };
  return labels[normalized] || status || "运行中";
}

function traySvg() {
  return '<svg viewBox="0 0 48 48"><path d="M10 17l5-8h18l5 8v20H10V17z"/><path d="M10 25h10l3 5h8l3-5h4"/><path d="M17 17h14"/></svg>';
}

function nodesSvg() {
  return '<svg viewBox="0 0 48 48"><path d="M10 10h10v10H10zM28 10h10v10H28zM10 28h10v10H10zM28 28h10v10H28z"/><path d="M20 15h8M15 20v8M33 20v8M20 33h8"/></svg>';
}

function flowSvg() {
  return '<svg viewBox="0 0 48 48"><path d="M14 12h20v8H14zM10 28h12v8H10zM26 28h12v8H26z"/><path d="M24 20v8M16 28v-4h16v4"/></svg>';
}

module.exports.__test = {
  buildCodexWeeklyQuotaViewModel,
  chooseCodexQuota,
  collectConfirmedThreadAttributions,
  collectCodexUsage,
  createCodexWorkerBridge,
  getCodexWeeklyQuotaWindow,
  isCodexSessionPath,
  normalizeCodexRpcQuota,
  loadCodexFileIndex,
  matchConfirmedThread,
  parseCachedCodexSessionFile,
  parseCodexThreadIndex,
  parseCodexSessionFile,
  readCodexQuotaRpc,
  resolvePluginEntryPath,
  saveCodexFileIndex,
};
