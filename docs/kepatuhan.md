# Kepatuhan, privasi, dan keamanan HomeKlin (Bagian 4)

Dokumen ini memetakan regulasi ke kontrol yang ada di sistem. Semua data HomeKlin dalam proyek ini sintetis atau fiktif (akun `@example.com`, simulator pembayaran, data transaksi bangkitan). Tidak ada uang atau data pribadi asli.

## Cara regulasi diverifikasi (tanggal baca: 30 November 2026)

| Sumber | Yang saya baca | Catatan kejujuran |
|---|---|---|
| UU 27/2022 (PDP) | Halaman resmi BPK memastikan nomor, tanggal (17 Okt 2022), LN 2022/196, status Berlaku. Bunyi pasal dibaca dari transkripsi Wikisource, karena PDF resmi berupa gambar hasil pindai yang tidak terbaca otomatis. | Wikisource bukan domain resmi. Cocokkan nomor pasal dengan PDF di tautan BPK sebelum dikutip di sidang. |
| UU 1/2024 (ITE perubahan kedua) dan UU 11/2008 | Halaman resmi BPK memastikan nomor, tanggal (2 Jan 2024), status Berlaku. Pasal yang diubah dan bunyi Pasal 15, 26, 30 UU 11/2008 dibaca dari Wikisource. | Pasal 15 hanya berubah penjelasannya; Pasal 26 dan 30 tidak diubah (menurut transkripsi). |
| POJK 22/2023 | Teks lengkap PDF resmi OJK dibaca (ekstraksi teks), termasuk Pasal 2, 3, 19. | Terverifikasi di domain resmi. |
| PBI 23/6/PBI/2021 | Halaman resmi BI (judul, berlaku 1 Juli 2021, cakupan). Penjelasan resmi (PDF di peraturan.go.id) dibaca. Batang tubuh PDF BI tidak terbaca otomatis. | Pasal-pasal batang tubuh tidak dikutip; hanya penjelasan Pasal 26 yang dipakai. |
| QRIS | Halaman resmi BI memastikan PADG 21/18/PADG/2019 dan perubahannya (PADG 24/1/PADG/2022). | Isi pasal tidak dibaca. Dipakai hanya untuk status penerapan. |
| PCI DSS | Halaman resmi PCI SSC (tujuan dan cakupan). Nomor Requirement 3.3.1 (data otentikasi sensitif tidak disimpan setelah otorisasi) dari ringkasan hasil pencarian atas dokumen PCI SSC v4.0.1. | Dokumen persyaratan lengkap tidak saya baca. Nomor requirement perlu dicek ulang pada versi yang dipakai. |
| Aturan anti-fraud BI | Tidak ada aturan spesifik yang saya verifikasi. | Tidak diklaim. Penjelasan PBI 23/6 menyebut fraud sebagai hal yang dipantau BI, tanpa nomor pasal yang pasti bagi saya. |

Tautan resmi:
- UU 27/2022: https://peraturan.bpk.go.id/Details/229798/uu-no-27-tahun-2022
- UU 1/2024: https://peraturan.bpk.go.id/Details/274494/uu-no-1-tahun-2024 (UU 11/2008: cari "UU 11 Tahun 2008" di https://peraturan.bpk.go.id; tautan langsungnya belum saya verifikasi)
- POJK 22/2023: https://ojk.go.id/id/regulasi/Pages/Pelindungan-Konsumen-dan-Masyarakat-di-Sektor-Jasa-Keuangan.aspx
- PBI 23/6/PBI/2021: https://www.bi.go.id/id/publikasi/peraturan/Pages/pbi_230621.aspx dan penjelasannya https://www.peraturan.go.id/files/pbi6-2021pjl.pdf
- QRIS: https://www.bi.go.id/id/publikasi/peraturan/Pages/padg_211819.aspx dan https://www.bi.go.id/id/publikasi/peraturan/Pages/PADG_240122.aspx
- PCI DSS: https://www.pcisecuritystandards.org/standards/pci-dss/

## Siapa HomeKlin menurut regulasi (analisis saya, bukan nasihat hukum)

HomeKlin adalah platform pemesanan jasa kebersihan, bukan bank, bukan penyedia jasa pembayaran (PJP), bukan pelaku usaha jasa keuangan (PUJK). Pembayaran sungguhan akan dijalankan PJP berlisensi BI (di proyek ini disimulasikan oleh pengganti Midtrans Sandbox). Konsekuensinya:
- UU PDP dan UU ITE berlaku langsung (HomeKlin memproses data pribadi dan menyelenggarakan sistem elektronik).
- POJK 22/2023 dan PBI 23/6/2021 mengikat PUJK dan PJP. Untuk HomeKlin keduanya dipakai sebagai acuan praktik baik, dan sebagai kewajiban yang akan berlaku bila HomeKlin kelak menjadi PJP.
- PCI DSS berlaku bagi pihak yang menyimpan, memproses, atau meneruskan data kartu. Desain HomeKlin menjaga agar server HomeKlin tidak pernah melihat nomor kartu.

## Peta regulasi ke kontrol

Berkas uji: `tests/*.test.ts` (Vitest), `tests/integration/*.test.ts` (Vitest terhadap gateway lokal), `tests_py/test_fraud.py` (pytest). Bukti jalan pada 30 Nov 2026: `python run.py test` = typecheck + Vitest 124 berkas, 1274 uji + pytest 44 uji, semua lulus (sekitar 2 menit); Playwright persona 9 dari 9; `python run.py e2e` 551 dari 551 (seluruh suite) lulus; bukti offline 285 sampel TCP semuanya loopback, 0 penolakan (`docs/qa/uji-offline.md`); mesin bersih tanpa Node sistem 117 detik (`docs/qa/uji-mesin-bersih.md`).

| Regulasi | Pasal dan kewajiban (terverifikasi) | Kontrol di sistem (berkas, uji) | Status dan celah |
|---|---|---|---|
| UU 27/2022 | Pasal 16 ayat (2): pemrosesan sesuai prinsip PDP. Pasal 20: wajib punya dasar pemrosesan. | Minimisasi: layanan skor hanya menerima 11 bidang angka dan menolak bidang lain termasuk email (HTTP 422). `fraud/service.py`; `test_api_menolak_bidang_tak_dikenal_pii`; `test_log_keputusan_tanpa_pii`. Demo `python run.py demo` langkah 4: 4 dari 4 masukan tidak sah ditolak. | Sebagian. Pernyataan dasar pemrosesan (kebijakan privasi) untuk data risiko belum tertulis di repo. |
| UU 27/2022 | Pasal 35 dan 36: lindungi keamanan dan kerahasiaan data pribadi. Pasal 39: cegah akses tidak sah. | Semua tabel risiko memakai RLS tanpa kebijakan dan tanpa grant ke pengguna; fungsi tulis hanya untuk service role; fungsi admin menolak non-admin (`supabase/migrations/20261130100000_payment_risk.sql`). Uji integrasi `payment-risk.test.ts`: "lets no customer, agency or visitor read the assessments", "refuses the admin functions...", "keeps recording, features and login failures to the service role". Email gagal-login disimpan sebagai hash SHA-256; perangkat sebagai hash cookie acak (`risk-gate.test.ts`: "hashes the lower-cased address"). | Terpenuhi untuk akses. Celah: hash SHA-256 atas email adalah pseudonim, bisa ditebak bila daftar email kandidat ada. Pelanggan tidak pernah melihat skor atau alasan (hanya keputusan). |
| UU 27/2022 | Pasal 10: subjek data berhak mengajukan keberatan atas keputusan yang hanya didasarkan pemrosesan otomatis, termasuk pembuatan profil. | Keputusan "review" ditinjau manusia (Rani) lewat `decide_payment_risk`; keputusan "block" otomatis tetapi tercatat dengan alasan dan dapat dikoreksi analis. | Sebagian. Chat dukungan ada, tetapi belum ada alur khusus "ajukan keberatan atas blokir". Celah. |
| UU 27/2022 | Pasal 46: pemberitahuan tertulis atas kegagalan pelindungan data paling lambat 3 x 24 jam. Pasal 34: penilaian dampak untuk pemrosesan berisiko tinggi. Pasal 40: hentikan pemrosesan bila persetujuan ditarik. | Tidak ada prosedur insiden, DPIA, atau kebijakan retensi data risiko di repo. Yang ada: penghapusan rekaman video setelah 7 hari (bukan data risiko). | Belum. Celah yang diakui; lihat rekomendasi tindak lanjut di bawah. |
| UU 1/2024 (mengubah UU 11/2008) | UU 11/2008 Pasal 15 ayat (1): penyelenggara sistem elektronik menyelenggarakannya andal dan aman; ayat (2): bertanggung jawab. Pasal 26 ayat (1): penggunaan data pribadi lewat media elektronik atas persetujuan orang yang bersangkutan. Pasal 30 ayat (1): larangan akses ilegal. | Gerbang risiko gagal-tertutup: bila penilaian tidak tercatat, tidak ada tagihan (`risk-gate.test.ts`: "throws, so nothing is charged..."). Header keamanan (`tests/security-headers.test.ts`). Webhook bertanda tangan. RLS dan cek peran di setiap aksi (audit keamanan `docs/qa/security-audit-2026-11-05.md`). | Terpenuhi sebagai praktik. Pasal 17 ayat (2a) hasil perubahan (transaksi berisiko tinggi memakai tanda tangan elektronik tersertifikasi) belum saya telaah aturan pelaksananya; tidak diklaim dipenuhi. |
| POJK 22/2023 | Pasal 3 ayat (2) huruf d: prinsip pelindungan aset, privasi, dan data konsumen. Pasal 19 ayat (1): jaga kerahasiaan dan keamanan data konsumen; ayat (3): terapkan prinsip dasar pemrosesan PDP; ayat (4): pastikan pihak lain yang mengelola data juga menjaganya; ayat (5): beri konsumen akses salinan data. | Ayat (1) dan (3): kontrol UU PDP di atas. Ayat (4): nomor kartu tidak pernah sampai ke HomeKlin, hanya token (lihat PCI DSS). | Acuan, bukan kewajiban langsung (HomeKlin bukan PUJK, Pasal 2). Celah: belum ada fitur "unduh salinan data saya" (ayat 5). |
| PBI 23/6/PBI/2021 (PJP) | Penjelasan Pasal 26: manajemen risiko mencakup risiko operasional termasuk siber; pengendalian intern mencakup langkah pengamanan, audit trail atas transaksi pembayaran, integritas dan kerahasiaan data. | Audit append-only: pembaruan dan penghapusan tabel `payment_risk_audit` ditolak trigger; setiap penilaian dan putusan analis tercatat. Integritas: jumlah di webhook harus sama dengan harga pesanan (`payment-webhook.test.ts`). | Sesuai maksud. HomeKlin bukan PJP; ini acuan. Aturan fraud spesifik BI tidak diverifikasi. |
| QRIS (PADG 21/18/PADG/2019 dan perubahannya) | QRIS standar QR pembayaran nasional. | Simulator menyajikan simbol QR hasil bangkitan (`local/payment/qr.mjs`, uji `payment-simulator.test.ts`). | Tidak berlaku pada simulator. Di produksi, QRIS disediakan PJP berlisensi. Simulator tidak diuji terhadap spesifikasi QRIS. |
| PCI DSS (v4.0.1) | Requirement 3.3.1: data otentikasi sensitif tidak disimpan setelah otorisasi. Tujuan umum: lindungi data akun kartu. | Nomor kartu hanya dilihat endpoint token, dicek Luhn dan masa berlaku, ditukar token sekali pakai yang hanya mengingat 4 digit akhir (`local/payment/server.mjs`). Uji `payment-simulator.test.ts`: "makes a one-time token, charges with 3-D Secure, and never keeps the number" (token tidak bisa dipakai dua kali). | Desain mengurangi cakupan. Celah: tidak ada penilaian PCI resmi (SAQ) dan di mode simulator nomor kartu dilihat proses simulator, bukan PJP sungguhan. |

## Tabel risiko (STRIDE) dengan mitigasi yang terukur

Angka berasal dari uji yang dijalankan 30 Nov 2026 dan dari `docs/hasil/hasil.md` (60.000 transaksi uji sintetis; biaya review Rp25.000 dan blokir pelanggan baik Rp150.000 adalah asumsi).

| Ancaman | STRIDE | Kontrol | Bukti terukur | Status |
|---|---|---|---|---|
| Webhook pembayaran dipalsukan | Spoofing | Tanda tangan SHA-512, dibandingkan dengan waktu konstan (`src/lib/payment/notification.ts`) | Uji menolak tanda tangan kunci lain dan jumlah yang diubah setelah ditandatangani, dan tidak mengubah data (`payment-notification.test.ts`, `payment-webhook.test.ts`); webhook palsu ke simulator dijawab 403; 1274 uji Vitest lulus | Dimitigasi |
| Webhook yang sama dikirim ulang (replay) atau dua sekaligus | Tampering | Hasil diterapkan sekali di bawah kunci baris | `payment-result.test.ts`: "changes nothing when the same notification comes again", "gives the place back only once when two notifications arrive at the same moment"; uji integrasi lulus | Dimitigasi |
| Jumlah bayar diubah | Tampering | Jumlah harus sama dengan harga pesanan | Uji "refuses an amount that is not the order's price, and changes nothing" | Dimitigasi |
| Analis menyangkal keputusannya | Repudiation | Tabel audit append-only; keputusan hanya sekali dari status pending | `payment-risk.test.ts`: "an admin approves it once"; pembaruan audit ditolak trigger | Dimitigasi |
| Nomor kartu atau skor bocor | Information disclosure | Token sekali pakai; RLS tanpa grant; pelanggan hanya melihat keputusan; layanan skor menolak bidang email | Token kedua kali ditolak (HTTP 400 di uji); 4 dari 4 masukan PII/tidak sah ditolak (422) di demo; uji RLS lulus | Dimitigasi |
| Banjir permintaan dan percobaan kode | Denial of service | Batas permintaan gateway lokal (bawaan 150 per 5 menit, `local/auth.mjs`), kode sekali pakai maksimal 5 percobaan (disimpan sebagai hash), 10 percobaan bayar per pesanan, badan permintaan layanan skor maksimal 4096 byte | Uji "stops at 10 attempts"; `test_api_batas_ukuran_body`; `email-code.test.ts` "refuses a wrong code" | Sebagian. Tidak ada uji khusus batas permintaan gateway (celah). |
| Pelanggan memanggil fungsi admin | Elevation of privilege | Setiap fungsi admin memeriksa `is_admin()`; fungsi tulis hanya service role | `payment-risk.test.ts`: "refuses the admin functions to a customer, an agency and a visitor" | Dimitigasi |
| Layanan skor mati atau lambat | Denial of service / keandalan | Batas 2 detik lalu rule praktikum: pembayaran yang kena aturan tetap ditahan, tidak lolos diam-diam | `risk-gate.test.ts`: "gives up after the timeout", "uses the praktikum rules when the service is down, and never lets a rule hit through"; latensi demo p95 4,2 ms (target di bawah 50 ms), uji `test_latensi_p95_di_bawah_50ms` | Dimitigasi |
| Model rusak atau tidak sesuai | Tampering (model) | Artefak model dicek SHA-256; yang tidak cocok ditolak lalu dilatih ulang | `test_artefak_checksum_tidak_cocok_ditolak_dan_dilatih_ulang`; ECE skor praktikum 0,0138 turun menjadi 0,00045 setelah kalibrasi | Dimitigasi |
| Akun diambil alih | Spoofing | Pagar: 3 gagal login dan perangkat baru minimal ditahan (`fraud/pipeline.py`) | `test_pagar_pengambilalihan_akun_tidak_pernah_lolos`; simulasi 5.000 kasus: lolos 57% menjadi 0%, biaya tambahan Rp75.000 per 60.000 transaksi | Dimitigasi sebagian: akun lama dengan perangkat dikenal dan perilaku normal tetap lolos |
| Fraud pembayaran itu sendiri (risiko bisnis) | Risiko utama | Skor terkalibrasi dan keputusan per nominal | Fraud lolos Rp190,2 juta tanpa model (nominal nyata) menjadi Rp3,82 juta (turun 98%); biaya total Rp6,05 juta (CI95 Rp4,29 sampai Rp8,01 juta); recall 0,863 berarti sekitar 43 dari 314 fraud tetap lolos, rata-rata sekitar Rp88,8 ribu per kasus (dihitung dari tabel) | Dimitigasi sebagian, dengan sengaja |

## Celah yang diakui (urut kepentingan)
1. Belum ada prosedur insiden 3 x 24 jam, DPIA, dan kebijakan retensi data risiko (UU PDP Pasal 46, 34, 40).
2. Belum ada alur keberatan khusus atas blokir otomatis (UU PDP Pasal 10) dan unduh salinan data (POJK 22/2023 Pasal 19 ayat 5, sebagai acuan).
3. Tidak ada uji khusus batas permintaan login pada gateway lokal.
4. Hash email adalah pseudonim, bukan anonimisasi.
5. Tidak ada penilaian PCI DSS resmi; pembayaran sungguhan butuh PJP berlisensi.
