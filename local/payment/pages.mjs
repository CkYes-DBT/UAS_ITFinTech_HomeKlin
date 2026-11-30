// HTML of the simulator's pages (Indonesian, as the Midtrans Sandbox simulator is for customers here) and
// the card script. Every value that reaches a page goes through esc(); the only inline script is the
// 3-D Secure result message, with a per-response nonce and a fixed status word.

export const esc = (value) =>
  String(value ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);

export const rupiah = (amount) => `Rp ${Number(amount).toLocaleString("id-ID")}`;

const css = `
:root{color-scheme:light dark;--bg:#f4f6f5;--card:#fff;--ink:#14231c;--muted:#52635a;--line:#cfd9d3;--brand:#1f6f4a;--bad:#a3262a;--warn:#7a5200}
@media (prefers-color-scheme:dark){:root{--bg:#101815;--card:#18231e;--ink:#e8f0ec;--muted:#a3b3aa;--line:#2c3c34;--brand:#58c08c;--bad:#ff8d8f;--warn:#f0c36a}}
*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--ink);font:16px/1.5 system-ui,sans-serif}
main{max-width:30rem;margin:0 auto;padding:1rem}
.badge{display:inline-block;background:var(--warn);color:var(--bg);border-radius:.25rem;padding:.1rem .5rem;font-size:.8rem;font-weight:700}
.card{background:var(--card);border:1px solid var(--line);border-radius:.75rem;padding:1rem;margin:1rem 0}
h1{font-size:1.25rem;margin:.5rem 0}dl{margin:0;display:grid;grid-template-columns:auto 1fr;gap:.25rem 1rem}dt{color:var(--muted)}dd{margin:0;overflow-wrap:anywhere}
label{display:block;font-weight:600;margin:.75rem 0 .25rem}input{width:100%;min-height:2.75rem;padding:.5rem .75rem;border:1px solid var(--line);border-radius:.5rem;background:var(--bg);color:var(--ink);font:inherit}
.actions{display:flex;flex-wrap:wrap;gap:.5rem;margin-top:1rem}
button{min-height:2.75rem;padding:.5rem 1rem;border-radius:.5rem;border:1px solid var(--line);background:var(--card);color:var(--ink);font:inherit;font-weight:600;cursor:pointer}
button.pay{background:var(--brand);border-color:var(--brand);color:var(--bg)}button.deny{color:var(--bad);border-color:var(--bad)}
button:focus-visible,input:focus-visible,a:focus-visible{outline:3px solid var(--brand);outline-offset:2px}
.msg{padding:.75rem;border-radius:.5rem;border:1px solid var(--line)}.ok{border-color:var(--brand)}.err{border-color:var(--bad);color:var(--bad)}
table{width:100%;border-collapse:collapse;font-size:.9rem}th,td{text-align:left;padding:.4rem;border-bottom:1px solid var(--line);overflow-wrap:anywhere}
a{color:var(--brand)}small,.muted{color:var(--muted)}
`;

/** A full page. `nonce` is set only for a page with its one inline script. */
export function page(title, body, { nonce = "", script = "" } = {}) {
  return `<!doctype html><html lang="id"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${esc(title)} · Simulator pembayaran</title><style>${css}</style></head><body><main>
<p><span class="badge">SIMULATOR</span> <small>Pembayaran uji lokal, tidak ada uang sungguhan.</small></p>
${body}</main>${script ? `<script nonce="${esc(nonce)}">${script}</script>` : ""}</body></html>`;
}

const statusWords = {
  pending: "Menunggu pembayaran",
  settlement: "Sudah dibayar",
  capture: "Sudah dibayar",
  deny: "Ditolak",
  cancel: "Dibatalkan",
  expire: "Kedaluwarsa",
};
export const statusWord = (status) => statusWords[status] ?? status;

function chargeSummary(charge) {
  return `<dl><dt>Pesanan</dt><dd>${esc(charge.order_id)}</dd><dt>Jumlah</dt><dd>${esc(rupiah(charge.gross_amount))}</dd><dt>Status</dt><dd>${esc(statusWord(charge.transaction_status))}</dd></dl>`;
}

/** The pay form for a virtual account, Mandiri bill or QRIS. `charge` may be null (nothing found yet). */
export function payPage({ kind, bank, number, biller, charge, notice }) {
  const label = kind === "qris" ? "Kode referensi QRIS" : kind === "mandiri" ? "Kunci tagihan Mandiri" : `Nomor Virtual Account ${String(bank ?? "").toUpperCase()}`;
  const title = kind === "qris" ? "Bayar dengan QRIS" : kind === "mandiri" ? "Bayar tagihan Mandiri" : "Bayar Virtual Account";
  const found = charge
    ? chargeSummary(charge)
    : `<p class="msg err" role="alert">Tagihan dengan nomor ini tidak ditemukan. Periksa nomornya.</p>`;
  return page(
    title,
    `<h1>${esc(title)}</h1>${notice ? `<p class="msg err" role="alert">${esc(notice)}</p>` : ""}
<form method="post" action="/simulator/action" class="card">
<input type="hidden" name="kind" value="${esc(kind)}"><input type="hidden" name="bank" value="${esc(bank ?? "")}">
${kind === "mandiri" ? `<label for="biller">Kode perusahaan</label><input id="biller" name="biller" inputmode="numeric" value="${esc(biller ?? "")}" autocomplete="off">` : ""}
<label for="number">${esc(label)}</label><input id="number" name="number" value="${esc(number ?? "")}" autocomplete="off" required>
<div class="card" style="margin-bottom:0">${found}</div>
<div class="actions"><button class="pay" name="action" value="pay">Bayar</button><button class="deny" name="action" value="deny">Tolak</button><button name="action" value="expire">Kedaluwarsa</button></div>
</form>`,
  );
}

export function resultPage({ ok, title, message, charge }) {
  return page(
    title,
    `<h1>${esc(title)}</h1><p class="msg ${ok ? "ok" : "err"}" role="${ok ? "status" : "alert"}">${esc(message)}</p>
${charge ? `<div class="card">${chargeSummary(charge)}</div>` : ""}
<p>Notifikasi sudah dikirim ke toko. Anda dapat menutup halaman ini dan kembali ke HomeKlin.</p>`,
  );
}

export function indexPage(charges) {
  const rows = charges
    .slice(-30)
    .reverse()
    .map((c) => {
      const link =
        c.transaction_status !== "pending"
          ? ""
          : c.payment_type === "qris"
            ? `/simulator/qris?id=${encodeURIComponent(c.transaction_id)}`
            : c.payment_type === "echannel"
              ? `/simulator/mandiri?biller=${encodeURIComponent(c.biller_code)}&key=${encodeURIComponent(c.bill_key)}`
              : c.payment_type === "bank_transfer"
                ? `/simulator/va?bank=${encodeURIComponent(c.bank)}&number=${encodeURIComponent(c.va_number)}`
                : "";
      return `<tr><td>${esc(c.order_id)}</td><td>${esc(c.payment_type)}</td><td>${esc(rupiah(c.gross_amount))}</td><td>${esc(statusWord(c.transaction_status))}</td><td>${link ? `<a href="${esc(link)}">Buka</a>` : ""}</td></tr>`;
    })
    .join("");
  return page(
    "Daftar tagihan",
    `<h1>Tagihan terbaru</h1><div class="card">${rows ? `<table><thead><tr><th>Pesanan</th><th>Metode</th><th>Jumlah</th><th>Status</th><th></th></tr></thead><tbody>${rows}</tbody></table>` : "<p>Belum ada tagihan.</p>"}</div>`,
  );
}

export function threeDsPage(charge, { notice, nonce, appOrigin, result } = {}) {
  const script = result
    ? `parent.postMessage({source:"midtrans-sim-3ds",status:${JSON.stringify(result)}},${JSON.stringify(appOrigin).replace(/</g, "\\u003c")});`
    : "";
  if (result) {
    const good = result === "success";
    return page("Verifikasi 3D Secure", `<h1>${good ? "Verifikasi berhasil" : "Verifikasi gagal"}</h1><p class="msg ${good ? "ok" : "err"}" role="status">${good ? "Pembayaran kartu diterima." : "Pembayaran kartu ditolak."}</p>`, { nonce, script });
  }
  return page(
    "Verifikasi 3D Secure",
    `<h1>Verifikasi 3D Secure</h1>${notice ? `<p class="msg err" role="alert">${esc(notice)}</p>` : ""}
<form method="post" action="/v2/3ds/${esc(charge.transaction_id)}" class="card">${chargeSummary(charge)}
<label for="otp">Kata sandi sekali pakai (uji: 112233)</label><input id="otp" name="otp" inputmode="numeric" value="112233" autocomplete="one-time-code">
<div class="actions"><button class="pay" name="action" value="ok">Verifikasi</button><button class="deny" name="action" value="fail">Batalkan</button></div></form>`,
  );
}

/** The card script the app loads: MidtransNew3ds.getCardToken / authenticate, as in Midtrans' own. */
export const cardScript = `(function () {
  var tag = document.currentScript;
  var base = tag ? new URL(tag.src).origin : "";
  var clientKey = tag ? tag.getAttribute("data-client-key") || "" : "";
  function call(handler, arg) { if (handler) handler(arg); }
  // The card goes to the simulator only, never to the shop's server.
  function getCardToken(card, handlers) {
    var body = JSON.stringify({ client_key: clientKey, card_number: card.card_number, card_exp_month: card.card_exp_month, card_exp_year: card.card_exp_year, card_cvv: card.card_cvv });
    fetch(base + "/v2/token", { method: "POST", headers: { "content-type": "application/json" }, body: body })
      .then(function (r) { return r.json(); })
      .then(function (answer) { if (answer && answer.status_code === "200" && answer.token_id) call(handlers.onSuccess, answer); else call(handlers.onFailure, answer || {}); })
      .catch(function () { call(handlers.onFailure, { status_code: "500", status_message: "Network error" }); });
  }
  function authenticate(redirectUrl, handlers) {
    function onMessage(event) {
      var data = event.data;
      if (event.origin !== base || !data || data.source !== "midtrans-sim-3ds") return;
      window.removeEventListener("message", onMessage);
      if (data.status === "success") call(handlers.onSuccess, data);
      else if (data.status === "pending") call(handlers.onPending, data);
      else call(handlers.onFailure, data);
    }
    window.addEventListener("message", onMessage);
    call(handlers.performAuthentication, redirectUrl);
  }
  window.MidtransNew3ds = { getCardToken: getCardToken, authenticate: authenticate };
})();
`;
