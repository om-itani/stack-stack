/**
 * Shares page: Samba and NFS.
 *
 * Both tabs follow the router's draft → preview → apply shape: edits stay local
 * until saved, the rendered config is shown verbatim, and applying reports a
 * per-step result. The Samba tab also manages Samba accounts.
 */

import { networkApi, nfsApi, sambaApi } from "../api";
import { getSegments, onRouteChange, syncSubRoute } from "../router";
import type { NetworkState, NfsState, SambaState, SmbConfig, SmbShare, StepResult } from "../api";
import { showToast } from "../toast";
import {
  badge,
  btn,
  confirmDialog,
  checkbox,
  collapsible,
  el,
  emptyNote,
  field,
  openModal,
  openPathPicker,
  pageHead,
  rowLine,
  sectionList,
  tab as tabButton,
  tabBar,
  tabHint,
  textInput,
  toggleBadge,
  wizard,
} from "../ui";

export interface PageHandle {
  root: HTMLElement;
  onShow?: () => void;
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function freshShare(): SmbShare {
  return {
    name: "",
    path: "",
    browsable: true,
    read_only: false,
    guest_ok: false,
    valid_users: [],
    force_user: null,
    create_mask: "0664",
    dir_mask: "0775",
    comment: "",
    hosts_allow: null,
  };
}

export function createSharesPage(): PageHandle {
  const root = el("div", { class: "flex min-h-0 flex-1 flex-col gap-2 p-3" });

  let activeTab: "samba" | "nfs" = "samba";
  const applyUrlSegments = (segs: string[]): boolean => {
    const sub = segs[1];
    if ((sub === "samba" || sub === "nfs") && activeTab !== sub) {
      activeTab = sub;
      steps = null;
      return true;
    }
    return false;
  };
  applyUrlSegments(getSegments());
  let samba: SambaState | null = null;
  let nfs: NfsState | null = null;
  let networkInfo: NetworkState | null = null;
  let draft: SmbConfig | null = null;
  let steps: StepResult[] | null = null;
  let busy = false;
  let dirty = false;
  let status = "";
  let loaded = false;

  // Which sections the user has opened, remembered across the frequent
  // re-renders so opening "Network shares" survives a status change.
  const openSections = new Map<string, boolean>();

  const head = pageHead("Shares", "");
  const statusLine = head.sub;
  const dirtyBadge = badge("unsaved draft", "warn");
  dirtyBadge.style.display = "none";

  const refreshButton = btn("Refresh", () => void load(true));
  const saveButton = btn("Save draft", () => void saveDraft());
  const applyButton = btn("Apply", () => void (activeTab === "samba" ? applyDraft() : applyNfs()), "primary");
  head.actions.append(dirtyBadge, saveButton, refreshButton, applyButton);

  const tabs = tabBar();
  const hintEl = tabHint("");
  const body = el("div", { class: "flex min-h-0 flex-1 flex-col gap-2" });

  root.append(head.root, tabs, hintEl, body);

  function section(id: string, title: string, meta: string, startOpen = false) {
    const open = openSections.has(id) ? Boolean(openSections.get(id)) : startOpen;
    const sec = collapsible(title, open);
    sec.meta.textContent = meta;
    sec.root.addEventListener("toggle", () => openSections.set(id, sec.root.open));
    return sec;
  }

  function syncDraftUsers(): void {
    if (!draft) return;
    if (!draft.users) draft.users = [];
    const known = new Set(draft.users.map((u) => u.username));
    if (samba?.users) {
      for (const u of samba.users) {
        if (!known.has(u.username)) {
          draft.users.push({ username: u.username, enabled: true });
          known.add(u.username);
        }
      }
    }
    for (const s of draft.shares) {
      for (const vu of s.valid_users) {
        if (!known.has(vu)) {
          draft.users.push({ username: vu, enabled: true });
          known.add(vu);
        }
      }
      if (s.force_user && !known.has(s.force_user)) {
        draft.users.push({ username: s.force_user, enabled: true });
        known.add(s.force_user);
      }
    }
  }

  async function load(force = false): Promise<void> {
    if (busy || (dirty && !force)) return;
    busy = true;
    status = "loading…";
    render();
    try {
      const [sRes, nRes, netRes] = await Promise.all([
        sambaApi.state(),
        nfsApi.state(),
        networkApi.state().catch(() => null),
      ]);
      samba = sRes;
      nfs = nRes;
      networkInfo = netRes;
      draft = structuredClone(samba.config);
      syncDraftUsers();
      dirty = false;
      status = "";
    } catch (err) {
      status = errorText(err);
    } finally {
      busy = false;
      loaded = true;
      render();
    }
  }

  async function saveDraft(): Promise<void> {
    if (!draft || busy) return;
    syncDraftUsers();
    busy = true;
    status = "saving…";
    render();
    try {
      samba = await sambaApi.save(draft);
      draft = structuredClone(samba.config);
      syncDraftUsers();
      dirty = false;
      status = "saved";
      showToast({ tone: "ok", title: "Draft saved", message: "Samba configuration saved to disk." });
    } catch (err) {
      status = errorText(err);
    } finally {
      busy = false;
      render();
    }
  }

  async function applyDraft(): Promise<void> {
    if (!draft || busy) return;
    syncDraftUsers();
    busy = true;
    status = "applying…";
    render();
    try {
      const report = await sambaApi.apply(draft);
      samba = report.state;
      draft = structuredClone(samba.config);
      syncDraftUsers();
      dirty = false;
      steps = report.steps;
      status = report.steps.every((step) => step.ok) ? "applied" : "applied with problems";
    } catch (err) {
      status = errorText(err);
      steps = [{
        subsystem: "samba",
        ok: false,
        detail: errorText(err),
      }];
    } finally {
      busy = false;
      render();
    }
  }

  async function applyNfs(): Promise<void> {
    if (!nfs || busy) return;
    busy = true;
    status = "applying…";
    render();
    try {
      const report = await nfsApi.apply(nfs.config);
      nfs = report.state;
      dirty = false;
      steps = report.steps;
      status = report.steps.every((step) => step.ok) ? "applied" : "applied with problems";
    } catch (err) {
      status = errorText(err);
      steps = [{
        subsystem: "nfs",
        ok: false,
        detail: errorText(err),
      }];
    } finally {
      busy = false;
      render();
    }
  }

  function render(): void {
    statusLine.textContent = status;
    dirtyBadge.style.display = dirty ? "" : "none";
    saveButton.disabled = busy || activeTab !== "samba" || !dirty;
    applyButton.disabled = busy;

    tabs.replaceChildren();
    for (const entry of ["samba", "nfs"] as const) {
      tabs.append(
        tabButton(entry === "samba" ? "Samba" : "NFS", entry === activeTab, () => {
          activeTab = entry;
          steps = null;
          syncSubRoute("shares", [activeTab]);
          render();
        }),
      );
    }
    hintEl.textContent =
      activeTab === "samba"
        ? "Share folders with Windows, macOS, and Linux clients over SMB and manage Samba user accounts."
        : "Export directories to trusted Linux/Unix hosts and hypervisors over NFS.";
    applyButton.textContent = activeTab === "samba" ? "Apply Samba" : "Apply NFS";

    body.replaceChildren();
    if (!loaded) {
      body.append(emptyNote("loading…"));
      return;
    }

    if (activeTab === "samba") {
      if (!samba || !draft) {
        body.append(emptyNote(status || "the Samba API is unavailable"));
        return;
      }
      const problems = problemsPanel(samba.problems, samba.config_error);
      if (problems) body.append(problems);
      const report = reportPanel();
      if (report) body.append(report);

      const settings = section("samba-settings", "Samba service", draft.enabled ? "enabled" : "off", true);
      settings.body.append(sambaSettingsBody());
      body.append(settings.root);

      const shares = section(
        "samba-shares",
        "Network shares",
        `${draft.shares.length} configured`,
      );
      shares.body.append(sharesEditorBody());
      body.append(shares.root);

      const accounts = section(
        "samba-accounts",
        "Samba accounts",
        `${samba.users.length} account${samba.users.length === 1 ? "" : "s"}`,
      );
      accounts.body.append(accountsBody());
      body.append(accounts.root);

      const preview = section("samba-preview", "smb.conf", "rendered preview");
      preview.body.append(previewBody(samba.preview));
      body.append(preview.root);
    } else {
      if (!nfs) {
        body.append(emptyNote(status || "the NFS API is unavailable"));
        return;
      }
      const problems = problemsPanel(nfs.problems, nfs.config_error);
      if (problems) body.append(problems);
      const report = reportPanel();
      if (report) body.append(report);

      const settings = section("nfs-settings", "NFS service", nfs.config.enabled ? "enabled" : "off", true);
      settings.body.append(nfsSettingsBody());
      body.append(settings.root);

      const exports = section(
        "nfs-exports",
        "NFS exports",
        `${nfs.config.exports.length} configured`,
      );
      exports.body.append(exportsEditorBody());
      body.append(exports.root);

      const preview = section("nfs-preview", "exports file", "rendered preview");
      preview.body.append(previewBody(nfs.preview));
      body.append(preview.root);

      const active = section("nfs-active", "Active exports (host)", `${nfs.active.length} live`);
      active.body.append(activeExportsBody());
      body.append(active.root);
    }
  }

  function problemsPanel(problems: { field: string; message: string }[], configError: string | null): HTMLElement | null {
    if (problems.length === 0 && !configError) return null;
    const box = el("div", { class: "border border-rose-800 bg-rose-950/40 px-3 py-2 text-[11px] text-rose-300" });
    if (configError) box.append(el("div", { text: configError }));
    for (const problem of problems) {
      box.append(el("div", { text: `${problem.field}: ${problem.message}` }));
    }
    return box;
  }

  function describeAdapter(ifaceName: string): string {
    const live = networkInfo?.interfaces.find((i) => i.name === ifaceName);
    const decl = networkInfo?.config.interfaces.find((i) => i.name === ifaceName);
    const bridge = networkInfo?.config.bridges.find((b) => b.name === ifaceName);
    const vlan = networkInfo?.config.vlans.find((v) => v.name === ifaceName);

    const role = bridge
      ? `LAN bridge (${bridge.address || "no IP"})`
      : vlan
        ? `VLAN ${vlan.id} on ${vlan.parent}`
        : decl?.role === "lan"
          ? "LAN"
          : decl?.role === "wan"
            ? "WAN"
            : live?.kind === "wifi"
              ? "Wi-Fi"
              : live?.kind || "adapter";
    const ip = live?.addresses?.[0]?.cidr;
    return ip && !role.includes(ip) ? `${ifaceName} — ${role} · ${ip}` : `${ifaceName} — ${role}`;
  }

  function openSambaSettingsWizard(): void {
    if (!draft) return;
    const copy = structuredClone(draft);
    if (!copy.interfaces) copy.interfaces = [];

    wizard(
      "Edit Samba service",
      [
        {
          title: "Identity",
          description: "Set how this server appears when you browse network shares from Windows, macOS, or Linux.",
          render: (host) => {
            host.append(
              field(
                "Friendly server name",
                textInput(copy.server_string, (value) => { copy.server_string = value; }, { placeholder: "e.g. Fujitsu Homelab" }),
                "Display name shown in Windows Network & macOS Finder.",
              ),
              field(
                "Windows workgroup",
                textInput(copy.workgroup, (value) => { copy.workgroup = value; }, { placeholder: "WORKGROUP" }),
                "Keep WORKGROUP unless your PCs use a custom Windows workgroup name.",
              ),
            );
          },
        },
        {
          title: "Network binding",
          description: "Choose which client IP ranges and network adapters can reach your shared folders.",
          render: (host) => {
            const hostsInput = textInput(copy.hosts_allow || "", (v) => {
              copy.hosts_allow = v.trim() ? v.trim() : null;
            }, { placeholder: "Blank = all private home subnets" });

            const presetRow = el("div", { class: "flex flex-wrap items-center gap-1.5 pt-1" }, [
              ...(samba?.lan_cidr
                ? [btn(`Use LAN (${samba.lan_cidr})`, () => {
                    copy.hosts_allow = samba!.lan_cidr;
                    hostsInput.value = samba!.lan_cidr || "";
                  }, "default", true)]
                : []),
              btn("All private networks", () => {
                copy.hosts_allow = "192.168.0.0/16 10.0.0.0/8 172.16.0.0/12";
                hostsInput.value = copy.hosts_allow;
              }, "default", true),
              btn("Clear (default)", () => {
                copy.hosts_allow = null;
                hostsInput.value = "";
              }, "ghost", true),
            ]);

            const ifaceList = el("div", { class: "flex flex-col gap-1.5 pt-1" });
            if (samba?.available_interfaces && samba.available_interfaces.length > 0) {
              for (const iface of samba.available_interfaces) {
                ifaceList.append(
                  checkbox(copy.interfaces!.includes(iface), (checked) => {
                    if (checked) {
                      if (!copy.interfaces!.includes(iface)) copy.interfaces!.push(iface);
                    } else {
                      copy.interfaces = copy.interfaces!.filter((i) => i !== iface);
                    }
                  }, describeAdapter(iface)),
                );
              }
            } else {
              ifaceList.append(el("span", { class: "text-xs text-neutral-500 italic", text: "All network adapters (default)" }));
            }

            host.append(
              field(
                "Allowed client networks",
                el("div", { class: "flex flex-col gap-1.5" }, [hostsInput, presetRow]),
                samba?.lan_cidr
                  ? `Auto-detected home subnet: ${samba.lan_cidr}. Leave blank to allow all private networks.`
                  : "Leave blank to allow all private LAN/VPN clients.",
              ),
              el("div", { class: "flex flex-col gap-1.5 rounded-lg border border-[var(--line)] bg-[var(--bg)] p-3" }, [
                el("span", { class: "text-xs font-semibold text-neutral-300", text: "Network adapters (optional)" }),
                el("span", { class: "text-[11px] text-neutral-500", text: "Leave all unchecked to listen on every LAN/VPN adapter automatically." }),
                ifaceList,
              ]),
            );
          },
        },
      ],
      () => {
        Object.assign(draft!, copy);
        dirty = true;
        render();
      },
      { finishLabel: "Save changes" },
    );
  }

  function sambaSettingsBody(): HTMLElement {
    if (!draft) return el("div");
    const ifaceSummary = draft.interfaces?.length
      ? draft.interfaces.map((i) => describeAdapter(i)).join(", ")
      : "all adapters";
    const hostsSummary = draft.hosts_allow ? `allow ${draft.hosts_allow}` : "all private subnets";

    const toggleBtn = el("button", {
      type: "button",
      class: `badge ${draft.enabled ? "badge-ok" : "badge-muted"} cursor-pointer transition-opacity hover:opacity-85`,
      title: draft.enabled ? "Click to turn Samba off" : "Click to turn Samba on",
      text: draft.enabled ? "on" : "off",
      onclick: () => {
        draft!.enabled = !draft!.enabled;
        dirty = true;
        render();
      },
    });

    return rowLine({
      name: draft.enabled ? `${draft.server_string || "Samba server"} (${draft.workgroup})` : "Samba service is disabled",
      sub: `${ifaceSummary} · ${hostsSummary}`,
      tags: [toggleBtn],
      actions: [btn("Edit", () => openSambaSettingsWizard(), "ghost", true)],
    });
  }

  function openFolderPicker(title: string, onSelect: (path: string) => void): void {
    openPathPicker({ title, mode: "dir", startPath: "/srv", onSelect });
  }

  function openAddUserModal(): void {
    const modal = openModal("Create Samba User Account", "max-w-md");
    modal.body.className = "flex flex-col gap-3";

    let username = "";
    let password = "";
    let confirm = "";
    const errorEl = el("div", { class: "text-xs text-rose-400 min-h-4" });

    const userInput = textInput("", (v) => { username = v; }, { placeholder: "username (e.g. omar, media, backup)" });
    const passInput = textInput("", (v) => { password = v; }, { type: "password", placeholder: "Minimum 8 characters" });
    const confirmInput = textInput("", (v) => { confirm = v; }, { type: "password", placeholder: "Confirm password" });

    modal.body.append(
      el("div", { class: "text-xs text-neutral-400 leading-relaxed", text: "Create an authenticated SMB user account to access private or restricted network shares from Windows, macOS, or Linux." }),
      field("Username", userInput, "Samba authentication user name."),
      field("Password", passInput, "Samba user password (minimum 8 characters)."),
      field("Confirm Password", confirmInput),
      errorEl,
    );

    const submitBtn = btn("Create account", async () => {
      errorEl.textContent = "";
      if (!username.trim()) {
        errorEl.textContent = "Username is required.";
        return;
      }
      if (password.length < 8) {
        errorEl.textContent = "Password must be at least 8 characters long.";
        return;
      }
      if (password !== confirm) {
        errorEl.textContent = "Passwords do not match.";
        return;
      }

      submitBtn.disabled = true;
      submitBtn.textContent = "Creating account…";
      try {
        await sambaApi.setUser(username.trim(), password, true);
        if (draft && !draft.users.some((u) => u.username === username.trim())) {
          draft.users.push({ username: username.trim(), enabled: true });
        }
        showToast({ tone: "ok", title: "Samba account created", message: `Account '${username.trim()}' is active.` });
        modal.close();
        await load(true);
      } catch (err) {
        submitBtn.disabled = false;
        submitBtn.textContent = "Create account";
        errorEl.textContent = errorText(err);
      }
    }, "primary");

    const footer = el("div", { class: "flex items-center justify-end gap-2 pt-2 border-t border-[var(--line)]" }, [
      btn("Cancel", () => modal.close()),
      submitBtn,
    ]);
    modal.body.append(footer);
  }

  function openSetPasswordModal(username: string): void {
    const modal = openModal(`Change Samba Password: ${username}`, "max-w-md");
    modal.body.className = "flex flex-col gap-3";

    let password = "";
    let confirm = "";
    const errorEl = el("div", { class: "text-xs text-rose-400 min-h-4" });

    const passInput = textInput("", (v) => { password = v; }, { type: "password", placeholder: "New password (min 8 characters)" });
    const confirmInput = textInput("", (v) => { confirm = v; }, { type: "password", placeholder: "Confirm new password" });

    modal.body.append(
      field("New Password", passInput),
      field("Confirm Password", confirmInput),
      errorEl,
    );

    const submitBtn = btn("Update password", async () => {
      errorEl.textContent = "";
      if (password.length < 8) {
        errorEl.textContent = "Password must be at least 8 characters long.";
        return;
      }
      if (password !== confirm) {
        errorEl.textContent = "Passwords do not match.";
        return;
      }

      submitBtn.disabled = true;
      submitBtn.textContent = "Updating…";
      try {
        await sambaApi.setUser(username, password, true);
        showToast({ tone: "ok", title: "Password updated", message: `Password for '${username}' has been updated.` });
        modal.close();
        await load(true);
      } catch (err) {
        submitBtn.disabled = false;
        submitBtn.textContent = "Update password";
        errorEl.textContent = errorText(err);
      }
    }, "primary");

    const footer = el("div", { class: "flex items-center justify-end gap-2 pt-2 border-t border-[var(--line)]" }, [
      btn("Cancel", () => modal.close()),
      submitBtn,
    ]);
    modal.body.append(footer);
  }

  function openShareWizard(share?: SmbShare, editIdx?: number): void {
    const s: SmbShare = share ? structuredClone(share) : freshShare();

    wizard(
      share ? `Edit share · ${share.name}` : "Create network share",
      [
        {
          title: "Basics",
          description: "Name the share and add an optional description people will see when browsing the network.",
          render: (host) => {
            host.append(
              field("Share name", textInput(s.name, (v) => { s.name = v; }, { placeholder: "e.g. media, backups, docs" }),
                "Name of the network share as shown on Windows and macOS."),
              field("Description", textInput(s.comment, (v) => { s.comment = v; }, { placeholder: "Windows/Mac network share" })),
            );
          },
          isValid: () => s.name.trim().length > 0,
        },
        {
          title: "Folder",
          description: "The directory on this machine that the share exposes.",
          render: (host) => {
            const pathInput = textInput(s.path, (v) => { s.path = v; }, { placeholder: "/srv/media or /home/omar/share" });
            const browseBtn = btn("Browse…", () => {
              openFolderPicker("Choose Share Directory", (chosen) => {
                s.path = chosen;
                pathInput.value = chosen;
                pathInput.dispatchEvent(new Event("input", { bubbles: true }));
              });
            }, "default", true);
            host.append(
              field("Host folder", el("div", { class: "flex items-center gap-1.5" }, [pathInput, browseBtn]),
                "Directory on the physical host filesystem to share."),
            );
          },
          isValid: () => s.path.trim().length > 0,
        },
        {
          title: "Access",
          description: "Who this share is for, and whether visitors can change what is in it.",
          render: (host) => {
            const permissionsSection = el("div", { class: "flex flex-col gap-2 p-3 bg-white/[0.02] border border-white/5 rounded-lg" }, [
              el("span", { class: "text-xs font-semibold text-neutral-300", text: "Visibility & writes" }),
              el("div", { class: "grid grid-cols-1 md:grid-cols-3 gap-2" }, [
                checkbox(s.browsable, (v) => { s.browsable = v; }, "Visible in network browsers / Finder"),
                checkbox(s.read_only, (v) => { s.read_only = v; }, "Read-only"),
                checkbox(s.guest_ok, (v) => { s.guest_ok = v; }, "Allow guest access"),
              ]),
            ]);

            const usersBox = el("div", { class: "flex flex-col gap-2 p-3 bg-white/[0.02] border border-white/5 rounded-lg" });
            usersBox.append(el("span", { class: "text-xs font-semibold text-neutral-300", text: "Authorized users (empty allows all logged-in accounts)" }));
            const userPills = el("div", { class: "flex flex-wrap gap-2" });
            if (samba?.users && samba.users.length > 0) {
              for (const u of samba.users) {
                const isSelected = s.valid_users.includes(u.username);
                userPills.append(checkbox(isSelected, (checked) => {
                  if (checked) {
                    if (!s.valid_users.includes(u.username)) s.valid_users.push(u.username);
                  } else {
                    s.valid_users = s.valid_users.filter((x) => x !== u.username);
                  }
                }, u.username));
              }
            } else {
              userPills.append(el("span", { class: "text-xs text-neutral-500 italic", text: "No Samba accounts created yet." }));
            }
            usersBox.append(userPills);
            host.append(permissionsSection, usersBox);
          },
        },
        {
          title: "Network",
          description: "Optionally restrict this share to certain client addresses.",
          render: (host) => {
            const hostsInput = textInput(s.hosts_allow || "", (v) => {
              s.hosts_allow = v.trim() ? v.trim() : null;
            }, { placeholder: "e.g. 192.168.0.0/24 or 192.168.0.50 (blank allows all)" });
            host.append(
              field("Allowed client IPs / subnets", hostsInput,
                "Optional: restrict access to this share by client IP or subnet (space-separated). Leave empty for default."),
            );
          },
        },
      ],
      () => {
        s.name = s.name.trim();
        s.path = s.path.trim();
        if (editIdx !== undefined && draft) {
          draft.shares[editIdx] = s;
        } else if (draft) {
          draft.shares.push(s);
        }
        syncDraftUsers();
        dirty = true;
        render();
      },
      "max-w-xl",
    );
  }

  function openExportWizard(existing?: NfsState["config"]["exports"][number], editIdx?: number): void {
    let path = existing?.path || "/srv/share";
    let clients = existing?.clients.join(", ") || "192.168.0.0/24";
    let ro = existing?.ro ?? false;
    let sync = existing?.sync ?? true;
    let no_subtree_check = existing?.no_subtree_check ?? true;
    let root_squash = existing?.root_squash ?? true;

    wizard(
      existing ? "Edit NFS export" : "Create NFS export",
      [
        {
          title: "Location",
          description: "The folder to export over NFS, and the clients allowed to mount it.",
          render: (host) => {
            const pathInput = textInput(path, (v) => { path = v; }, { placeholder: "/srv/nfs/share" });
            const browseBtn = btn("Browse…", () => {
              openFolderPicker("Choose NFS Export Directory", (chosen) => {
                path = chosen;
                pathInput.value = chosen;
              });
            }, "default", true);
            host.append(
              field("Export folder", el("div", { class: "flex items-center gap-1.5" }, [pathInput, browseBtn]),
                "Directory on host to export over NFS."),
              field("Allowed clients", textInput(clients, (v) => { clients = v; }, { placeholder: "* or 192.168.0.0/24 or 192.168.0.50" }),
                "IP address, subnet CIDR, or '*' for all LAN clients. Comma separated."),
            );
          },
          isValid: () => path.trim().length > 0,
        },
        {
          title: "Options",
          description: "How the export behaves for the clients that mount it.",
          render: (host) => {
            host.append(
              el("div", { class: "flex flex-col gap-2 p-3 bg-white/[0.02] border border-white/5 rounded-lg" }, [
                el("span", { class: "text-xs font-semibold text-neutral-300", text: "NFS export options" }),
                el("div", { class: "grid grid-cols-1 md:grid-cols-2 gap-2" }, [
                  checkbox(ro, (v) => { ro = v; }, "Read-only (ro)"),
                  checkbox(sync, (v) => { sync = v; }, "Synchronous (sync — safe against host power loss)"),
                  checkbox(no_subtree_check, (v) => { no_subtree_check = v; }, "No subtree check (recommended for speed)"),
                  checkbox(root_squash, (v) => { root_squash = v; }, "Root squash (map remote root to nobody for security)"),
                ]),
              ]),
            );
          },
        },
      ],
      () => {
        const clientList = clients.split(",").map((s) => s.trim()).filter(Boolean);
        if (clientList.length === 0) clientList.push("*");

        const entry = {
          path: path.trim(),
          clients: clientList,
          ro,
          sync,
          no_subtree_check,
          root_squash,
        };

        if (editIdx !== undefined && nfs) {
          nfs.config.exports[editIdx] = entry;
        } else if (nfs) {
          nfs.config.exports.push(entry);
        }
        dirty = true;
        render();
      },
      "max-w-lg",
    );
  }

  function sharesEditorBody(): HTMLElement {
    const rows = (draft?.shares ?? []).map((share, idx) => {
      const tags: (Node | string)[] = [
        badge(share.browsable ? "browsable" : "hidden", share.browsable ? "ok" : "muted"),
        badge(share.read_only ? "read-only" : "read/write", share.read_only ? "warn" : "ok"),
      ];
      if (share.guest_ok) tags.push(badge("guest ok", "info"));
      if (share.hosts_allow) tags.push(badge(share.hosts_allow, "muted"));

      return rowLine({
        name: share.name,
        sub: `${share.path} · ${share.valid_users.length > 0 ? share.valid_users.join(", ") : "all users"}${share.comment ? ` · ${share.comment}` : ""}`,
        tags,
        actions: [
          btn("Edit", () => openShareWizard(share, idx), "ghost", true),
          btn("Remove", () => {
            void confirmDialog({
              title: "Remove share",
              message: `“${share.name}” is removed from the draft. Nothing changes on disk until you apply.`,
              confirmLabel: "Remove share",
              danger: true,
            }).then((confirmed) => {
              if (!confirmed) return;
              draft?.shares.splice(idx, 1);
              dirty = true;
              render();
            });
          }, "ghost", true),
        ],
      });
    });

    return sectionList(rows, "Add share", () => openShareWizard(), "No Samba network shares configured yet.");
  }

  function accountsBody(): HTMLElement {
    const wrap = el("div", { class: "flex flex-col" });

    if (samba!.users_error) {
      wrap.append(el("div", { class: "text-xs text-amber-400 p-2 rounded bg-amber-500/10 border border-amber-500/20", text: samba!.users_error }));
      return wrap;
    }

    const rows = samba!.users.map((user) =>
      rowLine({
        name: user.username,
        sub: user.uid ? `Account UID ${user.uid}` : "No host UID",
        actions: [
          btn("change password", () => openSetPasswordModal(user.username), "ghost", true),
          btn("delete", async () => {
            const confirmed = await confirmDialog({
              title: "Delete Samba user",
              message:
                `The account “${user.username}” is removed from this machine immediately, and taken out of every share that lists it.`,
              confirmLabel: "Delete user",
              danger: true,
            });
            if (confirmed) {
              await withBusy(() => sambaApi.removeUser(user.username));
              if (draft) {
                draft.users = draft.users.filter((u) => u.username !== user.username);
                for (const s of draft.shares) {
                  s.valid_users = s.valid_users.filter((u) => u !== user.username);
                  if (s.force_user === user.username) s.force_user = null;
                }
              }
              showToast({ tone: "ok", title: "User Removed", message: `Samba user '${user.username}' deleted.` });
              await load();
            }
          }, "ghost", true),
        ],
      }),
    );

    wrap.append(sectionList(rows, "new samba account", () => openAddUserModal(), "No Samba user accounts configured yet."));
    return wrap;
  }

  function openNfsSettingsModal(): void {
    if (!nfs) return;
    let enabled = nfs.config.enabled;
    let v4 = nfs.config.v4;
    const modal = openModal("Edit NFS service", "max-w-sm");
    modal.body.append(
      checkbox(enabled, (v) => { enabled = v; }, "Run NFS server (nfs-server)"),
      checkbox(v4, (v) => { v4 = v; }, "NFSv4 only"),
      el("div", { class: "flex justify-end gap-2 pt-2 border-t border-[var(--line)]" }, [
        btn("Cancel", () => modal.close()),
        btn("Save changes", () => {
          nfs!.config.enabled = enabled;
          nfs!.config.v4 = v4;
          dirty = true;
          modal.close();
          render();
        }, "primary"),
      ]),
    );
  }

  function nfsSettingsBody(): HTMLElement {
    return rowLine({
      name: nfs!.config.enabled ? "NFS server enabled" : "NFS server disabled",
      sub: nfs!.config.v4 ? "NFSv4 only" : "NFSv3 + NFSv4",
      tags: [toggleBadge(nfs!.config.enabled, () => {
        nfs!.config.enabled = !nfs!.config.enabled;
        dirty = true;
        render();
      }, "NFS server")],
      actions: [btn("Edit", () => openNfsSettingsModal(), "ghost", true)],
    });
  }

  function exportsEditorBody(): HTMLElement {
    const rows = (nfs?.config.exports ?? []).map((exp, idx) =>
      rowLine({
        name: exp.path,
        sub: exp.clients.join(", "),
        tags: [
          el("span", { class: "tabular text-[11px] text-neutral-400", text: `${exp.ro ? "ro" : "rw"}, ${exp.sync ? "sync" : "async"}` }),
          el("span", { class: "tabular text-[11px] text-neutral-500", text: exp.root_squash ? "root_squash" : "no_root_squash" }),
        ],
        actions: [
          btn("edit", () => openExportWizard(exp, idx), "ghost", true),
          btn("remove", () => {
            void confirmDialog({
              title: "Remove NFS export",
              message:
                `${exp.path} is removed from the draft. Nothing changes on disk until you apply.`,
              confirmLabel: "Remove export",
              danger: true,
            }).then((confirmed) => {
              if (!confirmed) return;
              nfs?.config.exports.splice(idx, 1);
              dirty = true;
              render();
            });
          }, "ghost", true),
        ],
      }),
    );
    return sectionList(rows, "add export", () => openExportWizard(), "No NFS exports configured yet.");
  }

  function activeExportsBody(): HTMLElement {
    const wrap = el("div", { class: "flex flex-col gap-1 text-[11px]" });
    if (nfs?.active_error) {
      wrap.append(el("div", { class: "text-amber-400", text: nfs.active_error }));
    } else if (!nfs || nfs.active.length === 0) {
      wrap.append(emptyNote("Nothing is currently exported."));
    } else {
      for (const entry of nfs.active) {
        wrap.append(el("div", { class: "text-neutral-400", text: `${entry.path} → ${entry.clients}` }));
      }
    }
    return wrap;
  }

  function previewBody(content: string): HTMLElement {
    return el("pre", {
      class: "max-h-64 overflow-auto font-mono text-[10px] text-neutral-400",
      text: content,
    });
  }

  function reportPanel(): HTMLElement | null {
    if (!steps || steps.length === 0) return null;
    const card = el("div", { class: "panel flex flex-col gap-0.5 px-3 py-2 text-[11px]" });
    for (const step of steps) {
      card.append(
        el("div", {
          class: step.ok ? "text-emerald-400" : "text-rose-400",
          text: `${step.ok ? "ok" : "fail"} · ${step.subsystem}: ${step.detail}`,
        }),
      );
    }
    return card;
  }

  async function withBusy<T>(work: () => Promise<T>): Promise<T | null> {
    busy = true;
    render();
    try {
      return await work();
    } catch (err) {
      status = errorText(err);
      return null;
    } finally {
      busy = false;
      render();
    }
  }

  onRouteChange((segs) => {
    if (segs[0] === "shares" && applyUrlSegments(segs)) {
      render();
    }
  });

  return {
    root,
    onShow: () => {
      if (applyUrlSegments(getSegments())) {
        render();
      } else {
        syncSubRoute("shares", [activeTab], true);
      }
      void load(false);
    },
  };
}
