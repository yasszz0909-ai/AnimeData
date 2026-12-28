import type { AnimeSourceAdapter } from "../lib/animehub/adapter";
import { createOtakudesuAdapter } from "../lib/animehub/sources/otakudesu";

const adapterFactories = {
  otakudesu: createOtakudesuAdapter,
} satisfies Record<string, () => AnimeSourceAdapter>;

export type SupportedSourceKey = keyof typeof adapterFactories;

export const SUPPORTED_SOURCE_KEYS = Object.keys(
  adapterFactories
) as SupportedSourceKey[];

export function createAdapter(sourceKey: string): AnimeSourceAdapter | null {
  const factory = adapterFactories[sourceKey as SupportedSourceKey];
  return factory ? factory() : null;
}
