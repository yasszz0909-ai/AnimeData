import { v } from "convex/values";

export const publicationStatusValidator = v.union(
  v.literal("HIDDEN"),
  v.literal("COMING_SOON"),
  v.literal("PLAYABLE")
);

export const sourceStatusValidator = v.union(
  v.literal("ONGOING"),
  v.literal("COMPLETED"),
  v.literal("UPCOMING")
);

export const episodeStatusValidator = v.union(
  v.literal("PENDING"),
  v.literal("VERIFIED"),
  v.literal("FAILED")
);

export const jobTypeValidator = v.union(
  v.literal("discover"),
  v.literal("detail"),
  v.literal("verify")
);

export const jobStatusValidator = v.union(
  v.literal("QUEUED"),
  v.literal("RUNNING"),
  v.literal("DONE"),
  v.literal("RETRY"),
  v.literal("FAILED")
);
