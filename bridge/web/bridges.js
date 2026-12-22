(() => {
  "use strict";
  const $ = (id) => document.getElementById(id);
  const escape = (s) => String(s).replace(/[&<>"']/g, (ch) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[ch]));
  const short = (v) => (v ? `${v.slice(0, 8)}…${v.slice(-6)}` : "");
  const txUrl = (c, hash) => (c.hub ? `${c.explorer}/#tx/${hash}` : c.pq ? `${c.explorer}/tx/${hash}` : `${c.explorer}/tx/${hash}?v=transfers`);
  const finished = (r) => ["done", "delivered", "failed"].includes(r.state);
  function amountText(wei) {
    const v = BigInt(wei), whole = v / 10n ** 18n, frac = (v % 10n ** 18n).toString().padStart(18, "0").slice(0, 4).replace(/0+$/, "");
    return `${whole.toLocaleString("en-US")}${frac ? `.${frac}` : ""}`;
  }
  let chains = [], bridges = [], route = "all";
  const chain = (id) => chains.find((c) => c.chainId === Number(id)) || { chainId: Number(id), name: String(id), explorer: "" };
  function item(r) {
    const src = chain(r.chainId), dst = chain(r.peerChainId);
    const label = r.state === "failed" ? "Not completed" : finished(r) ? "Done" : "In progress";
    const links = [r.sourceTx && `<a href="${txUrl(src, r.sourceTx)}" target="_blank" rel="noreferrer">${escape(src.name)} ↗</a>`, r.deliveryTx && `<a href="${txUrl(dst, r.deliveryTx)}" target="_blank" rel="noreferrer">${escape(dst.name)} ↗</a>`].filter(Boolean).join("");
    return `<li class="transfer"><strong>Bridge ${amountText(r.amount)} ${escape(r.symbol)}</strong><span class="state ${r.state === "failed" ? "rejected" : finished(r) ? "delivered" : ""}">${label}</span><span class="route-line">${escape(src.name)} → ${r.via ? `${escape(chain(r.via).short || "")} → ` : ""}${escape(dst.name)} · ${short(r.account)} · ${new Date(r.createdAt).toLocaleString()}</span>${links ? `<span class="links">${links}</span>` : ""}</li>`;
  }
  function render() {
    const list = bridges.filter((r) => route === "all" || String(r.chainId) === route);
    $("feed-empty").hidden = list.length > 0;
    $("feed-empty").textContent = bridges.length ? "No bridges in this direction yet." : "No bridges yet. Open the bridge and be the first.";
    $("feed-list").innerHTML = list.map(item).join("");
  }
  async function load() {
    try {
      const res = await fetch("/api/bridges", { cache: "no-store" });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || "Could not load bridges.");
      bridges = data.bridges;
      $("stat-delivered").textContent = data.delivered.toLocaleString("en-US");
      $("stat-total").textContent = data.total.toLocaleString("en-US");
      $("stat-moving").textContent = bridges.filter((r) => !finished(r)).length.toLocaleString("en-US");
      render();
    } catch (error) { $("feed-empty").hidden = false; $("feed-empty").textContent = `${error.message} Try again shortly.`; }
  }
  $("route").addEventListener("click", (e) => {
    const b = e.target.closest("[data-route]"); if (!b) return;
    route = b.dataset.route;
    for (const x of $("route").children) x.setAttribute("aria-checked", String(x === b));
    render();
  });
  (async () => {
    try { ({ chains } = await (await fetch("/api/config")).json()); } catch {}
    await load();
    setInterval(() => { if (!document.hidden) load(); }, 10000);
  })();
})();
