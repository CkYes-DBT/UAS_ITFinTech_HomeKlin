"""[BARU, di luar praktikum] (praktikum tidak menyimpan model; hanya skrip eksperimen sekali jalan).
Latih model lanjutan dan simpan artefak (joblib) + model_card.json (versi, checksum, metrik, ambang).

`muat_model()` menolak artefak yang checksum-nya tidak cocok (atau versi scikit-learn berbeda) dan melatih ulang otomatis.
"""
from __future__ import annotations

import datetime as dt
import hashlib
import json
import platform
import sys
import time
from pathlib import Path

import joblib
import numpy as np
import pandas as pd
import sklearn
from sklearn.metrics import average_precision_score

from . import advanced as A
from . import data
from . import pipeline as P

ARTIFACT_DIR = data.ARTIFACTS
NAMA_MODEL = "model.joblib"
NAMA_KARTU = "model_card.json"


def sha256_file(path: Path) -> str:
    h = hashlib.sha256()
    with open(path, "rb") as f:
        for blok in iter(lambda: f.read(1 << 20), b""):
            h.update(blok)
    return h.hexdigest()


def latih_dan_simpan(artifact_dir: Path | None = None, df: pd.DataFrame | None = None, verbose: bool = True):
    """Latih (seleksi + kalibrasi di validasi), ukur di uji, tulis model.joblib + model_card.json. Kembalikan (model, kartu)."""
    artifact_dir = Path(artifact_dir or ARTIFACT_DIR)
    artifact_dir.mkdir(parents=True, exist_ok=True)
    t0 = time.perf_counter()
    df = data.generate() if df is None else df
    model, info, d = A.latih_model(df)
    te = d["idx_te"]
    yte, amt = d["y"][te], d["amount"][te]
    p = model.proba(P.kolom_dari_df(df.iloc[te]))
    kode, _ = P.keputusan(p, amt)
    alert = kode > 0
    biaya = float(P.biaya_nyata(kode, amt, yte).sum())
    metrik = dict(
        pr_auc_uji=float(average_precision_score(yte, p)), biaya_nominal_uji_idr=biaya,
        recall_uji=float((alert & (yte == 1)).sum() / yte.sum()), presisi_uji=float((alert & (yte == 1)).sum() / max(alert.sum(), 1)),
        alert_uji=int(alert.sum()), n_uji=int(len(te)), **A.metrik_kalibrasi(p, yte))
    path_model = artifact_dir / NAMA_MODEL
    versi_dasar = f"hk-fraud-{info['terpilih'].split('_')[0].lower()}"
    joblib.dump(model, path_model, compress=3)
    sha = sha256_file(path_model)
    model.versi = f"{versi_dasar}-{sha[:8]}"
    joblib.dump(model, path_model, compress=3)      # simpan ulang dengan versi final, lalu hitung checksum akhir
    sha = sha256_file(path_model)
    kartu = dict(
        model_version=model.versi, model_sha256=sha, dataset_sha256=data.expected_checksum(),
        dilatih_pada=dt.datetime.now(dt.timezone.utc).isoformat(timespec="seconds"), detik_latih=round(time.perf_counter() - t0, 1),
        kandidat_terpilih=info["terpilih"], kalibrasi=info["kalibrasi"], fitur=[P.FEATURE_NAMES[i] for i in model.kolom_idx],
        thresholds=dict(c_review_idr=P.C_REVIEW, c_block_pelanggan_baik_idr=P.C_BLOCK_GOOD, block_probabilitas=1 - P.C_REVIEW / P.C_BLOCK_GOOD,
                        review_probabilitas="C_review / nominal (per transaksi)"),
        metrik_uji=metrik, seleksi_validasi=info["kandidat"],
        lingkungan=dict(python=platform.python_version(), sklearn=sklearn.__version__, numpy=np.__version__, pandas=pd.__version__),
        catatan="Biaya review dan biaya blokir pelanggan baik adalah ASUMSI; model dilatih pada data sintetis praktikum.")
    (artifact_dir / NAMA_KARTU).write_text(json.dumps(kartu, indent=1, default=float), encoding="utf-8")
    if verbose:
        print(f"[fraud] model dilatih: {model.versi} dalam {kartu['detik_latih']} dtk", flush=True)
    return model, kartu


def muat_model(artifact_dir: Path | None = None, otomatis_latih: bool = True, verbose: bool = True):
    """Muat artefak bila checksum + versi sklearn cocok; kalau tidak, latih ulang. Kembalikan (model, kartu, status)."""
    artifact_dir = Path(artifact_dir or ARTIFACT_DIR)
    path_model, path_kartu = artifact_dir / NAMA_MODEL, artifact_dir / NAMA_KARTU
    alasan = None
    if not (path_model.exists() and path_kartu.exists()):
        alasan = "artefak belum ada"
    else:
        try:
            kartu = json.loads(path_kartu.read_text(encoding="utf-8"))
            if sha256_file(path_model) != kartu.get("model_sha256"):
                alasan = "checksum artefak tidak cocok (ditolak)"
            elif kartu.get("lingkungan", {}).get("sklearn") != sklearn.__version__:
                alasan = "versi scikit-learn berbeda"
            else:
                model = joblib.load(path_model)
                return model, kartu, "dimuat"
        except Exception as e:  # kartu rusak / pickle rusak
            alasan = f"artefak tidak terbaca ({type(e).__name__})"
    if not otomatis_latih:
        raise RuntimeError(alasan)
    if verbose:
        print(f"[fraud] {alasan}; melatih ulang...", flush=True)
    model, kartu = latih_dan_simpan(artifact_dir, verbose=verbose)
    return model, kartu, f"dilatih ulang: {alasan}"


if __name__ == "__main__":
    sys.exit(0 if latih_dan_simpan() else 1)
