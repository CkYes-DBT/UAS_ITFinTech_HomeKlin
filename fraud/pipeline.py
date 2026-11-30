"""[BARU, di luar praktikum] (praktikum tidak punya fitur turunan, kalibrasi, keputusan Bayes, atau alasan per keputusan).
Inti model lanjutan: fitur perilaku, kalibrasi probabilitas, keputusan biaya-minimum per transaksi, alasan.

Dipakai bersama oleh advanced.py (eksperimen), train.py (artefak) dan service.py (layanan).
"""
from __future__ import annotations

import numpy as np

CHANNELS = ["E-Wallet", "Kartu", "QRIS", "Transfer"]  # urutan sama dengan pd.get_dummies praktikum
RAW_NUM = ["hour", "amount", "acct_age_days", "new_device", "new_beneficiary", "txn_count_1h",
           "txn_count_24h", "failed_login_24h", "geo_distance_km", "amount_vs_avg"]
RAW_NAMES = RAW_NUM + [f"channel_{c}" for c in CHANNELS]
TURUNAN = ["log_amount", "log_cust_avg", "log_ratio", "txn_sebelum_1h", "rasio_burst", "kecepatan_x_nominal",
           "log_umur_akun", "malam", "device_x_gagal_login", "device_x_penerima_baru", "log_jarak",
           "jarak_x_device", "akun_baru_x_penerima", "rapat_x_baru"]
FEATURE_NAMES = RAW_NAMES + TURUNAN

# Asumsi biaya (Rp). C_FN = nominal transaksi itu sendiri.
C_REVIEW = 25_000.0       # biaya analis per transaksi yang direview (sama dengan praktikum)
C_BLOCK_GOOD = 150_000.0  # ASUMSI: biaya memblokir pelanggan baik (komplain, pelanggan hilang)
KODE = ["allow", "review", "block"]
P_MIN = 1e-4   # batas bawah/atas probabilitas terkalibrasi


def bangun_fitur(c: dict) -> np.ndarray:
    """Dari kolom mentah (dict nama -> array) ke matriks fitur (n, len(FEATURE_NAMES)).

    channel boleh berupa array string (diubah ke one-hot). Fungsi yang sama dipakai saat latih dan saat melayani.
    """
    f = lambda k: np.asarray(c[k], dtype=float)  # noqa: E731
    n = len(f("amount"))
    amount, ratio = f("amount"), f("amount_vs_avg")
    ch = np.asarray(c["channel"])
    onehot = [(ch == nm).astype(float) for nm in CHANNELS]
    t1, t24 = f("txn_count_1h"), f("txn_count_24h")
    age, dev, ben, gl, geo, hour = f("acct_age_days"), f("new_device"), f("new_beneficiary"), f("failed_login_24h"), f("geo_distance_km"), f("hour")
    log_amount = np.log1p(amount)
    kolom = [hour, amount, age, dev, ben, t1, t24, gl, geo, ratio] + onehot + [
        log_amount,
        np.log(np.maximum(amount, 1.0) / np.maximum(ratio, 0.01)),   # perkiraan nominal rata-rata pelanggan
        np.log(ratio + 0.01),
        np.maximum(t24 - t1, 0.0),                                    # transaksi 1-24 jam lalu
        t1 / (t24 + 1.0),                                             # seberapa terkonsentrasi dalam 1 jam
        t1 * log_amount,
        np.log1p(age),
        (hour < 6).astype(float),
        dev * gl,
        dev * ben,
        np.log1p(geo),
        dev * np.log1p(geo),
        (age <= 30).astype(float) * ben,
        (t1 >= 2).astype(float) * ben,
    ]
    X = np.column_stack(kolom)
    assert X.shape == (n, len(FEATURE_NAMES))
    return X


def kolom_dari_df(df) -> dict:
    return {k: df[k].to_numpy() for k in RAW_NUM + ["channel"]}


# ---------------------------------------------------------------- kalibrasi
class Kalibrator:
    """Kalibrasi probabilitas: 'sigmoid' (Platt pada logit) atau 'isotonic'. Disimpan sebagai array (ringan, tanpa sklearn)."""

    def __init__(self, metode: str = "isotonic"):
        self.metode = metode
        self.a = 1.0
        self.b = 0.0
        self.x = np.array([0.0, 1.0])
        self.y = np.array([0.0, 1.0])

    @staticmethod
    def _logit(p):
        p = np.clip(p, 1e-6, 1 - 1e-6)
        return np.log(p / (1 - p))

    def fit(self, p, y):
        p, y = np.asarray(p, float), np.asarray(y, int)
        if self.metode == "sigmoid":
            from sklearn.linear_model import LogisticRegression
            lr = LogisticRegression(C=1e6, max_iter=1000).fit(self._logit(p).reshape(-1, 1), y)
            self.a, self.b = float(lr.coef_[0, 0]), float(lr.intercept_[0])
        elif self.metode == "isotonic":
            from sklearn.isotonic import IsotonicRegression
            ir = IsotonicRegression(y_min=0.0, y_max=1.0, out_of_bounds="clip").fit(p, y)
            self.x, self.y = ir.X_thresholds_.astype(float), ir.y_thresholds_.astype(float)
        else:
            raise ValueError(self.metode)
        return self

    def transform(self, p):
        p = np.asarray(p, float)
        if self.metode == "sigmoid":
            q = 1.0 / (1.0 + np.exp(-(self.a * self._logit(p) + self.b)))
        else:
            q = np.interp(p, self.x, self.y)
        return np.clip(q, P_MIN, 1.0 - P_MIN)  # tidak pernah menyatakan kepastian mutlak


# ---------------------------------------------------------------- keputusan
def biaya_harapan(p, amount, c_review=C_REVIEW, c_block=C_BLOCK_GOOD):
    """Biaya harapan tiap keputusan: allow = p * nominal, review = C_review, block = (1-p) * C_block."""
    p = np.asarray(p, float)
    a = np.asarray(amount, float)
    return np.column_stack([p * a, np.full_like(p, c_review), (1.0 - p) * c_block])


def keputusan(p, amount, c_review=C_REVIEW, c_block=C_BLOCK_GOOD, kapasitas=None):
    """Keputusan Bayes (biaya harapan minimum) per transaksi. Kembalikan (kode 0/1/2, biaya harapan terpilih).

    kapasitas: jumlah maksimum review pada batch ini (None = tak terbatas). Review kelebihan diturunkan
    ke allow/block (mana yang lebih murah), yang dipertahankan adalah yang paling besar penghematannya.
    """
    ec = biaya_harapan(p, amount, c_review, c_block)
    kode = ec.argmin(axis=1)
    if kapasitas is not None:
        idx = np.where(kode == 1)[0]
        if len(idx) > kapasitas:
            manfaat = ec[idx, 0] - ec[idx, 1]          # penghematan dibanding allow
            urut = idx[np.argsort(-manfaat, kind="stable")]
            for i in urut[kapasitas:]:
                kode[i] = 0 if ec[i, 0] <= ec[i, 2] else 2
    return kode, ec[np.arange(len(kode)), kode]


# [UBAHAN PRAKTIKUM] aturan ketiga praktikum (failed_login_24h >= 3 dan new_device == 1) dulu satu dari tiga aturan
# yang menandai transaksi; di sini menjadi pagar di atas model: hanya menaikkan "allow" ke "review".
PAGAR_GAGAL_LOGIN = 3


def pagar(kode, failed_login_24h, new_device):
    """Pagar pengambilalihan akun: gagal login berulang dari perangkat baru tidak pernah lolos tanpa dilihat manusia."""
    kode = np.asarray(kode).copy()
    kena = (np.asarray(failed_login_24h) >= PAGAR_GAGAL_LOGIN) & (np.asarray(new_device) == 1)
    kode[kena & (kode == 0)] = 1
    return kode


def ambang(amount, c_review=C_REVIEW, c_block=C_BLOCK_GOOD):
    """Ambang probabilitas nominal untuk satu transaksi (batas allow->review dan review->block)."""
    return dict(review=float(min(1.0, c_review / max(amount, 1.0))), block=float(1.0 - c_review / c_block))


def biaya_nyata(kode, amount, y, c_review=C_REVIEW, c_block=C_BLOCK_GOOD):
    """Biaya sebenarnya per baris: fraud lolos = nominal; review = C_review (fraud atau bukan); blok pelanggan baik = C_block."""
    kode, a, y = np.asarray(kode), np.asarray(amount, float), np.asarray(y)
    return np.where(kode == 0, y * a, np.where(kode == 1, c_review, (1 - y) * c_block))


# ---------------------------------------------------------------- model
class ModelFraud:
    """HGB + kalibrator + median pelanggan sah (untuk alasan)."""

    def __init__(self, hgb, kalibrator, kolom_idx, median_sah, versi, c_review=C_REVIEW, c_block=C_BLOCK_GOOD):
        self.hgb, self.kal, self.kolom_idx = hgb, kalibrator, list(kolom_idx)
        self.median_sah = median_sah
        self.versi = versi
        self.c_review, self.c_block = c_review, c_block

    def proba_mentah(self, X):
        return self.hgb.predict_proba(X[:, self.kolom_idx])[:, 1]

    def proba(self, kolom: dict):
        return self.kal.transform(self.proba_mentah(bangun_fitur(kolom)))

    def nilai_alasan(self, req: dict, maks: int = 4):
        """Skor terkalibrasi + alasan dari satu permintaan.

        Alasan: ganti tiap fitur dengan median pelanggan sah (channel: modus) dan ukur perubahan log-odds model.
        Log-odds dipakai (bukan probabilitas) agar tetap informatif saat probabilitas jenuh mendekati 1.
        """
        fitur = RAW_NUM + ["channel"]
        baris = [dict(req)]
        for k in fitur:
            r = dict(req)
            r[k] = self.median_sah[k]
            baris.append(r)
        kol = {k: np.array([b[k] for b in baris]) for k in fitur}
        mentah = np.clip(self.proba_mentah(bangun_fitur(kol)), 1e-6, 1 - 1e-6)
        lo = np.log(mentah / (1 - mentah))
        skor = float(self.kal.transform(mentah[:1])[0])
        alasan = [dict(feature=k, value=req[k], impact=round(float(lo[0] - lo[i + 1]), 3)) for i, k in enumerate(fitur)]
        alasan = sorted([a for a in alasan if a["impact"] > 0.05], key=lambda a: -a["impact"])[:maks]
        return skor, alasan
