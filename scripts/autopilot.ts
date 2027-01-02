/**
 * Autopilot AnimeData — "dokter" yang menjaga pipeline tetap berjalan tanpa
 * perlu disentuh manusia.
 *
 * Dijalankan .github/workflows/autopilot.yml tiap 15 menit. Alurnya:
 *   1. Baca laporan terakhir (branch reports/status) + riwayat run Actions.
 *   2. Diagnosis kondisi: sehat / lambat / macet / gagal / sumber bermasalah.
 *   3. Dispatch workflow yang relevan dengan COOLDOWN supaya tidak spam.
 *   4. Buka / tutup issue pemeliharaan otomatis.
 *   5. Tulis state + keputusan ke reports/autopilot/ untuk dibaca run berikutnya.
 *
 * Env: GITHUB_TOKEN, GITHUB_REPOSITORY, AUTOPILOT_OUT (opsional)
 */
import { appendFileSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

type Json = Record<string, any>;

interface State {
  dispatches: Record<string, string>;
  healthyStreak: number;
  openIssue?: number;
  lastIssueCommentAt?: string;
  lastHealth?: "ok" | "warn" | "crit";
  lastRunAt?: string;
  lastPlayable?: number;
  lastPlayableAt?: string;
  /** Waktu commit terakhir file last-good di branch db-backup. */
  lastGoodAt?: string;
  /** Terakhir kali laporan mingguan dibuka. */
  lastWeeklyAt?: string;
  /** Riwayat ringkas untuk melihat tren (disimpan maks. 240 titik). */
  history?: { at: string; playable: number; queuedVerify: number; health: string }[];
}

interface Decision {
  at: string;
  health: "ok" | "warn" | "crit";
  playable: number;
  reasons: string[];
  actions: {
    workflow?: string;
    reason: string;
    ok: boolean;
    skipped?: "cooldown" | "running" | "error" | "dry" | "circuit-open";
  }[];
  issue?: { number: number; action: "opened" | "closed" | "none" };
  tuning?: Tuning;
  /** Kegagalan workflow terbaru lengkap dengan step yang gagal. */
  failures?: { workflow: string; run: number; step: string }[];
}

const DRY_RUN = process.env.AUTOPILOT_DRY_RUN === "1";
const REPO = process.env.GITHUB_REPOSITORY || "";
const TOKEN = process.env.GITHUB_TOKEN || "";
const API = process.env.GITHUB_API_URL || "https://api.github.com";
const headers: Record<string, string> = {
  Authorization: `Bearer ${TOKEN}`,
  Accept: "application/vnd.github+json",
  "X-GitHub-Api-Version": "2022-11-28",
  "User-Agent": "animedata-autopilot",
};

/** Cooldown per workflow (menit) supaya autopilot tidak men-dispatch terus-menerus. */
const COOLDOWN: Record<string, number> = {
  "collect-db.yml": 25,
  "auto-repair.yml": 90,
  "snapshot.yml": 60,
  "status-report.yml": 60,
  "enrich-metadata.yml": 360,
  "probe-candidates.yml": 720,
  "source-repair.yml": 120,
};

async function api(path: string, init: RequestInit = {}): Promise<Response | null> {
  try {
    const res = await fetch(`${API}${path}`, {
      ...init,
      headers: { ...headers, ...(init.headers ?? {}) },
    });
    if (!res.ok && res.status !== 404) {
      console.warn(`[api] ${init.method ?? "GET"} ${path} -> ${res.status}`);
    }
    return res;
  } catch (err) {
    console.warn(`[api] ${init.method ?? "GET"} ${path} gagal: ${(err as Error).message}`);
    return null;
  }
}

async function readJsonFile(ref: string, file: string): Promise<Json | null> {
  const res = await api(`/repos/${REPO}/contents/${encodeURIComponent(file)}?ref=${encodeURIComponent(ref)}`, {
    headers: { Accept: "application/vnd.github.raw" },
  });
  if (!res || !res.ok) return null;
  try {
    return (await res.json()) as Json;
  } catch {
    return null;
  }
}

async function createIssue(title: string, body: string): Promise<number | null> {
  const res = await api(`/repos/${REPO}/issues`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ title, body, labels: ["autopilot"] }),
  });
  if (!res || !res.ok) return null;
  const data = (await res.json()) as Json;
  return Number(data.number);
}

async function commentIssue(number: number, body: string) {
  await api(`/repos/${REPO}/issues/${number}/comments`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ body }),
  });
}

async function closeIssue(number: number, comment: string) {
  await commentIssue(number, comment);
  await api(`/repos/${REPO}/issues/${number}`, {
    method: "PATCH",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ state: "closed", state_reason: "completed" }),
  });
}

interface TuningChange {
  field: string;
  from: number;
  to: number;
}

interface Tuning {
  successRate: number;
  changes: TuningChange[];
  applied: boolean;
  reason: string;
}

async function readConfigFile(): Promise<{ config: Json; sha: string } | null> {
  const res = await api(`/repos/${REPO}/contents/runtime.json?ref=config`);
  if (!res || !res.ok) return null;
  try {
    const data = (await res.json()) as Json;
    const text = Buffer.from(String(data.content ?? ""), "base64").toString("utf8");
    return { config: JSON.parse(text) as Json, sha: String(data.sha ?? "") };
  } catch {
    return null;
  }
}

/**
 * Auto tune: menyesuaikan concurrency & jeda antar permintaan berdasarkan
 * tingkat keberhasilan job 3 jam terakhir, lalu menulis hasilnya ke
 * branch `config` (dibaca workflow collect pada run berikutnya).
 */
async function tuneFromMetrics(sourceHealth: Json[]): Promise<Tuning | null> {
  const file = await readConfigFile();
  if (!file) return null;

  let done = 0;
  let failed = 0;
  let retrying = 0;
  for (const row of sourceHealth) {
    done += Number(row.done ?? 0);
    failed += Number(row.failed ?? 0);
    // Job yang gagal dikembalikan ke QUEUED dengan last_error terisi. Tanpa
    // angka ini laju sukses selalu terlihat ~99% padahal badai 403 bisa
    // membuat 2/3 percobaan gagal.
    retrying += Number(row.retrying ?? 0);
  }
  const total = done + failed + retrying;
  if (total < 50) return null; // sampel belum cukup untuk menyimpulkan

  const rate = done / total;
  const config: Json = { ...file.config };
  const changes: TuningChange[] = [];

  const setNumber = (field: string, next: number, min: number, max: number) => {
    const from = Number(config[field] ?? next);
    const clamped = Math.max(min, Math.min(max, Math.round(next)));
    if (clamped !== from) {
      config[field] = clamped;
      changes.push({ field, from, to: clamped });
    }
  };

  // Plafon concurrency dinaikkan dari 40 -> 80 supaya target PLAYABLE besar
  // tetap bisa dikejar saat kesehatan sumber bagus. sourceConcurrency (jumlah
  // permintaan paralel per sumber) ikut disetel karena itu yang menjadi batas
  // nyata throughput HTTP; sebelumnya terkunci di 4 dan tidak pernah dituning.
  if (rate < 0.6) {
    setNumber("concurrency", Number(config.concurrency ?? 24) * 0.7, 6, 80);
    setNumber("sourceConcurrency", Number(config.sourceConcurrency ?? 4) * 0.7, 1, 12);
    setNumber("sourceMinDelayMs", Number(config.sourceMinDelayMs ?? 400) * 1.4, 250, 2000);
  } else if (rate > 0.9) {
    setNumber("concurrency", Number(config.concurrency ?? 24) * 1.15, 6, 80);
    setNumber("sourceConcurrency", Number(config.sourceConcurrency ?? 4) * 1.15, 1, 12);
    setNumber("sourceMinDelayMs", Number(config.sourceMinDelayMs ?? 400) * 0.85, 250, 2000);
  }

  if (changes.length === 0) {
    return { successRate: rate, changes: [], applied: false, reason: "tidak ada perubahan" };
  }

  if (DRY_RUN) {
    console.log("[dry-run] autotune", JSON.stringify(changes));
    return { successRate: rate, changes, applied: false, reason: "dry-run" };
  }

  const res = await api(`/repos/${REPO}/contents/runtime.json`, {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      message: `chore(config): autotune ${changes.map((c) => `${c.field} ${c.from}→${c.to}`).join(", ")}`,
      content: Buffer.from(`${JSON.stringify(config, null, 2)}\n`).toString("base64"),
      sha: file.sha,
      branch: "config",
    }),
  });

  return {
    successRate: rate,
    changes,
    applied: Boolean(res && res.ok),
    reason: res && res.ok ? "ditulis ke branch config" : "gagal menulis config",
  };
}

async function main() {
  if (!REPO || !TOKEN) {
    console.error("GITHUB_REPOSITORY dan GITHUB_TOKEN wajib diisi.");
    process.exit(1);
  }

  const prev = (await readJsonFile("reports/autopilot", "state.json")) ?? {};
  const state: State = {
    dispatches: prev.dispatches ?? {},
    healthyStreak: Number(prev.healthyStreak ?? 0),
    openIssue: prev.openIssue ? Number(prev.openIssue) : undefined,
    lastIssueCommentAt: prev.lastIssueCommentAt,
    lastHealth: prev.lastHealth,
    lastRunAt: prev.lastRunAt,
    lastPlayable: prev.lastPlayable,
    lastPlayableAt: prev.lastPlayableAt,
    history: Array.isArray(prev.history) ? prev.history : [],
  };

  const status = await readJsonFile("reports/status", "animehub-status.json");
  const decisions: Decision = {
    at: new Date().toISOString(),
    health: "ok",
    playable: 0,
    reasons: [],
    actions: [],
  };

  const reasons = decisions.reasons;

  if (!status) {
    reasons.push("laporan status belum ada / tidak terbaca");
    decisions.health = "warn";
  }

  const playable = Number(status?.publication?.PLAYABLE ?? 0);
  decisions.playable = playable;

  if (playable > 0) {
    if (state.lastPlayable !== playable) {
      state.lastPlayable = playable;
      state.lastPlayableAt = decisions.at;
    } else if (state.lastPlayableAt) {
      const staleHours = (Date.now() - Date.parse(state.lastPlayableAt)) / 3600000;
      if (staleHours >= 12) {
        reasons.push(`PLAYABLE tidak naik selama ${staleHours.toFixed(1)} jam (${playable})`);
        decisions.health = "crit";
      }
    }
  }

  // --- Riwayat workflow -----------------------------------------------------
  const runsRes = await api(`/repos/${REPO}/actions/runs?per_page=60`);
  const runsBody = runsRes && runsRes.ok ? ((await runsRes.json()) as { workflow_runs?: Json[] }) : null;
  const runs: Json[] = runsBody?.workflow_runs ?? [];

  // --- Watchdog: run macet / antrean menumpuk (A4) ---------------------------
  const stuck: string[] = [];
  let pendingCount = 0;
  for (const run of runs) {
    const status = String(run.status ?? "");
    const createdAt = Date.parse(String(run.created_at ?? ""));
    if (status === "queued" || status === "pending" || status === "waiting") {
      pendingCount += 1;
    }
    if (!Number.isFinite(createdAt)) continue;
    const ageMinutes = (Date.now() - createdAt) / 60000;
    if (status === "in_progress" && ageMinutes > 210) {
      stuck.push(`${String(run.name ?? "workflow")} #${String(run.run_number ?? "")} berjalan ${ageMinutes.toFixed(0)} menit`);
    }
    if (
      (status === "queued" || status === "pending" || status === "waiting") &&
      ageMinutes > 150
    ) {
      stuck.push(`${String(run.name ?? "workflow")} #${String(run.run_number ?? "")} menunggu ${ageMinutes.toFixed(0)} menit`);
    }
  }
  if (pendingCount > 6) {
    stuck.push(`${pendingCount} run menunggu sekaligus`);
  }
  if (stuck.length) {
    reasons.push(`watchdog: ${stuck.join(" | ")}`);
    decisions.health = "crit";
  }

  // --- Umur backup last-good (B3) --------------------------------------------
  const lastGoodRes = await api(
    `/repos/${REPO}/commits?sha=db-backup&path=animehub.last-good.sqlite.gz&per_page=1`,
  );
  if (lastGoodRes && lastGoodRes.ok) {
    const lastGoodCommits = (await lastGoodRes.json()) as Json[];
    const at = Date.parse(
      String(lastGoodCommits?.[0]?.commit?.committer?.date ?? ""),
    );
    if (Number.isFinite(at)) {
      state.lastGoodAt = new Date(at).toISOString();
      const ageHours = (Date.now() - at) / 3600000;
      if (ageHours > 12) {
        reasons.push(`backup last-good berumur ${ageHours.toFixed(1)} jam`);
        if (decisions.health === "ok") decisions.health = "warn";
      }
    }
  }

  const collectRuns = runs.filter((r) => String(r.name ?? "").startsWith("AnimeHub Collect"));
  const inFlight = collectRuns.find((r) => r.status === "in_progress" || r.status === "queued");
  const lastSuccess = collectRuns.find((r) => r.conclusion === "success");
  const lastSuccessAt = lastSuccess ? Date.parse(lastSuccess.updated_at) : 0;
  const ageMin = lastSuccessAt ? (Date.now() - lastSuccessAt) / 60000 : Infinity;

  if (!inFlight && ageMin > 120) {
    reasons.push(
      Number.isFinite(ageMin)
        ? `tidak ada run kolektor sukses selama ${ageMin.toFixed(0)} menit`
        : "belum ada run kolektor sukses",
    );
    decisions.health = "crit";
  }

  const recentOutcomes = collectRuns.slice(0, 6).map((r) => r.conclusion).filter(Boolean);
  const failedCount = recentOutcomes.filter((c) => c !== "success").length;
  if (recentOutcomes.length >= 3 && failedCount >= recentOutcomes.length - 1) {
    reasons.push(`kolektor gagal ${failedCount}/${recentOutcomes.length} run terakhir`);
    decisions.health = "crit";
  }

  // --- Diagnosa kegagalan workflow ------------------------------------------
  const failures: { workflow: string; run: number; step: string }[] = [];
  const failedRuns = runs
    .filter(
      (r) =>
        r.conclusion === "failure" &&
        Date.now() - Date.parse(String(r.updated_at ?? "")) < 6 * 3600000,
    )
    .slice(0, 3);

  for (const run of failedRuns) {
    const jobRes = await api(`/repos/${REPO}/actions/runs/${String(run.id)}/jobs?per_page=20`);
    const jobBody =
      jobRes && jobRes.ok ? ((await jobRes.json()) as { jobs?: Json[] }) : null;
    let stepName = "tidak diketahui";
    for (const job of jobBody?.jobs ?? []) {
      const steps = Array.isArray(job.steps) ? (job.steps as Json[]) : [];
      const failedStep = steps.find((step) => step.conclusion === "failure");
      if (failedStep) {
        stepName = String(failedStep.name ?? stepName);
        break;
      }
    }
    failures.push({
      workflow: String(run.name ?? "workflow"),
      run: Number(run.run_number ?? 0),
      step: stepName,
    });
  }

  if (failures.length) {
    decisions.failures = failures;
    const unique = [...new Set(failures.map((f) => `${f.workflow} → ${f.step}`))];
    reasons.push(`kegagalan workflow: ${unique.join(" | ")}`);
    if (decisions.health === "ok") decisions.health = "warn";
  }

  // --- Sumber bermasalah ----------------------------------------------------
  const sourceHealth: Json[] = Array.isArray(status?.sourceHealth) ? status.sourceHealth : [];
  const degraded: string[] = [];
  for (const row of sourceHealth) {
    const done = Number(row.done ?? 0);
    const failed = Number(row.failed ?? 0);
    const total = done + failed;
    if (total >= 20 && failed / total > 0.6) {
      degraded.push(`${row.source_key} (${failed}/${total} gagal)`);
    }
  }
  if (degraded.length) {
    reasons.push(`sumber bermasalah: ${degraded.join(", ")}`);
    if (decisions.health === "ok") decisions.health = "warn";
  }

  // --- Auto tune ------------------------------------------------------------
  if (sourceHealth.length > 0) {
    const tuning = await tuneFromMetrics(sourceHealth);
    if (tuning) {
      decisions.tuning = tuning;
      if (tuning.applied) {
        reasons.push(
          `auto tune: ${tuning.changes.map((c) => `${c.field} ${c.from}→${c.to}`).join(", ")}`,
        );
      }
    }
  }

  // --- Antrean verify -------------------------------------------------------
  const jobs: Json[] = Array.isArray(status?.jobs) ? status.jobs : [];
  const queuedVerify = jobs
    .filter((j) => j.type === "verify" && j.status === "QUEUED")
    .reduce((sum, j) => sum + Number(j.n ?? 0), 0);
  if (queuedVerify > 5000) {
    reasons.push(`antrean verify menumpuk: ${queuedVerify} job`);
    if (decisions.health === "ok") decisions.health = "warn";
  }

  // --- Tindakan -------------------------------------------------------------

  // Circuit breaker: bila 3 run terakhir sebuah workflow gagal/batal dalam
  // 45 menit, jangan dispatch lagi (mencegah loop seperti 2 Jan 2027).
  const streakCache = new Map<string, number>();
  async function failureStreak(workflow: string): Promise<number> {
    const cached = streakCache.get(workflow);
    if (cached !== undefined) return cached;
    let streak = 0;
    const res = await api(
      `/repos/${REPO}/actions/workflows/${encodeURIComponent(workflow)}/runs?per_page=5`,
    );
    if (res && res.ok) {
      const data = (await res.json()) as {
        workflow_runs?: { conclusion: string | null; created_at: string }[];
      };
      const now = Date.now();
      for (const run of data.workflow_runs ?? []) {
        if (run.conclusion === null) continue;
        if (now - Date.parse(run.created_at) > 45 * 60000) break;
        if (run.conclusion !== "success") streak += 1;
        else break;
      }
    }
    streakCache.set(workflow, streak);
    return streak;
  }

  async function trigger(workflow: string, reason: string, allowWhileRunning = false) {
    if (inFlight && !allowWhileRunning) {
      decisions.actions.push({ workflow, reason, ok: false, skipped: "running" });
      return;
    }
    const last = state.dispatches[workflow];
    const cd = COOLDOWN[workflow] ?? 60;
    if (last && Date.now() - Date.parse(last) < cd * 60000) {
      decisions.actions.push({ workflow, reason, ok: false, skipped: "cooldown" });
      return;
    }
    if ((await failureStreak(workflow)) >= 3) {
      reasons.push(`${workflow} gagal 3× berturut-turut dalam 45 menit (circuit open)`);
      decisions.actions.push({ workflow, reason, ok: false, skipped: "circuit-open" });
      return;
    }
    if (DRY_RUN) {
      console.log(`[dry-run] dispatch ${workflow} (${reason})`);
      decisions.actions.push({ workflow, reason, ok: false, skipped: "dry" });
      return;
    }
    const res = await api(`/repos/${REPO}/actions/workflows/${encodeURIComponent(workflow)}/dispatches`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ ref: "main" }),
    });
    const ok = Boolean(res && res.ok);
    if (ok) state.dispatches[workflow] = new Date().toISOString();
    decisions.actions.push({ workflow, reason, ok, ...(ok ? {} : { skipped: "error" as const }) });
  }

  if (decisions.health !== "ok") {
    await trigger("collect-db.yml", "pipeline tidak sehat");
    if (decisions.health === "crit") {
      await trigger("auto-repair.yml", "perbaikan data & publikasi");
      await trigger("snapshot.yml", "segarkan katalog");
      await trigger("status-report.yml", "segarkan laporan");
    }
  }

  // Sumber yang sedang rusak/blokir diperbaiki terlepas dari antrean kolektor
  // (workflow-nya memakai grup concurrency yang sama sehingga otomatis mengantre).
  if (degraded.length > 0) {
    await trigger("source-repair.yml", "sumber bermasalah", true);
  }

  // --- Issue pemeliharaan ---------------------------------------------------
  const issueTitle = "Autopilot AnimeData: pipeline perlu perhatian";
  if (decisions.health === "ok") {
    state.healthyStreak += 1;
    if (state.healthyStreak >= 2 && state.openIssue) {
      await closeIssue(
        state.openIssue,
        `Autopilot menutup issue ini karena pipa kembali sehat (${playable} judul PLAYABLE) pada ${decisions.at}.`,
      );
      decisions.issue = { number: state.openIssue, action: "closed" };
      state.openIssue = undefined;
    }
  } else {
    state.healthyStreak = 0;
    const body = [
      `Autopilot menemukan kondisi **${decisions.health}** pada ${decisions.at}.`,
      "",
      "Alasan:",
      ...reasons.map((r) => `- ${r}`),
      "",
      `PLAYABLE saat ini: **${playable}**`,
      "",
      `Tindakan:`,
      ...(decisions.actions.length
        ? decisions.actions.map((a) => `- ${a.workflow ?? "-"}: ${a.ok ? "dispatch" : `dilewati (${a.skipped})`}`)
        : ["- belum ada"]),
    ].join("\n");

    if (decisions.health !== "crit") {
      // "warn" hanya dicatat; issue dibuka untuk kondisi kritis saja.
      decisions.issue = undefined;
    } else if (state.openIssue) {
      const lastComment = state.lastIssueCommentAt ? Date.parse(state.lastIssueCommentAt) : 0;
      const twoHours = 2 * 60 * 60 * 1000;
      if (!DRY_RUN && Date.now() - lastComment > twoHours) {
        await commentIssue(state.openIssue, body);
        state.lastIssueCommentAt = decisions.at;
      }
      decisions.issue = { number: state.openIssue, action: "none" };
    } else if (DRY_RUN) {
      console.log("[dry-run] akan membuka issue:", issueTitle);
    } else {
      const number = await createIssue(issueTitle, body);
      if (number) {
        state.openIssue = number;
        state.lastIssueCommentAt = decisions.at;
        decisions.issue = { number, action: "opened" };
      }
    }
  }

  // --- Riwayat tren ---------------------------------------------------------
  const history = state.history ?? [];
  const previous = history[history.length - 1];
  history.push({
    at: decisions.at,
    playable,
    queuedVerify,
    health: decisions.health,
  });
  while (history.length > 240) history.shift();
  state.history = history;

  const delta = previous ? playable - previous.playable : 0;
  if (delta !== 0) {
    const sign = delta > 0 ? "+" : "";
    reasons.push(`perubahan PLAYABLE sejak run lalu: ${sign}${delta}`);
  }

  state.lastHealth = decisions.health;
  state.lastRunAt = decisions.at;

  // --- Laporan mingguan (E4) ------------------------------------------------
  const lastWeeklyAt = state.lastWeeklyAt ? Date.parse(state.lastWeeklyAt) : 0;
  if (Date.now() - lastWeeklyAt >= 7 * 24 * 3600000) {
    const weekAgo = Date.now() - 7 * 24 * 3600000;
    const points = history.filter((point) => Date.parse(point.at) >= weekAgo);
    const firstPoint = points[0];
    const lastPoint = history[history.length - 1];
    const growth = firstPoint && lastPoint ? lastPoint.playable - firstPoint.playable : 0;
    const body = [
      `Ringkasan 7 hari terakhir (${points.length} titik data).`,
      "",
      `- PLAYABLE: ${firstPoint ? firstPoint.playable : playable} → ${lastPoint ? lastPoint.playable : playable} (${growth >= 0 ? "+" : ""}${growth})`,
      `- Antrean verify saat ini: ${queuedVerify}`,
      `- Kesehatan terakhir: ${decisions.health}`,
      `- Alasan terbaru: ${reasons.length ? reasons.join("; ") : "(tidak ada)"}`,
      "",
      "Dibuat otomatis oleh autopilot AnimeData.",
    ].join("\n");
    if (DRY_RUN) {
      console.log("[dry-run] laporan mingguan siap dibuat");
    } else {
      const weeklyNumber = await createIssue(
        `Ringkasan mingguan AnimeData — ${new Date().toISOString().slice(0, 10)}`,
        body,
      );
      if (weeklyNumber) state.lastWeeklyAt = new Date().toISOString();
    }
  }

  // --- Keluaran -------------------------------------------------------------
  const outDir = process.env.AUTOPILOT_OUT || join(process.cwd(), "reports", "autopilot");
  mkdirSync(dirname(join(outDir, "state.json")), { recursive: true });
  writeFileSync(join(outDir, "state.json"), JSON.stringify(state, null, 2));
  writeFileSync(join(outDir, "last-decision.json"), JSON.stringify(decisions, null, 2));

  console.log(JSON.stringify(decisions, null, 2));

  if (process.env.GITHUB_STEP_SUMMARY) {
    const md = [
      `## Autopilot AnimeData — ${decisions.health.toUpperCase()}`,
      "",
      `PLAYABLE: **${playable}**`,
      "",
      reasons.length ? `Alasan:\n${reasons.map((r) => `- ${r}`).join("\n")}` : "Semua sehat.",
      "",
      decisions.actions.length
        ? `Tindakan:\n${decisions.actions.map((a) => `- ${a.workflow ?? "-"} → ${a.ok ? "dispatch" : a.skipped}`).join("\n")}`
        : "",
      decisions.failures?.length
        ? `Kegagalan workflow:\n${decisions.failures.map((f) => `- ${f.workflow} #${f.run} — step "${f.step}"`).join("\n")}`
        : "",
    ].join("\n");
    appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${md}\n`);
  }
}

await main();
