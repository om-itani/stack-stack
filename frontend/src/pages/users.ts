/**
 * User Management, RBAC, Two-Factor Authentication (TOTP), Passkeys & Scoped API Keys.
 *
 * Organized into three deep-linked tabs under `/users`:
 *   - `accounts`: manage RBAC accounts, passwords, and admin 2FA/passkey resets
 *   - `security`: enroll personal TOTP 2FA (offline QR + recovery codes) and WebAuthn Passkeys
 *   - `keys`: issue and revoke role-capped Bearer API tokens (`stk_...`)
 */

import { authApi, friendlyPasskeyError, usersApi } from "../api";
import type {
  ApiKeySummary,
  SecurityStateResponse,
  UserRole,
  UserSummary,
} from "../api";
import { getSegments, navigateAndShow, onRouteChange, syncSubRoute } from "../router";
import { showToast } from "../toast";
import {
  badge,
  btn,
  confirmDialog,
  dataTable,
  dropdown,
  el,
  emptyNote,
  field,
  openModal,
  pageHead,
  rowLine,
  tab as tabButton,
  tabBar as createTabBar,
  textInput,
  wizard,
} from "../ui";

export interface PageHandle {
  root: HTMLElement;
  onShow?: () => void;
}

type UsersTab = "accounts" | "security" | "keys";

const ROLE_OPTIONS: { value: UserRole; label: string; hint: string }[] = [
  { value: "admin", label: "Admin", hint: "Full control, including users and disks" },
  { value: "operator", label: "Operator", hint: "Manages containers, VMs and backups" },
  { value: "viewer", label: "Viewer", hint: "Read-only dashboards and logs" },
];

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

function fmtDate(unix: number | null | undefined, empty = "never"): string {
  return unix && unix > 0 ? new Date(unix * 1000).toLocaleString() : empty;
}

export function createUsersPage(): PageHandle {
  const root = el("div", { class: "flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto p-4" });

  const head = pageHead("Users & RBAC", "");
  const status = head.sub;

  const reloadBtn = btn("Refresh", () => void load(), "ghost");
  const auditLinkBtn = btn("Audit log →", () => navigateAndShow(["logs", "audit"]), "ghost");
  const addUserBtn = btn("+ Add user", () => openAddUserWizard(), "primary");
  head.actions.append(auditLinkBtn, reloadBtn, addUserBtn);

  // Tab bar
  const segs = getSegments();
  let activeTab: UsersTab =
    segs[0] === "users" && (segs[1] === "security" || segs[1] === "keys" || segs[1] === "accounts")
      ? segs[1]
      : "accounts";

  const tabBar = createTabBar();
  const accountsTabBtn = tabButton("Accounts", activeTab === "accounts", () => setTab("accounts"));
  const securityTabBtn = tabButton("2FA & Passkeys", activeTab === "security", () => setTab("security"));
  const keysTabBtn = tabButton("API Keys", activeTab === "keys", () => setTab("keys"));
  tabBar.append(accountsTabBtn, securityTabBtn, keysTabBtn);

  const panelWrap = el("div", { class: "flex flex-col gap-3" });
  root.append(head.root, tabBar, panelWrap);

  let currentUsername = "";
  let currentUserRole: UserRole = "admin";
  let users: UserSummary[] = [];
  let securityState: SecurityStateResponse | null = null;
  let apiKeys: ApiKeySummary[] = [];
  let revealedTokenBanner: { name: string; token: string } | null = null;

  function isAdmin(): boolean {
    return currentUserRole === "admin";
  }

  function isReadOnly(): boolean {
    return currentUserRole === "viewer";
  }

  function setTab(next: UsersTab, pushUrl = true): void {
    activeTab = next;
    if (pushUrl) {
      syncSubRoute("users", [next]);
    }
    syncTabs();
    renderCurrentTab();
  }

  onRouteChange((segments) => {
    if (segments[0] !== "users") return;
    const sub = segments[1];
    const target: UsersTab =
      sub === "security" || sub === "keys" || sub === "accounts" ? sub : "accounts";
    if (target !== activeTab) {
      activeTab = target;
      syncTabs();
      renderCurrentTab();
    }
  });

  function syncTabs(): void {
    accountsTabBtn.setAttribute("aria-selected", activeTab === "accounts" ? "true" : "false");
    securityTabBtn.setAttribute("aria-selected", activeTab === "security" ? "true" : "false");
    keysTabBtn.setAttribute("aria-selected", activeTab === "keys" ? "true" : "false");
    addUserBtn.style.display = activeTab === "accounts" && isAdmin() ? "" : "none";
  }

  function renderCurrentTab(): void {
    if (activeTab === "security") {
      renderSecurityTab();
    } else if (activeTab === "keys") {
      renderKeysTab();
    } else {
      renderAccountsTab();
    }
  }

  // --- Tab 1: Accounts ---------------------------------------------------

  function renderAccountsTab(): void {
    panelWrap.replaceChildren();

    const roleBanner = el("details", { class: "acc" });
    roleBanner.append(
      el("summary", { class: "acc-head" }, [
        el("span", { class: "acc-title", text: "What each role can do" }),
        el("span", { class: "acc-chevron", text: "▾" }),
      ]),
      el("div", { class: "acc-body grid grid-cols-1 gap-3 text-xs md:grid-cols-3" }, [
        roleCard("Admin", "text-purple-400", "Full system control: manages users, disks, network, VMs, and recovery."),
        roleCard("Operator", "text-emerald-400", "Manages containers, VMs, snapshots & backups. Blocked from users, network & disk format."),
        roleCard("Viewer", "text-neutral-400", "Strict read-only access to metrics, dashboards, and logs."),
      ]),
    );
    panelWrap.append(roleBanner);

    const card = el("section", { class: "panel flex flex-col p-4" });
    if (!isAdmin()) {
      card.append(
        emptyNote("Only admins can list or modify other accounts. Use the 2FA & Passkeys or API Keys tabs for your own account."),
      );
      panelWrap.append(card);
      return;
    }

    if (users.length === 0) {
      card.append(emptyNote("No users registered yet."));
      panelWrap.append(card);
      return;
    }

    const table = dataTable();
    const thead = el("thead");
    thead.append(
      el("tr", {}, [
        el("th", { text: "Username" }),
        el("th", { text: "Role" }),
        el("th", { text: "2FA & Passkeys" }),
        el("th", { text: "Created" }),
        el("th", { class: "text-right", text: "Actions" }),
      ]),
    );

    const tbody = document.createElement("tbody");
    for (const user of users) {
      const nameCell = el("td", { class: "font-mono text-neutral-200" }, [el("span", { text: user.username })]);
      if (user.username === currentUsername) {
        nameCell.append(
          el("span", {
            class: "ml-2 rounded bg-white/10 px-1.5 py-0.5 font-sans text-[10px] text-neutral-300",
            text: "you",
          }),
        );
      }

      const secCell = el("td", {});
      const secWrap = el("div", { class: "inline-flex flex-wrap items-center gap-1" });
      secWrap.append(badge(user.totp_enabled ? "2FA on" : "no 2FA", user.totp_enabled ? "ok" : "muted"));
      if ((user.passkey_count ?? 0) > 0) {
        secWrap.append(
          badge(
            `${user.passkey_count} passkey${user.passkey_count === 1 ? "" : "s"}`,
            "info",
          ),
        );
      }
      secCell.append(secWrap);

      const createdCell = el("td", {
        class: "tabular text-[11px] text-neutral-400",
        text: user.created_at > 0 ? new Date(user.created_at * 1000).toLocaleString() : "Initial setup",
      });

      const actionsCell = el("td", { class: "text-right" });
      const group = el("div", { class: "inline-flex flex-wrap items-center justify-end gap-1" });
      group.append(
        btn("Edit", () => openUserWizard(user), "ghost", true),
        btn("Reset password", () => openPasswordResetWizard(user.username), "ghost", true),
      );
      if (user.totp_enabled && user.username !== currentUsername) {
        group.append(btn("Disable 2FA", () => void adminResetTotp(user.username), "ghost", true));
      }
      if ((user.passkey_count ?? 0) > 0 && user.username !== currentUsername) {
        group.append(
          btn("Clear passkeys", () => void adminResetPasskeys(user.username), "ghost", true),
        );
      }
      const deleteBtn = btn("Delete", () => void deleteUser(user), "ghost", true);
      if (user.username === currentUsername) {
        deleteBtn.disabled = true;
      }
      group.append(deleteBtn);
      actionsCell.append(group);

      tbody.append(el("tr", {}, [nameCell, el("td", {}, [roleBadge(user.role)]), secCell, createdCell, actionsCell]));
    }

    table.append(thead, tbody);
    card.append(table);
    panelWrap.append(card);
  }

  // --- Tab 2: 2FA & Passkeys ---------------------------------------------

  function renderSecurityTab(): void {
    panelWrap.replaceChildren();
    if (!securityState) {
      panelWrap.append(emptyNote("Loading personal security settings…"));
      return;
    }

    // Card A: TOTP Authenticator 2FA
    const totpSection = el("section", { class: "panel flex flex-col gap-3 p-4" });
    const totpBtn = securityState.totp_enabled
      ? btn("Disable 2FA", () => openDisableTotpModal(), "danger", true)
      : btn("Enable 2FA", () => void openEnrollTotpModal(), "primary", true);
    totpBtn.disabled = isReadOnly();

    totpSection.append(
      el("div", { class: "flex items-center justify-between gap-2" }, [
        el("div", { class: "flex flex-col" }, [
          el("h3", { class: "text-xs font-semibold text-neutral-100", text: "Two-Factor Authentication (TOTP)" }),
          el("p", {
            class: "text-[11px] text-neutral-400",
            text: "Use 1Password, Google Authenticator, or any TOTP app for login verification.",
          }),
        ]),
        badge(securityState.totp_enabled ? "enabled" : "off", securityState.totp_enabled ? "ok" : "muted"),
      ]),
      rowLine({
        name: securityState.totp_enabled ? "Authenticator app active" : "Not configured",
        sub: securityState.totp_enabled
          ? "Required after entering your password on sign-in."
          : "Add an authenticator code + 8 offline recovery codes.",
        actions: [totpBtn],
      }),
    );

    // Card B: WebAuthn Passkeys
    const passkeySection = el("section", { class: "panel flex flex-col gap-3 p-4" });
    const secureCtx = window.isSecureContext && "PublicKeyCredential" in window;
    const addPkBtn = btn("+ Register passkey", () => openAddPasskeyModal(), "primary", true);
    addPkBtn.disabled = !secureCtx || isReadOnly();

    passkeySection.append(
      el("div", { class: "flex items-center justify-between gap-2" }, [
        el("div", { class: "flex flex-col" }, [
          el("h3", { class: "text-xs font-semibold text-neutral-100", text: "Passkeys (WebAuthn)" }),
          el("p", {
            class: "text-[11px] text-neutral-400",
            text: "Sign in with 1 click using 1Password, Windows Hello, Touch ID, or Face ID.",
          }),
        ]),
        addPkBtn,
      ]),
    );

    if (!secureCtx) {
      passkeySection.append(
        emptyNote("Passkey registration requires HTTPS (e.g. https://stack.omaritani.dev) or localhost."),
      );
    }

    if (securityState.passkeys.length === 0) {
      passkeySection.append(emptyNote("No passkeys registered for your account yet."));
    } else {
      for (const pk of securityState.passkeys) {
        const delBtn = btn("Remove", () => void deleteMyPasskey(pk.id, pk.label), "danger", true);
        delBtn.disabled = isReadOnly();
        passkeySection.append(
          rowLine({
            name: pk.label,
            sub: `Added ${fmtDate(pk.created_at)} · Last used ${fmtDate(pk.last_used_at)}`,
            actions: [delBtn],
          }),
        );
      }
    }

    panelWrap.append(totpSection, passkeySection);
  }

  // --- Tab 3: Scoped API Keys --------------------------------------------

  function renderKeysTab(): void {
    panelWrap.replaceChildren();

    if (revealedTokenBanner) {
      const tok = revealedTokenBanner;
      const revealBox = el("div", {
        class: "flex flex-col gap-2 rounded-lg border border-emerald-500/40 bg-emerald-500/10 p-3 text-xs",
      });
      revealBox.append(
        el("div", {
          class: "font-semibold text-emerald-300",
          text: `API key "${tok.name}" created — copy it now (it will not be shown again):`,
        }),
        el("div", {
          class: "flex flex-wrap items-center gap-2",
        }, [
          el("code", {
            class: "flex-1 break-all rounded bg-black/40 px-2.5 py-1.5 font-mono text-[11px] text-neutral-100",
            text: tok.token,
          }),
          btn("Copy token", () => {
            void navigator.clipboard.writeText(tok.token);
            showToast({ title: "API token copied", tone: "ok" });
          }, "primary", true),
          btn("Dismiss", () => {
            revealedTokenBanner = null;
            renderKeysTab();
          }, "ghost", true),
        ]),
        el("div", {
          class: "font-mono text-[11px] text-neutral-400",
          text: `Example: curl -H "Authorization: Bearer ${tok.token}" https://${location.host}/api/system/snapshot`,
        }),
      );
      panelWrap.append(revealBox);
    }

    const card = el("section", { class: "panel flex flex-col gap-3 p-4" });
    const createBtn = btn("+ Create API key", () => openCreateKeyModal(), "primary", true);
    createBtn.disabled = isReadOnly();

    card.append(
      el("div", { class: "flex items-center justify-between gap-2" }, [
        el("div", { class: "flex flex-col" }, [
          el("h3", { class: "text-xs font-semibold text-neutral-100", text: "Scoped Bearer API Keys" }),
          el("p", {
            class: "text-[11px] text-neutral-400",
            text: "Use `Authorization: Bearer stk_...` for scripts, cron jobs, or Home Assistant.",
          }),
        ]),
        createBtn,
      ]),
    );

    if (apiKeys.length === 0) {
      card.append(emptyNote("No API keys created yet."));
    } else {
      const table = dataTable();
      table.append(
        el("thead", {}, [
          el("tr", {}, [
            el("th", { text: "Name" }),
            el("th", { text: "Prefix" }),
            el("th", { text: "Scope" }),
            el("th", { text: "Owner" }),
            el("th", { text: "Expires" }),
            el("th", { text: "Last used" }),
            el("th", { class: "text-right", text: "Actions" }),
          ]),
        ]),
      );
      const tbody = document.createElement("tbody");
      for (const k of apiKeys) {
        const revBtn = btn("Revoke", () => void revokeKey(k.id, k.name), "danger", true);
        revBtn.disabled = isReadOnly();
        tbody.append(
          el("tr", {}, [
            el("td", { class: "font-medium text-neutral-200", text: k.name }),
            el("td", { class: "font-mono text-[11px] text-neutral-400", text: `${k.prefix}…` }),
            el("td", {}, [roleBadge(k.role)]),
            el("td", { class: "font-mono text-[11px] text-neutral-400", text: k.owner }),
            el("td", {
              class: "tabular text-[11px] text-neutral-400",
              text: k.expires_at ? fmtDate(k.expires_at) : "Never",
            }),
            el("td", {
              class: "tabular text-[11px] text-neutral-400",
              text: fmtDate(k.last_used_at),
            }),
            el("td", { class: "text-right" }, [revBtn]),
          ]),
        );
      }
      table.append(tbody);
      card.append(table);
    }

    panelWrap.append(card);
  }

  // --- Modals & Actions --------------------------------------------------

  async function openEnrollTotpModal(): Promise<void> {
    try {
      const data = await authApi.totpBegin();
      let code = "";
      const errBox = el("div", { class: "min-h-4 text-xs text-rose-400" });

      const qrWrap = el("div", { class: "flex flex-col items-center gap-2 py-1" });
      if (data.qr_svg) {
        qrWrap.innerHTML = data.qr_svg;
      }
      const codeInput = textInput("", (v) => { code = v.trim(); }, {
        class: "w-full font-mono tracking-widest",
        placeholder: "6-digit code",
      });

      const modal = openModal("Enable Two-Factor Authentication", "max-w-md");
      modal.body.append(
        el("p", {
          class: "text-xs text-neutral-400",
          text: "Scan this QR code in 1Password or any TOTP app, or copy the setup secret below, then enter a 6-digit code to activate.",
        }),
        qrWrap,
        rowLine({
          name: "Manual Secret",
          sub: data.secret,
          actions: [
            btn("Copy", () => {
              void navigator.clipboard.writeText(data.secret);
              showToast({ title: "Secret copied", tone: "ok" });
            }, "ghost", true),
          ],
        }),
        field("Verification code", codeInput),
        errBox,
        el("div", { class: "flex justify-end gap-2 border-t border-[var(--line)] pt-3" }, [
          btn("Cancel", () => modal.close(), "ghost"),
          btn("Activate 2FA", async () => {
            errBox.textContent = "";
            try {
              const res = await authApi.totpConfirm(code);
              modal.close();
              openRecoveryCodesModal(res.recovery_codes);
              await load();
            } catch (err) {
              errBox.textContent = errorText(err);
            }
          }, "primary"),
        ]),
      );
    } catch (err) {
      showToast({ title: errorText(err), tone: "error" });
    }
  }

  function openRecoveryCodesModal(codes: string[]): void {
    const grid = el("div", {
      class: "grid grid-cols-2 gap-1.5 rounded-lg border border-white/10 bg-black/30 p-3 font-mono text-xs text-neutral-100",
    });
    for (const c of codes) {
      grid.append(el("div", { text: c }));
    }
    const modal = openModal("Save your recovery codes", "max-w-md");
    modal.body.append(
      el("p", {
        class: "text-xs text-neutral-400",
        text: "Store these 8 single-use recovery codes somewhere safe (like 1Password). Each code can sign you in once if you lose your authenticator.",
      }),
      grid,
      el("div", { class: "flex justify-end gap-2 border-t border-[var(--line)] pt-3" }, [
        btn("Copy all", () => {
          void navigator.clipboard.writeText(codes.join("\n"));
          showToast({ title: "Recovery codes copied", tone: "ok" });
        }, "ghost"),
        btn("Done", () => modal.close(), "primary"),
      ]),
    );
  }

  function openDisableTotpModal(): void {
    let pass = "";
    const errBox = el("div", { class: "min-h-4 text-xs text-rose-400" });
    const modal = openModal("Disable Two-Factor Authentication", "max-w-sm");
    modal.body.append(
      el("p", {
        class: "text-xs text-neutral-400",
        text: "Confirm your current account password to turn off TOTP 2FA.",
      }),
      field("Password", textInput("", (v) => { pass = v; }, { type: "password", class: "w-full" })),
      errBox,
      el("div", { class: "flex justify-end gap-2 border-t border-[var(--line)] pt-3" }, [
        btn("Cancel", () => modal.close(), "ghost"),
        btn("Disable 2FA", async () => {
          errBox.textContent = "";
          try {
            await authApi.totpDisable(pass);
            modal.close();
            showToast({ title: "2FA disabled", tone: "ok" });
            await load();
          } catch (err) {
            errBox.textContent = friendlyPasskeyError(err);
          }
        }, "danger"),
      ]),
    );
  }

  function openAddPasskeyModal(): void {
    let label = "Mac / PC Passkey";
    const errBox = el("div", { class: "min-h-4 text-xs text-rose-400" });
    const modal = openModal("Register Passkey", "max-w-sm");
    modal.body.append(
      el("p", {
        class: "text-xs text-neutral-400",
        text: "Give this passkey a name, then approve the browser prompt (1Password, Windows Hello, Touch ID).",
      }),
      field("Passkey name", textInput(label, (v) => { label = v.trim(); }, { class: "w-full" })),
      errBox,
      el("div", { class: "flex justify-end gap-2 border-t border-[var(--line)] pt-3" }, [
        btn("Cancel", () => modal.close(), "ghost"),
        btn("Continue", async () => {
          errBox.textContent = "";
          try {
            const opts = await authApi.passkeyRegisterBegin(label || "Passkey");
            const cred = (await navigator.credentials.create({
              publicKey: {
                challenge: b64uToBytes(opts.challenge),
                rp: { id: opts.rp_id, name: opts.rp_name },
                user: {
                  id: new TextEncoder().encode(opts.user_id),
                  name: opts.user_name,
                  displayName: opts.user_name,
                },
                pubKeyCredParams: [
                  { type: "public-key", alg: -7 },
                  { type: "public-key", alg: -257 },
                ],
                authenticatorSelection: {
                  residentKey: "preferred",
                  userVerification: "preferred",
                },
                excludeCredentials: opts.exclude_credentials.map((id) => ({
                  type: "public-key",
                  id: b64uToBytes(id),
                })),
                timeout: 60000,
                attestation: "none",
              },
            })) as PublicKeyCredential | null;
            if (!cred) {
              throw new Error("Passkey creation canceled");
            }
            const resp = cred.response as AuthenticatorAttestationResponse;
            await authApi.passkeyRegisterFinish({
              challenge_id: opts.challenge_id,
              label: label || "Passkey",
              client_data_json: bytesToB64u(resp.clientDataJSON),
              attestation_object: bytesToB64u(resp.attestationObject),
            });
            modal.close();
            showToast({ title: "Passkey registered", tone: "ok" });
            await load();
          } catch (err) {
            errBox.textContent = friendlyPasskeyError(err);
          }
        }, "primary"),
      ]),
    );
  }

  async function deleteMyPasskey(id: string, label: string): Promise<void> {
    const ok = await confirmDialog({
      title: "Remove passkey",
      message: `Remove passkey "${label}" from your account?`,
      confirmLabel: "Remove",
      danger: true,
    });
    if (!ok) return;
    try {
      await authApi.passkeyDelete(id);
      showToast({ title: "Passkey removed", tone: "ok" });
      await load();
    } catch (err) {
      showToast({ title: errorText(err), tone: "error" });
    }
  }

  function openCreateKeyModal(): void {
    let name = "";
    let role: UserRole = currentUserRole === "admin" ? "operator" : currentUserRole;
    let ttlDays: number | null = 90;
    const errBox = el("div", { class: "min-h-4 text-xs text-rose-400" });

    const allowedRoles = ROLE_OPTIONS.filter((r) => {
      if (currentUserRole === "admin") return true;
      if (currentUserRole === "operator") return r.value !== "admin";
      return r.value === "viewer";
    });
    const rolePicker = dropdown(
      role,
      allowedRoles.map((r) => ({ value: r.value, label: r.label, hint: r.hint })),
      (v) => { role = v as UserRole; },
      "Select role scope…",
    );
    const expiryPicker = dropdown(
      "90",
      [
        { value: "30", label: "30 days", hint: "Short-lived automation token" },
        { value: "90", label: "90 days", hint: "Recommended default rotation" },
        { value: "365", label: "1 year", hint: "Long-lived service integration" },
        { value: "0", label: "Never expires", hint: "Rotate manually" },
      ],
      (v) => {
        const n = Number(v);
        ttlDays = n > 0 ? n : null;
      },
      "Select expiration…",
    );

    const modal = openModal("Create Scoped API Key", "max-w-md");
    modal.body.append(
      field("Key Name", textInput("", (v) => { name = v.trim(); }, {
        class: "w-full",
        placeholder: "e.g. Home Assistant, Backup Cron, Monitoring",
      })),
      field("Permission Scope", rolePicker.root, "Cannot exceed your own account role."),
      field("Expiration", expiryPicker.root),
      errBox,
      el("div", { class: "flex justify-end gap-2 border-t border-[var(--line)] pt-3" }, [
        btn("Cancel", () => modal.close(), "ghost"),
        btn("Generate API key", async () => {
          errBox.textContent = "";
          if (!name) {
            errBox.textContent = "Key name is required";
            return;
          }
          try {
            const res = await authApi.apiKeysCreate({ name, role, ttl_days: ttlDays });
            revealedTokenBanner = { name: res.key.name, token: res.token };
            modal.close();
            await load();
          } catch (err) {
            errBox.textContent = friendlyPasskeyError(err);
          }
        }, "primary"),
      ]),
    );
  }

  async function revokeKey(id: string, name: string): Promise<void> {
    const ok = await confirmDialog({
      title: "Revoke API key",
      message: `Revoke "${name}"? Any script using this token will immediately lose access.`,
      confirmLabel: "Revoke",
      danger: true,
    });
    if (!ok) return;
    try {
      await authApi.apiKeysRevoke(id);
      showToast({ title: `API key "${name}" revoked`, tone: "ok" });
      await load();
    } catch (err) {
      showToast({ title: errorText(err), tone: "error" });
    }
  }

  async function adminResetTotp(username: string): Promise<void> {
    const ok = await confirmDialog({
      title: "Disable user's 2FA",
      message: `Remove TOTP 2FA from "${username}" so they can sign in with password only?`,
      confirmLabel: "Disable 2FA",
      danger: true,
    });
    if (!ok) return;
    try {
      await usersApi.disableTotp(username);
      showToast({ title: `2FA disabled for ${username}`, tone: "ok" });
      await load();
    } catch (err) {
      showToast({ title: errorText(err), tone: "error" });
    }
  }

  async function adminResetPasskeys(username: string): Promise<void> {
    const ok = await confirmDialog({
      title: "Clear user's passkeys",
      message: `Remove all registered passkeys from "${username}"?`,
      confirmLabel: "Clear passkeys",
      danger: true,
    });
    if (!ok) return;
    try {
      await usersApi.clearPasskeys(username);
      showToast({ title: `Passkeys cleared for ${username}`, tone: "ok" });
      await load();
    } catch (err) {
      showToast({ title: errorText(err), tone: "error" });
    }
  }

  function roleBadge(role: UserRole): HTMLElement {
    const tone = role === "admin" ? "info" : role === "operator" ? "ok" : "muted";
    const label = ROLE_OPTIONS.find((option) => option.value === role)?.label ?? role;
    return badge(label, tone);
  }

  async function deleteUser(user: UserSummary): Promise<void> {
    const confirmed = await confirmDialog({
      title: "Delete user",
      message:
        `The account “${user.username}” will be removed permanently along with its API keys. This cannot be undone.`,
      confirmLabel: "Delete account",
      danger: true,
    });
    if (!confirmed) return;
    try {
      await usersApi.delete(user.username);
      showToast({ title: `User ${user.username} deleted`, tone: "ok" });
      await load();
    } catch (err) {
      showToast({ title: errorText(err), tone: "error" });
    }
  }

  function openUserWizard(user: UserSummary): void {
    let role = user.role;
    const failure = el("div", { class: "min-h-4 text-[11px] text-rose-400" });

    wizard(
      `Edit ${user.username}`,
      [
        {
          title: "Role",
          description:
            "What this account is allowed to do. Admins manage everything; operators run containers and backups; viewers can only read.",
          render: (host) => {
            const picker = dropdown(
              role,
              ROLE_OPTIONS.map((option) => ({ value: option.value, label: option.label, hint: option.hint })),
              (value) => { role = value as UserRole; },
              "Choose a role…",
            );
            host.append(
              field("Role", picker.root, "Changing this takes effect immediately."),
              failure,
              el("div", { class: "pt-1" }, [
                btn("Reset password", () => openPasswordResetWizard(user.username), "ghost", true),
              ]),
            );
          },
          isValid: () => isAdmin(),
        },
      ],
      async () => {
        if (role === user.role) return;
        try {
          await usersApi.updateRole(user.username, role);
          showToast({ title: `Role for ${user.username} updated to ${role}`, tone: "ok" });
          await load();
        } catch (err) {
          failure.textContent = errorText(err);
          throw err;
        }
      },
    );
  }

  function openAddUserWizard(): void {
    let username = "";
    let password = "";
    let role: UserRole = "operator";
    const failure = el("div", { class: "min-h-4 text-[11px] text-rose-400" });

    wizard(
      "Create account",
      [
        {
          title: "Account",
          description: "A username and a password. Usernames may use letters, numbers, hyphens and underscores.",
          render: (host) => {
            host.append(
              field("Username", textInput("", (value) => { username = value.trim(); }, { placeholder: "e.g. operator1" }), "Allowed: alphanumeric, hyphens, and underscores."),
              field("Password", textInput("", (value) => { password = value; }, { type: "password", placeholder: "Minimum 12 characters" }), "Must be at least 12 characters."),
            );
          },
          isValid: () => username.length > 0 && password.length >= 12,
        },
        {
          title: "Role",
          description: "What this account is allowed to do. You can change this later.",
          render: (host) => {
            const picker = dropdown(
              role,
              ROLE_OPTIONS.map((option) => ({ value: option.value, label: option.label, hint: option.hint })),
              (value) => { role = value as UserRole; },
              "Choose a role…",
            );
            host.append(field("Role", picker.root), failure);
          },
        },
      ],
      async () => {
        try {
          await usersApi.create({ username, password, role });
          showToast({ title: `User '${username}' created successfully`, tone: "ok" });
          await load();
        } catch (err) {
          failure.textContent = errorText(err);
          throw err;
        }
      },
    );
  }

  function openPasswordResetWizard(targetUser: string): void {
    let newPassword = "";
    const failure = el("div", { class: "min-h-4 text-[11px] text-rose-400" });

    wizard(
      `Reset password: ${targetUser}`,
      [
        {
          title: "New password",
          description: "Choose a new password of at least 12 characters. The old one stops working immediately.",
          render: (host) => {
            host.append(
              field("New password", textInput("", (value) => { newPassword = value; }, { type: "password", placeholder: "Minimum 12 characters" }), "Must be at least 12 characters."),
              failure,
            );
          },
          isValid: () => newPassword.length >= 12,
        },
      ],
      async () => {
        try {
          await usersApi.setPassword(targetUser, newPassword);
          showToast({ title: `Password updated for ${targetUser}`, tone: "ok" });
        } catch (err) {
          failure.textContent = errorText(err);
          throw err;
        }
      },
    );
  }

  async function load(): Promise<void> {
    status.textContent = "Loading…";
    try {
      const sess = await authApi.session();
      if (sess.username) currentUsername = sess.username;
      if (sess.role) currentUserRole = sess.role;
      addUserBtn.disabled = !isAdmin();

      const [sec, keys, userList] = await Promise.all([
        authApi.security(),
        authApi.apiKeysList(),
        isAdmin() ? usersApi.list() : Promise.resolve([] as UserSummary[]),
      ]);
      securityState = sec;
      apiKeys = keys;
      users = userList;

      syncTabs();
      renderCurrentTab();
      status.textContent = isAdmin()
        ? `${users.length} account${users.length === 1 ? "" : "s"} · ${apiKeys.length} key${apiKeys.length === 1 ? "" : "s"}`
        : `${currentUsername} (${currentUserRole}) · ${apiKeys.length} key${apiKeys.length === 1 ? "" : "s"}`;
      status.className = "page-head-sub tabular truncate text-neutral-500";
    } catch (err) {
      status.textContent = "Error loading security settings";
      status.className = "page-head-sub tabular truncate text-rose-400";
      panelWrap.replaceChildren(emptyNote(errorText(err)));
    }
  }

  return { root, onShow: () => void load() };
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function roleCard(title: string, color: string, desc: string): HTMLElement {
  return el("div", { class: "flex flex-col gap-1 rounded-lg border border-white/10 bg-white/5 p-3" }, [
    el("div", { class: `text-xs font-semibold ${color}`, text: title }),
    el("div", { class: "text-[11px] text-neutral-400", text: desc }),
  ]);
}
