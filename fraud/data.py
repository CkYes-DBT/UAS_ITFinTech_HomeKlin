"""Pembangkit dataset transaksi sintetis (seed 42), identik dengan praktikum.

Diambil apa adanya dari 01_generate_dataset.py; hanya dibungkus fungsi
agar bisa dipakai ulang tanpa menulis CSV 10 MB ke repositori.
"""
from __future__ import annotations

import hashlib
import json
from pathlib import Path

import numpy as np
import pandas as pd

ROOT = Path(__file__).resolve().parent.parent
ARTIFACTS = ROOT / "fraud" / "artifacts"
CSV_PATH = ARTIFACTS / "transaksi_fraud.csv"
CHECKSUM_PATH = ROOT / "fraud" / "dataset_checksum.json"
N = 200_000
FRAUD_RATE = 0.005
SEED = 42

FITUR_MENTAH = ["channel", "hour", "amount", "acct_age_days", "new_device", "new_beneficiary",
                "txn_count_1h", "txn_count_24h", "failed_login_24h", "geo_distance_km", "amount_vs_avg"]


# [UBAHAN PRAKTIKUM] isi fungsi = 01_generate_dataset.py; hanya dibungkus fungsi, tanpa menulis CSV.
def generate(seed: int = SEED) -> pd.DataFrame:
    """Bangkitkan dataset. Urutan pemanggilan RNG tidak boleh diubah."""
    rng = np.random.default_rng(seed)
    is_fraud = rng.random(N) < FRAUD_RATE
    channel = rng.choice(["QRIS", "Transfer", "E-Wallet", "Kartu"], N, p=[.35, .30, .25, .10])
    hour = np.where(is_fraud, rng.choice(np.arange(24), N, p=np.r_[np.full(6, .09), np.full(16, .0275), np.full(2, .0)] / (np.full(6, .09).sum() + np.full(16, .0275).sum())),
                    rng.choice(np.arange(24), N, p=np.r_[np.full(6, .008), np.full(14, .0575), np.full(4, .0375)] / (np.full(6, .008).sum() + np.full(14, .0575).sum() + np.full(4, .0375).sum())))
    amount_normal = rng.lognormal(11.0, 1.0, N)            # median ~ Rp60 rb
    amount_fraud = rng.lognormal(13.2, 1.0, N)             # median ~ Rp540 rb
    amount = np.where(is_fraud, amount_fraud, amount_normal).round(-2)
    acct_age = np.where(is_fraud, rng.exponential(60, N), rng.exponential(900, N)).clip(1, 3650).round()
    new_device = np.where(is_fraud, rng.random(N) < .70, rng.random(N) < .04).astype(int)
    new_benef = np.where(is_fraud, rng.random(N) < .85, rng.random(N) < .12).astype(int)
    txn_1h = np.where(is_fraud, rng.poisson(3.2, N), rng.poisson(.45, N))
    txn_24h = txn_1h + np.where(is_fraud, rng.poisson(4, N), rng.poisson(2.2, N))
    failed_login = np.where(is_fraud, rng.poisson(1.6, N), rng.poisson(.1, N))
    geo_km = np.where(is_fraud, rng.exponential(220, N), rng.exponential(18, N)).round(1)
    cust_avg = rng.lognormal(11.0, .4, N)
    # fraud "samar": 25% fraud mirip transaksi normal (agar tidak trivial)
    stealth = is_fraud & (rng.random(N) < .25)
    amount[stealth] = amount_normal[stealth].round(-2)
    new_device[stealth] = 0
    failed_login[stealth] = 0
    acct_age[stealth] = rng.exponential(700, stealth.sum()).clip(1, 3650).round()
    geo_km[stealth] = rng.exponential(25, stealth.sum()).round(1)
    amt_ratio = amount / cust_avg
    return pd.DataFrame(dict(
        trx_id=np.arange(1, N + 1), channel=channel, hour=hour, amount=amount, acct_age_days=acct_age,
        new_device=new_device, new_beneficiary=new_benef, txn_count_1h=txn_1h, txn_count_24h=txn_24h,
        failed_login_24h=failed_login, geo_distance_km=geo_km, amount_vs_avg=amt_ratio.round(2),
        is_fraud=is_fraud.astype(int)))


# [BARU, di luar praktikum] checksum SHA-256 dataset, agar reproduksi bisa membuktikan data identik tanpa menyimpan CSV 10 MB.
def csv_sha256(df: pd.DataFrame) -> str:
    """SHA-256 dari teks CSV persis seperti yang ditulis df.to_csv(index=False)."""
    return hashlib.sha256(df.to_csv(index=False).encode("utf-8")).hexdigest()


def sha256_file(path: Path) -> str:
    h = hashlib.sha256()
    with open(path, "rb") as f:
        for blok in iter(lambda: f.read(1 << 20), b""):
            h.update(blok)
    return h.hexdigest()


def expected_checksum() -> str:
    return json.loads(CHECKSUM_PATH.read_text(encoding="utf-8"))["sha256_csv"]


# [BARU, di luar praktikum] praktikum selalu menulis CSV; di sini CSV hanya cache yang dicek checksum-nya, kalau tidak ada dibangkitkan ulang.
def load(write_csv: bool = False) -> pd.DataFrame:
    """Muat dataset: dari CSV bila ada dan checksum cocok, kalau tidak bangkitkan ulang."""
    if CSV_PATH.exists() and sha256_file(CSV_PATH) == expected_checksum():
        return pd.read_csv(CSV_PATH)
    df = generate()
    if write_csv:
        ARTIFACTS.mkdir(parents=True, exist_ok=True)
        df.to_csv(CSV_PATH, index=False)
    return df


if __name__ == "__main__":
    d = generate()
    ARTIFACTS.mkdir(parents=True, exist_ok=True)
    if not CSV_PATH.exists():
        d.to_csv(CSV_PATH, index=False)
    print(d.shape, "fraud rate:", d.is_fraud.mean().round(4), "fraud count:", d.is_fraud.sum())
    print("sha256 csv:", sha256_file(CSV_PATH))
