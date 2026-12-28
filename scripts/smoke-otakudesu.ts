import { OtakudesuAdapter } from "../src/lib/animehub/sources/otakudesu";

const adapter = new OtakudesuAdapter();
const page = await adapter.discoverPage("ongoing", 1);

console.log(
  JSON.stringify(
    {
      count: page.items.length,
      hasNextPage: page.hasNextPage,
      first: page.items[0] ?? null,
    },
    null,
    2
  )
);
