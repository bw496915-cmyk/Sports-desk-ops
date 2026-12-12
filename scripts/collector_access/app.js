"use strict";

(() => {
  const element = (id) => document.getElementById(id);
  const dialog = element("update-dialog");
  const passwordInput = element("replacement");
  const confirmationInput = element("confirmation");
  const saveButton = element("save");
  const cancelButton = element("cancel");
  const toggleButton = element("toggle-password");
  const refreshButton = element("refresh");
  const result = element("update-result");
  const reconnectButton = element("reconnect");
  const lastUpdate = element("last-update");
  const pageStatus = element("page-status");
  const encoder = new TextEncoder();
  let productionReady = false;
  let selectedCollector = null;
  let busy = false;
  let saved = false;
  let reconnect = false;
  let statusPending = false;

  const names = { gslive: "GSLive", f402: "Fantasy402" };
  const failureMessages = {
    busy: "The Mac is completing another update. Nothing was saved by this request. Try again later.",
    rejected:
      "The replacement was not accepted. Check the collector password before trying again.",
    unavailable:
      "The Mac could not complete this update. Check collector status before trying again.",
    expired: "The verification window expired. Start the replacement again.",
    rate_limit: "Too many update attempts. Wait before trying again.",
    unsupported:
      "This update method is unavailable. Use the local collector settings.",
    keychain_read:
      "The Mac could not read the configured GSLive account. Check Keychain access on the Mac.",
    keychain_write:
      "GSLive report access worked, but the Mac could not confirm the Keychain update. Check Keychain access before retrying.",
    signin_failed:
      "GSLive did not confirm the sign-in. The password was not saved.",
    report_failed:
      "GSLive did not grant report access. The password was not saved.",
  };

  function showResult(message, tone = "") {
    showMessage(result, message, tone);
    result.scrollIntoView({ block: "nearest" });
  }

  function requireReconnect(uncertain = false) {
    reconnect = true;
    showResult(
      uncertain
        ? "The Mac did not confirm the result. Reconnect and check the latest save before retrying."
        : "The secure connection to your Mac is unavailable. No password was sent. Reconnect and sign in if asked.",
      "error",
    );
  }

  function showMessage(target, message, tone = "") {
    target.textContent = message;
    target.className = `notice${tone ? ` ${tone}` : ""}`;
  }

  function clearPasswords() {
    passwordInput.value = "";
    confirmationInput.value = "";
    passwordInput.type = "password";
    confirmationInput.type = "password";
    toggleButton.textContent = "Show";
    toggleButton.setAttribute("aria-pressed", "false");
  }

  function validPassword(value) {
    const bytes = encoder.encode(value);
    const valid =
      bytes.length >= 1 &&
      bytes.length <= 128 &&
      !Array.from(value).some(
        (c) => c.charCodeAt(0) < 32 || c.charCodeAt(0) === 127,
      ) &&
      new TextDecoder().decode(bytes) === value;
    bytes.fill(0);
    return valid;
  }

  function updateControls() {
    const locked = !productionReady || busy || statusPending;
    element("open-gslive").disabled = locked;
    element("open-f402").disabled = locked;
    refreshButton.disabled = busy || statusPending;
    const editing = !locked && selectedCollector && !saved && !reconnect;
    passwordInput.disabled = !editing;
    confirmationInput.disabled = !editing;
    toggleButton.disabled = !editing;
    // Autofill may change both values without firing input. Validate on submit.
    saveButton.disabled = !editing;
    saveButton.hidden = saved || reconnect;
    element("password-fields").hidden = saved || reconnect;
    reconnectButton.hidden = !reconnect;
    saveButton.textContent = busy ? "Working…" : "Save replacement on Mac";
    cancelButton.textContent = saved ? "Done" : "Cancel";
    cancelButton.disabled = busy;
    dialog.setAttribute("aria-busy", String(busy));
  }

  async function requestJson(url, body) {
    const response = await fetch(url, {
      method: body === undefined ? "GET" : "POST",
      mode: "same-origin",
      credentials: "same-origin",
      redirect: "error",
      cache: "no-store",
      referrerPolicy: body === undefined ? "no-referrer" : "same-origin",
      headers:
        body === undefined
          ? { Accept: "application/json" }
          : {
              Accept: "application/json",
              "Content-Type": "application/json",
              "X-Collector-Action": "change",
            },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      signal: AbortSignal.timeout(url === "/api/update" ? 90_000 : 15_000),
    });
    if (
      !(response.headers.get("content-type") ?? "")
        .toLowerCase()
        .includes("application/json")
    )
      throw new Error("invalid response");
    const payload = await response.json();
    if (!payload || typeof payload !== "object" || Array.isArray(payload))
      throw new Error("invalid response");
    return { ok: response.ok, status: response.status, payload };
  }

  function renderLastUpdate(receipt) {
    lastUpdate.hidden = true;
    if (
      !receipt ||
      !Object.hasOwn(names, receipt.collector) ||
      !receipt.at ||
      !validCheckedAt(receipt.at)
    )
      return;
    const time = new Date(receipt.at).toLocaleTimeString();
    const success = receipt.outcome === "saved";
    const detail = success
      ? "Saved and verified on the Mac."
      : (failureMessages[receipt.outcome] ?? "Save unconfirmed.");
    showMessage(
      lastUpdate,
      `${names[receipt.collector]} · ${time} · ${detail}`,
      success ? "success" : "error",
    );
    lastUpdate.hidden = false;
  }

  function validCheckedAt(value) {
    return (
      value === null ||
      (typeof value === "string" &&
        /^\d{4}-\d{2}-\d{2}T/.test(value) &&
        Number.isFinite(Date.parse(value)))
    );
  }

  function renderCollector(collector, status) {
    const state = element(`${collector}-state`);
    const timestamp =
      status.checkedAt === null ? NaN : Date.parse(status.checkedAt);
    const fresh =
      Number.isFinite(timestamp) &&
      Date.now() - timestamp <= 12 * 60_000 &&
      timestamp <= Date.now() + 60_000;
    const label = !fresh
      ? "Status unverified"
      : status.state === "active"
        ? "Session active"
        : status.state === "login_required"
          ? "Sign in needed"
          : status.state === "unavailable"
            ? "Unavailable"
            : "Unknown";
    state.textContent = label;
    state.classList.toggle("good", fresh && status.state === "active");
    element(`${collector}-checked`).textContent = Number.isFinite(timestamp)
      ? new Date(timestamp).toLocaleString(undefined, {
          dateStyle: "medium",
          timeStyle: "short",
        })
      : "Not reported";
    if (collector === "gslive")
      element("gslive-feeds").textContent = !fresh
        ? "Not verified"
        : status.feeds === "verified"
          ? "Verified at last check"
          : status.feeds === "failed"
            ? "Verification failed"
            : "Verification pending";
  }

  async function refreshStatus() {
    if (busy || statusPending) return;
    statusPending = true;
    productionReady = false;
    clearPasswords();
    updateControls();
    try {
      const { ok, payload } = await requestJson("/api/status");
      if (
        !ok ||
        typeof payload.staging !== "boolean" ||
        !payload.gslive ||
        !payload.f402 ||
        !["active", "login_required", "unavailable", "unknown"].includes(
          payload.gslive.state,
        ) ||
        !["active", "unknown", "unavailable"].includes(payload.f402.state) ||
        !["verified", "pending", "failed"].includes(payload.gslive.feeds) ||
        !validCheckedAt(payload.gslive.checkedAt) ||
        !validCheckedAt(payload.f402.checkedAt)
      )
        throw new Error("invalid status");
      renderCollector("gslive", payload.gslive);
      renderCollector("f402", payload.f402);
      renderLastUpdate(payload.lastUpdate);
      element("mode").textContent = payload.staging
        ? "Test only"
        : "Private owner access";
      const supported =
        window.isSecureContext &&
        Boolean(window.crypto?.subtle) &&
        typeof dialog.showModal === "function";
      productionReady = !payload.staging && supported;
      showMessage(
        pageStatus,
        payload.staging
          ? "Test-only page. Password entry and updates are disabled. Do not enter real credentials."
          : !supported
            ? "This browser cannot securely update collector settings. Updates are disabled."
            : "Accounts are fixed to the collectors. Choose one password to replace.",
      );
    } catch {
      element("mode").textContent = "Status unavailable";
      renderCollector("gslive", {
        state: "unknown",
        checkedAt: null,
        feeds: "pending",
      });
      renderCollector("f402", { state: "unknown", checkedAt: null });
      showMessage(
        pageStatus,
        "Could not verify collector status. Password entry is locked. Refresh this page after checking your owner access.",
        "error",
      );
    } finally {
      statusPending = false;
      updateControls();
    }
  }

  async function openReplacement(collector) {
    if (!productionReady || busy || statusPending) return;
    selectedCollector = collector;
    saved = false;
    reconnect = false;
    busy = true;
    clearPasswords();
    element("update-title").textContent =
      `Replace ${names[collector]} password`;
    element("update-description").textContent =
      collector === "gslive"
        ? "Replace only the fixed GSLive account password in this Mac’s Keychain."
        : "Replace only the fixed Fantasy402 account password in this Mac’s local runtime configuration.";
    showMessage(result, "Checking the secure connection to your Mac…");
    updateControls();
    dialog.showModal();
    try {
      const check = await requestJson("/api/check", { collector });
      if (!check.ok || check.payload.ok !== true) throw new Error("access");
      showMessage(
        result,
        "Connected to your Mac. Enter the current password twice.",
      );
    } catch {
      requireReconnect();
    } finally {
      busy = false;
      updateControls();
      if (!reconnect) passwordInput.focus();
    }
  }

  async function saveReplacement() {
    if (
      busy ||
      statusPending ||
      !productionReady ||
      !selectedCollector ||
      saved ||
      reconnect
    )
      return;
    const collector = selectedCollector;
    let password = passwordInput.value;
    if (!password || !validPassword(password)) {
      passwordInput.focus();
      showResult(
        !password
          ? "Enter the current collector password."
          : "Use up to 128 UTF-8 bytes with no control characters.",
        "error",
      );
      return;
    }
    if (password !== confirmationInput.value) {
      confirmationInput.focus();
      showResult(
        !confirmationInput.value
          ? "Enter the same password a second time."
          : "The passwords do not match. Check both entries, including spaces.",
        "error",
      );
      return;
    }
    busy = true;
    clearPasswords();
    updateControls();
    showResult("Preparing an encrypted update. Keep this page open.");
    let plaintext;
    let updateAttempted = false;
    try {
      const challenge = await requestJson("/api/challenge", { collector });
      if (challenge.status === 403 || challenge.status === 401) {
        requireReconnect();
        return;
      }
      if (!challenge.ok) {
        showResult(
          failureMessages[challenge.payload.code] ??
            "Could not authorize this update. No replacement was sent.",
          "error",
        );
        return;
      }
      const { nonce, publicKey } = challenge.payload;
      if (
        typeof nonce !== "string" ||
        nonce.length < 1 ||
        nonce.length > 256 ||
        !publicKey ||
        publicKey.kty !== "RSA" ||
        typeof publicKey.n !== "string" ||
        typeof publicKey.e !== "string" ||
        "d" in publicKey
      )
        throw new Error("invalid challenge");
      const key = await crypto.subtle.importKey(
        "jwk",
        publicKey,
        { name: "RSA-OAEP", hash: "SHA-256" },
        false,
        ["encrypt"],
      );
      plaintext = encoder.encode(
        JSON.stringify({ nonce, collector, password }),
      );
      password = "";
      const encrypted = await crypto.subtle.encrypt(
        { name: "RSA-OAEP" },
        key,
        plaintext,
      );
      plaintext.fill(0);
      const ciphertext = btoa(
        String.fromCharCode(...new Uint8Array(encrypted)),
      );
      updateAttempted = true;
      showResult(
        collector === "gslive"
          ? "Verifying GSLive sign-in and report access…"
          : "Saving on your Mac…",
      );
      const updated = await requestJson("/api/update", { nonce, ciphertext });
      if (updated.ok && updated.payload.ok === true) {
        saved = true;
        showResult(
          collector === "gslive"
            ? "Report access verified and password saved in Mac Keychain. The collector will check both feeds."
            : "Saved on the Mac for the next Fantasy402 login. The current session and external password vault are unchanged.",
          "success",
        );
      } else if (updated.status === 401 || updated.status === 403) {
        requireReconnect(true);
      } else {
        showResult(
          failureMessages[updated.payload.code] ??
            "The save could not be confirmed. Check collector status before trying again.",
          "error",
        );
      }
    } catch {
      requireReconnect(updateAttempted);
    } finally {
      password = "";
      plaintext?.fill(0);
      clearPasswords();
      busy = false;
      updateControls();
      result.focus();
    }
  }

  element("open-gslive").addEventListener("click", () =>
    openReplacement("gslive"),
  );
  element("open-f402").addEventListener("click", () => openReplacement("f402"));
  refreshButton.addEventListener("click", () => {
    void refreshStatus();
  });
  element("password-form").addEventListener("submit", (event) => {
    event.preventDefault();
    void saveReplacement();
  });
  reconnectButton.addEventListener("click", () => {
    clearPasswords();
    window.location.replace("/");
  });
  toggleButton.addEventListener("click", () => {
    if (toggleButton.disabled) return;
    const show = passwordInput.type === "password";
    passwordInput.type = show ? "text" : "password";
    confirmationInput.type = show ? "text" : "password";
    toggleButton.textContent = show ? "Hide" : "Show";
    toggleButton.setAttribute("aria-pressed", String(show));
  });
  cancelButton.addEventListener("click", () => {
    if (!busy) dialog.close();
  });
  dialog.addEventListener("cancel", (event) => {
    if (busy) event.preventDefault();
  });
  dialog.addEventListener("close", () => {
    clearPasswords();
    selectedCollector = null;
    const refresh = saved;
    saved = false;
    reconnect = false;
    updateControls();
    if (refresh) void refreshStatus();
  });
  window.addEventListener("pagehide", () => {
    productionReady = false;
    clearPasswords();
    updateControls();
  });
  window.addEventListener("pageshow", (event) => {
    if (event.persisted) void refreshStatus();
  });
  void refreshStatus();
})();
