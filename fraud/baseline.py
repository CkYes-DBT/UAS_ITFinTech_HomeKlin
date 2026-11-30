"""Bagian 2: reproduksi angka praktikum (aturan, Isolation Forest, GBM, hybrid, ambang, biaya, sensitivitas).

Logika diambil dari 02_experiment.py tanpa mengubah perhitungan; hanya dibungkus fungsi.
"""
from __future__ import annotations

import time

import numpy as np
import pandas as pd
from scipy.stats import rankdata
from sklearn.ensemble import HistGradientBoostingClassifier, IsolationForest
from sklearn.inspection import permutation_importance
from sklearn.metrics import average_precision_score, confusion_matrix, precision_recall_curve, roc_auc_score
from sklearn.model_selection import train_test_split

from . import data

C_FP = 25_000.0


# [UBAHAN PRAKTIKUM] dipisah dari 02_experiment.py agar bisa dipakai ulang; perhitungan tidak diubah.
def siapkan(df: pd.DataFrame):
    """Matriks fitur praktikum + pembagian 70/30 (random_state=42), identik dengan praktikum."""
    X = pd.get_dummies(df.drop(columns=["trx_id", "is_fraud"]), columns=["channel"]).astype(float)
    y = df.is_fraud.values
    Xtr, Xte, ytr, yte = train_test_split(X, y, test_size=.3, stratify=y, random_state=42)
    return X, y, Xtr, Xte, ytr, yte


# [UBAHAN PRAKTIKUM] Praktikum: ekspresi rule engine ditulis langsung di 02_experiment.py; di sini jadi fungsi (aturan sama persis: 3 rule, tidak diubah).
def aturan(d: pd.DataFrame) -> pd.Series:
    """Rule engine praktikum."""
    return ((d.amount_vs_avg > 5) & (d.new_beneficiary == 1)) | (d.txn_count_1h >= 4) | ((d.failed_login_24h >= 3) & (d.new_device == 1))


# [UBAHAN PRAKTIKUM] 02_experiment.py dibungkus fungsi; tambahan: opsi ukur_latensi/return_objek, tanpa menulis hasil.json.
def jalankan(df: pd.DataFrame | None = None, ukur_latensi: bool = True, return_objek: bool = False):
    """Jalankan eksperimen praktikum; kembalikan dict yang bentuknya sama dengan hasil.json."""
    if df is None:
        df = data.load()
    X, y, Xtr, Xte, ytr, yte = siapkan(df)
    res: dict = {}
    r = aturan(Xte).values.astype(int)
    tn, fp, fn, tp = confusion_matrix(yte, r).ravel()
    res["rule"] = dict(tp=int(tp), fp=int(fp), fn=int(fn), tn=int(tn), prec=tp / (tp + fp), rec=tp / (tp + fn))
    iso = IsolationForest(n_estimators=200, contamination="auto", random_state=42, n_jobs=-1).fit(Xtr)
    s_iso = -iso.score_samples(Xte)
    res["iso_prauc"] = average_precision_score(yte, s_iso)
    res["iso_roc"] = roc_auc_score(yte, s_iso)
    gbm = HistGradientBoostingClassifier(max_iter=200, learning_rate=.1, class_weight="balanced", random_state=42).fit(Xtr, ytr)
    s_gbm = gbm.predict_proba(Xte)[:, 1]
    res["gbm_prauc"] = average_precision_score(yte, s_gbm)
    res["gbm_roc"] = roc_auc_score(yte, s_gbm)
    # [UBAHAN PRAKTIKUM] sama dengan praktikum; hanya `hyb` ikut dikembalikan lewat return_objek untuk grafik reproduksi.
    hyb = 0.5 * rankdata(s_gbm) / len(s_gbm) + 0.2 * rankdata(s_iso) / len(s_iso) + 0.3 * r
    res["hyb_prauc"] = average_precision_score(yte, hyb)
    res["base_rate"] = float(yte.mean())
    res["n_test"] = int(len(yte))
    res["n_fraud_test"] = int(yte.sum())
    avg_fraud = float(df.loc[df.is_fraud == 1, "amount"].mean())
    res["avg_fraud_amount"] = avg_fraud
    C_FN = avg_fraud

    def cost(score, thr):
        p = score >= thr
        tp = ((p) & (yte == 1)).sum(); fp = ((p) & (yte == 0)).sum(); fn = ((~p) & (yte == 1)).sum()
        return fp * C_FP + fn * C_FN, tp, fp, fn

    thrs = np.unique(np.quantile(s_gbm, np.linspace(.90, .9999, 400)))
    costs = [cost(s_gbm, t) for t in thrs]
    i = int(np.argmin([c[0] for c in costs]))
    best = costs[i]
    res["best_thr"] = float(thrs[i]); res["best_cost"] = best[0]
    res["best_tp"] = int(best[1]); res["best_fp"] = int(best[2]); res["best_fn"] = int(best[3])
    d = cost(s_gbm, 0.5)
    res["def_cost"] = d[0]; res["def_tp"] = int(d[1]); res["def_fp"] = int(d[2]); res["def_fn"] = int(d[3])
    res["nomodel_cost"] = float(yte.sum() * C_FN)
    res["best_flag_rate"] = float((s_gbm >= thrs[i]).mean())
    for cfp in (10_000, 25_000, 100_000, 250_000):
        cs = [(((s_gbm >= t) & (yte == 0)).sum() * cfp + ((s_gbm < t) & (yte == 1)).sum() * C_FN, t) for t in thrs]
        m = min(cs)
        res[f"sens_{cfp}"] = dict(cost=float(m[0]), thr=float(m[1]), flagged=int((s_gbm >= m[1]).sum()))
    sub = np.random.default_rng(0).choice(len(Xte), 20000, replace=False)
    pi = permutation_importance(gbm, Xte.iloc[sub], yte[sub], scoring="average_precision", n_repeats=3, random_state=0, n_jobs=-1)
    res["imp"] = dict(sorted(zip(X.columns, pi.importances_mean.round(4).tolist()), key=lambda kv: -kv[1])[:6])
    for name, s in (("gbm", s_gbm), ("iso", s_iso), ("hyb", hyb)):
        p, rc, _ = precision_recall_curve(yte, s)
        res[f"{name}_prec_at_rec80"] = float(p[rc >= .8].max())
    # ---- tambahan: hybrid, kapasitas review, latency ----
    thr = res["best_thr"]
    iso_cut = np.quantile(s_iso, 1 - 0.001)
    hyb_flag = (s_gbm >= thr) | (s_iso >= iso_cut)
    tp = int((hyb_flag & (yte == 1)).sum()); fp = int((hyb_flag & (yte == 0)).sum()); fn = int((~hyb_flag & (yte == 1)).sum())
    res["hybrid2"] = dict(tp=tp, fp=fp, fn=fn, cost=fp * C_FP + fn * C_FN)
    K = 300
    for name, s in (("iso", s_iso), ("gbm", s_gbm)):
        top = np.argsort(-s)[:K]
        res[f"{name}_top{K}_tp"] = int(yte[top].sum())
    res["rule_flagged"] = int(r.sum())
    if ukur_latensi:
        row = Xte.iloc[[0]]
        t = time.perf_counter()
        for _ in range(200): gbm.predict_proba(row)
        res["lat_gbm_ms"] = (time.perf_counter() - t) / 200 * 1000
        t = time.perf_counter()
        for _ in range(200): iso.score_samples(row)
        res["lat_iso_ms"] = (time.perf_counter() - t) / 200 * 1000
    if return_objek:
        return res, dict(df=df, X=X, y=y, Xtr=Xtr, Xte=Xte, ytr=ytr, yte=yte, gbm=gbm, iso=iso, s_gbm=s_gbm, s_iso=s_iso, hyb=hyb, rule=r, thrs=thrs)
    return res
