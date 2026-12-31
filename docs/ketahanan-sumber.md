# Rencana Ketahanan Sumber AnimeHub

Dokumen ini menjawab: bagaimana menjaga pengambilan data dari sumber
(samehadaku, oploverz, otakudesu, kuronime, kuramanime) tetap jalan walaupun
sumber berubah, memblokir, atau mati.

## 1. Aset yang sudah ada

| Aset | Fungsi | Lokasi |
| --- | --- | --- |
| Worker + antrean SQLite | Eksekusi job discover/detail/verify | `src/worker.ts`, tabel `jobs` |
| Dedup antrean verify | 1 job verify per anime per putaran (1500 anime/claim) | `turso/backend.ts` `claimJobs` |
| Batas percobaan | `attempts` maks 8, lalu tidak diantrekan lagi | `WORKER_MAX_ATTEMPTS` |
| Jeda per sumber | `SOURCE_MIN_DELAY_MS` 289ms, `SOURCE_CONCURRENCY` 3 | `config/runtime.json` |
| Pool proxy publik | Menembus blokir IP GitHub Actions | step "Cari proxy publik" di `collect-db.yml` |
| Perbaikan domain otomatis | Ganti base URL sumber yang mati | `scripts/source-repair.ts`, workflow `source-repair.yml` |
| Antre ulang stream kedaluwarsa | Refresh stream yang expired | `scripts/refresh-expired-streams.ts` |
| Cek kesehatan playback | Probe stream + deteksi audio | `scripts/health-check-playback.ts` |
| Antre mirror stream | Minimal 2 server per episode | `scripts/queue-mirrors.ts` |
| Fallback jadwal | Jadwal dari AniList, bukan dari sumber | `scripts/sync-schedule.ts` |
| Enrichment judul | AniList + dataset offline untuk poster/tipe/tahun/sinopsis | `scripts/enrich-anilist.ts`, `enrich-metadata.ts` |

## 2. Mode kegagalan dan penanganannya

| # | Kegagalan | Deteksi | Penanganan otomatis |
| --- | --- | --- | --- |
| 1 | Sumber balas 403 / Cloudflare | `Permintaan sumber gagal (403)` di `jobs.last_error` | Ganti proxy (`source-repair`), jeda lebih panjang, antre ulang dengan backoff |
| 2 | Halaman 404 / dihapus | status 404 di `episode_sources` | Tandai episode `FAILED`, anime kembali HIDDEN bila tidak ada episode terverifikasi |
| 3 | Timeout / koneksi lambat | error `fetch failed` / AbortSignal | Retry hingga `attempts` 8, `next_run_at` mundur eksponensial |
| 4 | Domain sumber pindah | semua job satu sumber gagal | `source-repair.yml` menguji kandidat domain, menulis ke branch `config`, lalu antre ulang job |
| 5 | Server embed diblokir / player kosong | `Server player ... belum tersedia` | Rotasi server di verify; mirror job ditambah |
| 6 | Stream mati setelah lolos verifikasi | `health-check-playback` (probe + cek audio, sampel) | Antre ulang verify, turunkan ke HIDDEN bila tidak ada episode valid |
| 7 | Struktur HTML sumber berubah | detail job menghasilkan 0 episode | Deteksi 0 hasil beruntun → alert issue, pakai parser cadangan |
| 8 | Rate limit / terlalu agresif | 429 beruntun | `SOURCE_MIN_DELAY_MS` dinaikkan sementara, kurangi `SOURCE_CONCURRENCY` |
| 9 | Antrean menumpuk (job basi) | `job` QUEUED > 24 jam | `prune-verify-jobs.ts` + `requeue-stale-detail.ts` |
| 10 | Workflow saling membatalkan | run `cancelled` berulang | Semua langkah perawatan dijalankan **di dalam collect-db** (satu pemegang kunci DB) |
| 11 | Snapshot basi | manifest `generatedAt` tua | `snapshot.yml` 6 jam sekali; fallback baca DB langsung |

## 3. Kebijakan retry

- Maksimal 8 percobaan per job (`WORKER_MAX_ATTEMPTS`).
- Klasifikasi error: 403/429/timeout/5xx → retryable; 404/410 → permanen (tidak diulang).
- `next_run_at` = `now + min(15 menit × 2^attempt, 24 jam)`.
- Setelah percobaan habis, job tetap disimpan sebagai catatan; episode tidak lagi
  dianggap punya kandidat sampai ada perubahan.
- Job verify yang sudah punya 1 episode VERIFIED tidak diblokir meskipun episode
  lain gagal — publikasi cukup 1 episode valid.

## 4. Prioritas antrean

1. Episode PENDING milik judul HIDDEN (peluang naik ke PLAYABLE).
2. Episode PENDING milik judul PLAYABLE (refresh berkala).
3. Detail untuk judul yang judul+poster+tipe sudah ada tapi episode belum lengkap.
4. Mirror stream (tambah keandalan playback).

## 5. Monitoring

- `scripts/health-scan.ts` → `.health/health-scan.json` + ringkasan Markdown.
- `scripts/status-report.ts` → status publikasi, ukuran antrean, error teratas.
- Health rate (`health-check-playback`) di bawah 95% → issue + sumber diperiksa.
- Metrik yang dipantau: rasio verify sukses per sumber, jumlah 403 per sumber,
  umur job tertua, jumlah judul siap-tayang yang tertahan.

## 6. Fase implementasi

| Fase | Isi | Status |
| --- | --- | --- |
| 0 | Antrean dedup + prioritas HIDDEN | selesai |
| 1 | Enrichment AniList + dataset offline (poster/tipe/tahun/sinopsis) | selesai |
| 2 | Enrichment dijalankan di collect (anti-cancel) | selesai |
| 3 | Jadwal memuat nomor episode + timestamp tayang | selesai |
| 4 | COMING_SOON hanya untuk judul yang benar-benar belum tayang | selesai |
| 5 | Backoff eksponensial eksplisit per jenis error | rencana |
| 6 | Deteksi otomatis perubahan struktur HTML (canary per sumber) | rencana |
| 7 | Dashboard kesehatan per sumber (grafik 7 hari) | rencana |
