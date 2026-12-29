/**
 * Hard content gate for the public AnimeHub catalog.
 *
 * Hentai/adult titles must never be published. Match complete genre labels,
 * never substrings, so the mainstream "Adult Cast" genre is not blocked.
 */
const BLOCKED_GENRE =
  /^(?:hentai|porn(?:ography)?|erotica|erotic|erotika|nsfw|explicit|adult(?:s)?(?:\s+only)?|r[-\s]?18\+?|18\s*\+|18\+?|xxx|bokep(?:an)?|dewasa)$/i;

export interface ContentPolicyInput {
  title: string;
  genres: readonly string[];
}

export interface ContentPolicyDecision {
  blocked: boolean;
  reason?: "hentai";
  matchedGenre?: string;
}

export function classifyContentPolicy(
  input: ContentPolicyInput,
): ContentPolicyDecision {
  for (const rawGenre of input.genres) {
    const genre = rawGenre.trim();
    if (genre && BLOCKED_GENRE.test(genre)) {
      return { blocked: true, reason: "hentai", matchedGenre: genre };
    }
  }
  return { blocked: false };
}
