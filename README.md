# HomeKlin: pembayaran dengan gerbang risiko fraud (UAS IT in Financial Service)

HomeKlin adalah situs web yang menghubungkan pelanggan dengan agensi kebersihan mitra. Untuk UAS IT in Financial Service, situs ini diberi lapisan fintech: **setiap pembayaran dinilai risiko fraud-nya sebelum ditagih**. Pembayaran yang wajar langsung lolos, yang mencurigakan ditahan untuk diputuskan analis di halaman `/admin/risk`, dan yang jelas berbahaya ditolak otomatis.

Semua berjalan **di satu mesin, tanpa kunci API, tanpa akun Supabase, Midtrans, Gmail, atau Vercel**. Semua data **sintetis atau fiktif**: transaksi uji dibangkitkan oleh `fraud/data.py`, akun demo memakai `@example.com`, dan "pembayaran" hanya simulator. Tidak ada uang atau data pribadi asli.

## Masalah, persona, dan ukuran keberhasilan (ringkas)

- **Masalah.** Dari data praktikum (60.000 transaksi uji, 314 fraud, base rate 0,52%), tanpa model fraud yang lolos bernilai **Rp190.164.300** (nominal nyata). Satu ambang skor yang dipilih di data uji terlihat bagus (biaya Rp18,4 juta menurut definisi praktikum) tetapi optimistis: bila ambang dipilih di data validasi, biaya uji naik 9,3% rata-rata (1,3% sampai 25,8%) dan antrean review membengkak menjadi 890 per 60.000 transaksi.
- **Metrik utama: biaya per 60.000 transaksi (Rp), bukan akurasi.** Fraud hanya 0,52%, jadi model yang meloloskan semuanya sudah berakurasi 99,48% tetapi rugi Rp190.164.300. Pendamping: recall, jumlah alert, dan PR-AUC.
- **Lingkup dan asumsi.** Lingkup: pembayaran pesanan HomeKlin (QRIS, transfer, kartu) sebelum ditagih. Di luar lingkup: uang sungguhan, e-KYC, dan sengketa kartu. Asumsi: review Rp25.000, salah blokir pelanggan sah Rp150.000, fraud lolos = nominal transaksi, kapasitas 600 review, dan review selalu memutuskan dengan benar. Semua data sintetis.
- **Persona.** **Rani Prameswari, 27, analis risiko pembayaran HomeKlin** (akun `admin`). Bekerja di laptop, terbiasa dengan dasbor dan spreadsheet, tetapi tidak menulis kode dan tidak membaca keluaran model mentah. Tujuan: menahan fraud tanpa menghambat pelanggan sah. Hambatan: alert terlalu banyak dan skor tanpa alasan. Tiap hari ia memutuskan setujui atau tolak pada antrean pembayaran yang ditahan. Persona sekunder: **Nadia** (pelanggan lama, akun `pelanggan`) yang hanya ingin membayar cepat, dan **Dimas** (pelanggan baru, akun `dimas.baru`) yang perilakunya mencurigakan.
- **Angka pendukung.** Kapasitas review diasumsikan 600 per 60.000 transaksi. Ambang praktikum yang divalidasi menghasilkan 890 alert (48% di atas kapasitas), dan hanya 33,5% yang benar-benar fraud: sekitar 592 review sia-sia. Kebijakan yang dipakai web menahan 44 review dan menolak 265 otomatis (total alert 309).
- **Ukuran keberhasilan** (dihitung dari keluaran sistem): biaya per 60.000 transaksi, presisi review, median waktu putusan. Terlihat di `/admin/risk` (Presisi review, Median waktu putusan, Kerugian dicegah, Latensi p95) dan di `python run.py demo`.

| Kebutuhan Rani | Fitur | Lihat di |
|---|---|---|
| Fraud tertahan sebelum uang ditagih | Gerbang skor: lolos, ditahan, atau diblokir | langkah 1 dan 2 alur demo |
| Memutuskan cepat dan bisa dipertanggungjawabkan | Antrean `/admin/risk` dengan alasan, Setujui atau Tolak, tercatat di audit | langkah 3 |
| Tahu kebijakannya berhasil atau tidak | KPI: presisi review, median waktu putusan, kerugian dicegah, latensi p95 | `/admin/risk` |
| Pelanggan sah tidak dirugikan diam-diam | Pesan "sedang kami periksa" tanpa skor, dan pembayaran terbuka lagi setelah disetujui | langkah 2 dan 3 |

Naskah video: `docs/video/naskah.md`. Kepatuhan dan risiko: `docs/kepatuhan.md`.

## Menjalankan: satu perintah

Prasyarat: **Python 3.11 atau lebih baru** (dijalankan penuh di 3.14 Windows; ketersediaan paket untuk 3.11 sampai 3.14 di Windows, Linux, dan macOS sudah diperiksa, tetapi belum dijalankan di sana). Node 22 atau lebih baru dipakai bila sudah ada di sistem; bila tidak, `run.py` memasangnya lewat paket pip `nodejs-wheel`.

```
python run.py
```

Perintah itu: membuat `.venv`, memasang `requirements.txt`, menjalankan `npm ci` bila `node_modules` belum ada, membuat rahasia acak lokal (`.local/secrets.json`, tidak di-commit), menyalakan semua layanan, migrasi dan seed otomatis, `next build` bila perlu, memeriksa kesehatan, lalu mencetak alamat dan akun demo.

**Jujur soal internet.** Pada **menjalankan pertama di mesin bersih**, perlu internet **sekali** untuk mengunduh paket pip (`requirements.txt`), paket npm (`npm ci`), dan Node bila belum terpasang. Setelah itu:

```
python run.py --offline
```

tidak menyentuh jaringan sama sekali. Bila prasyarat belum terpasang, `--offline` berhenti dengan pesan yang jelas (bukan diam-diam mengunduh). Tidak ada kunci API di mana pun; rahasia dibuat acak per mesin.

Opsi lain: `--reset` (hapus database lokal, data demo segar), `--no-browser`, `--no-seed`, `--rebuild`. Ctrl+C menghentikan semua layanan.

### Port

| Layanan | Alamat | Isi |
|---|---|---|
| Web Next.js | http://localhost:3000 | aplikasi |
| Gateway lokal | http://127.0.0.1:54321 | Postgres tersemat (PGlite) dengan RLS, API ala Supabase; `/inbox` = kotak surat lokal (kode masuk dan email pesanan muncul di sini) |
| Simulator pembayaran | http://127.0.0.1:54330/simulator | pengganti Midtrans Sandbox |
| Layanan skor fraud | http://127.0.0.1:54340 (`/health`, `/metrics`) | skor, keputusan allow, review, atau block |
| SMTP penampung | 127.0.0.1:54325 | surat keluar ke `/inbox` |

Semua hanya mendengarkan di 127.0.0.1 (kecuali web di `localhost:3000`).

### Akun demo (fiktif, hanya lokal)

Kata sandi semua akun: `HomeklinDemo2026`. Baris data yang dibuat seed diberi label "seed" di antrean `/admin/risk`.

Semua peran masuk lewat http://localhost:3000/login?cara=sandi lalu otomatis dibuka di halamannya. Awali alamat dengan `/en` untuk bahasa Inggris.

| Peran | Email | Nama | Halaman pertama | Halaman lain |
|---|---|---|---|---|
| Admin (persona Rani) | `admin@example.com` | Rani Prameswari | `/admin/monitor` | `/admin/risk` (antrean fraud), `/admin/services`, `/admin/tickets`, `/admin/faq`, `/admin/recordings` |
| Pelanggan lama (persona Nadia) | `pelanggan@example.com` | Nadia Puspitasari, akun 240 hari; membayar normal, lolos | `/home` | `/services`, `/orders`, `/support` |
| Pelanggan mencurigakan (persona Dimas) | `dimas.baru@example.com` | Dimas Baru, 3 gagal login dan 3 percobaan bayar dalam 24 jam; dibangun ulang tiap `run.py` menyala; pembayarannya ditahan | `/home` | sama dengan pelanggan |
| Agensi | `agensi.kilau@example.com` | Kilau Teratai | `/agency` | `/agency/orders`, `/agency/past`, `/agency/cleaners`, `/agency/schedule`, `/agency/recordings`, `/agency/services` |
| Agensi | `agensi.cemara@example.com` | Cemara Rapi | `/agency` | sama dengan agensi di atas |
| Petugas | `petugas.yuliana@example.com`, `petugas.teguh@example.com`, `petugas.ratna@example.com`, `petugas.dimas@example.com`, `petugas.wulan@example.com`, `petugas.rizal@example.com` | petugas lapangan | `/cleaner` | `/cleaner/jobs`, `/cleaner/account` |
| Pemilik | `pemilik@example.com` | Rahmat Hidayat | `/owner` | `/owner/agencies`, `/owner/admins` |

Siaran langsung di `/admin/monitor`: kartu video muncul setelah petugas check-in dan memulai siaran; tekan **Perbarui daftar** untuk memuat kartu baru (status kartu yang sudah tampil diperbarui sendiri). Pekerjaan hari ini yang belum check-in tampil tanpa video. Kode masuk (OTP) ada di http://127.0.0.1:54321/inbox.

### Kartu uji (simulator)

| Nomor kartu | Hasil |
|---|---|
| `4811111111111114` | berhasil |
| `4911111111111113` | ditolak |
| Kata sandi 3D Secure | `112233` |

Masa berlaku: tanggal masa depan apa pun. Nomor kartu hanya dilihat simulator untuk ditukar token sekali pakai; HomeKlin tidak menyimpannya.

## Perintah

| Perintah | Fungsi |
|---|---|
| `python run.py` | jalankan semuanya |
| `python run.py --offline` | jalankan tanpa jaringan (setelah setup pertama) |
| `python run.py --deny-network` | bukti offline: setiap sambungan keluar dari komputer ini (Node dan Python) ditolak dan dicatat di `.local/logs/netguard.log` |
| `python scripts/offline-proof.py` | (Windows; butuh peramban Playwright: `npx playwright install chromium`) mengambil sampel TCP proses proyek selama sistem berjalan; lulus bila semuanya loopback (lihat `docs/qa/uji-offline.md`) |
| `python run.py test` | typecheck, Vitest (124 berkas, 1274 uji, terhadap gateway sekali pakai di memori), dan pytest `tests_py` (44 uji); sekitar 2 menit |
| `python run.py e2e` | Playwright di layanan sekali pakai (port 3100); mengganti build `.next`, jadi hentikan `python run.py` dulu |
| `python run.py reproduce` | Bagian 2 (01 dataset, 02 eksperimen, 03 grafik) dibandingkan dengan praktikum (toleransi 1%), lalu tabel sebelum dan sesudah Bagian 3 |
| `python run.py demo` | skenario persona otomatis lewat HTTP nyata ke layanan skor |

Paket Node: bila Node di sistem tidak ada atau di bawah 22, `run.py` otomatis memasang `nodejs-wheel` dari `requirements-node.txt` ke `.venv` (butuh internet pada setup pertama saja).

### Angka yang diharapkan

`python run.py reproduce` (diukur 30 Nov 2026): semua metrik non-latensi selisih 0,0000% dari praktikum, checksum SHA-256 dataset cocok. Contoh: GBM PR-AUC 0,929675; aturan 222 TP, 567 FP, 92 FN; ambang terbaik 0,683 biaya Rp18.417.338 dengan 517 alert; tanpa model Rp212.649.699. Latensi bergantung mesin dan tidak dibandingkan.

`python run.py demo` (diukur 30 Nov 2026): 8 dari 8 skenario sesuai harapan; tertangkap 86,0% (target 80% atau lebih); fraud lolos Rp3,95 juta dari Rp180,2 juta tanpa model; antrean review 11 per 60.000 transaksi (kapasitas 600); latensi p95 4,2 ms (target di bawah 50 ms); 4 dari 4 masukan tidak sah ditolak (422). Demo memakai sampel berstrata (3.200 permintaan), jadi angkanya sedikit berbeda dari uji penuh di `docs/hasil/hasil.md` (44 review, 8 pelanggan sah diblokir per 60.000 transaksi).

Uji otomatis (diukur 30 Nov 2026): `python run.py test` = typecheck + Vitest 124 berkas, 1274 uji + pytest 44 uji, semua lulus (sekitar 2 menit); Playwright persona 9 dari 9 (sekitar 37 detik); `python run.py e2e` 551 dari 551 (seluruh suite) lulus pada putaran terakhir (dua putaran sebelumnya masing-masing satu kegagalan yang berbeda: `booking-flow.spec.ts:71` lalu `language-floating.spec.ts:94`; keduanya uji berwaktu yang lulus saat berkasnya diulang sendiri); bukti offline 285 sampel TCP, semuanya loopback, 0 penolakan (`docs/qa/uji-offline.md`); mesin bersih tanpa Node sistem: 117 sampai 169 detik (`docs/qa/uji-mesin-bersih.md`).

Pengembangan lanjutan (`docs/hasil/hasil.md`, dihasilkan `python -m fraud.advanced`): biaya nominal nyata Rp6.045.500 (CI95 Rp4.285.885 sampai Rp8.011.140) lawan Rp15.846.100 untuk praktikum (ambang dipilih di data uji) dan Rp15.412.200 untuk pembanding paling adil (ambang validasi, biaya nominal). **Yang dipakai web: lanjutan + pagar**, Rp6.120.500 (CI95 Rp4.352.400 sampai Rp8.101.230): pembayaran dengan 3 gagal login atau lebih dari perangkat baru tidak pernah lolos tanpa dilihat analis. Biayanya Rp75.000 lebih (3 review); gunanya untuk akun yang diambil alih, pola yang hampir tidak ada di data uji (simulasi 5.000 kasus: lolos 57% menjadi 0%). **Menurut definisi biaya praktikum, kebijakan baru justru lebih buruk** (Rp30,00 juta lawan Rp18,42 juta); definisi itu menganggap setiap fraud yang lolos merugikan rata-rata Rp677 ribu, padahal kebijakan baru sengaja meloloskan fraud bernominal kecil.

## Alur demo untuk persona

Siapkan: `python run.py`, buka peramban di `localhost:3000` dan `/inbox` di tab lain. Tidak perlu jendela pribadi: pelanggan mencurigakan sudah disiapkan seed (kata sandi semua akun `HomeklinDemo2026`).

1. **Nadia membayar normal.** Masuk sebagai `pelanggan@example.com` (Nadia Puspitasari, akun 240 hari), pilih layanan dan jadwal, bayar dengan QRIS atau kartu `4811111111111114` (3DS `112233`). Pembayaran lolos (allow): perilaku dan riwayatnya wajar.
2. **Dimas ditahan.** Keluar, masuk sebagai `dimas.baru@example.com` (akun baru, 3 gagal login dalam 24 jam, 3 percobaan bayar terbaru), pesan layanan Rp85.000 ke alamat baru, bayar dengan QRIS. Pembayaran ditahan dengan skor 45/100 (kerugian yang diharapkan = peluang fraud dikali nominal); pelanggan hanya melihat "sedang kami periksa demi keamanan", tanpa skor atau alasan.
3. **Rani memutuskan, lalu Dimas membayar lagi.** Masuk sebagai `admin@example.com`, buka `/admin/risk`, lihat alasan penahanan Dimas. Baca ringkasan 30 hari (Dinilai, Ditahan, Diblokir, Kerugian dicegah, Presisi review, Median waktu putusan, Latensi p95), buka antrean, baca alasan skor, lalu **Setujui** (pelanggan boleh membayar) atau **Tolak** (pesanan dibatalkan, tempat dilepas). Putusan tercatat di tabel audit yang tidak bisa diubah. Setelah Rani menyetujui, Dimas boleh membayar; pembayaran Dimas berikutnya diblokir (pada malam hari, sebelum 07.00 atau sesudah 21.00 WIB, hasilnya bisa ditahan, bukan diblokir).
4. **Bukti dengan angka.** `python run.py demo` mencetak recall, kerugian fraud tanpa dan dengan model, antrean review per 60.000 transaksi, dan latensi.

## Struktur

| Lokasi | Isi |
|---|---|
| `run.py`, `requirements.txt` | satu perintah, penyiapan, penyelia layanan |
| `fraud/` | Python: `data.py` (generator dataset praktikum), `baseline.py` (praktikum), `advanced.py` (Bagian 3), `service.py` (layanan skor), `reproduce.py`, `demo.py`, `scenarios.json`, `praktikum_hasil.json` (angka referensi) |
| `tests_py/` | pytest: checksum dataset, reproduksi 1%, split tanpa kebocoran, kalibrasi, kontrak API, tanpa PII, latensi, skenario |
| `local/` | gateway lokal (Postgres tersemat, auth, REST, storage, realtime, inbox); `local/payment/` simulator pembayaran |
| `src/lib/risk/` | gerbang risiko di sisi web, rule cadangan praktikum, bacaan `/admin/risk` |
| `supabase/migrations/` | skema, RLS, fungsi SQL; `20261130100000_payment_risk.sql` = penilaian, audit, KPI, antrean |
| `tests/` | Vitest unit dan integrasi (mis. `risk-gate.test.ts`, `integration/payment-risk.test.ts`) |
| `docs/hasil/` | hasil Bagian 2 dan 3 (tabel dan grafik PNG, JSON) |
| `docs/video/`, `docs/kepatuhan.md` | naskah video, kepatuhan |
| `docs/adr/`, `docs/qa/` | keputusan desain, bukti uji, audit keamanan |
| `markdown/image-sources.md` | sumber dan lisensi gambar |

**Bagian yang diubah dari praktikum diberi tanda di kode:** `[UBAHAN PRAKTIKUM]` untuk kode praktikum yang diubah (misalnya `fraud/data.py` dan `fraud/baseline.py`: dibungkus fungsi, perhitungan tidak diubah; `src/lib/risk/rules.ts`: aturan praktikum dalam TypeScript) dan `[BARU, di luar praktikum]` untuk yang sepenuhnya baru. Cari semuanya: `git grep -nE "UBAHAN PRAKTIKUM|BARU, di luar"`.

## Keamanan dan privasi (ringkas)

Rinci, termasuk pasal, status verifikasi, dan celah, di `docs/kepatuhan.md`.

| Regulasi atau standar | Sumber resmi | Kontrol utama |
|---|---|---|
| UU 27/2022 Pelindungan Data Pribadi | https://peraturan.bpk.go.id/Details/229798/uu-no-27-tahun-2022 | RLS, hash email dan perangkat, putusan ditinjau manusia |
| UU 1/2024 (perubahan UU ITE) | https://peraturan.bpk.go.id/Details/274494/uu-no-1-tahun-2024 | sistem andal, gerbang gagal-tertutup |
| PBI 23/6/PBI/2021 Penyedia Jasa Pembayaran | https://www.bi.go.id/id/publikasi/peraturan/Pages/pbi_230621.aspx | webhook bertanda tangan, audit (acuan; HomeKlin bukan PJP) |
| PCI DSS | https://www.pcisecuritystandards.org/standards/pci-dss/ | token sekali pakai, nomor kartu tidak disimpan (acuan; tanpa penilaian resmi) |

- Webhook pembayaran bertanda tangan SHA-512, dibandingkan dengan waktu konstan; palsu atau diubah jumlahnya ditolak; kiriman ulang tidak mengubah apa pun.
- Nomor kartu tidak pernah disimpan: ditukar token sekali pakai (4 digit akhir saja).
- RLS aktif di semua tabel risiko tanpa grant ke pengguna; fungsi admin menolak non-admin; audit append-only.
- Email gagal-login dan perangkat hanya disimpan sebagai hash; layanan skor menolak bidang pribadi (HTTP 422); pelanggan tidak melihat skor.
- Gerbang gagal-tertutup: bila penilaian tidak bisa dicatat, tidak ada tagihan; bila layanan skor mati, rule praktikum menahan yang kena aturan.
- Semua layanan hanya di 127.0.0.1; rahasia acak per mesin, tidak di-commit.

## Pemecahan masalah

| Gejala | Tindakan |
|---|---|
| `--offline` berhenti dengan "belum disiapkan" | Jalankan sekali `python run.py` dengan internet, lalu ulangi dengan `--offline`. |
| Port sudah dipakai (3000, 54321, 54325, 54330, 54340) | Hentikan proses yang memakainya, atau tutup `run.py` lain yang masih jalan. |
| Build pertama lama | Normal (`next build`, beberapa menit). Log di `.local/logs/build.log`. |
| Layanan berhenti sendiri | Lihat `.local/logs/` (`gateway.log`, `web.log`, `fraud.log`, `payment.log`, `seed.log`). |
| Data demo berantakan | `python run.py --reset`. |
| Windows: "Application Control policy has blocked this file" saat memuat numpy | Kebijakan komputer memblokir DLL di Python sistem. Jalankan lewat `.venv` yang dibuat `run.py`, atau minta izin untuk folder proyek. |
| Node lama (di bawah 22) atau tidak ada | `run.py` otomatis memakai `nodejs-wheel` dari `requirements-node.txt` (butuh internet saat setup pertama). |
| Angka `reproduce` beda pada latensi | Wajar; latensi bergantung mesin dan dikecualikan dari perbandingan. |

## Peta rubrik ke bukti

| Butir | Bukti |
|---|---|
| K1 Masalah dan metrik | Bagian "Masalah" di atas; `fraud/praktikum_hasil.json`; `docs/hasil/hasil.md` |
| K2 Persona dan fitur | Persona Rani, Nadia, dan Dimas di atas; tiga fitur: gerbang skor sebelum bayar, antrean `/admin/risk` dengan alasan, KPI (presisi, median putusan, kerugian dicegah); alur demo di atas; `python run.py demo` |
| K3 Satu perintah, offline | `python run.py` dan `--offline`; `requirements.txt` |
| K3 Bagian 2 reproduksi | `python run.py reproduce` (selisih 0,0000%, toleransi 1%); `tests_py/test_fraud.py` |
| K3 Bagian 3 sebelum dan sesudah | `docs/hasil/hasil.md`, grafik di `docs/hasil/*.png` (dihitung ulang oleh `python run.py reproduce`, langkah 04) |
| K3 Bagian 4 keamanan dan kepatuhan | `docs/kepatuhan.md`; `docs/qa/security-audit-2026-11-05.md` |
| K3 Kualitas kode | 44 uji pytest; 1274 uji Vitest dalam 124 berkas (mis. `tests/risk-gate.test.ts`); 9 uji persona Playwright; tanda `[UBAHAN PRAKTIKUM]`; `python run.py test` |
| K4 Video | `docs/video/naskah.md` |

## Asal proyek

This repository continues [HomeKlin](https://github.com/Froztie-s/HomeKlin), built by Arji and CkYes-DBT for the course Software Audit and Quality Assurance. The original commit history is kept, with its authors and dates; agent settings and the UX flow test spreadsheet were removed from it. Work for the course IT in Financial Service starts after this commit.
