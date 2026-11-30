# Hasil pengembangan lanjutan (otomatis dari `python -m fraud.advanced`)

Data uji: 60.000 baris yang sama dengan praktikum (314 fraud). Latih 98.000, validasi 42.000 (ambang + kalibrasi hanya dipilih di validasi).

Asumsi biaya: review Rp25.000/transaksi (fraud atau bukan), blokir pelanggan baik Rp150.000 (ASUMSI), fraud lolos = nominal transaksi, kapasitas analis 600 review per 60.000 transaksi. Interval = CI 95% bootstrap (1.000x) atas baris uji.

## 1. Sebelum vs sesudah

| Kebijakan | Biaya nominal nyata (CI95) | Biaya definisi praktikum | Recall | Presisi | Fraud lolos (Rp) | Alert |
|---|---|---|---|---|---|---|
| Tanpa model | Rp190.164.300 (Rp154.871.880 - Rp226.342.658) | Rp212.649.699 (Rp190.301.163 - Rp234.321.006) | 0.000 (0.000-0.000) | 0.000 | Rp190.164.300 | 0 |
| Praktikum (ambang dipilih di data uji) | Rp15.846.100 (Rp13.773.898 - Rp18.453.620) | Rp18.417.338 (Rp12.873.262 - Rp24.290.463) | 0.939 (0.913-0.964) | 0.571 | Rp2.921.100 | 517 |
| Praktikum (ambang dipilih di validasi) | Rp24.139.600 (Rp22.244.600 - Rp26.063.112) | Rp25.635.653 (Rp20.367.146 - Rp30.803.994) | 0.949 (0.925-0.972) | 0.335 | Rp1.889.600 | 890 |
| Praktikum (ambang validasi, biaya nominal) | Rp15.412.200 (Rp11.960.550 - Rp19.929.385) | Rp19.505.708 (Rp13.134.403 - Rp26.228.617) | 0.920 (0.889-0.948) | 0.737 | Rp5.612.200 | 392 |
| Lanjutan (tanpa batas kapasitas) | Rp6.045.500 (Rp4.285.885 - Rp8.011.140) | Rp29.995.819 (Rp21.618.454 - Rp38.208.239) | 0.863 (0.824-0.897) | 0.886 | Rp3.820.500 | 306 |
| Lanjutan (kapasitas 1%) | Rp6.045.500 (Rp4.285.885 - Rp8.011.140) | Rp29.995.819 (Rp21.618.454 - Rp38.208.239) | 0.863 (0.824-0.897) | 0.886 | Rp3.820.500 | 306 |
| Lanjutan + pagar (dipakai web) | Rp6.120.500 (Rp4.352.400 - Rp8.101.230) | Rp30.070.819 (Rp21.692.204 - Rp38.405.739) | 0.863 (0.824-0.897) | 0.877 | Rp3.820.500 | 309 |

Selisih biaya nominal (kebijakan - lanjutan), CI95 berpasangan:

| Kebijakan | Selisih | CI95 |
|---|---|---|
| Tanpa model | Rp184.118.800 | Rp149.729.798 s.d. Rp220.090.012 |
| Praktikum (ambang dipilih di data uji) | Rp9.800.600 | Rp7.624.358 s.d. Rp12.485.128 |
| Praktikum (ambang dipilih di validasi) | Rp18.094.100 | Rp16.080.770 s.d. Rp19.941.820 |
| Praktikum (ambang validasi, biaya nominal) | Rp9.366.700 | Rp6.147.018 s.d. Rp13.783.162 |
| Lanjutan (tanpa batas kapasitas) | Rp0 | Rp0 s.d. Rp0 |
| Lanjutan + pagar (dipakai web) | Rp75.000 | Rp0 s.d. Rp175.000 |

## 2. Kebocoran ambang di praktikum

Praktikum memilih ambang pada data uji lalu melaporkan biaya pada data uji yang sama. Dengan model praktikum yang dilatih di data latih saja dan 6 pembagian latih/validasi berbeda (termasuk split utama, seed 7), biaya uji dengan ambang dari validasi lebih tinggi 9.3% rata-rata (rentang 1.3% s.d. 25.8%) dibanding ambang yang dipilih di uji. Selisih itu adalah optimisme (kebocoran) pada angka praktikum.

| seed | ambang validasi | ambang uji | biaya uji (ambang validasi) | biaya uji (ambang uji) | optimisme % |
|---|---|---|---|---|---|
| 7 | 0.170 | 0.596 | Rp25.635.653 | Rp19.024.023 | 25.8 |
| 0 | 0.531 | 0.632 | Rp22.094.567 | Rp20.571.795 | 6.9 |
| 1 | 0.525 | 0.370 | Rp21.778.480 | Rp20.715.110 | 4.9 |
| 2 | 0.274 | 0.473 | Rp21.540.110 | Rp18.744.567 | 13.0 |
| 3 | 0.408 | 0.497 | Rp19.869.567 | Rp19.071.795 | 4.0 |
| 4 | 0.472 | 0.528 | Rp20.796.795 | Rp20.524.023 | 1.3 |

## 3. Kalibrasi (data uji)

| Skor | Brier | ECE | Log-loss |
|---|---|---|---|
| Praktikum (GBM balanced, skor mentah) | 0.00483 | 0.01382 | 0.0209 |
| Praktikum dilatih di data latih saja, skor mentah | 0.00306 | 0.00818 | 0.0133 |
| Praktikum dilatih di data latih saja, dikalibrasi isotonic di validasi | 0.00096 | 0.00064 | 0.0047 |
| Lanjutan sebelum kalibrasi | 0.00084 | 0.00026 | 0.0040 |
| Lanjutan sesudah kalibrasi (isotonic) | 0.00085 | 0.00045 | 0.0041 |

Peringkat (hampir tidak berubah): PR-AUC praktikum 0.930 vs lanjutan 0.925; ROC-AUC 0.9951 vs 0.9958.

## 4. Seleksi model (hanya di validasi)

| Kandidat | PR-AUC val | Kalibrasi terpilih | Biaya nominal val |
|---|---|---|---|
| A_praktikum_dikalibrasi | 0.902 | isotonic | Rp5.984.300 |
| B_mentah_teregulasi (terpilih) | 0.917 | isotonic | Rp4.206.000 |
| C_turunan_teregulasi | 0.917 | sigmoid | Rp4.359.000 |
| D_turunan_dangkal | 0.920 | isotonic | Rp4.425.200 |

## 5. Sensitivitas

### Biaya review

| C_review | Lanjutan: biaya | alert | recall | Praktikum (ambang validasi): biaya | alert | recall |
|---|---|---|---|---|---|---|
| Rp10.000 | Rp4.663.000 | 398 | 0.892 | Rp9.276.800 | 723 | 0.943 |
| Rp25.000 | Rp6.045.500 | 306 | 0.863 | Rp15.412.200 | 392 | 0.920 |
| Rp100.000 | Rp7.592.000 | 282 | 0.847 | Rp41.023.800 | 287 | 0.844 |
| Rp250.000 | Rp7.592.000 | 282 | 0.847 | Rp80.659.600 | 250 | 0.780 |

### Biaya blokir pelanggan baik (asumsi)

| C_block | Lanjutan: biaya | block | blokir pelanggan baik | Praktikum (ambang validasi): biaya |
|---|---|---|---|---|
| Rp50.000 | Rp4.987.900 | 278 | 9 | Rp15.412.200 |
| Rp150.000 | Rp6.045.500 | 265 | 8 | Rp15.412.200 |
| Rp300.000 | Rp6.319.400 | 218 | 1 | Rp15.412.200 |
| Rp500.000 | Rp6.519.400 | 218 | 1 | Rp15.412.200 |

### Kapasitas analis

| Kapasitas review | Biaya | recall | review | block | fraud lolos |
|---|---|---|---|---|---|
| tak terbatas | Rp6.045.500 | 0.863 | 41 | 265 | Rp3.820.500 |
| 600 per 60.000 | Rp6.045.500 | 0.863 | 41 | 265 | Rp3.820.500 |
| 60 per 60.000 | Rp6.045.500 | 0.863 | 41 | 265 | Rp3.820.500 |
| 30 per 60.000 | Rp6.729.100 | 0.857 | 30 | 265 | Rp4.779.100 |
| 15 per 60.000 | Rp6.917.000 | 0.847 | 15 | 267 | Rp5.192.000 |
| 0 per 60.000 | Rp7.592.000 | 0.847 | 0 | 282 | Rp5.192.000 |

## 6. Pelanggan pertama yang sah

Kontrafaktual (59686 pelanggan sah uji dijadikan umur akun 1 hari, perangkat baru, penerima baru, Rp250.000): allow 93.4%, review 4.9%, block 1.7%. Kontrafaktual pada pelanggan sah; data sintetis hampir tidak memuat pelanggan sah baru, jadi ini ekstrapolasi model.
