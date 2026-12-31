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
    skipped?: "cooldown" | "running" | "error" | "dry";
  }[];
  issue?: { number: number; action: "opened" | "closed" | "none" };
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
  const runs: Json[] = runsRes && runsRes.ok ? ((await runsRes.json()).workflow_runs ?? []) : [];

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
  async function trigger(workflow: string, reason: string) {
    if (inFlight) {
      decisions.actions.push({ workflow, reason, ok: false, skipped: "running" });
      return;
    }
    const last = state.dispatches[workflow];
    const cd = COOLDOWN[workflow] ?? 60;
    if (last && Date.now() - Date.parse(last) < cd * 60000) {
      decisions.actions.push({ workflow, reason, ok: false, skipped: "cooldown" });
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

  state.lastHealth = decisions.health;
  state.lastRunAt = decisions.at;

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
    ].join("\n");
    appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${md}\n`);
  }
}

await main();
