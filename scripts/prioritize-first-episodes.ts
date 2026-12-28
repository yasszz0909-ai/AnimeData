import { ConvexHttpClient } from "convex/browser";
import { anyApi } from "convex/server";

const token = process.env.COLLECTOR_TOKEN;
if (!token) throw new Error("COLLECTOR_TOKEN wajib diisi");
const convexUrl = process.env.CONVEX_URL ?? "https://dusty-cobra-153.convex.cloud";
const client = new ConvexHttpClient(convexUrl);
const workerId = `priority-loop-${Date.now()}`;
const laterAt =
  Date.now() + Number(process.env.PRIORITY_LATER_HOURS ?? "12") * 60 * 60 * 1000;
const startedAt = Date.now();
const maxRuntimeMs = Number(process.env.PRIORITY_MAX_RUNTIME_MS ?? String(45 * 60 * 1000));
let scanned = 0;
let deferred = 0;
let first = 0;
let details = 0;

function episodeNumber(url: string | undefined): number | null {
  if (!url) return null;
  const match =
    url.match(/(?:episode|eps?)[-_/]?(\d+)\/?$/i) ??
    url.match(/\/(\d+)\/?$/);
  if (!match) return null;
  const value = Number(match[1]);
  return Number.isFinite(value) ? value : null;
}

for (
  let round = 0;
  round < 100000 && Date.now() - startedAt < maxRuntimeMs;
  round += 1
) {
  const jobs = (await client.mutation(anyApi.collector.claimJobs, {
    token,
    workerId,
    limit: 50,
    leaseMs: 5 * 60 * 1000,
  })) as Array<{
    id: string;
    type: string;
    payload?: { sourceEpisodeUrl?: string };
  }>;

  if (jobs.length === 0) {
    await new Promise((resolve) => setTimeout(resolve, 5000));
    continue;
  }
  scanned += jobs.length;

  for (const job of jobs) {
    if (job.type !== "verify") {
      // Keep details moving: they create the episode sources that make titles
      // visible. Only verification order needs to be reshaped.
      await client.mutation(anyApi.collector.completeJob, {
        token,
        jobId: job.id,
        status: "QUEUED",
        nextRunAt: Date.now(),
      });
      details += 1;
      continue;
    }

    const number = episodeNumber(job.payload?.sourceEpisodeUrl);
    if (number !== null && number <= 1) {
      first += 1;
      await client.mutation(anyApi.collector.completeJob, {
        token,
        jobId: job.id,
        status: "QUEUED",
        nextRunAt: Date.now() + 2 * 60 * 1000,
      });
      continue;
    }

    await client.mutation(anyApi.collector.completeJob, {
      token,
      jobId: job.id,
      status: "QUEUED",
      nextRunAt: laterAt,
    });
    deferred += 1;
  }

  if (round % 10 === 0) {
    console.log(
      JSON.stringify({
        round,
        scanned,
        deferred,
        first,
        details,
        at: new Date().toISOString(),
      })
    );
  }
}

console.log(JSON.stringify({ done: true, scanned, deferred, first, details }));
