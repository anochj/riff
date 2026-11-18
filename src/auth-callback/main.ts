/** Landing page for the redirected OAuth callback (spike S1, primary capture path). */
export {};

const statusEl = document.getElementById("status")!;

const response = (await chrome.runtime.sendMessage({ type: "riff.authCallback", url: location.href }).catch((e: unknown) => ({
  ok: false,
  error: String(e),
}))) as { ok: boolean; error?: string } | undefined;

// Drop the code from the address bar and history either way.
history.replaceState(null, "", location.pathname);

if (response?.ok) {
  statusEl.textContent = "You're signed in. You can close this tab.";
} else {
  statusEl.textContent = `Sign-in didn't finish: ${response?.error ?? "no response"}. Close this tab and try again from the Riff panel.`;
  statusEl.className = "error";
}
