export function assertCollectorToken(token: string) {
  const expected = process.env.COLLECTOR_TOKEN;
  if (!expected || token !== expected) {
    throw new Error("Unauthorized");
  }
}

export function assertPlaybackToken(token: string) {
  const expected = process.env.YASHUB_PLAYBACK_TOKEN;
  if (!expected || token !== expected) {
    throw new Error("Unauthorized");
  }
}
