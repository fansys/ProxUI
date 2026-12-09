import * as ProxUtils from "./utils.js";

const MODE_LABELS = { snapshot: "快照", suspend: "挂起", stop: "停机" };
const RETENTION_LABELS = {
  "keep-last": "最近",
  "keep-hourly": "每小时",
  "keep-daily": "每日",
  "keep-weekly": "每周",
  "keep-monthly": "每月",
  "keep-yearly": "每年",
};

function emptyJob() {
  return {
    id: "", enabled: true, schedule: "", storage: "", selection: "vmid",
    vmid: [], pool: "", exclude: [], mode: "snapshot", compress: "zstd",
    "keep-last": "", "notes-template": "",
  };
}

function emptyRestore() {
  return {
    volid: "", node: "", type: "", sourceVmid: "",
    targetNode: "", vmid: "", storage: "",
    force: false, start: false, unique: false, confirm: "",
  };
}

// Backups page: scheduled vzdump jobs, backup storage usage, and stored backups
// grouped per guest (including guests with no backup at all, and backups whose
// guest no longer exists).
export function backupsApp(initial) {
  return {
    jobs: initial.jobs || [],
    storages: initial.storages || [],
    guests: initial.guests || [],
    pools: initial.pools || [],
    totals: initial.totals ||
      { count: 0, size: 0, real: 0, covered: 0, guests: 0, latest: 0 },

    search: "",
    storageFilter: "",
    coverage: "",
    expanded: [],
    loading: false,
    busyJob: null,
    busyGuest: null,
    busyVolid: null,
    dialog: null,
    _modals: {},
    form: { storage: "", mode: "snapshot", compress: "zstd" },

    jobForm: emptyJob(),
    jobError: "",
    jobSaving: false,

    configVolid: "",
    configText: "",
    configError: "",
    configLoading: false,

    restore: emptyRestore(),
    restoreNodes: [],
    restoreStorages: [],
    restoreCheck: null,
    restoreNextId: "",
    restoreError: "",
    restoreBusy: false,
    restoreTask: null,

    fmtBytes: ProxUtils.formatBytes,
    fmtDate: ProxUtils.formatDateTime,

    /** Relative age ("3d ago"), which reads better than a timestamp for recency. */
    fmtAgo(unixSeconds) {
      if (!unixSeconds) return "从未备份";
      const mins = Math.floor((Date.now() / 1000 - unixSeconds) / 60);
      if (mins < 1) return "刚刚";
      if (mins < 60) return `${mins} 分钟前`;
      const hours = Math.floor(mins / 60);
      if (hours < 24) return `${hours} 小时前`;
      const days = Math.floor(hours / 24);
      if (days < 31) return `${days} 天前`;
      return ProxUtils.formatDateTime(unixSeconds).split(",")[0];
    },

    usedPct(s) {
      if (!s.total) return 0;
      return Math.min(100, (s.used / s.total) * 100);
    },

    /** How much of the logical backup data the storage does not actually store. */
    savingPct(s) {
      return s.ratio ? Math.round((1 - s.ratio) * 100) : 0;
    },

    sizeText(row) {
      if (row.kind === "backup") return ProxUtils.formatBytes(row.backup.real ?? row.backup.size);
      return row.guest.count ? ProxUtils.formatBytes(row.guest.real ?? row.guest.size) : "—";
    },

    modeLabel(mode) {
      return mode ? MODE_LABELS[mode] || mode : MODE_LABELS.snapshot;
    },

    sizeTitle(row) {
      const logical = row.kind === "backup" ? row.backup.size : row.guest.size;
      if (!logical) return "";
      return `逻辑大小：${ProxUtils.formatBytes(logical)}`;
    },

    /** Real guests only — a job cannot select an orphan, and templates are skipped. */
    get selectableGuests() {
      return this.guests.filter(g => !g.orphan);
    },

    countFor(storage) {
      return this.guests.reduce(
        (a, g) => a + g.backups.filter(b => b.storage === storage).length, 0);
    },

    selectionLabel(j) {
      if (j.vmid) {
        const ids = String(j.vmid).split(",").filter(Boolean);
        return ids.length > 6
          ? `${ids.slice(0, 6).join(", ")} 等 ${ids.length} 台`
          : ids.join(", ");
      }
      if (j.pool) return `资源池：${j.pool}`;
      if (j.all) return j.exclude ? `全部（排除 ${j.exclude}）` : "全部虚拟机和容器";
      return "—";
    },

    retentionLabel(j) {
      const prune = j["prune-backups"];
      if (prune && typeof prune === "object") {
        const parts = Object.entries(prune)
          .filter(([, v]) => v !== undefined && v !== null && v !== "")
          .map(([k, v]) => `${RETENTION_LABELS[k] || k}：${v}`);
        if (parts.length) return parts.join(", ");
      }
      if (j.maxfiles) return `最多 ${j.maxfiles} 份`;
      return "—";
    },

    shortVolid(volid) {
      const idx = volid.indexOf(":");
      return idx === -1 ? volid : volid.slice(idx + 1);
    },

    get visibleGuests() {
      const q = this.search.trim().toLowerCase();
      return this.guests.filter(g => {
        if (q && !`${g.name} ${g.vmid}`.toLowerCase().includes(q)) return false;
        if (this.storageFilter &&
            !g.backups.some(b => b.storage === this.storageFilter)) return false;
        if (this.coverage === "none" && (g.count > 0 || g.orphan || g.template)) return false;
        if (this.coverage === "some" && g.count === 0) return false;
        if (this.coverage === "orphan" && !g.orphan) return false;
        return true;
      });
    },

    /** Guest rows interleaved with the backup rows of whichever are expanded. */
    get visibleRows() {
      const rows = [];
      for (const g of this.visibleGuests) {
        rows.push({ kind: "guest", key: `g-${g.vmid}`, guest: g });
        if (!this.expanded.includes(g.vmid)) continue;
        for (const b of this.visibleBackups(g)) {
          rows.push({ kind: "backup", key: `b-${b.volid}`, guest: g, backup: b });
        }
      }
      return rows;
    },

    visibleBackups(g) {
      return this.storageFilter
        ? g.backups.filter(b => b.storage === this.storageFilter)
        : g.backups;
    },

    rowClass(row) {
      if (row.kind === "backup") return "sub-row";
      if (row.guest.count === 0 && !row.guest.template && !row.guest.orphan) {
        return "no-backup-row";
      }
      return "";
    },

    toggle(g) {
      if (g.count === 0) return;
      const i = this.expanded.indexOf(g.vmid);
      if (i === -1) this.expanded.push(g.vmid);
      else this.expanded.splice(i, 1);
    },

    async reload() {
      this.loading = true;
      try {
        const r = await ProxUtils.apiJson("/api/backups");
        this.jobs = r.jobs || [];
        this.storages = r.storages || [];
        this.guests = r.guests || [];
        this.recomputeTotals();
      } catch (e) {
        ProxUtils.notify("刷新备份失败：" + e.message, "error");
      } finally {
        this.loading = false;
      }
    },

    recomputeTotals() {
      const all = this.guests.flatMap(g => g.backups);
      const real = this.guests.filter(g => !g.orphan && !g.template);
      this.totals = {
        count: all.length,
        size: all.reduce((a, b) => a + (b.size || 0), 0),
        real: this.storages.reduce((a, s) => a + (s.backup_used || 0), 0),
        estimated: this.storages.some(s => s.dedup),
        covered: real.filter(g => g.count > 0).length,
        guests: real.length,
        latest: all.reduce((a, b) => Math.max(a, b.ctime || 0), 0),
        orphans: this.guests.filter(g => g.orphan).length,
      };
    },

    async toggleJob(j) {
      this.busyJob = j.id;
      try {
        const r = await ProxUtils.apiJson(`/api/backups/job/${j.id}/toggle`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ enabled: !j.enabled }),
        });
        j.enabled = r.enabled;
        ProxUtils.notify(r.message, "success");
      } catch (e) {
        ProxUtils.notify("更新备份任务失败：" + e.message, "error");
      } finally {
        this.busyJob = null;
      }
    },

    async runJob(j) {
      const what = this.selectionLabel(j);
      if (!confirm(`立即运行备份任务 ${j.id}？\n\n备份范围：${what}\n存储：${j.storage}` +
                   `\n模式：${this.modeLabel(j.mode)}` +
                   `\n\n可在任务页查看进度。`)) return;
      this.busyJob = j.id;
      try {
        const r = await ProxUtils.apiJson(`/api/backups/job/${j.id}/run`, { method: "POST" });
        ProxUtils.notify(r.message, "success");
        (r.failed || []).forEach(f => ProxUtils.notify(f, "error"));
      } catch (e) {
        ProxUtils.notify("启动备份任务失败：" + e.message, "error");
      } finally {
        this.busyJob = null;
      }
    },

    backupNow(g) {
      this.form = {
        storage: this.storages.length ? this.storages[0].storage : "",
        mode: "snapshot",
        compress: "zstd",
      };
      this.dialog = g;
      this._modal("backupModal").show();
    },

    _modal(ref) {
      if (!this._modals[ref]) {
        this._modals[ref] = new bootstrap.Modal(this.$refs[ref]);
      }
      return this._modals[ref];
    },

    newJob() {
      this.jobForm = emptyJob();
      this.jobForm.storage = this.storages.length ? this.storages[0].storage : "";
      this.jobError = "";
      this._modal("jobModal").show();
    },

    editJob(j) {
      const prune = j["prune-backups"];
      this.jobForm = {
        id: j.id,
        enabled: !!j.enabled,
        schedule: j.schedule || "",
        storage: j.storage || "",
        selection: j.pool ? "pool" : (j.all ? "all" : "vmid"),
        vmid: String(j.vmid || "").split(",").filter(Boolean),
        pool: j.pool || "",
        exclude: String(j.exclude || "").split(",").filter(Boolean),
        mode: j.mode || "snapshot",
        compress: j.compress || "zstd",
        "keep-last": (prune && prune["keep-last"]) || "",
        "notes-template": j["notes-template"] || "",
      };
      this.jobError = "";
      this._modal("jobModal").show();
    },

    async submitJob() {
      this.jobSaving = true;
      this.jobError = "";
      const editing = !!this.jobForm.id;
      try {
        await ProxUtils.apiJson(
          editing ? `/api/backups/job/${this.jobForm.id}` : "/api/backups/job",
          {
            method: editing ? "PUT" : "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify(this.jobForm),
          });
        this._modal("jobModal").hide();
        ProxUtils.notify(editing ? "备份任务已更新。" : "备份任务已创建。", "success");
        await this.reload();
      } catch (e) {
        this.jobError = e.message;
      } finally {
        this.jobSaving = false;
      }
    },

    async deleteJob(j) {
      if (!confirm(`删除备份任务 ${j.id}？\n\n计划：${j.schedule || "—"}` +
                   `\n备份范围：${this.selectionLabel(j)}` +
                   `\n\n只删除备份计划，已保存的备份会保留。`)) return;
      this.busyJob = j.id;
      try {
        await ProxUtils.apiJson(`/api/backups/job/${j.id}`, { method: "DELETE" });
        this.jobs = this.jobs.filter(x => x.id !== j.id);
        ProxUtils.notify("备份任务已删除。", "success");
      } catch (e) {
        ProxUtils.notify("删除备份任务失败：" + e.message, "error");
      } finally {
        this.busyJob = null;
      }
    },

    async showConfig(b) {
      this.configVolid = b.volid;
      this.configText = "";
      this.configError = "";
      this.configLoading = true;
      this._modal("configModal").show();
      try {
        const q = new URLSearchParams({ volid: b.volid, node: b.node });
        const r = await ProxUtils.apiJson(`/api/backups/content/config?${q}`);
        this.configText = r.config || "（空）";
      } catch (e) {
        this.configError = e.message;
      } finally {
        this.configLoading = false;
      }
    },

    async openRestore(b) {
      this.restoreError = "";
      this.restoreCheck = null;
      this.restoreNextId = "";
      this.restoreStorages = [];
      this.restore = {
        ...emptyRestore(),
        volid: b.volid,
        node: b.node,
        type: b.type || "",
        sourceVmid: String(b.vmid || ""),
        targetNode: b.node,
        vmid: String(b.vmid || ""),
      };
      this._modal("restoreModal").show();
      await Promise.all([
        this.loadRestoreNodes(),
        this.loadRestoreStorages(),
        this.loadRestoreNextId(),
      ]);
      await this.checkRestoreVmid();
    },

    async loadRestoreNodes() {
      try {
        this.restoreNodes = await ProxUtils.apiJson("/api/nodes");
      } catch {
        this.restoreNodes = this.restore.node ? [{ name: this.restore.node }] : [];
      }
    },

    async loadRestoreStorages() {
      const node = this.restore.targetNode;
      if (!node) return;
      try {
        const q = new URLSearchParams({ vm_type: this.restore.type || "qemu" });
        this.restoreStorages = await ProxUtils.apiJson(`/api/node/${node}/storages?${q}`);
      } catch {
        this.restoreStorages = [];
      }
      if (!this.restoreStorages.some(s => s.storage === this.restore.storage)) {
        this.restore.storage = "";
      }
    },

    async loadRestoreNextId() {
      try {
        const r = await ProxUtils.apiJson("/api/cluster/nextid");
        this.restoreNextId = String(r.vmid || "");
      } catch {
        this.restoreNextId = "";
      }
    },

    /** Whether the chosen target VMID is free — drives the overwrite warning. */
    async checkRestoreVmid() {
      const vmid = String(this.restore.vmid || "").trim();
      this.restoreCheck = null;
      if (!/^\d+$/.test(vmid)) return;
      try {
        this.restoreCheck = await ProxUtils.apiJson(`/api/cluster/vmid/${vmid}/check`);
      } catch {
        this.restoreCheck = null;
      }
      if (this.restoreCheck && this.restoreCheck.available) {
        this.restore.force = false;
        this.restore.confirm = "";
      }
    },

    useNextIdForRestore() {
      if (!this.restoreNextId) return;
      this.restore.vmid = this.restoreNextId;
      this.checkRestoreVmid();
    },

    get restoreTargetInUse() {
      return !!(this.restoreCheck && this.restoreCheck.available === false);
    },

    get restoreConfirmed() {
      return this.restore.confirm.trim() === String(this.restore.vmid || "").trim();
    },

    get canRestore() {
      if (this.restoreBusy) return false;
      if (!this.restore.volid || !this.restore.targetNode) return false;
      if (!/^\d+$/.test(String(this.restore.vmid || "").trim())) return false;
      if (this.restoreTargetInUse && !(this.restore.force && this.restoreConfirmed)) {
        return false;
      }
      return true;
    },

    async submitRestore() {
      if (!this.canRestore) return;
      const r = this.restore;
      this.restoreError = "";
      this.restoreBusy = true;
      const body = {
        volid: r.volid,
        node: r.targetNode,
        vmid: r.vmid,
        storage: r.storage,
        start: r.start,
        unique: r.unique,
      };
      // force is only ever sent when the overwrite was explicitly confirmed.
      if (this.restoreTargetInUse && r.force && this.restoreConfirmed) {
        body.force = true;
        body.confirm_vmid = r.confirm.trim();
      }
      try {
        const res = await ProxUtils.apiJson("/api/backups/restore", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(body),
        });
        this._modal("restoreModal").hide();
        this.restoreTask = { upid: res.upid, node: res.node, vmid: res.vmid };
        ProxUtils.notify(res.message + "可在任务页查看进度。", "success");
      } catch (e) {
        this.restoreError = e.message;
      } finally {
        this.restoreBusy = false;
      }
    },

    async submitBackup() {
      const g = this.dialog;
      if (!g) return;
      this._modal("backupModal").hide();
      this.dialog = null;
      this.busyGuest = g.vmid;
      try {
        const r = await ProxUtils.apiJson(`/api/backups/guest/${g.vmid}/run`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(this.form),
        });
        ProxUtils.notify(r.message + "可在任务页查看进度。", "success");
      } catch (e) {
        ProxUtils.notify("启动备份失败：" + e.message, "error");
      } finally {
        this.busyGuest = null;
      }
    },

    async removeBackup(g, b) {
      if (!confirm(`删除此备份？\n\n${b.volid}\n${ProxUtils.formatBytes(b.size)}` +
                   `\n备份时间：${ProxUtils.formatDateTime(b.ctime)}\n\n此操作无法撤销。`)) return;
      this.busyVolid = b.volid;
      try {
        await ProxUtils.apiJson("/api/backups/content", {
          method: "DELETE",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ volid: b.volid, node: b.node }),
        });
        g.backups = g.backups.filter(x => x.volid !== b.volid);
        g.count = g.backups.length;
        g.size = g.backups.reduce((a, x) => a + (x.size || 0), 0);
        g.latest = g.backups.reduce((a, x) => Math.max(a, x.ctime || 0), 0);
        this.recomputeTotals();
        ProxUtils.notify("备份已删除。", "success");
      } catch (e) {
        ProxUtils.notify("删除失败：" + e.message, "error");
      } finally {
        this.busyVolid = null;
      }
    },
  };
}
