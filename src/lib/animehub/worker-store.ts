import type { Transaction } from "@libsql/client";
import { ConvexHttpClient } from "convex/browser";
import { anyApi } from "convex/server";

import * as turso from "./turso/backend";
import type {
  AnimeDetailInput,
  ClaimedJob,
  DetailResult,
  DiscoveredAnime,
  EmbedStreamInput,
  JobType,
  StreamInput,
} from "./turso/backend";
import { createAnimeHubTursoClient } from "./turso/client";

const api = anyApi as any;

const RETRY_ATTEMPTS = Math.max(
  1,
  Number(process.env.WORKER_DB_RETRY_ATTEMPTS ?? 5),
);
const RETRY_BASE_MS = 500;
const RETRY_MAX_MS = 8_000;

export type WorkerStoreMode = "convex" | "turso";

export interface WorkerStore {
  enqueueJob(args: {
    sourceKey: string;
    type: JobType;
    dedupeKey: string;
    payload: unknown;
    nextRunAt?: number;
  }): Promise<unknown>;
  requeueFailedVerifications(args: {
    olderThanMs?: number;
    sourceKeys?: string[];
  }): Promise<{ requeued: number }>;
  upsertDiscoveryBatch(args: {
    sourceKey: string;
    items: DiscoveredAnime[];
  }): Promise<unknown>;
  applyAnimeDetail(args: AnimeDetailInput): Promise<DetailResult>;
  saveEmbedStream(args: EmbedStreamInput): Promise<{
    publicationStatus: turso.PublicationStatus;
    playbackMode?: "embed";
    blocked?: boolean;
  }>;
  saveStream(args: StreamInput): Promise<{
    publicationStatus: turso.PublicationStatus;
    blocked?: boolean;
  }>;
  claimJobs(args: {
    workerId: string;
    limit?: number;
    leaseMs?: number;
    sourceKeys?: string[];
  }): Promise<ClaimedJob[]>;
  completeJob(args: {
    jobId: string;
    status: "DONE" | "QUEUED" | "FAILED";
    nextRunAt?: number;
    lastError?: string;
  }): Promise<unknown>;
  markVerificationFailure(args: {
    episodeId: string;
    error: string;
    nextVerificationAt: number;
  }): Promise<unknown>;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function errorCode(error: unknown): string {
  return error && typeof error === "object" && "code" in error
    ? String((error as { code?: unknown }).code ?? "")
    : "";
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function isTransientDatabaseError(error: unknown): boolean {
  const code = errorCode(error);
  if (
    code === "SQLITE_BUSY" ||
    code === "SQLITE_LOCKED" ||
    code === "SQLITE_BUSY_SNAPSHOT" ||
    code === "SQLITE_PROTOCOL"
  ) {
    return true;
  }

  const message = errorText(error);
  if (code === "SQLITE_CONSTRAINT" || /Unauthorized/i.test(message)) {
    return false;
  }

  return /SQLITE_BUSY|SQLITE_LOCKED|database is locked|fetch failed|ECONNRESET|ECONNREFUSED|ETIMEDOUT|EAI_AGAIN|ENOTFOUND|socket hang up|UND_ERR_SOCKET|connection closed|timed out|HTTP 429|HTTP 502|HTTP 503|HTTP 504|status 429|status 502|status 503|status 504/i.test(
    message,
  );
}

async function withRetry<T>(operation: () => Promise<T>): Promise<T> {
  let lastError: unknown;
  for (let attempt = 1; attempt <= RETRY_ATTEMPTS; attempt += 1) {
    try {
      return await operation();
    } catch (error) {
      lastError = error;
      if (attempt >= RETRY_ATTEMPTS || !isTransientDatabaseError(error)) {
        throw error;
      }
      const delay = Math.min(
        RETRY_MAX_MS,
        RETRY_BASE_MS * 2 ** (attempt - 1) + Math.random() * RETRY_BASE_MS,
      );
      console.warn(
        `Database sibuk (attempt ${attempt}/${RETRY_ATTEMPTS}), mencoba ulang dalam ${Math.round(delay)}ms`,
      );
      await sleep(delay);
    }
  }
  throw lastError;
}

function createConvexStore(
  convexUrl: string,
  collectorToken: string,
): WorkerStore {
  const client = new ConvexHttpClient(convexUrl);

  return {
    async enqueueJob(args) {
      return await client.mutation(api.collector.enqueueJob, {
        token: collectorToken,
        ...args,
      });
    },
    async requeueFailedVerifications(args) {
      return (await client.mutation(
        api.collector.requeueFailedVerifications,
        {
          token: collectorToken,
          ...args,
        },
      )) as { requeued: number };
    },
    async upsertDiscoveryBatch(args) {
      return await client.mutation(api.ingest.upsertDiscoveryBatch, {
        token: collectorToken,
        ...args,
      });
    },
    async applyAnimeDetail(args) {
      return (await client.mutation(api.ingest.applyAnimeDetail, {
        token: collectorToken,
        ...args,
      })) as DetailResult;
    },
    async saveEmbedStream(args) {
      return await client.mutation(api.ingest.saveEmbedStream, {
        token: collectorToken,
        ...args,
      });
    },
    async saveStream(args) {
      return await client.mutation(api.ingest.saveStream, {
        token: collectorToken,
        ...args,
      });
    },
    async claimJobs(args) {
      return (await client.mutation(api.collector.claimJobs, {
        token: collectorToken,
        ...args,
      })) as ClaimedJob[];
    },
    async completeJob(args) {
      return await client.mutation(api.collector.completeJob, {
        token: collectorToken,
        ...args,
      });
    },
    async markVerificationFailure(args) {
      return await client.mutation(api.ingest.markVerificationFailure, {
        token: collectorToken,
        ...args,
      });
    },
  };
}

function createTursoStore(collectorToken: string): WorkerStore {
  const client = createAnimeHubTursoClient();

  async function withWrite<T>(
    operation: (tx: Transaction) => Promise<T>,
  ): Promise<T> {
    return withRetry(async () => {
      const tx = await client.transaction("write");
      try {
        const result = await operation(tx);
        await tx.commit();
        return result;
      } catch (error) {
        try {
          await tx.rollback();
        } catch {
          // The transaction may already be closed after a failed commit.
        }
        throw error;
      }
    });
  }

  return {
    async enqueueJob(args) {
      return withWrite((tx) =>
        turso.enqueueJob(tx, { token: collectorToken, ...args }),
      );
    },
    async requeueFailedVerifications(args) {
      return withWrite((tx) =>
        turso.requeueFailedVerifications(tx, {
          token: collectorToken,
          ...args,
        }),
      );
    },
    async upsertDiscoveryBatch(args) {
      return withWrite((tx) =>
        turso.upsertDiscoveryBatch(tx, {
          token: collectorToken,
          ...args,
        }),
      );
    },
    async applyAnimeDetail(args) {
      return withWrite((tx) =>
        turso.applyAnimeDetail(tx, { token: collectorToken, ...args }),
      );
    },
    async saveEmbedStream(args) {
      return withWrite((tx) =>
        turso.saveEmbedStream(tx, { token: collectorToken, ...args }),
      );
    },
    async saveStream(args) {
      return withWrite((tx) =>
        turso.saveStream(tx, { token: collectorToken, ...args }),
      );
    },
    async claimJobs(args) {
      return withWrite((tx) =>
        turso.claimJobs(tx, { token: collectorToken, ...args }),
      );
    },
    async completeJob(args) {
      return withWrite((tx) =>
        turso.completeJob(tx, { token: collectorToken, ...args }),
      );
    },
    async markVerificationFailure(args) {
      return withWrite((tx) =>
        turso.markVerificationFailure(tx, {
          token: collectorToken,
          ...args,
        }),
      );
    },
  };
}

export function createWorkerStore(args: {
  mode: WorkerStoreMode;
  collectorToken: string;
  convexUrl?: string;
}): WorkerStore {
  if (args.mode === "turso") return createTursoStore(args.collectorToken);
  if (!args.convexUrl) {
    throw new Error("CONVEX_URL belum diset");
  }
  return createConvexStore(args.convexUrl, args.collectorToken);
}
