import type { Doc, Id } from "../_generated/dataModel";
import type { MutationCtx } from "../_generated/server";

function decidePublication(
  anime: Doc<"anime">,
  episodes: Doc<"episodes">[]
): "HIDDEN" | "COMING_SOON" | "PLAYABLE" {
  if (anime.contentPolicy === "blocked") {
    return "HIDDEN";
  }

  if (!anime.title.trim() || !anime.posterUrl?.trim()) {
    return "HIDDEN";
  }

  if (anime.sourceStatus === "UPCOMING") {
    return "COMING_SOON";
  }

  if (!anime.type.trim()) {
    return "HIDDEN";
  }

  if (anime.sourceStatus === "COMPLETED" && !anime.synopsis?.trim()) {
    return "HIDDEN";
  }

  if (episodes.length === 0) {
    return "HIDDEN";
  }

  const regular = episodes
    .filter((episode) => !episode.isSpecial && episode.number !== undefined)
    .sort((a, b) => (a.number ?? 0) - (b.number ?? 0));

  if (regular.length === 0) {
    return "HIDDEN";
  }

  const numbers = regular.map((episode) => episode.number as number);
  if (numbers.some((number) => !Number.isInteger(number) || number < 1)) {
    return "HIDDEN";
  }

  // A title does not have to be complete before it can be watched. Long
  // ongoing series and archive titles stay visible as soon as at least one
  // regular episode has passed playback verification. Only verified episodes
  // are returned by the public catalog query.
  if (regular.some((episode) => episode.status === "VERIFIED")) {
    return "PLAYABLE";
  }

  return "HIDDEN";
}

export async function recomputePublication(
  ctx: MutationCtx,
  animeId: Id<"anime">
) {
  const anime = await ctx.db.get(animeId);
  if (!anime) return null;

  const episodes = await ctx.db
    .query("episodes")
    .withIndex("by_animeId_episodeKey", (q) => q.eq("animeId", animeId))
    .collect();

  const regular = episodes.filter(
    (episode) => !episode.isSpecial && episode.number !== undefined
  );
  const status = decidePublication(anime, episodes);
  const now = Date.now();

  await ctx.db.patch(animeId, {
    publicationStatus: status,
    regularEpisodeCount: regular.length,
    verifiedEpisodeCount: regular.filter((episode) => episode.status === "VERIFIED").length,
    lastVerifiedAt: status === "PLAYABLE" ? now : anime.lastVerifiedAt,
    updatedAt: now,
  });

  return status;
}
