// BNB Smart Chain testnet page. The Ledger key is the ML-DSA-87 credential the bridge page stored in this browser;
// the ML-DSA-65 key for BNB Smart Chain is derived from it inside ArithmosMlDsa65 and only its public key is kept.
(() => {
  "use strict";
  const { AbiCoder, keccak256, toUtf8Bytes, hexlify, formatEther, parseEther, getAddress, ZeroAddress } = window.ethers;
  const ML = window.ArithmosMlDsa65;
  const KEY = "arithmos-testnet-bridge:ledger-key";
  const KEY65 = "arithmos-testnet-bridge:ml-dsa-65-public-key";
  const ACTION_TYPEHASH = keccak256(toUtf8Bytes("ArithmosTestnetLedgerAction(uint256 chainId,address bridge,address account,uint256 nonce,uint8 kind,bytes32 asset,uint256 amount,uint256 peerChainId,address peerAccount,address recipient)"));
  const coder = AbiCoder.defaultAbiCoder();
  const ARITHMOS = 7777001, BSC = 97;
  const $ = (id) => document.getElementById(id);
  const state = { config: null, credential: null, account: null, publicKey: null, publicKey65: null, account65: null, view: null, from: ARITHMOS, turnstile: null, turnstileToken: null };

  const get = (k) => { try { return window.localStorage.getItem(k); } catch { return null; } };
  const set = (k, v) => { try { v === null ? window.localStorage.removeItem(k) : window.localStorage.setItem(k, v); } catch {} };
  const escape = (s) => String(s).replace(/[&<>"']/g, (ch) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[ch]));
  const say = (id, html, kind = "") => { const el = $(id); el.innerHTML = html; el.className = `message ${kind}`; };
  const short = (v) => (v ? `${v.slice(0, 8)}…${v.slice(-6)}` : "");
  const chain = (id) => state.config.chains.find((c) => c.chainId === Number(id));
  const txUrl = (id, hash) => (Number(id) === ARITHMOS ? `${chain(id).explorer}/#tx/${hash}` : `${chain(id).explorer}/tx/${hash}`);
  const addressUrl = (id, a) => (Number(id) === ARITHMOS ? `${chain(id).explorer}/#address/${a}` : `${chain(id).explorer}/address/${a}`);
  const amountText = (wei) => { const [w, f = ""] = formatEther(BigInt(wei)).split("."); const t = f.slice(0, 4).replace(/0+$/, ""); return t ? `${w}.${t}` : w; };
  const balance = (id) => BigInt(state.view?.chains?.[id]?.assets?.tARITHM?.balance || 0);
  async function api(path, body) {
    const response = await fetch(path, body ? { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) } : { cache: "no-store" });
    const data = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(data.error || `Request failed (${response.status}).`);
    return data;
  }

  function askPassword(summary, okLabel = "Sign and send") {
    return new Promise((resolve) => {
      $("sheet-summary").innerHTML = summary;
      $("sheet-ok").textContent = okLabel;
      $("sheet-password").value = "";
      say("sheet-message", "");
      $("sheet").hidden = false;
      $("sheet-password").focus();
      const done = (value) => { $("sheet").hidden = true; $("sheet-form").onsubmit = $("sheet-cancel").onclick = null; resolve(value); };
      $("sheet-form").onsubmit = async (event) => {
        event.preventDefault();
        const password = $("sheet-password").value;
        $("sheet-ok").disabled = true;
        try { await ML.verifyCredentialPassword(password, state.credential); done(password); }
        catch { say("sheet-message", "Incorrect password.", "error"); }
        finally { $("sheet-ok").disabled = false; }
      };
      $("sheet-cancel").onclick = () => done(null);
    });
  }

  function use65(publicKey65) {
    state.publicKey65 = publicKey65;
    state.account65 = ML.account65Of(publicKey65).toLowerCase();
    set(KEY65, JSON.stringify({ account: state.account, publicKey: publicKey65 }));
  }
  async function reveal() {
    const password = await askPassword("Derive your ML-DSA-65 key from your ML-DSA-87 key. Only its public key is kept in this browser.", "Show Ledger");
    if (!password) return;
    say("l-message", "Deriving your ML-DSA-65 key…");
    try { use65(await ML.mlDsa65PublicKey(password, state.credential)); say("l-message", ""); await refresh(); }
    catch (error) { say("l-message", escape(error.message), "error"); }
  }

  async function refresh() {
    const q = [`arithmos=${state.account}`, state.account65 ? `bsc=${state.account65}` : ""].filter(Boolean).join("&");
    try { state.view = await api(`/api/pq/account?${q}`); } catch { /* keep the last view */ }
    render();
    await loadActivity();
  }

  function render() {
    $("ledgers").hidden = $("bridge-panel").hidden = $("activity-panel").hidden = false;
    $("home-address").innerHTML = `<a href="${addressUrl(ARITHMOS, state.account)}" target="_blank" rel="noreferrer">${escape(getAddress(state.account))}</a>`;
    $("home-balance").textContent = `${amountText(balance(ARITHMOS))} tARITHM`;
    $("reveal").hidden = Boolean(state.account65);
    if (state.account65) {
      $("remote-address").innerHTML = `<a href="${addressUrl(BSC, state.account65)}" target="_blank" rel="noreferrer">${escape(getAddress(state.account65))}</a>`;
      $("remote-balance").innerHTML = `${amountText(balance(BSC))} tARITHM${state.config.token ? ` · <a href="${chain(BSC).explorer}/token/${state.config.token}?a=${state.account65}" target="_blank" rel="noreferrer">token on BscScan</a>` : ""}`;
    } else {
      $("remote-address").textContent = "Not shown yet";
      $("remote-balance").textContent = "Enter your password once to derive it.";
    }
    const from = chain(state.from), to = chain(state.from === ARITHMOS ? BSC : ARITHMOS);
    $("from-name").textContent = from.name; $("from-scheme").textContent = state.from === ARITHMOS ? "ML-DSA-87" : "ML-DSA-65, verified on-chain";
    $("to-name").textContent = to.name; $("to-scheme").textContent = state.from === ARITHMOS ? "ML-DSA-65, verified on-chain" : "ML-DSA-87";
    $("available").textContent = `Available on ${from.name}: ${amountText(balance(state.from))} tARITHM`;
    $("send").disabled = !state.account65;
    const contracts = [
      ["ML-DSA-65 precompile (BEP-736)", BSC, state.config.verifier],
      ["Bridge on BNB Smart Chain Testnet", BSC, state.config.bridges[BSC]],
      ["tARITHM on BNB Smart Chain Testnet", BSC, state.config.token],
      ["Bridge on Arithmos Testnet", ARITHMOS, state.config.bridges[ARITHMOS]],
    ].filter(([, , a]) => a);
    $("contracts").innerHTML = contracts.map(([label, id, a]) => `<dt>${escape(label)}</dt><dd class="mono"><a href="${addressUrl(id, a)}" target="_blank" rel="noreferrer">${escape(a)}</a></dd>`).join("");
  }

  async function signAndSend({ kind, chainId, amount, peerAccount }, summary, messageId) {
    const password = await askPassword(summary);
    if (!password) return null;
    const onBsc = chainId === BSC;
    say(messageId, onBsc ? "Signing with ML-DSA-65…" : "Signing with ML-DSA-87…");
    await refresh();
    const account = onBsc ? state.account65 : state.account;
    const nonce = state.view.chains[chainId].nonce;
    const code = { claim: 1, bridge: 2, withdraw: 4, transfer: 5 }[kind];
    const peerChainId = kind === "bridge" ? (onBsc ? ARITHMOS : BSC) : 0;
    const hash = keccak256(coder.encode(
      ["bytes32", "uint256", "address", "address", "uint256", "uint8", "bytes32", "uint256", "uint256", "address", "address"],
      [ACTION_TYPEHASH, chainId, state.config.bridges[chainId], account, nonce, code, state.config.assets[0].id, amount, peerChainId, peerAccount || ZeroAddress, ZeroAddress],
    ));
    let publicKey, signature;
    if (onBsc) ({ publicKey, signature } = await ML.signActionHash65(password, state.credential, hash));
    else { publicKey = state.publicKey; signature = await ML.signActionHash(password, state.credential, hash); }
    say(messageId, "Sending…");
    const body = { publicKey, signature, action: { kind, chainId, asset: "tARITHM", amount: amount.toString(), nonce, peerAccount }, turnstileToken: kind === "claim" ? state.turnstileToken : undefined };
    try { return (await api("/api/pq/action", body)).action; }
    finally { if (kind === "claim" && state.turnstile !== null) { window.turnstile?.reset(state.turnstile); state.turnstileToken = null; } }
  }

  async function claim() {
    $("claim").disabled = true;
    try {
      const amount = BigInt(state.config.assets[0].claim);
      const record = await signAndSend({ kind: "claim", chainId: ARITHMOS, amount }, `Claim <strong>${amountText(amount)} tARITHM</strong> on Arithmos Testnet.`, "l-message");
      if (record) { say("l-message", "Claim sent. Waiting for Arithmos…"); watch(record.id, "l-message"); }
    } catch (error) { say("l-message", escape(error.message), "error"); }
    finally { $("claim").disabled = false; }
  }

  async function bridge() {
    let amount;
    try { amount = parseEther(($("amount").value || "").trim()); } catch { return say("b-message", "Enter an amount, like 25.", "error"); }
    if (amount <= 0n) return say("b-message", "Enter an amount above zero.", "error");
    if (amount > balance(state.from)) return say("b-message", `You have ${amountText(balance(state.from))} tARITHM on ${escape(chain(state.from).name)}.`, "error");
    const toBsc = state.from === ARITHMOS;
    $("send").disabled = true;
    try {
      const record = await signAndSend(
        { kind: "bridge", chainId: state.from, amount, peerAccount: toBsc ? state.account65 : state.account },
        `Bridge <strong>${amountText(amount)} tARITHM</strong> from ${escape(chain(state.from).name)} to ${escape(chain(toBsc ? BSC : ARITHMOS).name)}.${toBsc ? "" : " BNB Smart Chain verifies this ML-DSA-65 signature on-chain."}`,
        "b-message",
      );
      if (record) { $("amount").value = ""; say("b-message", "Bridge sent. Follow it under Activity."); watch(record.id, "b-message"); }
    } catch (error) { say("b-message", escape(error.message), "error"); }
    finally { $("send").disabled = !state.account65; }
  }

  const label = (r) => r.kind === "claim" ? "Claim" : r.kind === "bridge" ? `Bridge to ${chain(r.peerChainId)?.name || "the other chain"}` : r.kind === "withdraw" ? "Withdraw" : "Send";
  function item(r) {
    const links = [];
    if (r.sourceTx) links.push(`<a href="${txUrl(r.chainId, r.sourceTx)}" target="_blank" rel="noreferrer">${r.chainId === BSC ? "ML-DSA-65 verified on BscScan" : "Arithmos explorer"}</a>`);
    if (r.deliveryTx) links.push(`<a href="${txUrl(r.peerChainId, r.deliveryTx)}" target="_blank" rel="noreferrer">Delivered on ${escape(chain(r.peerChainId).name)}</a>`);
    const stateText = { queued: "Waiting", submitted: "Sent", confirmed: "Confirming", delivering: "Delivering", delivered: "Delivered", done: "Done", failed: `Failed: ${escape(r.error || "")}` }[r.state] || escape(r.state);
    return `<li><strong>${escape(label(r))}</strong> · ${amountText(r.amount)} tARITHM · ${stateText}<br /><span class="small faint">${escape(r.mldsa || "")}</span>${links.length ? `<br /><span class="small">${links.join(" · ")}</span>` : ""}</li>`;
  }
  async function loadActivity() {
    const lists = await Promise.all([state.account, state.account65].filter(Boolean).map((a) => api(`/api/pq/actions?account=${a}`).then((d) => d.actions).catch(() => [])));
    const seen = new Set();
    const all = lists.flat().filter((r) => !seen.has(r.id) && seen.add(r.id)).sort((x, y) => y.createdAt - x.createdAt);
    $("history-empty").hidden = all.length > 0;
    $("history").innerHTML = all.map(item).join("");
  }
  async function watch(id, messageId) {
    for (let i = 0; i < 180; i++) {
      await new Promise((r) => setTimeout(r, 2000));
      let r;
      try { ({ action: r } = await api(`/api/pq/actions?id=${id}`)); } catch { continue; }
      await refresh();
      if (["done", "delivered", "failed"].includes(r.state)) {
        if (r.state === "failed") say(messageId, `Not completed: ${escape(r.error || "refused")}`, "error");
        else say(messageId, r.kind === "claim" ? `Claimed ${amountText(r.amount)} tARITHM.` : `Delivered on ${escape(chain(r.peerChainId).name)}.`);
        return;
      }
    }
  }

  function loadTurnstile() {
    const key = state.config.turnstileSiteKey;
    if (!key) return;
    window.onTurnstileLoad = () => {
      state.turnstile = window.turnstile.render("#turnstile", { sitekey: key, callback: (token) => { state.turnstileToken = token; }, "expired-callback": () => { state.turnstileToken = null; } });
    };
    document.head.append(Object.assign(document.createElement("script"), { src: "https://challenges.cloudflare.com/turnstile/v0/api.js?onload=onTurnstileLoad&render=explicit", async: true, defer: true }));
  }

  async function init() {
    $("reveal").addEventListener("click", reveal);
    $("claim").addEventListener("click", claim);
    $("send").addEventListener("click", bridge);
    $("swap").addEventListener("click", () => { state.from = state.from === ARITHMOS ? BSC : ARITHMOS; say("b-message", ""); render(); });
    $("max").addEventListener("click", () => { $("amount").value = formatEther(balance(state.from)); });
    $("sheet").addEventListener("keydown", (e) => { if (e.key === "Escape") $("sheet-cancel").click(); });
    try { state.config = await api("/api/pq/config"); } catch { state.config = { configured: false }; }
    if (!state.config.configured) { $("setup").hidden = false; return; }
    try { state.credential = JSON.parse(get(KEY) || "null"); } catch { state.credential = null; }
    if (!state.credential) { $("no-key").hidden = false; return; }
    state.publicKey = hexlify(ML.decodePublicKey(state.credential));
    state.account = getAddress(`0x${keccak256(state.publicKey).slice(-40)}`).toLowerCase();
    try { const saved = JSON.parse(get(KEY65) || "null"); if (saved?.account === state.account) use65(saved.publicKey); } catch { set(KEY65, null); }
    loadTurnstile();
    await refresh();
  }
  init();
})();
