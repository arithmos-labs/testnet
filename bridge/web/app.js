// Arithmos Testnet Ledger page. No wallet: the account is an ML-DSA-87 key made in this browser, stored encrypted with
// the user's password (same format as the mainnet Ledger, separate storage keys). On BNB Smart Chain testnet the Ledger
// also signs with an ML-DSA-65 key derived from it, linked once to the same address.
(() => {
  "use strict";
  const { AbiCoder, keccak256, toUtf8Bytes, hexlify, formatEther, parseEther, getAddress, isAddress, ZeroAddress } = window.ethers;
  const ML = window.ArithmosMlDsa65;
  const KEY = "arithmos-testnet-bridge:ledger-key";
  const BACKUP = "arithmos-testnet-bridge:backup-saved";
  const LAST = "arithmos-testnet-bridge:last-action";
  const LINK_TYPEHASH = keccak256(toUtf8Bytes("ArithmosTestnetLedgerLink(uint256 chainId,address bridge,address account,bytes32 key)"));
  const ACTION_TYPEHASH = keccak256(toUtf8Bytes("ArithmosTestnetLedgerAction(uint256 chainId,address bridge,address account,uint256 nonce,uint8 kind,bytes32 asset,uint256 amount,uint256 peerChainId,address peerAccount,address recipient)"));
  const coder = AbiCoder.defaultAbiCoder();
  const $ = (id) => document.getElementById(id);

  const state = { step: 1, config: null, credential: null, account: null, publicKey: null, view: null, from: null, to: null, asset: "tARITHM", sendMode: "ledger", sendChain: 7777001, sendAsset: "tARITHM", lookup: null, turnstile: null, turnstileToken: null, watching: null };

  /* ---------- helpers ---------- */
  const storage = () => { try { return window.localStorage; } catch { return null; } };
  const get = (k) => { try { return storage()?.getItem(k) ?? null; } catch { return null; } };
  const set = (k, v) => { try { v === null ? storage()?.removeItem(k) : storage()?.setItem(k, v); } catch {} };
  const short = (v) => (v ? `${v.slice(0, 8)}…${v.slice(-6)}` : "");
  const chains = () => state.config?.chains || [];
  const chain = (id) => chains().find((c) => c.chainId === Number(id));
  const asset = (symbol) => state.config.assets.find((a) => a.symbol === symbol);
  const hub = () => chain(state.config?.hub);
  const txUrl = (c, hash) => (c.hub ? `${c.explorer}/#tx/${hash}` : c.pq ? `${c.explorer}/tx/${hash}` : `${c.explorer}/tx/${hash}?v=transfers`);
  const addressUrl = (c, a) => (c.hub ? `${c.explorer}/#address/${a}` : c.pq ? `${c.explorer}/address/${a}` : `${c.explorer}/search?q=${a}`);
  /** The Ledger address: the same on every chain. */
  const accountOn = () => state.account;
  const escape = (s) => String(s).replace(/[&<>"']/g, (ch) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[ch]));
  function amountText(wei, digits = 4) {
    const [whole, frac = ""] = formatEther(BigInt(wei)).split(".");
    const trimmed = frac.slice(0, digits).replace(/0+$/, "");
    return `${Number(whole).toLocaleString("en-US")}${trimmed ? `.${trimmed}` : ""}`;
  }
  function say(id, html, kind = "") { const el = $(id); el.innerHTML = html; el.className = `message ${kind}`; }
  function errorText(error) { return error?.message || String(error); }
  async function api(path, body) {
    const response = await fetch(path, body ? { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) } : { cache: "no-store" });
    const data = await response.json().catch(() => ({}));
    if (!response.ok) throw Object.assign(new Error(data.error || `Request failed (${response.status}).`), { status: response.status });
    return data;
  }
  function wait(ms) { return new Promise((r) => setTimeout(r, ms)); }
  function countdown(ms) {
    const minutes = Math.max(1, Math.ceil((ms - Date.now()) / 60_000));
    const h = Math.floor(minutes / 60), m = minutes % 60;
    return h ? (m ? `${h} h ${m} min` : `${h} h`) : `${m} min`;
  }

  /* ---------- cards ---------- */
  function go(step, back = false) {
    if (step > 1 && (!ready() || !state.config?.configured)) step = 1;
    state.step = step;
    document.querySelectorAll(".step").forEach((card) => {
      const show = Number(card.dataset.step) === step;
      card.hidden = !show;
      if (show) { card.classList.remove("enter", "back"); void card.offsetWidth; card.classList.add("enter"); if (back) card.classList.add("back"); }
    });
    $("progress-bar").style.width = `${step * 20}%`;
    if (step === 2) refreshAccount().then(renderCoins);
    if (step === 3) refreshAccount().then(renderLedger);
    if (step === 4) refreshAccount().then(renderBridge);
    if (step === 5) loadActivity();
  }
  const ready = () => Boolean(state.credential && get(BACKUP) === "1");

  /* ---------- key ---------- */
  function useCredential(credential) {
    state.credential = credential;
    state.publicKey = hexlify(ML.decodePublicKey(credential));
    // The Ledger address: the last 20 bytes of keccak256 of the public key, as for an Ethereum address.
    state.address = getAddress(`0x${keccak256(state.publicKey).slice(-40)}`);
    state.account = state.address.toLowerCase();
    set(KEY, JSON.stringify(credential));
    set("arithmos-testnet-bridge:ml-dsa-65-public-key", null); // no longer used
  }
  function renderKey() {
    const has = Boolean(state.credential);
    $("key-none").hidden = has;
    $("key-ready").hidden = !has;
    $("account-chip").hidden = !has;
    if (has) {
      $("account-id").textContent = state.address;
      $("account-chip").textContent = short(state.address);
      $("backup-confirm").checked = get(BACKUP) === "1";
    }
    $("key-next").disabled = !ready();
  }
  async function createKey() {
    const a = $("new-password").value, b = $("new-password-2").value;
    if (a.length < 8) return say("s1-message", "Use a password of 8 characters or more.", "error");
    if (a !== b) return say("s1-message", "The passwords do not match.", "error");
    $("create-key").disabled = true;
    say("s1-message", "Creating your ML-DSA-87 key…");
    try {
      useCredential(await ML.createEncryptedCredential(a));
      set(BACKUP, null);
      $("new-password").value = $("new-password-2").value = "";
      say("s1-message", "Key created. Download the backup file, then tick the box.");
      renderKey();
    } catch (error) { say("s1-message", escape(errorText(error)), "error"); }
    finally { $("create-key").disabled = false; }
  }
  async function restoreKey() {
    const file = $("restore-file").files?.[0];
    if (!file) return say("s1-message", "Choose your .arithm backup file.", "error");
    $("restore-key").disabled = true;
    try {
      const backup = ML.decodeCredentialBackup(await file.text());
      await ML.verifyCredentialPassword($("restore-password").value, backup.credential).catch(() => { throw new Error("Incorrect password for this backup."); });
      useCredential(backup.credential);
      if (backup.account !== state.account) throw new Error("This backup does not match its own key. Choose another backup file.");
      set(BACKUP, "1");
      $("restore-password").value = "";
      say("s1-message", "Key restored.");
      renderKey();
    } catch (error) { say("s1-message", escape(errorText(error)), "error"); }
    finally { $("restore-key").disabled = false; }
  }
  function downloadBackup() {
    // The backup format labels a backup with an address; the account ID's last 20 bytes serve as that label.
    const backup = ML.encodeCredentialBackup(state.credential, state.address);
    const url = URL.createObjectURL(new Blob([backup.fileText], { type: "text/plain" }));
    const link = Object.assign(document.createElement("a"), { href: url, download: `arithmos-testnet-ledger-${state.account.slice(2, 8)}${state.account.slice(-4)}.arithm` });
    document.body.append(link); link.click(); link.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }
  function forgetKey() {
    if (get(BACKUP) !== "1") { say("s1-message", "Download the backup and tick the box first, or this account is lost.", "error"); return; }
    state.credential = state.account = state.address = state.publicKey = null;
    set(KEY, null); set(BACKUP, null); set(LAST, null);
    say("s1-message", "");
    renderKey();
  }

  /* ---------- password sheet ---------- */
  function askPassword(summary) {
    return new Promise((resolve) => {
      $("sheet-summary").innerHTML = summary;
      $("sheet-password").value = "";
      say("sheet-message", "");
      $("sheet").hidden = false;
      $("sheet-password").focus();
      const done = (value) => { $("sheet").hidden = true; $("sheet-form").onsubmit = $("sheet-cancel").onclick = null; resolve(value); };
      $("sheet-form").onsubmit = async (event) => {
        event.preventDefault();
        const password = $("sheet-password").value;
        $("sheet-ok").disabled = true;
        try {
          await ML.verifyCredentialPassword(password, state.credential);
          done(password);
        } catch { say("sheet-message", "Incorrect password.", "error"); }
        finally { $("sheet-ok").disabled = false; }
      };
      $("sheet-cancel").onclick = () => done(null);
    });
  }

  /* ---------- account ---------- */
  async function refreshAccount() {
    if (!state.account || !state.config?.configured) return null;
    try { state.view = await api(`/api/account?id=${state.account}`); } catch { /* keep the last view */ }
    return state.view;
  }
  const balance = (chainId, symbol) => BigInt(state.view?.chains?.[chainId]?.assets?.[symbol]?.balance || 0);

  async function signAndSend(action, summary, messageId) {
    const password = await askPassword(summary);
    if (!password) return null;
    const c = chain(action.chainId);
    say(messageId, `Signing with ${c.scheme}…`);
    const view = await refreshAccount();
    const who = state.account;
    if (!view.chains[c.chainId]) throw new Error(`${c.name} is not reachable right now. Try again.`);
    const nonce = view.chains[c.chainId].nonce;
    const kind = { claim: 1, bridge: 2, withdraw: 4, transfer: 5 }[action.kind];
    const peerChainId = action.kind === "bridge" ? action.peerChainId : 0;
    // A bridge goes to your own Ledger (the same address on every chain) unless another Ledger is named.
    const peerAccount = action.kind === "bridge" ? (action.peerAccount || state.account) : action.kind === "transfer" ? action.peerAccount : ZeroAddress;
    const hash = keccak256(coder.encode(
      ["bytes32", "uint256", "address", "address", "uint256", "uint8", "bytes32", "uint256", "uint256", "address", "address"],
      [ACTION_TYPEHASH, c.chainId, state.config.bridges[c.chainId], who, nonce, kind, asset(action.asset).id, action.amount, peerChainId, peerAccount, action.recipient || ZeroAddress],
    ));
    let signature, link;
    if (c.pq) {
      // BNB Smart Chain: the ML-DSA-65 signature the chain verifies, plus the ML-DSA-87 signature linking that key to this Ledger.
      const signed = await ML.signActionHash65(password, state.credential, hash);
      signature = signed.signature;
      const linkHash = keccak256(coder.encode(["bytes32", "uint256", "address", "address", "bytes32"], [LINK_TYPEHASH, c.chainId, state.config.bridges[c.chainId], who, keccak256(signed.publicKey)]));
      link = { publicKey65: signed.publicKey, signature: await ML.signActionHash(password, state.credential, linkHash) };
    } else signature = await ML.signActionHash(password, state.credential, hash);
    const publicKey = state.publicKey;
    say(messageId, "Sending…");
    const body = { publicKey, signature, link, action: { ...action, peerAccount: action.kind === "bridge" || action.kind === "transfer" ? peerAccount : undefined, amount: action.amount.toString(), nonce }, turnstileToken: action.kind === "claim" ? state.turnstileToken : undefined };
    try {
      const { action: record } = await api("/api/action", body);
      set(LAST, record.id);
      return record;
    } finally {
      if (action.kind === "claim" && state.turnstile !== null) { window.turnstile?.reset(state.turnstile); state.turnstileToken = null; }
    }
  }

  /* ---------- coins ---------- */
  function renderCoins() {
    const box = $("coins");
    box.innerHTML = "";
    const h = hub();
    for (const a of state.config.assets) {
      const info = state.view?.chains?.[h.chainId]?.assets?.[a.symbol];
      const next = info?.nextClaimAt || 0;
      const waiting = next > Date.now();
      const elsewhere = chains().filter((c) => !c.hub && balance(c.chainId, a.symbol) > 0n).map((c) => `${amountText(balance(c.chainId, a.symbol))} on ${escape(c.short)}`);
      const el = document.createElement("div");
      el.className = "coin";
      el.innerHTML = `
        <div class="coin-top"><strong>${a.symbol}</strong><span class="faint">${escape(a.name)}</span></div>
        <div class="coin-balance">${amountText(balance(h.chainId, a.symbol))}</div>
        <p class="faint small">${elsewhere.length ? `Plus ${elsewhere.join(", ")}. ` : ""}${waiting ? `Next claim in ${countdown(next)}.` : `Claim ${amountText(a.claim)} every 24 hours.`}</p>
        <button class="btn btn-soft" type="button" data-claim="${a.symbol}" ${waiting || !state.config.configured ? "disabled" : ""}>${waiting ? "Claimed" : `Claim ${amountText(a.claim)} ${a.symbol}`}</button>`;
      box.append(el);
    }
    box.querySelectorAll("[data-claim]").forEach((b) => b.addEventListener("click", () => claim(b.dataset.claim, b)));
  }
  async function claim(symbol, button) {
    const a = asset(symbol), home = hub();
    if (state.config.turnstileSiteKey && !state.turnstileToken) return say("s2-message", "Complete the security check above first.", "error");
    button.disabled = true;
    try {
      const record = await signAndSend({ kind: "claim", chainId: home.chainId, asset: symbol, amount: BigInt(a.claim) }, `Claim <strong>${amountText(a.claim)} ${symbol}</strong> on ${escape(home.name)}.`, "s2-message");
      if (!record) { say("s2-message", ""); return; }
      say("s2-message", `Claim sent. <button class="link" type="button" data-go="5">Track it</button>`);
      watch(record.id, "s2-message");
    } catch (error) { say("s2-message", escape(errorText(error)), "error"); }
    finally { button.disabled = false; }
  }
  /* ---------- ledger: receive and send ---------- */
  function renderLedger() {
    $("ledger-address").textContent = state.address;
    const cs = chains();
    $("ledger-table").style.setProperty("--cols", String(cs.length));
    $("ledger-table").innerHTML = `<div class="row head" role="row"><strong role="columnheader">Coin</strong>${cs.map((c) => `<span role="columnheader">${escape(c.short)}</span>`).join("")}</div>`
      + state.config.assets.map((a) => `<div class="row" role="row"><strong role="cell">${a.symbol}</strong>${cs.map((c) => `<span role="cell" class="${balance(c.chainId, a.symbol) > 0n ? "" : "faint"}">${amountText(balance(c.chainId, a.symbol))}</span>`).join("")}</div>`).join("");
    const wallet = state.sendMode === "wallet";
    document.querySelectorAll("[data-mode]").forEach((b) => b.setAttribute("aria-checked", String(b.dataset.mode === state.sendMode)));
    const a = asset(state.sendAsset);

    $("send-chains").innerHTML = cs.map((c) => `<option value="${c.chainId}" ${c.chainId === state.sendChain ? "selected" : ""}>${escape(c.name)}</option>`).join("");
    $("send-assets").innerHTML = state.config.assets.map((x) => `<option value="${x.symbol}" ${x.symbol === state.sendAsset ? "selected" : ""}>${x.symbol} · ${amountText(balance(state.sendChain, x.symbol))}</option>`).join("");
    const c = chain(state.sendChain);
    const form = c.hub && a.native ? `${escape(c.native.symbol)}, the chain's own coin` : `the ${a.symbol} ERC-20 token`;
    $("send-available").innerHTML = wallet
      ? `Arrives in the wallet as ${form}. Available on ${escape(c.name)}: ${amountText(balance(c.chainId, a.symbol))} ${a.symbol}.`
      : `Available on ${escape(c.name)}: ${amountText(balance(c.chainId, a.symbol))} ${a.symbol}`;
    $("send-to-label").textContent = wallet ? "Wallet address" : "Ledger address";
    $("send-to").placeholder = wallet ? "0x… wallet address" : "0x… their Ledger address";
    $("send-ledger").textContent = wallet ? `Send ${a.symbol} to wallet` : `Send ${a.symbol}`;
    checkRecipient();
  }
  let lookupTimer = null;
  function checkRecipient() {
    clearTimeout(lookupTimer);
    const to = ($("send-to").value || "").trim();
    $("send-anyway-row").hidden = true;
    state.lookup = null;
    if (state.sendMode === "wallet" || !to) { $("send-to-check").textContent = ""; return; }
    if (!isAddress(to)) { $("send-to-check").textContent = "A Ledger address is 0x followed by 40 characters."; return; }
    if (to.toLowerCase() === accountOn(chain(state.sendChain))) { $("send-to-check").textContent = "That is your own Ledger."; return; }
    $("send-to-check").textContent = "Checking…";
    lookupTimer = setTimeout(async () => {
      try {
        const { known } = await api(`/api/ledger?id=${to}`);
        if (($("send-to").value || "").trim() !== to) return;
        state.lookup = { to: to.toLowerCase(), known };
        $("send-to-check").textContent = known ? "Arithmos Ledger found." : "No Ledger has used this address yet. Coins sent here can only be spent with the ML-DSA key that owns it.";
        $("send-anyway-row").hidden = known;
        $("send-anyway").checked = false;
      } catch { $("send-to-check").textContent = ""; }
    }, 350);
  }
  async function sendFromLedger() {
    const wallet = state.sendMode === "wallet";
    const a = asset(state.sendAsset), c = chain(state.sendChain);
    let amount;
    try { amount = parseEther(($("send-amount").value || "").trim()); } catch { return say("s3l-message", "Enter an amount, like 25.", "error"); }
    if (amount <= 0n) return say("s3l-message", "Enter an amount above zero.", "error");
    if (amount > balance(c.chainId, a.symbol)) return say("s3l-message", `You have ${amountText(balance(c.chainId, a.symbol))} ${a.symbol} on ${escape(c.name)}.`, "error");
    const to = ($("send-to").value || "").trim();
    if (!isAddress(to)) return say("s3l-message", wallet ? "Enter a 0x wallet address." : "Enter the 0x Ledger address to send to.", "error");
    if (!wallet) {
      if (to.toLowerCase() === accountOn(c)) return say("s3l-message", "That is your own Ledger.", "error");
      if (!state.lookup || state.lookup.to !== to.toLowerCase()) return say("s3l-message", "Checking the address. Try again in a moment.", "error");
      if (!state.lookup.known && !$("send-anyway").checked) return say("s3l-message", "Confirm this is a Ledger address.", "error");
    }
    $("send-ledger").disabled = true;
    try {
      const action = wallet
        ? { kind: "withdraw", chainId: c.chainId, asset: a.symbol, amount, recipient: getAddress(to) }
        : { kind: "transfer", chainId: c.chainId, asset: a.symbol, amount, peerAccount: to.toLowerCase() };
      const summary = `Send <strong>${amountText(amount)} ${a.symbol}</strong> to ${wallet ? "wallet" : "Ledger"} <span class="mono">${short(getAddress(to))}</span> on ${escape(c.name)}.`;
      const record = await signAndSend(action, summary, "s3l-message");
      if (!record) { say("s3l-message", ""); return; }
      $("send-amount").value = "";
      say("s3l-message", `Sending. <button class="link" type="button" data-go="5">Track it</button>`);
      watch(record.id, "s3l-message");
    } catch (error) { say("s3l-message", escape(errorText(error)), "error"); }
    finally { $("send-ledger").disabled = false; }
  }

  /* ---------- bridge ---------- */
  function routeFix() {
    const cs = chains();
    if (!chain(state.from)) state.from = hub().chainId;
    if (!chain(state.to) || state.to === state.from) state.to = (cs.find((c) => c.chainId !== state.from && (state.from === hub().chainId || c.hub)) || cs.find((c) => c.chainId !== state.from)).chainId;
  }
  function renderBridge() {
    routeFix();
    const from = chain(state.from), to = chain(state.to), cs = chains();
    $("from-chain").innerHTML = cs.map((c) => `<option value="${c.chainId}" ${c.chainId === from.chainId ? "selected" : ""}>${escape(c.name)}</option>`).join("");
    $("to-chain").innerHTML = cs.filter((c) => c.chainId !== from.chainId).map((c) => `<option value="${c.chainId}" ${c.chainId === to.chainId ? "selected" : ""}>${escape(c.name)}</option>`).join("");
    $("from-id").textContent = `Chain ID ${from.chainId} · ${from.scheme}${from.pq ? ", verified on-chain" : ""}`;
    $("to-id").textContent = `Chain ID ${to.chainId} · ${to.scheme}${to.pq ? ", verified on-chain" : ""}`;
    $("route-note").textContent = !from.hub && !to.hub ? `Goes through ${hub().name}, where the backing moves from ${from.short} to ${to.short}. One signature.` : "";
    $("assets").innerHTML = state.config.assets.map((a) => `<option value="${a.symbol}" ${a.symbol === state.asset ? "selected" : ""}>${a.symbol} · ${amountText(balance(from.chainId, a.symbol))}</option>`).join("");
    $("peer-account").placeholder = "0x… their Ledger address (leave empty for your own)";
    const have = balance(from.chainId, state.asset);
    $("available").innerHTML = have > 0n
      ? `Available on ${escape(from.name)}: ${amountText(have)} ${state.asset}`
      : `No ${state.asset} on ${escape(from.name)} yet. ${from.hub ? `<button class="link" type="button" data-go="2">Get test coins</button>` : `Bridge some from ${escape(hub().short)} first.`}`;
  }
  async function bridge() {
    const from = chain(state.from), to = chain(state.to);
    let amount;
    try { amount = parseEther(($("amount").value || "").trim()); } catch { return say("s3-message", "Enter an amount, like 25.", "error"); }
    if (amount <= 0n) return say("s3-message", "Enter an amount above zero.", "error");
    if (amount > balance(from.chainId, state.asset)) return say("s3-message", `You have ${amountText(balance(from.chainId, state.asset))} ${state.asset} on ${escape(from.name)}.`, "error");
    const peer = ($("peer-account").value || "").trim().toLowerCase();
    if (peer && !isAddress(peer)) return say("s3-message", "A Ledger address is 0x followed by 40 characters.", "error");
    $("send").disabled = true;
    try {
      const summary = `Bridge <strong>${amountText(amount)} ${state.asset}</strong> from ${escape(from.name)} to ${escape(to.name)}${peer ? ` for Ledger <span class="mono">${short(getAddress(peer))}</span>` : ""}.${from.pq ? " BNB Smart Chain verifies this ML-DSA-65 signature on-chain." : ""}`;
      const record = await signAndSend({ kind: "bridge", chainId: from.chainId, asset: state.asset, amount, peerChainId: to.chainId, peerAccount: peer || undefined }, summary, "s3-message");
      if (!record) { say("s3-message", ""); return; }
      $("amount").value = "";
      say("s3-message", "");
      go(5);
    } catch (error) { say("s3-message", escape(errorText(error)), "error"); }
    finally { $("send").disabled = false; }
  }

  /* ---------- activity ---------- */
  const mine = (a) => a && a === state.account;
  const incoming = (r) => !mine(r.account) && mine(r.peerAccount);
  function title(r) {
    if (incoming(r)) return `Received ${amountText(r.amount)} ${r.symbol} from ${short(getAddress(r.account))}`;
    if (r.kind === "transfer") return `Send ${amountText(r.amount)} ${r.symbol} to ${short(getAddress(r.peerAccount))}`;
    if (r.kind === "bridge" && !mine(r.peerAccount)) return `Bridge ${amountText(r.amount)} ${r.symbol} to ${short(getAddress(r.peerAccount))}`;
    return { claim: `Claim ${amountText(r.amount)} ${r.symbol}`, bridge: `Bridge ${amountText(r.amount)} ${r.symbol}`, withdraw: `Send ${amountText(r.amount)} ${r.symbol} to a wallet` }[r.kind];
  }
  const finished = (r) => ["done", "delivered", "failed"].includes(r.state);
  function steps(r) {
    const src = chain(r.chainId), dst = r.peerChainId ? chain(r.peerChainId) : null;
    const sent = ["submitted", "confirmed", "delivering", "delivered", "done"].includes(r.state);
    const settled = ["confirmed", "delivering", "delivered", "done"].includes(r.state);
    const list = [{ text: src.pq ? "ML-DSA-65 signature checked, then verified on-chain" : "ML-DSA-87 signature verified", done: true }];
    if (r.kind === "claim") list.push({ text: `Credited on ${src.name}`, sub: settled ? "" : "Waiting for the block", done: settled, active: !settled });
    if (r.kind === "withdraw") list.push({ text: `Sent to wallet ${short(r.recipient)} on ${src.name}`, done: settled, active: !settled });
    if (r.kind === "transfer") list.push({ text: `${incoming(r) ? "Credited to your Ledger" : `Credited to Ledger ${short(getAddress(r.peerAccount))}`} on ${src.name}`, done: settled, active: !settled });
    if (r.kind === "bridge") {
      const forwarded = ["forwarded", "delivering", "delivered"].includes(r.state);
      list.push({ text: `${src.hub ? "Locked" : "Burned"} on ${src.name}`, sub: settled ? "" : sent ? `Waiting for ${src.confirmations} confirmation${src.confirmations > 1 ? "s" : ""}` : "Sending", done: settled, active: !settled });
      if (r.via) list.push({ text: `Backing moved through ${chain(r.via).name}`, done: forwarded, active: settled && !forwarded });
      list.push({ text: `Credited on ${dst.name}`, done: r.state === "delivered", active: (r.via ? forwarded : settled) && r.state !== "delivered" });
    }
    if (r.state === "failed") list.push({ text: "Not completed", sub: r.error || "", failed: true });
    return list;
  }
  function explorers(r) {
    const src = chain(r.chainId), dst = r.peerChainId ? chain(r.peerChainId) : null;
    const tile = (c, hash, label) => hash
      ? `<a class="explorer" href="${txUrl(c, hash)}" target="_blank" rel="noreferrer"><span>${label} on ${escape(c.name)}</span><strong>${short(hash)} ↗</strong></a>`
      : `<span class="explorer pending"><span>${label} on ${escape(c.name)}</span><strong>Pending</strong></span>`;
    return tile(src, r.sourceTx, "Transaction") + (r.via ? tile(chain(r.via), r.forwardTx, "Through the hub") : "") + (dst ? tile(dst, r.deliveryTx, "Delivery") : "");
  }
  function renderCurrent(r) {
    $("current").hidden = !r;
    if (!r) return;
    const src = chain(r.chainId), dst = r.peerChainId ? chain(r.peerChainId) : null;
    $("current-title").textContent = title(r);
    $("current-sub").textContent = dst ? `${src.name} → ${r.via ? `${chain(r.via).short} → ` : ""}${dst.name}` : src.name;
    $("timeline").innerHTML = steps(r).map((s) => `<li class="${s.failed ? "failed" : s.done ? "done" : s.active ? "active" : ""}">${escape(s.text)}${s.sub ? `<small>${escape(s.sub)}</small>` : ""}</li>`).join("");
    $("explorers").innerHTML = explorers(r);
  }
  const kindOf = (r) => r.kind === "bridge" ? "bridge" : r.kind === "claim" ? "claim" : "send";
  const EMPTY = { everyone: "No bridges yet. Be the first.", all: "Nothing yet. Claims, bridges, sends and coins you receive show up here.", bridge: "No bridges yet. Coins you move between chains show up here.", send: "No sends yet. Coins you send or receive show up here.", claim: "No claims yet." };
  function renderHistory(all, hasCurrent = false) {
    if (all) state.historyAll = all, state.historyCurrent = hasCurrent;
    const filter = state.historyFilter || "all";
    if (filter === "everyone") return renderEveryone();
    const list = (state.historyAll || []).filter((r) => filter === "all" || kindOf(r) === filter);
    $("history-empty").textContent = EMPTY[filter];
    $("history-empty").hidden = list.length > 0 || (filter === "all" && state.historyCurrent);
    $("history").innerHTML = list.map((r) => {
      const src = chain(r.chainId), dst = r.peerChainId ? chain(r.peerChainId) : null;
      const label = r.state === "failed" ? "Not completed" : finished(r) ? "Done" : "In progress";
      const links = [r.sourceTx && `<a href="${txUrl(src, r.sourceTx)}" target="_blank" rel="noreferrer">${escape(src.name)} ↗</a>`, r.deliveryTx && `<a href="${txUrl(dst, r.deliveryTx)}" target="_blank" rel="noreferrer">${escape(dst.name)} ↗</a>`].filter(Boolean).join("");
      return `<li class="transfer"><strong>${escape(title(r))}</strong><span class="state ${r.state === "failed" ? "rejected" : finished(r) ? "delivered" : ""}">${label}</span><span class="route-line">${dst ? `${escape(src.name)} → ${escape(dst.name)}` : escape(src.name)} · ${new Date(r.createdAt).toLocaleString()}</span>${links ? `<span class="links">${links}</span>` : ""}</li>`;
    }).join("");
  }
  $("history-tabs").addEventListener("click", (e) => {
    const b = e.target.closest("[data-filter]"); if (!b) return;
    state.historyFilter = b.dataset.filter;
    for (const x of $("history-tabs").children) x.setAttribute("aria-checked", String(x === b));
    const actions = state.historyActions || [];
    renderHistory(b.dataset.filter === "all" ? actions.filter((r) => r !== state.historyCurrentAction) : actions, Boolean(state.historyCurrentAction));
  });
  function feedItem(r) {
    const src = chain(r.chainId), dst = r.peerChainId ? chain(r.peerChainId) : null;
    const own = mine(r.account);
    const label = r.state === "failed" ? "Not completed" : finished(r) ? "Done" : "In progress";
    const links = [r.sourceTx && `<a href="${txUrl(src, r.sourceTx)}" target="_blank" rel="noreferrer">${escape(src.name)} ↗</a>`, r.deliveryTx && dst && `<a href="${txUrl(dst, r.deliveryTx)}" target="_blank" rel="noreferrer">${escape(dst.name)} ↗</a>`].filter(Boolean).join("");
    return `<li class="transfer"><strong>Bridge ${amountText(r.amount)} ${escape(r.symbol)}</strong><span class="state ${r.state === "failed" ? "rejected" : finished(r) ? "delivered" : ""}">${label}</span><span class="route-line">${dst ? `${escape(src.name)} → ${escape(dst.name)}` : escape(src.name)} · ${own ? "You" : short(getAddress(r.account))} · ${new Date(r.createdAt).toLocaleString()}</span>${links ? `<span class="links">${links}</span>` : ""}</li>`;
  }
  async function loadFeed() {
    const data = await api("/api/bridges");
    state.feed = data;
    return data;
  }
  async function renderEveryone() {
    $("history-empty").hidden = true; $("history").innerHTML = "";
    try {
      const { bridges } = await loadFeed();
      if (state.historyFilter !== "everyone") return;
      $("history-empty").textContent = EMPTY.everyone; $("history-empty").hidden = bridges.length > 0;
      $("history").innerHTML = bridges.map(feedItem).join("");
    } catch (error) { $("history-empty").textContent = errorText(error); $("history-empty").hidden = false; }
  }
  async function loadActivity() {
    if (!state.account) return;
    try {
      const lists = await Promise.all([state.account].filter(Boolean).map((a) => api(`/api/actions?account=${a}`).then((d) => d.actions)));
      const seen = new Set();
      const actions = lists.flat().filter((r) => !seen.has(r.id) && seen.add(r.id)).sort((x, y) => y.createdAt - x.createdAt);
      const lastId = get(LAST);
      const current = actions.find((r) => r.id === lastId) || actions[0] || null;
      renderCurrent(current);
      state.historyCurrentAction = current;
      renderHistory(state.historyFilter && state.historyFilter !== "all" ? actions : actions.filter((r) => r !== current), Boolean(current));
      state.historyActions = actions;
      if (current && !finished(current)) watch(current.id);
    } catch (error) { $("history-empty").textContent = errorText(error); }
  }
  async function watch(id, messageId) {
    if (state.watching === id) return;
    state.watching = id;
    for (let i = 0; i < 600 && state.watching === id; i += 1) {
      await wait(2000);
      let r;
      try { ({ action: r } = await api(`/api/actions?id=${id}`)); } catch { continue; }
      if (state.step === 5) renderCurrent(r);
      if (finished(r)) {
        state.watching = null;
        await refreshAccount();
        if (state.step === 2) renderCoins();
        if (state.step === 3) renderLedger();
        if (state.step === 4) renderBridge();
        if (state.step === 5) loadActivity();
        if (messageId && state.step !== 5) {
          const c = chain(r.chainId);
          say(messageId, r.state === "failed" ? `Not completed: ${escape(r.error || "refused")}` : `Done. ${r.sourceTx ? `<a href="${txUrl(c, r.sourceTx)}" target="_blank" rel="noreferrer">View on ${escape(c.name)} explorer ↗</a>` : ""}`, r.state === "failed" ? "error" : "");
        }
        return;
      }
    }
  }

  /* ---------- start ---------- */
  function renderContracts() {
    const rows = [];
    for (const c of chains()) {
      const a = state.config.bridges[c.chainId];
      if (a) rows.push(`<dt>${c.hub ? "Hub" : "Spoke"} on ${escape(c.name)}</dt><dd><a href="${addressUrl(c, a)}" target="_blank" rel="noreferrer"><span class="full">${a}</span><span class="short">${short(a)}</span></a></dd>`);
    }
    for (const c of chains()) {
      for (const [symbol, address] of Object.entries(state.config.tokens?.[c.chainId] || {})) {
        if (address) rows.push(`<dt>${symbol} token on ${escape(c.name)}</dt><dd><a href="${addressUrl(c, address)}" target="_blank" rel="noreferrer"><span class="full">${address}</span><span class="short">${short(address)}</span></a></dd>`);
      }
    }
    if (state.config.verifier) { const b = chains().find((c) => c.pq); if (b) rows.push(`<dt>ML-DSA-65 precompile on ${escape(b.name)}</dt><dd><a href="${addressUrl(b, state.config.verifier)}" target="_blank" rel="noreferrer"><span class="full">${state.config.verifier}</span><span class="short">${short(state.config.verifier)}</span></a></dd>`); }
    $("contracts").innerHTML = rows.join("");
  }
  function loadTurnstile() {
    const key = state.config.turnstileSiteKey;
    if (!key) return;
    window.onTurnstileLoad = () => {
      state.turnstile = window.turnstile.render("#turnstile", { sitekey: key, callback: (token) => { state.turnstileToken = token; }, "expired-callback": () => { state.turnstileToken = null; } });
    };
    const script = Object.assign(document.createElement("script"), { src: "https://challenges.cloudflare.com/turnstile/v0/api.js?onload=onTurnstileLoad&render=explicit", async: true, defer: true });
    document.head.append(script);
  }

  async function init() {
    document.addEventListener("click", (event) => {
      const target = event.target.closest("[data-go]");
      if (target) { const n = Number(target.dataset.go); go(n, n < state.step); }
    });
    $("create-key").addEventListener("click", createKey);
    $("restore-key").addEventListener("click", restoreKey);
    $("download-backup").addEventListener("click", downloadBackup);
    $("backup-confirm").addEventListener("change", (e) => { set(BACKUP, e.target.checked ? "1" : null); renderKey(); });
    $("copy-account").addEventListener("click", async () => { try { await navigator.clipboard.writeText(state.address); say("s1-message", "Ledger address copied."); } catch { say("s1-message", "Select the address and copy it.", "error"); } });
    $("forget-key").addEventListener("click", forgetKey);
    $("account-chip").addEventListener("click", () => go(ready() ? 3 : 1, true));
    $("receive").addEventListener("click", async () => { try { await navigator.clipboard.writeText(state.address); say("s3l-message", "Ledger address copied. Share it to receive coins."); } catch { say("s3l-message", "Select the address and copy it.", "error"); } });
    document.querySelectorAll("[data-mode]").forEach((b) => b.addEventListener("click", () => { state.sendMode = b.dataset.mode; say("s3l-message", ""); renderLedger(); }));
    $("send-chains").addEventListener("change", (e) => { state.sendChain = Number(e.target.value); say("s3l-message", ""); renderLedger(); });
    $("send-assets").addEventListener("change", (e) => { state.sendAsset = e.target.value; renderLedger(); });
    $("assets").addEventListener("change", (e) => { state.asset = e.target.value; renderBridge(); });
    $("send-max").addEventListener("click", () => { $("send-amount").value = formatEther(balance(state.sendChain, state.sendAsset)); });
    $("send-to").addEventListener("input", checkRecipient);
    $("send-ledger").addEventListener("click", sendFromLedger);
    $("swap").addEventListener("click", () => { [state.from, state.to] = [state.to, state.from]; say("s3-message", ""); renderBridge(); });
    $("from-chain").addEventListener("change", (e) => { const v = Number(e.target.value); if (v === state.to) state.to = state.from; state.from = v; say("s3-message", ""); renderBridge(); });
    $("to-chain").addEventListener("change", (e) => { state.to = Number(e.target.value); say("s3-message", ""); renderBridge(); });
    $("max").addEventListener("click", () => { $("amount").value = formatEther(balance(state.from, state.asset)); });
    $("send").addEventListener("click", bridge);
    $("sheet").addEventListener("keydown", (e) => { if (e.key === "Escape") $("sheet-cancel").click(); });

    try { const saved = JSON.parse(get(KEY) || "null"); if (saved) useCredential(saved); } catch { set(KEY, null); }
    renderKey();
    try { state.config = await api("/api/config"); } catch { state.config = { configured: false, chains: [], assets: [], bridges: {} }; }
    $("setup").hidden = state.config.configured;
    if (state.config.configured) { renderContracts(); loadTurnstile(); }
    go(ready() && state.config.configured ? 3 : 1);
  }
  init();
})();
