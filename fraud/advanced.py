"""Bagian 3: pengembangan lanjutan (berbeda dari praktikum, diukur jujur pada 60.000 baris uji yang sama).

[BARU, di luar praktikum] seluruh berkas ini (praktikum hanya sampai 02_experiment.py / 03_charts). Yang dipinjam dari praktikum ditandai [UBAHAN PRAKTIKUM].
Perbedaan utama dari praktikum:
1. Split latih/validasi/uji: ambang dan kalibrasi dipilih di VALIDASI saja (praktikum memilih ambang di data uji = bocor).
2. Fitur perilaku turunan (interaksi perangkat/penerima/kecepatan/nominal).
3. Kalibrasi probabilitas (sigmoid / isotonic, dipilih lewat validasi silang di validasi).
4. Keputusan Bayes per transaksi: allow / review / block dengan C_FN = nominal transaksi itu.
5. Batas kapasitas analis.
"""
from __future__ import annotations

import json
import time
from pathlib import Path

import numpy as np
import pandas as pd
from sklearn.ensemble import HistGradientBoostingClassifier
from sklearn.metrics import average_precision_score, brier_score_loss, log_loss, precision_recall_curve, roc_auc_score
from sklearn.model_selection import StratifiedKFold, train_test_split

from . import baseline, data
from . import pipeline as P

ROOT = data.ROOT
HASIL_DIR = ROOT / "docs" / "hasil"
HASIL_JSON = HASIL_DIR / "hasil_lanjutan.json"
SEED_SPLIT = 7
N_BOOT = 1000
KAPASITAS_FRAC = 0.01          # analis sanggup mereview 1% volume (600 dari 60.000)
EDGES_ECE = [0, .001, .005, .01, .05, .1, .25, .5, .75, .9, 1.0000001]

RAW_IDX = list(range(len(P.RAW_NAMES)))
ALL_IDX = list(range(len(P.FEATURE_NAMES)))
# Kandidat; dipilih memakai biaya di validasi. (nama, kolom, parameter HGB)
_REG = dict(learning_rate=.05, l2_regularization=1.0, early_stopping=False, min_samples_leaf=40)
KANDIDAT = {
    # [UBAHAN PRAKTIKUM] kandidat A = model GBM praktikum (parameter sama dengan 02_experiment.py); yang berubah: dilatih di 98.000 baris latih saja dan dikalibrasi.
    # A = konfigurasi praktikum (balanced, fitur mentah) pada data latih saja, lalu dikalibrasi: mengisolasi efek kebijakan
    "A_praktikum_dikalibrasi": (RAW_IDX, dict(max_iter=200, learning_rate=.1, class_weight="balanced")),
    "B_mentah_teregulasi": (RAW_IDX, dict(_REG, max_iter=300, max_leaf_nodes=7)),
    "C_turunan_teregulasi": (ALL_IDX, dict(_REG, max_iter=300, max_leaf_nodes=7)),
    "D_turunan_dangkal": (ALL_IDX, dict(_REG, max_iter=300, max_leaf_nodes=4)),
}


# ------------------------------------------------------------------ split
# [UBAHAN PRAKTIKUM] Praktikum: satu split 70/30 (random_state=42) dan ambang dipilih di data uji. Di sini split uji yang SAMA dipakai (60.000 baris),
# tetapi data latih dibagi lagi menjadi latih/validasi supaya ambang dan kalibrasi tidak melihat data uji.
def buat_split(df: pd.DataFrame, seed: int = SEED_SPLIT):
    """Uji = 60.000 baris praktikum yang sama; sisa 140.000 dibagi latih 70% / validasi 30% (stratified)."""
    idx_tr, idx_te = train_test_split(np.arange(len(df)), test_size=.3, stratify=df.is_fraud.values, random_state=42)
    # indeks praktikum (baris yang sama) -> pastikan identik dengan baseline.siapkan
    idx_a, idx_v = train_test_split(idx_tr, test_size=.3, stratify=df.is_fraud.values[idx_tr], random_state=seed)
    return idx_a, idx_v, idx_te


def ece(p, y, edges=EDGES_ECE) -> float:
    """Expected calibration error dengan bin tetap (rapat di probabilitas kecil)."""
    p, y = np.asarray(p), np.asarray(y)
    tot, n = 0.0, len(p)
    for lo, hi in zip(edges[:-1], edges[1:]):
        m = (p >= lo) & (p < hi)
        if m.any():
            tot += m.sum() / n * abs(p[m].mean() - y[m].mean())
    return float(tot)


def metrik_kalibrasi(p, y) -> dict:
    p = np.clip(p, 1e-6, 1 - 1e-6)
    return dict(brier=float(brier_score_loss(y, p)), ece=ece(p, y), logloss=float(log_loss(y, p)))


def kalibrasi_silang(p, y, metode, k=5, seed=0):
    """Probabilitas tervalidasi-silang di validasi (kalibrator dilatih di lipatan lain)."""
    out = np.zeros(len(p))
    for a, b in StratifiedKFold(k, shuffle=True, random_state=seed).split(p, y):
        out[b] = P.Kalibrator(metode).fit(p[a], y[a]).transform(p[b])
    return out


# ------------------------------------------------------------------ latih + pilih
def latih_model(df: pd.DataFrame, versi: str | None = None, verbose: bool = False):
    """Latih tiga kandidat di data latih, kalibrasi + pilih lewat validasi saja. Kembalikan (ModelFraud, info)."""
    t0 = time.perf_counter()
    idx_a, idx_v, idx_te = buat_split(df)
    Xall = P.bangun_fitur(P.kolom_dari_df(df))
    y = df.is_fraud.to_numpy()
    amount = df.amount.to_numpy()
    tabel = {}
    terbaik = None
    for nama, (kol, params) in KANDIDAT.items():
        hgb = HistGradientBoostingClassifier(random_state=42, **params).fit(Xall[idx_a][:, kol], y[idx_a])
        pv = hgb.predict_proba(Xall[idx_v][:, kol])[:, 1]
        baris = dict(pr_auc_val=float(average_precision_score(y[idx_v], pv)), mentah=metrik_kalibrasi(pv, y[idx_v]))
        for metode in ("sigmoid", "isotonic"):
            pc = kalibrasi_silang(pv, y[idx_v], metode)
            kode, _ = P.keputusan(pc, amount[idx_v])
            biaya = float(P.biaya_nyata(kode, amount[idx_v], y[idx_v]).sum())
            baris[metode] = dict(brier_silang=float(brier_score_loss(y[idx_v], pc)), biaya_val=biaya)
        metode_terbaik = min(("sigmoid", "isotonic"), key=lambda m: baris[m]["biaya_val"])
        baris["metode_terpilih"] = metode_terbaik
        baris["biaya_val"] = baris[metode_terbaik]["biaya_val"]
        tabel[nama] = baris
        if verbose:
            print(nama, baris["pr_auc_val"], baris["biaya_val"], metode_terbaik)
        if terbaik is None or baris["biaya_val"] < tabel[terbaik[0]]["biaya_val"]:
            terbaik = (nama, hgb, pv, metode_terbaik, kol)
    nama, hgb, pv, metode, kol = terbaik
    kal = P.Kalibrator(metode).fit(pv, y[idx_v])
    sah = df[df.is_fraud == 0].iloc[:]
    sah = sah.loc[sah.index.isin(idx_a)]
    median_sah = {k: float(sah[k].median()) for k in P.RAW_NUM}
    median_sah["channel"] = sah.channel.mode().iloc[0]
    # catatan: fitur ke-model memakai 'kol' terpilih; ModelFraud memakai indeks itu
    model = P.ModelFraud(hgb, kal, kol, median_sah, versi or f"hk-fraud-{nama}")
    info = dict(kandidat=tabel, terpilih=nama, kalibrasi=metode, detik=time.perf_counter() - t0,
                n_latih=int(len(idx_a)), n_validasi=int(len(idx_v)), n_uji=int(len(idx_te)))
    return model, info, dict(Xall=Xall, y=y, amount=amount, idx_a=idx_a, idx_v=idx_v, idx_te=idx_te, pv=pv)


# ------------------------------------------------------------------ pintu masuk (isi evaluasi ada di evaluasi.py)
def jalankan(simpan: bool = True) -> dict:
    from . import evaluasi
    return evaluasi.jalankan(simpan)


def cetak_ringkasan():
    from . import evaluasi
    evaluasi.cetak_ringkasan()


if __name__ == "__main__":
    jalankan()
    cetak_ringkasan()
