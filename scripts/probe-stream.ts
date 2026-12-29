import { createClient } from "@libsql/client";

import { resolveFreshPlaybackMedia } from "../../yas-hub/src/lib/animehub/playback-source";

const client = createClient({ url: process.env.TURSO_DATABASE_URL! });
const streamId = process.argv[2];
if (!streamId) throw new Error("streamId required");

const row = await client.execute({
  sql: `SELECT id, playback_mode, embed_url, media_url, media_type, headers, server, quality, source_key
        FROM streams WHERE id = ?`,
  args: [streamId],
});
const stream = row.rows[0];
if (!stream) throw new Error("stream not found");

const host = (value: unknown) => {
  try {
    return new URL(String(value)).hostname;
  } catch {
    return "(invalid)";
  }
};

console.log({
  id: stream.id,
  playbackMode: stream.playback_mode,
  embedHost: host(stream.embed_url),
  mediaHost: host(stream.media_url),
  mediaType: stream.media_type,
  server: stream.server,
  source: stream.source_key,
});

if (stream.playback_mode === "embed" && stream.embed_url) {
  const embedUrl = String(stream.embed_url);
  try {
    const response = await fetch(embedUrl, {
      headers: {
        "User-Agent":
          "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36",
        Accept: "text/html,application/xhtml+xml,*/*;q=0.8",
        Referer: "https://www.blogger.com/",
      },
      redirect: "follow",
      cache: "no-store",
      signal: AbortSignal.timeout(30_000),
    });
    const html = await response.text();
    if (process.env.PROBE_HTML_OUT) {
      const { writeFile } = await import("node:fs/promises");
      await writeFile(process.env.PROBE_HTML_OUT, html, "utf8");
    }
    console.log("raw embed", {
      status: response.status,
      bytes: html.length,
      finalHost: host(response.url),
      title: html.match(/<title>([^<]*)<\/title>/i)?.[1] ?? "-",
      googlevideoMatches: html.match(/googlevideo\.com\/videoplayback/g)?.length ?? 0,
      mp4OrM3u8Matches: html.match(/https:\/\/[^"'\\\s<>]+\.(?:mp4|m3u8)[^"'\\\s<>]*/gi)?.length ?? 0,
      hasIframe: /<iframe/i.test(html),
      hasPlayerJs: /player/i.test(html),
      hasCaptcha: /captcha/i.test(html),
      hasConsent: /consent|sorry/i.test(html),
    });
  } catch (error) {
    console.log(
      "raw embed gagal:",
      error instanceof Error ? error.message : String(error),
    );
  }
  try {
    const media = await resolveFreshPlaybackMedia(embedUrl);
    console.log("resolver OK", {
      server: media.server,
      mediaType: media.mediaType,
      mediaHost: host(media.mediaUrl),
    });
  } catch (error) {
    console.log(
      "resolver GAGAL:",
      error instanceof Error ? error.message : String(error),
    );
  }
}

client.close();
