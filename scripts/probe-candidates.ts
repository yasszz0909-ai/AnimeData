/**
 * Probe ringan kandidat sumber baru (1x seminggu).
 *
 * Hanya memeriksa apakah host menjawab konten asli, bukan halaman parkir /
 * anti-bot. Tidak menulis database dan tidak memakai proxy.
 */
const candidates = (
  process.env.PROBE_URLS ??
  [
    "https://animepahe.su/",
    "https://animekai.to/",
    "https://anoboy.fit/",
    "https://animekuindo.com/",
  ].join(",")
)
  .split(",")
  .map((value) => value.trim())
  .filter(Boolean);

const BLOCK_PATTERN =
  /attention required|just a moment|checking your browser|noindex,\s*noarchive|parked|domain (ini )?dijual|buy this domain/i;

for (const url of candidates) {
  try {
    const response = await fetch(url, {
      redirect: "follow",
      signal: AbortSignal.timeout(15_000),
      headers: {
        "user-agent":
          "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36",
        accept: "text/html,application/xhtml+xml",
      },
    });
    const text = await response.text();
    console.log(
      JSON.stringify({
        url,
        status: response.status,
        bytes: text.length,
        blocked: BLOCK_PATTERN.test(text),
        finalUrl: response.url,
      }),
    );
  } catch (error) {
    console.log(
      JSON.stringify({
        url,
        error: error instanceof Error ? error.message.slice(0, 160) : String(error).slice(0, 160),
      }),
    );
  }
}

export {};
