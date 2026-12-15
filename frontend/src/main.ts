/**
 * Shell, login gate and router.
 *
 * Boot order: the session is checked first; the operator sees the setup screen
 * (first run), the login screen, or the app shell. The header status and the
 * telemetry socket are process-wide; pages are built lazily on first visit and
 * kept in the DOM, so switching tabs never re-fetches or resets sparkline
 * history.
 */

import "./style.css";

import { authApi, friendlyPasskeyError } from "./api";
import { createActivity } from "./activity";
import type { Activity } from "./activity";
import { createSystemPage } from "./pages/system";
import { clearToasts, showToast } from "./toast";
import { createBell } from "./notifications";
import type { Bell } from "./notifications";
import { emitRouteChange, getSegments, navigatePath } from "./router";
import { Telemetry, fetchVersion } from "./telemetry";
import type { LinkState, Snapshot } from "./telemetry";
import { brandMark, button, el, field, must, textInput, uptime } from "./ui";

interface PageHandle {
  root: HTMLElement;
  onShow?: () => void;
  onHide?: () => void;
}

interface PageDef {
  id: string;
  label: string;
  group: string;
  icon: string;
  color: string;
  badgeBg: string;
  badgeBorder: string;
  preload?: () => Promise<unknown>;
  create: () => PageHandle | Promise<PageHandle>;
}

const app = must<HTMLElement>("#app");

let telemetry: Telemetry | null = null;
let bell: Bell | null = null;
let activity: Activity | null = null;
let clockTimer: number | null = null;
let shellStarted = false;
let shellCleanup: (() => void) | null = null;

// ---------------------------------------------------------------------------
// Login / setup gate
// ---------------------------------------------------------------------------

async function boot(): Promise<void> {
  let status: Awaited<ReturnType<typeof authApi.session>>;
  try {
    status = await authApi.session();
  } catch (err) {
    renderGateMessage(
      "Cannot reach the backend",
      err instanceof Error ? err.message : "unknown error",
    );
    return;
  }

  if (status.error) {
    renderGateMessage("Authentication is unavailable", status.error);
    return;
  }
  if (status.setup_required) {
    renderSetup();
    return;
  }
  if (!status.authenticated) {
    renderLogin();
    return;
  }
  startShell();
}

/**
 * The front panel of the machine: a single centred plate used by the setup,
 * sign-in and error screens. Taller than it is wide, with a lit status rail
 * and a ruled head, so the first screen and the last share an identity.
 */
function gateCard(title: string, subtitle: string): {
  card: HTMLElement;
  body: HTMLElement;
} {
  const wrap = el("div", { class: "gate" });
  const card = el("div", { class: "gate-plate" });
  const rail = el("div", { class: "gate-rail" });
  const head = el("div", { class: "gate-head" }, [
    el("div", { class: "gate-mark" }, [
      el("span", { class: "flex items-center justify-center", html: brandMark(20) }),
      el("span", { class: "gate-wordmark", text: "stack-stack" }),
    ]),
  ]);
  const body = el("div", { class: "gate-body" }, [
    el("h1", { class: "gate-title", text: title }),
    el("p", { class: "gate-sub", text: subtitle }),
  ]);
  card.append(rail, head, body);
  wrap.append(card);
  return { card: wrap, body };
}

function renderSetup(): void {
  const { card, body } = gateCard(
    "First-run setup",
    "Choose the admin password. It protects this whole control plane.",
  );
  let password = "";
  let confirm = "";
  const error = el("div", { class: "min-h-4 text-xs text-rose-400" });

  body.append(
    field(
      "Password",
      textInput("", (value) => (password = value), { type: "password", class: "w-full" }),
    ),
    field(
      "Confirm password",
      textInput("", (value) => (confirm = value), { type: "password", class: "w-full" }),
    ),
  );

  const submit = button(
    "Create password",
    "gate-submit",
    async () => {
      error.textContent = "";
      if (password.length < 12) {
        error.textContent = "Password must be at least 12 characters.";
        return;
      }
      if (password !== confirm) {
        error.textContent = "Passwords do not match.";
        return;
      }
      submit.disabled = true;
      try {
        await authApi.setup(password);
        startShell();
      } catch (err) {
        error.textContent = err instanceof Error ? err.message : String(err);
        submit.disabled = false;
      }
    },
  );
  body.append(error, submit);
  app.replaceChildren(card);
}

function b64uToBytes(b64u: string): Uint8Array<ArrayBuffer> {
  const norm = b64u.replace(/-/g, "+").replace(/_/g, "/");
  const pad = norm.length % 4 === 0 ? "" : "=".repeat(4 - (norm.length % 4));
  const raw = atob(norm + pad);
  const out = new Uint8Array(new ArrayBuffer(raw.length));
  for (let i = 0; i < raw.length; i++) out[i] = raw.charCodeAt(i);
  return out;
}

function bytesToB64u(buf: ArrayBuffer): string {
  const bytes = new Uint8Array(buf);
  let bin = "";
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

function renderLogin(): void {
  const { card, body } = gateCard("Sign in", "Enter your credentials to continue.");
  let username = "admin";
  let password = "";
  const error = el("div", { class: "min-h-4 text-xs text-rose-400" });

  const renderTotpStep = (challenge: string, account: string): void => {
    const { card: c2, body: b2 } = gateCard(
      "Two-factor verification",
      `Enter the 6-digit authenticator code or a recovery code for ${account}.`,
    );
    let code = "";
    const err2 = el("div", { class: "min-h-4 text-xs text-rose-400" });
    const codeInput = textInput("", (v) => (code = v.trim()), {
      class: "w-full font-mono tracking-widest",
      placeholder: "123456 or xxxx-xxxx-xxxx",
    });
    const verifyBtn = button("Verify", "gate-submit", async () => {
      err2.textContent = "";
      (verifyBtn as HTMLButtonElement).disabled = true;
      try {
        await authApi.verifyTotpLogin(challenge, code);
        startShell();
      } catch (err) {
        err2.textContent = err instanceof Error ? err.message : String(err);
        (verifyBtn as HTMLButtonElement).disabled = false;
      }
    });
    codeInput.addEventListener("keydown", (event) => {
      if (event.key === "Enter") verifyBtn.click();
    });
    const backBtn = el("button", {
      type: "button",
      class: "mt-1 text-left text-[11px] text-neutral-400 hover:text-neutral-200",
      text: "← Use another account",
    });
    backBtn.addEventListener("click", () => renderLogin());
    b2.append(field("Authentication code", codeInput), err2, verifyBtn, backBtn);
    app.replaceChildren(c2);
    codeInput.focus();
  };

  const userInput = textInput("admin", (value) => (username = value.trim()), {
    class: "w-full",
    placeholder: "admin",
  });
  userInput.addEventListener("focus", () => userInput.select());
  const input = textInput("", (value) => (password = value), { type: "password", class: "w-full" });
  body.append(field("Username", userInput), field("Password", input));

  const submit = button(
    "Sign in",
    "gate-submit",
    async () => {
      error.textContent = "";
      submit.disabled = true;
      try {
        const res = await authApi.login(password, username);
        if ("totp_required" in res && res.totp_required) {
          renderTotpStep(res.challenge, res.username);
          return;
        }
        startShell();
      } catch (err) {
        error.textContent = err instanceof Error ? err.message : String(err);
        submit.disabled = false;
      }
    },
  );

  input.addEventListener("keydown", (event) => {
    if (event.key === "Enter") {
      submit.click();
    }
  });

  body.append(error, submit);

  if (window.isSecureContext && "PublicKeyCredential" in window) {
    const passkeyBtn = el("button", {
      type: "button",
      class: "btn btn-ghost w-full justify-center py-2 text-xs",
      text: "Sign in with Passkey",
    }) as HTMLButtonElement;
    passkeyBtn.addEventListener("click", async () => {
      error.textContent = "";
      passkeyBtn.disabled = true;
      try {
        const opts = await authApi.passkeyLoginBegin(undefined);
        const allowCredentials: PublicKeyCredentialDescriptor[] = opts.allow_credentials.map(
          (id) => ({
            type: "public-key",
            id: b64uToBytes(id),
          }),
        );
        const cred = (await navigator.credentials.get({
          publicKey: {
            challenge: b64uToBytes(opts.challenge),
            rpId: opts.rp_id,
            timeout: 60000,
            userVerification: "preferred",
            ...(allowCredentials.length > 0 ? { allowCredentials } : {}),
          },
        })) as PublicKeyCredential | null;
        if (!cred) {
          throw new Error("Passkey prompt was dismissed");
        }
        const resp = cred.response as AuthenticatorAssertionResponse;
        await authApi.passkeyLoginFinish({
          challenge_id: opts.challenge_id,
          credential_id: bytesToB64u(cred.rawId),
          client_data_json: bytesToB64u(resp.clientDataJSON),
          authenticator_data: bytesToB64u(resp.authenticatorData),
          signature: bytesToB64u(resp.signature),
        });
        startShell();
      } catch (err) {
        error.textContent = friendlyPasskeyError(err);
        passkeyBtn.disabled = false;
      }
    });
    body.append(passkeyBtn);
  } else {
    body.append(
      el("div", {
        class: "text-[11px] text-neutral-500",
        text: "Passkeys are available over HTTPS (https://stack.omaritani.dev) or localhost.",
      }),
    );
  }

  app.replaceChildren(card);
  input.focus();
}

function renderGateMessage(title: string, detail: string): void {
  const { card, body } = gateCard(title, detail);
  const retry = button("Retry", "gate-submit", () => location.reload());
  body.append(retry);
  app.replaceChildren(card);
}

// ---------------------------------------------------------------------------
// ---------------------------------------------------------------------------
// Shell
// ---------------------------------------------------------------------------

const ICONS: Record<string, string> = {
  system: `<svg class="size-4 shrink-0" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect width="20" height="14" x="2" y="3" rx="2"/><line x1="8" x2="16" y1="21" y2="21"/><line x1="12" x2="12" y1="17" y2="21"/></svg>`,
  containers: `<svg class="size-4 shrink-0" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 8a2 2 0 0 0-1-1.73l-7-4a2 2 0 0 0-2 0l-7 4A2 2 0 0 0 3 8v8a2 2 0 0 0 1 1.73l7 4a2 2 0 0 0 2 0l7-4A2 2 0 0 0 21 16Z"/><path d="m3.3 7 8.7 5 8.7-5"/><path d="M12 22V12"/></svg>`,
  apps: `<svg class="size-4 shrink-0" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect width="7" height="7" x="3" y="3" rx="1"/><rect width="7" height="7" x="14" y="3" rx="1"/><rect width="7" height="7" x="14" y="14" rx="1"/><rect width="7" height="7" x="3" y="14" rx="1"/></svg>`,
  virtualization: `<svg class="size-4 shrink-0" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect width="16" height="16" x="4" y="4" rx="2"/><rect width="6" height="6" x="9" y="9" rx="1"/><path d="M15 2v2"/><path d="M15 20v2"/><path d="M2 15h2"/><path d="M2 9h2"/><path d="M20 15h2"/><path d="M20 9h2"/><path d="M9 2v2"/><path d="M9 20v2"/></svg>`,
  files: `<svg class="size-4 shrink-0" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M20 20a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-7.9a2 2 0 0 1-1.69-.9L9.6 3.9A2 2 0 0 0 8 3H4a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2Z"/></svg>`,
  storage: `<svg class="size-4 shrink-0" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><line x1="22" x2="2" y1="12" y2="12"/><path d="M5.45 5.11 2 12v6a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2v-6l-3.45-6.89A2 2 0 0 0 16.76 4H7.24a2 2 0 0 0-1.79 1.11z"/><line x1="6" x2="6.01" y1="16" y2="16"/><line x1="10" x2="10.01" y1="16" y2="16"/></svg>`,
  shares: `<svg class="size-4 shrink-0" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="18" cy="5" r="3"/><circle cx="6" cy="12" r="3"/><circle cx="18" cy="19" r="3"/><line x1="8.59" x2="15.42" y1="13.51" y2="17.49"/><line x1="15.41" x2="8.59" y1="6.51" y2="10.49"/></svg>`,
  backups: `<svg class="size-4 shrink-0" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M3 12a9 9 0 1 0 9-9 9.75 9.75 0 0 0-6.74 2.74L3 8"/><path d="M3 3v5h5"/><path d="M12 7v5l4 2"/></svg>`,
  network: `<svg class="size-4 shrink-0" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="10"/><path d="M12 2a14.5 14.5 0 0 0 0 20 14.5 14.5 0 0 0 0-20"/><path d="M2 12h20"/></svg>`,
  vpn: `<svg class="size-4 shrink-0" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10"/><path d="m9 12 2 2 4-4"/></svg>`,
  logs: `<svg class="size-4 shrink-0" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><polyline points="14 2 14 8 20 8"/><line x1="16" x2="8" y1="13" y2="13"/><line x1="16" x2="8" y1="17" y2="17"/></svg>`,
  terminal: `<svg class="size-4 shrink-0" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="4 17 10 11 4 5"/><line x1="12" x2="20" y1="19" y2="19"/></svg>`,
  tasks: `<svg class="size-4 shrink-0" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="m9 11 3 3L22 4"/><path d="M21 12v7a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h11"/></svg>`,
  alerts: `<svg class="size-4 shrink-0" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M6 8a6 6 0 0 1 12 0c0 7 3 9 3 9H3s3-2 3-9"/><path d="M10.3 21a1.94 1.94 0 0 0 3.4 0"/></svg>`,
  developer: `<svg class="size-4 shrink-0" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="16 18 22 12 16 6"/><polyline points="8 6 2 12 8 18"/></svg>`,
  services: `<svg class="size-4 shrink-0" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect width="8" height="8" x="2" y="2" rx="2"/><path d="M14 2c1.1 0 2 .9 2 2v4c0 1.1-.9 2-2 2"/><path d="M20 2c1.1 0 2 .9 2 2v4c0 1.1-.9 2-2 2"/><rect width="8" height="8" x="2" y="14" rx="2"/><path d="M14 14c1.1 0 2 .9 2 2v4c0 1.1-.9 2-2 2"/><path d="M20 14c1.1 0 2 .9 2 2v4c0 1.1-.9 2-2 2"/></svg>`,
  users: `<svg class="size-4 shrink-0" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2"/><circle cx="9" cy="7" r="4"/><path d="M22 21v-2a4 4 0 0 0-3-3.87"/><path d="M16 3.13a4 4 0 0 1 0 7.75"/></svg>`,
  settings: `<svg class="size-4 shrink-0" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12.22 2h-.44a2 2 0 0 0-2 2v.18a2 2 0 0 1-1 1.73l-.43.25a2 2 0 0 1-2 0l-.15-.08a2 2 0 0 0-2.73.73l-.22.38a2 2 0 0 0 .73 2.73l.15.1a2 2 0 0 1 1 1.72v.51a2 2 0 0 1-1 1.74l-.15.09a2 2 0 0 0-.73 2.73l.22.38a2 2 0 0 0 2.73.73l.15-.08a2 2 0 0 1 2 0l.43.25a2 2 0 0 1 1 1.73V20a2 2 0 0 0 2 2h.44a2 2 0 0 0 2-2v-.18a2 2 0 0 1 1-1.73l.43-.25a2 2 0 0 1 2 0l.15.08a2 2 0 0 0 2.73-.73l.22-.39a2 2 0 0 0-.73-2.73l-.15-.08a2 2 0 0 1-1-1.74v-.5a2 2 0 0 1 1-1.74l.15-.09a2 2 0 0 0 .73-2.73l-.22-.38a2 2 0 0 0-2.73-.73l-.15.08a2 2 0 0 1-2 0l-.43-.25a2 2 0 0 1-1-1.73V4a2 2 0 0 0-2-2z"/><circle cx="12" cy="12" r="3"/></svg>`,
};

/** Nav items read as legend lines on a panel: quiet, thin, and lit when open. */
const NAV_IDLE =
  "group relative flex items-center gap-2.5 rounded-[7px] px-2 py-1.5 text-left text-[12px] text-neutral-400 transition-colors duration-130 hover:bg-white/[0.035] hover:text-neutral-100";
const NAV_ACTIVE =
  "group relative flex items-center gap-2.5 rounded-[7px] bg-emerald-500/[0.12] px-2 py-1.5 text-left text-[12px] font-medium text-emerald-200 before:absolute before:left-0 before:top-1.5 before:bottom-1.5 before:w-[2px] before:rounded-full before:bg-emerald-400";

function startShell(): void {
  if (shellStarted) {
    return;
  }
  shellStarted = true;

  app.innerHTML = `
<div class="relative flex h-[100dvh] bg-neutral-950 overflow-hidden">
  <div data-ref="backdrop" class="fixed inset-0 z-30 hidden bg-black/60 backdrop-blur-[1px] md:hidden"></div>
  <aside data-ref="sidebar" class="fixed inset-0 z-40 flex w-full -translate-x-full shrink-0 flex-col border-r border-neutral-800 bg-neutral-900 transition-[width,transform] duration-200 ease-out md:static md:inset-auto md:w-56 md:translate-x-0">
    <div data-ref="sidehead" class="flex h-[42px] items-center gap-2 border-b border-neutral-800 px-3">
      <span data-ref="brand" class="flex min-w-0 flex-1 items-center gap-2 truncate text-[11px] font-semibold uppercase tracking-[0.18em] text-neutral-100">${brandMark(17)}<span class="truncate">stack<span class="text-emerald-400">·</span>stack</span></span>
      <button data-ref="collapse" type="button" class="side-toggle hidden md:inline-flex" title="Collapse sidebar" aria-label="Collapse sidebar">
        <svg data-ref="collapse-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" class="size-4"><path d="m15 18-6-6 6-6"/></svg>
      </button>
      <button data-ref="mobile-close" type="button" class="side-toggle inline-flex md:hidden" title="Close menu" aria-label="Close menu">
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" class="size-4"><path d="M18 6 6 18"/><path d="m6 6 12 12"/></svg>
      </button>
    </div>
    <nav data-ref="nav" class="flex min-h-0 flex-1 flex-col gap-4 overflow-y-auto px-3 py-4 md:px-1.5 md:py-3"></nav>
  </aside>
  <div class="flex min-w-0 flex-1 flex-col">
    <header class="z-20 flex h-[42px] items-center gap-2 border-b border-neutral-800 bg-neutral-900 px-2.5 sm:px-4">
      <div class="flex min-w-0 flex-1 items-center gap-2">
        <button data-ref="mobile-menu" type="button" class="side-toggle inline-flex md:hidden" title="Open menu" aria-label="Open menu">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" class="size-4"><line x1="4" x2="20" y1="6" y2="6"/><line x1="4" x2="20" y1="12" y2="12"/><line x1="4" x2="20" y1="18" y2="18"/></svg>
        </button>
        <span data-ref="host" class="truncate text-[12px] font-semibold text-neutral-200">—</span>
        <span class="flex shrink-0 items-center gap-1.5 rounded-md border border-neutral-800 bg-neutral-950/60 px-2 py-0.5">
          <span data-ref="dot" class="lamp"></span>
          <span data-ref="link" class="text-[11px] font-medium text-neutral-400">connecting</span>
        </span>
        <span data-ref="uptime" class="tabular hidden shrink-0 text-[11px] text-neutral-400 sm:inline">up —</span>
      </div>
      <span data-ref="actions" class="flex shrink-0 items-center gap-1.5 sm:gap-2.5">
        <span data-ref="clock" class="tabular hidden text-[11px] text-neutral-500 lg:inline"></span>
        <span data-ref="version" class="hidden text-[11px] text-neutral-600 lg:inline"></span>
        <span data-ref="userbadge" class="hidden items-center rounded-md border border-neutral-800 px-1.5 py-0.5 text-[10px] text-neutral-400 tabular sm:inline-flex"></span>
        <button data-ref="logout" type="button" class="rounded-md border border-neutral-800 px-2 py-0.5 text-[11px] font-medium text-neutral-400 transition-colors duration-150 hover:border-rose-900 hover:bg-rose-950/40 hover:text-rose-400">Sign out</button>
      </span>
    </header>
    <main data-ref="view" class="min-h-0 flex-1 overflow-auto bg-neutral-950"></main>
  </div>
</div>
`;

  const tl = new Telemetry(setLinkState);
  telemetry = tl;

  const ref = <T extends Element>(name: string): T => must<T>(`[data-ref="${name}"]`, app);
  const hostEl = ref<HTMLElement>("host");
  const uptimeEl = ref<HTMLElement>("uptime");
  const versionEl = ref<HTMLElement>("version");
  const dotEl = ref<HTMLElement>("dot");
  const linkEl = ref<HTMLElement>("link");
  const navEl = ref<HTMLElement>("nav");
  const viewEl = ref<HTMLElement>("view");
  const logoutEl = ref<HTMLButtonElement>("logout");
  const userbadgeEl = ref<HTMLElement>("userbadge");
  const actionsEl = ref<HTMLElement>("actions");
  const sidebarEl = ref<HTMLElement>("sidebar");
  const backdropEl = ref<HTMLElement>("backdrop");
  const mobileMenuEl = ref<HTMLButtonElement>("mobile-menu");
  const mobileCloseEl = ref<HTMLButtonElement>("mobile-close");
  const brandEl = ref<HTMLElement>("brand");
  const headEl = ref<HTMLElement>("sidehead");
  const collapseEl = ref<HTMLButtonElement>("collapse");
  const collapseIconEl = ref<SVGElement>("collapse-icon");

  let mobileDrawerOpen = false;
  const setMobileDrawer = (open: boolean): void => {
    mobileDrawerOpen = open;
    sidebarEl.classList.toggle("-translate-x-full", !open);
    sidebarEl.classList.toggle("translate-x-0", open);
    backdropEl.classList.toggle("hidden", !open);
  };
  mobileMenuEl.addEventListener("click", () => setMobileDrawer(!mobileDrawerOpen));
  mobileCloseEl.addEventListener("click", () => setMobileDrawer(false));
  backdropEl.addEventListener("click", () => setMobileDrawer(false));

  // A wall clock in the global header, the way an OS menu bar has one.
  const clockEl = ref<HTMLElement>("clock");
  const tickClock = (): void => {
    clockEl.textContent = new Date().toLocaleTimeString([], {
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
    });
  };
  tickClock();
  if (clockTimer !== null) {
    window.clearInterval(clockTimer);
  }
  clockTimer = window.setInterval(tickClock, 1000);

  activity = createActivity();
  actionsEl.insertBefore(activity.root, logoutEl);
  activity.start();

  bell = createBell();
  actionsEl.insertBefore(bell.root, logoutEl);
  bell.start();

  logoutEl.addEventListener("click", async () => {
    try {
      await authApi.logout();
    } finally {
      location.reload();
    }
  });

  void authApi.session().then((sess) => {
    if (sess.username) {
      userbadgeEl.textContent = `${sess.username} (${sess.role || "admin"})`;
    }
  });

  // Grouped by what the operator is doing, not by subsystem. Each subsystem
  // keeps one colour, used only on its icon, so the rail is scannable by shape
  // and by hue at the same time.
  const pages: PageDef[] = [
    { id: "system", label: "System", group: "Overview", icon: ICONS.system, color: "text-sky-400", badgeBg: "", badgeBorder: "", create: () => createSystemPage(tl) },
    { id: "containers", label: "Containers", group: "Compute", icon: ICONS.containers, color: "text-blue-400", badgeBg: "", badgeBorder: "", preload: () => import("./pages/containers"), create: () => import("./pages/containers").then((m) => m.createContainersPage()) },
    { id: "virtualization", label: "Virtualization", group: "Compute", icon: ICONS.virtualization, color: "text-violet-400", badgeBg: "", badgeBorder: "", preload: () => import("./pages/virtualization"), create: () => import("./pages/virtualization").then((m) => m.createVirtualizationPage()) },
    { id: "files", label: "Files", group: "Storage", icon: ICONS.files, color: "text-yellow-400", badgeBg: "", badgeBorder: "", preload: () => import("./pages/files"), create: () => import("./pages/files").then((m) => m.createFilesPage()) },
    { id: "storage", label: "Storage", group: "Storage", icon: ICONS.storage, color: "text-teal-400", badgeBg: "", badgeBorder: "", preload: () => import("./pages/storage"), create: () => import("./pages/storage").then((m) => m.createStoragePage()) },
    { id: "shares", label: "Shares", group: "Storage", icon: ICONS.shares, color: "text-indigo-400", badgeBg: "", badgeBorder: "", preload: () => import("./pages/shares"), create: () => import("./pages/shares").then((m) => m.createSharesPage()) },
    { id: "backups", label: "Backups", group: "Storage", icon: ICONS.backups, color: "text-emerald-400", badgeBg: "", badgeBorder: "", preload: () => import("./pages/backups"), create: () => import("./pages/backups").then((m) => m.createBackupsPage()) },
    { id: "network", label: "Network", group: "Network", icon: ICONS.network, color: "text-cyan-400", badgeBg: "", badgeBorder: "", preload: () => import("./pages/network"), create: () => import("./pages/network").then((m) => m.createNetworkPage()) },
    { id: "vpn", label: "VPN", group: "Network", icon: ICONS.vpn, color: "text-rose-400", badgeBg: "", badgeBorder: "", preload: () => import("./pages/vpn"), create: () => import("./pages/vpn").then((m) => m.createVpnPage()) },
    { id: "services", label: "Services", group: "System", icon: ICONS.services, color: "text-amber-400", badgeBg: "", badgeBorder: "", preload: () => import("./pages/services"), create: () => import("./pages/services").then((m) => m.createServicesPage()) },
    { id: "logs", label: "Logs", group: "System", icon: ICONS.logs, color: "text-slate-400", badgeBg: "", badgeBorder: "", preload: () => import("./pages/logs"), create: () => import("./pages/logs").then((m) => m.createLogsPage()) },
    { id: "terminal", label: "Terminal", group: "System", icon: ICONS.terminal, color: "text-emerald-400", badgeBg: "", badgeBorder: "", preload: () => import("./pages/terminal"), create: () => import("./pages/terminal").then((m) => m.createTerminalPage(() => hostEl.textContent ?? "")) },
    { id: "tasks", label: "Tasks", group: "System", icon: ICONS.tasks, color: "text-violet-400", badgeBg: "", badgeBorder: "", preload: () => import("./pages/tasks"), create: () => import("./pages/tasks").then((m) => m.createTasksPage()) },
    { id: "users", label: "Users & RBAC", group: "System", icon: ICONS.users, color: "text-purple-400", badgeBg: "", badgeBorder: "", preload: () => import("./pages/users"), create: () => import("./pages/users").then((m) => m.createUsersPage()) },
    { id: "alerts", label: "Alerts", group: "System", icon: ICONS.alerts, color: "text-amber-400", badgeBg: "", badgeBorder: "", preload: () => import("./pages/alerts"), create: () => import("./pages/alerts").then((m) => m.createAlertsPage()) },
    { id: "developer", label: "Developer", group: "System", icon: ICONS.developer, color: "text-pink-400", badgeBg: "", badgeBorder: "", preload: () => import("./pages/developer"), create: () => import("./pages/developer").then((m) => m.createDeveloperPage()) },
    { id: "settings", label: "Settings", group: "System", icon: ICONS.settings, color: "text-zinc-400", badgeBg: "", badgeBorder: "", preload: () => import("./pages/settings"), create: () => import("./pages/settings").then((m) => m.createSettingsPage()) },
  ];

  const built = new Map<string, PageHandle>();
  const pending = new Map<string, Promise<PageHandle>>();
  const prefetched = new Set<string>();
  const navButtons = new Map<string, HTMLButtonElement>();
  let activeId = "";
  let showToken = 0;

  // Grouped sidebar: a quiet legend per group, separated by a hairline rule.
  // The rules and group names both disappear when the sidebar is collapsed.
  let firstGroup = true;
  for (const group of [...new Set(pages.map((page) => page.group))]) {
    const section = el("div", {
      class: firstGroup ? "flex flex-col gap-0.5" : "flex flex-col gap-0.5 border-t border-neutral-800/70 pt-2",
    });
    firstGroup = false;
    const header = el("span", {
      class: "label-micro px-2 pb-1 pt-1.5 text-[9px]",
      text: group,
    });
    header.setAttribute("data-group-header", "");
    section.append(header);

    for (const def of pages.filter((page) => page.group === group)) {
      const navButton = document.createElement("button");
      navButton.type = "button";
      navButton.title = def.label;
      navButton.className = NAV_IDLE;
      // Each subsystem keeps one colour, carried on its icon only. The label
      // stays neutral so the rail reads as a list, not a rainbow.
      const iconWrap = document.createElement("span");
      iconWrap.className = `flex size-4 shrink-0 items-center justify-center ${def.color || "text-neutral-500"}`;
      iconWrap.setAttribute("data-nav-icon", "");
      iconWrap.innerHTML = def.icon;

      const label = el("span", { class: "truncate", text: def.label });
      label.setAttribute("data-nav-label", "");
      navButton.append(iconWrap, label);
      const warmChunk = (): void => {
        if (!def.preload || prefetched.has(def.id)) return;
        prefetched.add(def.id);
        void def.preload().catch(() => {
          prefetched.delete(def.id);
        });
      };
      navButton.addEventListener("pointerenter", warmChunk, { passive: true });
      navButton.addEventListener("focus", warmChunk, { passive: true });
      navButton.addEventListener("click", () => show(def.id));
      section.append(navButton);
      navButtons.set(def.id, navButton);
    }
    navEl.append(section);
  }

  // Collapse to a rail of icons on desktop; mobile uses full-screen menu overlay.
  let collapsed = localStorage.getItem("stack-stack:sidebar") === "collapsed";
  const applyCollapse = (): void => {
    const narrow = window.innerWidth < 768;
    const iconOnly = !narrow && collapsed;
    sidebarEl.classList.toggle("w-full", narrow);
    sidebarEl.classList.toggle("w-56", !narrow && !iconOnly);
    sidebarEl.classList.toggle("md:w-56", !iconOnly);
    sidebarEl.classList.toggle("w-14", iconOnly);
    sidebarEl.classList.toggle("md:w-14", iconOnly);
    for (const node of navEl.querySelectorAll<HTMLElement>("[data-group-header]")) {
      node.style.display = iconOnly ? "none" : "";
    }
    for (const node of navEl.querySelectorAll<HTMLElement>("[data-nav-label]")) {
      node.style.display = iconOnly ? "none" : "";
    }
    for (const [id, btn] of navButtons.entries()) {
      const isActive = id === activeId;
      btn.className = `${isActive ? NAV_ACTIVE : NAV_IDLE}${iconOnly ? " justify-center px-0" : ""}`;
    }
    for (const node of navEl.querySelectorAll<HTMLElement>("[data-nav-icon]")) {
      node.classList.toggle("size-4", !iconOnly);
      node.classList.toggle("size-[18px]", iconOnly);
    }
    brandEl.style.display = iconOnly ? "none" : "";
    collapseIconEl.style.transform = iconOnly ? "rotate(180deg)" : "";
    collapseEl.title = iconOnly ? "Expand sidebar" : "Collapse sidebar";
    collapseEl.setAttribute("aria-label", collapseEl.title);
    headEl.classList.toggle("justify-center", iconOnly);
  };
  const onResize = (): void => {
    if (window.innerWidth >= 768 && mobileDrawerOpen) {
      setMobileDrawer(false);
    }
    applyCollapse();
  };
  window.addEventListener("resize", onResize);
  collapseEl.addEventListener("click", () => {
    collapsed = !collapsed;
    localStorage.setItem("stack-stack:sidebar", collapsed ? "collapsed" : "expanded");
    applyCollapse();
  });
  applyCollapse();

  function revealPage(handle: PageHandle): void {
    handle.root.style.removeProperty("display");
    handle.root.classList.remove("page-enter");
    void handle.root.offsetWidth;
    handle.root.classList.add("page-enter");
    handle.onShow?.();
  }

  function show(id: string, updateUrl = true): void {
    const resolved = pages.some((page) => page.id === id) ? id : pages[0].id;
    if (mobileDrawerOpen) {
      setMobileDrawer(false);
    }
    if (resolved === activeId) {
      return;
    }
    activeId = resolved;
    const token = ++showToken;

    // 1. Update sidebar navigation and page title immediately for snappy feedback
    const iconOnly = window.innerWidth >= 768 && collapsed;
    for (const [navId, navButton] of navButtons.entries()) {
      const isActive = navId === resolved;
      navButton.className = `${isActive ? NAV_ACTIVE : NAV_IDLE}${iconOnly ? " justify-center px-0" : ""}`;
    }
    const activeDef = pages.find((page) => page.id === resolved);
    const hostSuffix = hostName ? ` · ${hostName}` : "";
    document.title = activeDef ? `${activeDef.label}${hostSuffix} · stack-stack` : "stack-stack";

    if (updateUrl && getSegments()[0] !== resolved) {
      navigatePath([resolved]);
    }

    // 2. Hide previously visible pages and pause their timers/subscriptions
    for (const [pageId, handle] of built.entries()) {
      if (pageId !== resolved && handle.root.style.display !== "none") {
        handle.onHide?.();
        handle.root.style.display = "none";
      }
    }

    // 3. Reveal cached page synchronously or lazily load & mount its chunk once
    const existing = built.get(resolved);
    if (existing) {
      revealPage(existing);
      return;
    }

    if (!activeDef) return;
    let loadPromise = pending.get(resolved);
    if (!loadPromise) {
      loadPromise = Promise.resolve(activeDef.create())
        .then((handle) => {
          handle.root.style.display = "none";
          viewEl.append(handle.root);
          built.set(resolved, handle);
          pending.delete(resolved);
          return handle;
        })
        .catch((err) => {
          pending.delete(resolved);
          throw err;
        });
      pending.set(resolved, loadPromise);
    }

    void loadPromise
      .then((handle) => {
        if (token === showToken && activeId === resolved) {
          revealPage(handle);
        }
      })
      .catch((err) => {
        console.error(`[router] failed to load page "${resolved}"`, err);
        showToast({
          tone: "error",
          title: `Failed to load ${activeDef.label}`,
          message: err instanceof Error ? err.message : "unknown error",
        });
      });
  }

  function idFromUrl(): string {
    const seg = getSegments()[0];
    if (seg === "overview") return pages[0].id;
    return seg || pages[0].id;
  }

  const onUrlChange = (): void => {
    show(idFromUrl(), false);
    emitRouteChange();
  };
  window.addEventListener("popstate", onUrlChange);
  window.addEventListener("hashchange", onUrlChange);

  // Suspend polling and streaming when the browser tab is hidden/minimized
  const onVisibilityChange = (): void => {
    const handle = built.get(activeId);
    if (document.hidden) {
      handle?.onHide?.();
    } else {
      handle?.onShow?.();
    }
  };
  document.addEventListener("visibilitychange", onVisibilityChange);

  shellCleanup?.();
  shellCleanup = () => {
    window.removeEventListener("resize", onResize);
    window.removeEventListener("popstate", onUrlChange);
    window.removeEventListener("hashchange", onUrlChange);
    document.removeEventListener("visibilitychange", onVisibilityChange);
    for (const handle of built.values()) {
      handle.onHide?.();
    }
  };

  // Header telemetry
  let hostName = "";
  function renderHeader(snapshot: Snapshot): void {
    hostName = snapshot.hostname;
    const activeDef = pages.find((page) => page.id === activeId);
    document.title = activeDef
      ? `${activeDef.label} · ${snapshot.hostname} · stack-stack`
      : `${snapshot.hostname} · stack-stack`;
    hostEl.textContent = snapshot.hostname;
    uptimeEl.textContent = `up ${uptime(snapshot.uptime_s)}`;
  }

  // The connection is a status reading, so it is a lamp — one of the only three
  // colours in the interface, and the only place it appears in the chrome.
  function setLinkState(state: LinkState): void {
    linkEl.textContent = state === "polling" ? "polling" : state;
    dotEl.className =
      state === "live"
        ? "lamp lamp-live"
        : state === "connecting" || state === "polling"
          ? "lamp lamp-warn"
          : "lamp lamp-fault";
  }

  tl.onSnapshot(renderHeader);
  void tl.currentSnapshot().then((snapshot) => {
    if (snapshot) {
      renderHeader(snapshot);
    }
  });

  void fetchVersion().then((version) => {
    versionEl.textContent = version;
  });

  show(idFromUrl(), getSegments().length === 0);
  tl.start();
}

// A session that dies mid-use drops the shell and returns to the gate.
window.addEventListener("stack-stack:unauthorized", () => {
  shellCleanup?.();
  shellCleanup = null;
  telemetry?.stop();
  bell?.stop();
  bell = null;
  activity?.stop();
  activity = null;
  if (clockTimer !== null) {
    window.clearInterval(clockTimer);
    clockTimer = null;
  }
  clearToasts();
  shellStarted = false;
  void boot();
});

/**
 * Global error boundary.
 *
 * Anything that escapes a handler — a synchronous throw or an unhandled
 * rejection — is logged in full and surfaced as a red toast, so a crash is
 * never silent.
 */
function installGlobalErrorHandlers(): void {
  window.addEventListener("error", (event) => {
    // Resource-load errors (e.g. a missing image) arrive without an Error and
    // carry a useless "Script error."message; skip those.
    if (!event.error && (!event.message || event.message === "Script error.")) {
      return;
    }
    // Chromium emits a benign notification when ResizeObserver callbacks
    // defer across animation frames; never surface it as a crash banner.
    if (typeof event.message === "string" && event.message.startsWith("ResizeObserver loop")) {
      return;
    }
    const detail =
      event.error instanceof Error ? (event.error.stack ?? event.error.message) : event.message;
    console.error("[Frontend Error]", detail);
    showToast({
      tone: "error",
      title: "A frontend error occurred",
      message: "Check the console for the full stack trace.",
    });
  });

  window.addEventListener("unhandledrejection", (event) => {
    const reason: unknown = event.reason;
    const detail = reason instanceof Error ? (reason.stack ?? reason.message) : String(reason);
    console.error("[Unhandled Rejection]", detail);
    showToast({
      tone: "error",
      title: "An unhandled error occurred",
      message: "Check the console for the full stack trace.",
    });
  });
}

installGlobalErrorHandlers();
void boot();
