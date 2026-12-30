# Rencana Super Upgrade AnimeData 2027

Tujuan: mesin katalog yang **mengurus dirinya sendiri**. Target akhir: 5000
judul PLAYABLE, kualitas data terjaga, dan tidak ada lagi pekerjaan manual
bulanan.

---

## 1. Keadaan sekarang (otomatisasi yang sudah ada)

| Workflow | Jadwal | Tugas |
|---|---|---|
| `collect-db` | 2× per jam (+ self-chain) | Worker detail/verify, auto-repair kecil, push DB ke branch |
| `auto-repair` | tiap 6 jam | Health scan + auto-repair + recompute + dispatch snapshot |
| `auto-health` | tiap 6 jam | Uji pemutaran episode |
| `status-report` | tiap 6 jam | Laporan ke branch `reports/status` |
| `snapshot` | tiap 6 jam | Ekspor katalog JSON |
| `enrich-metadata` | harian | Lengkapi poster/tipe/tahun dari manami |
| `schedule-sync` | harian | Sinkron jadwal tayang |
| `trailer-enrich` | mingguan | Lengkapi trailer |
| `probe-candidates` | mingguan | Uji calon sumber baru |
| `keepalive` | bulanan | Menjaga repo tetap aktif |
| `probe`, `probe-episodes`, `db-stats` | manual | Diagnostik |

**Sudah otomatis**: pengumpulan, verifikasi, publikasi, laporan, backup DB,
perbaikan data, uji pemutaran.

**Celah yang masih butuh manusia**
1. Tidak ada yang mendeteksi **pipeline macet** (mis. run berhenti di-tengah,
   tidak ada run baru, atau progres 0 selama berjam-jam).
2. Tidak ada **perubahan konfigurasi tanpa commit** (concurrency, timeout,
   rotasi sumber ditulis di workflow → ubah = push).
3. Tidak ada **self-tuning**: kalau error rate naik, worker tetap memakai
   pengaturan yang sama.
4. Sumber mati (Cloudflare/ganti domain) baru ketahuan saat job gagal; tidak ada
   pemulihan otomatis ke mirror.
5. Kegagalan hanya dilaporkan lewat issue; **tidak ada auto-close** saat pulih.
6. Dependensi (`undici`, `tsx`, `typescript`) tidak diperbarui otomatis.
7. Tidak ada **uji asap** terjadwal yang memastikan satu episode benar-benar
   bisa diputar setelah setiap perubahan kode.
8. Tidak ada **auto-recovery** untuk token PAT yang kedaluwarsa.

---

## 2. Konsep: Autopilot

Satu workflow baru **`autopilot.yml`** (tiap 15 menit) menjalankan
`scripts/autopilot.ts` — "dokter" yang membaca kondisi sistem lalu memilih
tindakan. Tindakan dijalankan lewat dispatch workflow lain, jadi semua akses
GitHub tetap memakai `GITHUB_TOKEN` yang ada.

```
autopilot (15 menit)
   ├─ baca reports/status/status.json + riwayat run GitHub
   ├─ diagnosis: sehat / lambat / macet / gagal / sumber mati
   ├─ pilih tindakan (dengan cooldown supaya tidak spam)
   ├─ dispatch collect-db / auto-repair / snapshot / probe-candidates
   ├─ tulis keputusan ke reports/autopilot/last-decision.json
   └─ buka/tutup issue otomatis
```

### Diagnosis yang dikenali
| Gejala | Deteksi | Tindakan |
|---|---|---|
| Tidak ada run collect sukses > 90 menit | umur run terakhir | dispatch `collect-db` |
| Job selesai 0 selama 30 menit | status.json `jobs` | naikkan rotasi sumber, dispatch ulang |
| Error rate > 40% | `jobErrors` | turunkan concurrency, ganti sumber utama |
| Playable tidak naik 12 jam | laporan harian | dispatch `auto-repair` + `enrich-metadata` |
| Sumber 100% gagal | perSource | tandai `degraded`, coba mirror, probe kandidat |
| Episode gagal semua | `topEpisodeErrors` | jalankan `probe-episodes`, rotasi proxy |
| DB tidak berubah 2 jam | hash DB | dispatch collect, cek backup |

Semua tindakan punya **cooldown 30–120 menit** dan dicatat di audit JSON supaya
tidak terjadi loop dispatch.

---

## 3. Konfigurasi hidup (tanpa ubah kode)

Branch `config` menyimpan `runtime.json`:

```json
{
  "concurrency": 24,
  "maxRuntimeMs": 3300000,
  "maxJobs": 2000,
  "timeoutMs": 20000,
  "sourceRotation": ["kuramanime", "kuronime", "otakudesu", "oploverz", "samehadaku"],
  "disabledSources": [],
  "laneMix": { "verify": 50, "detail": 40, "discover": 10 },
  "proxy": { "enabled": true, "minOkRate": 0.5 }
}
```

- `collect-db.yml` membaca branch ini di awal run (fallback ke env kalau tidak ada).
- `autopilot` boleh **menulis** nilai baru (mis. concurrency 24→16 saat error
  tinggi) — ini yang membuat sistem "menyetel dirinya sendiri".
- Riwayat perubahan tersimpan di commit branch → bisa diaudit kapan saja.

---

## 4. Yang ditambahkan per pilar

### 4.1 Auto Fix (sudah ada, diperluas)
- Perbaiki metadata kosong (judul/poster/tipe/tahun) dari manami + sumber lain.
- Requeue episode yang gagal dengan backoff eksponensial (2 jam → 24 jam → 72 jam).
- Bersihkan job basi (`prune-verify-jobs`), requeue detail basi.
- Recompute `publication_status` di setiap akhir perbaikan.
- Semua langkah idempoten sehingga aman dijalankan berulang.

### 4.2 Auto Tune
- Metrik: success rate per sumber, latensi median, jumlah job/menit.
- Aturan: sukses > 90% → naikkan concurrency +20%; <50% → turunkan 30% dan
  geser rotasi menjauhi sumber bermasalah.
- Ditulis ke branch `config`, langsung dipakai run berikutnya.

### 4.3 Auto Recovery
- Sumber gagal → coba mirror berikutnya dari daftar `mirrors` di config.
- Token PAT mendekati kedaluwarsa → buka issue peringatan H-7.
- Workflow gagal 2× berturut → dispatch run baru dengan konfigurasi aman
  (concurrency lebih rendah, hanya sumber yang tahu bekerja).
- Issue "Kolektor AnimeData gagal" **ditutup otomatis** saat sukses 2× berturut.

### 4.4 Auto Discovery
- `probe-candidates` mingguan sudah ada; tambahkan: kalau sumber aktif tinggal
  <2 yang sehat, dispatch probe otomatis dan uji kandidat baru.
- Hasil probe ditulis ke `reports/sources/candidates.json`, dipakai `autopilot`.

### 4.5 Auto Verify (kualitas)
- Setelah tiap batch besar (≥500 job), jalankan uji asap: 1 episode acak per
  sumber harus bisa resolve + potong media (`health-check-playback`).
- Kalau gagal → judul terkait diturunkan dari PLAYABLE sampai bukti pulih
  (sekaligus mencegah judul rusak tampil).
- Laporan memuat `verifiedPlayable` terpisah dari total.

### 4.6 Auto Report
- Laporan 6 jam sudah ada → tambah `reports/daily/YYYY-MM-DD.json` untuk tren,
  plus ringkasan "sehat/tidak" 1 baris di issue harian (auto-close).
- Grafik pertumbuhan Playable 30 hari dibaca Panel Status Admin Yas Hub.

### 4.7 Auto Hygiene
- **Dependabot** (weekly) untuk `undici`, `tsx`, `typescript`, `@types/*`;
  auto-merge PR bila CI hijau.
- Rotasi log/artifact dibatasi 7 hari.
- Snapshot versi lama di branch `snapshot` dipangkas (simpan 30 terakhir).
- Backup SQLite di `db-backup` diverifikasi ukuran + hash setelah push;
  bila korup, pulihkan dari backup sebelumnya (sudah dipertahankan 5 versi).

### 4.8 Auto Guard (keamanan)
- Cek token GitHub: umur, scope; buat issue H-7 sebelum kedaluwarsa.
- Rate limit GitHub API dicek dan dihemat (cache 5 menit).
- `.gitignore` dan secret tidak pernah ikut ke branch publik.

---

## 5. Job Lane (sudah diperbaiki, dilanjutkan)

- Lane verify ↔ detail/discover bergantian (sudah di-commit `faaab94`).
- Berikutnya: `laneMix` dibaca dari config, jadi proporsi bisa diatur autopilot
  berdasarkan kondisi antrean (verify 60% saat backlog verify menumpuk).

---

## 6. Urutan eksekusi

| Fase | Isi | Hasil |
|---|---|---|
| 1 | `scripts/autopilot.ts` + `autopilot.yml` (diagnosis, dispatch, cooldown, issue) | Pipeline tidak pernah macet diam |
| 2 | Branch `config` + `config-loader.ts` di worker/collect | Ubah pengaturan tanpa commit kode |
| 3 | Auto tune (tulis config dari metrik) + cooldown | Worker menyesuaikan sendiri |
| 4 | Auto recovery (mirror, safe-mode rerun, auto-close issue) | Gangguan pulih sendiri |
| 5 | Auto verify + laporan harian + Dependabot auto-merge + guard token | Kualitas dan keamanan terjaga |

**Definisi selesai**: semua workflow bisa dipicu ulang oleh autopilot; tidak ada
nilai tuning yang ditulis manual di YAML; issue terbuka tertutup sendiri saat
pulih; laporan harian tersedia; CI hijau; tidak ada langkah manual rutin.

---

## 7. Batas yang tetap butuh manusia

- Menaikkan kuota GitHub Actions atau mengganti akun/token.
- Menambah sumber baru yang butuh login/akun (butuh keputusan hukum/etika).
- Perubahan pada aturan publikasi (keputusan produk).
- Investigasi bug yang tidak dikenali autopilot (autopilot membuka issue detail
  dengan log terakhir).
