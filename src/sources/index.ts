import type { AnimeSourceAdapter } from "../lib/animehub/adapter";
import { createAnimeindoAdapter } from "../lib/animehub/sources/animeindo";
import { createKuramanimeAdapter } from "../lib/animehub/sources/kuramanime";
import { createKuronimeAdapter } from "../lib/animehub/sources/kuronime";
import { createOploverzAdapter } from "../lib/animehub/sources/oploverz";
import { createOtakudesuAdapter } from "../lib/animehub/sources/otakudesu";
import { createSamehadakuAdapter } from "../lib/animehub/sources/samehadaku";

const adapterFactories = {
  otakudesu: createOtakudesuAdapter,
  oploverz: createOploverzAdapter,
  samehadaku: createSamehadakuAdapter,
  kuronime: createKuronimeAdapter,
  kuramanime: createKuramanimeAdapter,
  animeindo: createAnimeindoAdapter,
} satisfies Record<string, () => AnimeSourceAdapter>;

export type SupportedSourceKey = keyof typeof adapterFactories;

export const SUPPORTED_SOURCE_KEYS = Object.keys(
  adapterFactories
) as SupportedSourceKey[];

export function createAdapter(sourceKey: string): AnimeSourceAdapter | null {
  const factory = adapterFactories[sourceKey as SupportedSourceKey];
  return factory ? factory() : null;
}
