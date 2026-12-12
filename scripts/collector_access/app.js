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
  const pageStatus = element("page-status");
  const encoder = new TextEncoder();
  let productionReady = false;
  let selectedCollector = null;
  let busy = false;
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
  };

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
    passwordInput.disabled = locked || !selectedCollector;
    confirmationInput.disabled = locked || !selectedCollector;
    toggleButton.disabled = locked || !selectedCollector;
    saveButton.disabled =
      locked ||
      !selectedCollector ||
      !validPassword(passwordInput.value) ||
      passwordInput.value !== confirmationInput.value;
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
      referrerPolicy: "no-referrer",
      headers:
        body === undefined
          ? { Accept: "application/json" }
          : {
              Accept: "application/json",
              "Content-Type": "application/json",
              "X-Collector-Action": "change",
            },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      signal: AbortSignal.timeout(45_000),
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
    return { ok: response.ok, payload };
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

  function openReplacement(collector) {
    if (!productionReady || busy || statusPending) return;
    selectedCollector = collector;
    clearPasswords();
    element("update-title").textContent =
      `Replace ${names[collector]} password`;
    element("update-description").textContent =
      collector === "gslive"
        ? "Replace only the fixed GSLive account password in this Mac’s Keychain."
        : "Replace only the fixed Fantasy402 account password in this Mac’s local runtime configuration.";
    showMessage(
      result,
      "Nothing has been changed. Save only when you are ready.",
    );
    updateControls();
    dialog.showModal();
    passwordInput.focus();
  }

  async function saveReplacement() {
    if (saveButton.disabled || busy || !productionReady || !selectedCollector)
      return;
    const collector = selectedCollector;
    let password = passwordInput.value;
    if (!validPassword(password) || password !== confirmationInput.value)
      return;
    busy = true;
    clearPasswords();
    updateControls();
    showMessage(result, "Preparing an encrypted update. Keep this page open.");
    let plaintext;
    let updateAttempted = false;
    try {
      const challenge = await requestJson("/api/challenge", { collector });
      if (!challenge.ok) {
        showMessage(
          result,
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
      showMessage(result, "Saving the encrypted replacement on your Mac…");
      const updated = await requestJson("/api/update", { nonce, ciphertext });
      if (updated.ok && updated.payload.ok === true) {
        showMessage(
          result,
          collector === "gslive"
            ? "Report access verified and password saved in Mac Keychain. Refresh status in five minutes to check both feeds."
            : "Saved on the Mac for the next Fantasy402 login. The current session and external password vault are unchanged.",
          "success",
        );
        cancelButton.textContent = "Done";
      } else {
        showMessage(
          result,
          failureMessages[updated.payload.code] ??
            "The save could not be confirmed. Check collector status before trying again.",
          "error",
        );
      }
    } catch {
      showMessage(
        result,
        updateAttempted
          ? "The save result could not be confirmed. It may have reached your Mac. Check collector status before trying again."
          : "The encrypted update could not be prepared. No replacement was sent. Check owner access and browser support.",
        "error",
      );
    } finally {
      password = "";
      plaintext?.fill(0);
      clearPasswords();
      busy = false;
      updateControls();
    }
  }

  element("open-gslive").addEventListener("click", () =>
    openReplacement("gslive"),
  );
  element("open-f402").addEventListener("click", () => openReplacement("f402"));
  refreshButton.addEventListener("click", () => {
    void refreshStatus();
  });
  saveButton.addEventListener("click", () => {
    void saveReplacement();
  });
  for (const input of [passwordInput, confirmationInput])
    input.addEventListener("input", updateControls);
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
    cancelButton.textContent = "Cancel";
    updateControls();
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
