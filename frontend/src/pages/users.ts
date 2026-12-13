/**
 * User Management & RBAC administration.
 *
 * The table is read-only: each row reports the account's role and offers an
 * edit action that opens a small modal. Role changes, password resets and
 * deletions all hit the same endpoints as before — only the presentation moved.
 */

import { authApi, usersApi } from "../api";
import type { UserRole, UserSummary } from "../api";
import { showToast } from "../toast";
import {
  btn,
  confirmDialog,
  dataTable,
  dropdown,
  el,
  emptyNote,
  field,
  pageHead,
  textInput,
  wizard,
} from "../ui";

export interface PageHandle {
  root: HTMLElement;
  onShow?: () => void;
}

const ROLE_OPTIONS: { value: UserRole; label: string; hint: string }[] = [
  { value: "admin", label: "Admin", hint: "Full control, including users and disks" },
  { value: "operator", label: "Operator", hint: "Manages containers and backups" },
  { value: "viewer", label: "Viewer", hint: "Read-only dashboards and logs" },
];

export function createUsersPage(): PageHandle {
  const root = el("div", { class: "flex min-h-0 flex-1 flex-col gap-4 overflow-y-auto p-4" });

  // --- shell -------------------------------------------------------------
  const head = pageHead("Users", "");
  const status = head.sub;

  const reloadBtn = btn("refresh", () => void load(), "ghost");
  const addUserBtn = btn("+ add user", () => openAddUserWizard(), "primary");
  head.actions.append(reloadBtn, addUserBtn);

  // Role explainer — collapsed by default so it does not push the table down.
  const roleBanner = el("details", { class: "acc" });
  roleBanner.append(
    el("summary", { class: "acc-head" }, [
      el("span", { class: "acc-title", text: "What each role can do" }),
      el("span", { class: "acc-chevron", text: "▾" }),
    ]),
    el("div", { class: "acc-body grid grid-cols-1 gap-3 text-xs md:grid-cols-3" }, [
      roleCard("Admin", "text-purple-400", "Full root system access: manages users, disks, network, VMs, and system recovery."),
      roleCard("Operator", "text-emerald-400", "Can deploy & manage containers, view logs, run backups. Blocked from user management and disk formatting."),
      roleCard("Viewer", "text-neutral-400", "Strict read-only access to metrics, dashboards, and live logs."),
    ]),
  );

  const tableContainer = el("section", { class: "panel flex flex-col p-4" });
  root.append(head.root, roleBanner, tableContainer);

  let currentUsername = "";
  let currentUserRole: UserRole = "admin";
  let users: UserSummary[] = [];

  function isAdmin(): boolean {
    return currentUserRole === "admin";
  }

  function renderUsers(): void {
    tableContainer.replaceChildren();

    if (users.length === 0) {
      tableContainer.append(emptyNote("No users registered yet."));
      return;
    }

    const table = dataTable();
    const thead = el("thead");
    thead.append(
      el("tr", {}, [
        el("th", { text: "Username" }),
        el("th", { text: "Role" }),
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

      const roleCell = el("td", {}, [roleBadge(user.role)]);
      const createdCell = el("td", {
        class: "tabular text-[11px] text-neutral-400",
        text: user.created_at > 0 ? new Date(user.created_at * 1000).toLocaleString() : "Initial setup",
      });

      const actionsCell = el("td", { class: "text-right" });
      const group = el("div", { class: "inline-flex items-center gap-1" });
      // Only admins may change roles, so the editor is pointless for anyone else.
      const editBtn = btn("edit", () => openUserWizard(user), "ghost", true);
      editBtn.disabled = !isAdmin();
      group.append(
        editBtn,
        btn("reset password", () => openPasswordResetWizard(user.username), "ghost", true),
      );
      const deleteBtn = btn("delete", () => void deleteUser(user), "ghost", true);
      if (user.username === currentUsername || !isAdmin()) {
        deleteBtn.disabled = true;
      }
      group.append(deleteBtn);
      actionsCell.append(group);

      tbody.append(el("tr", {}, [nameCell, roleCell, createdCell, actionsCell]));
    }

    table.append(thead, tbody);
    tableContainer.append(table);
  }

  function roleBadge(role: UserRole): HTMLElement {
    const tone = role === "admin" ? "text-purple-300" : role === "operator" ? "text-emerald-300" : "text-neutral-300";
    const label = ROLE_OPTIONS.find((option) => option.value === role)?.label ?? role;
    const tag = el("span", {
      class: `inline-flex items-center rounded border border-white/10 bg-white/5 px-2 py-0.5 text-[11px] font-semibold ${tone}`,
      text: label,
    });
    return tag;
  }

  async function deleteUser(user: UserSummary): Promise<void> {
    const confirmed = await confirmDialog({
      title: "Delete user",
      message:
        `The account “${user.username}” will be removed permanently. They will not be able to sign in again, and this cannot be undone.`,
      confirmLabel: "Delete account",
      danger: true,
    });
    if (!confirmed) {
      return;
    }
    try {
      await usersApi.delete(user.username);
      showToast({ title: `User ${user.username} deleted`, tone: "ok" });
      await load();
    } catch (err) {
      showToast({ title: errorText(err), tone: "error" });
    }
  }

  /** One editor per account: change the role, or open the password reset. */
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
                btn("reset this user's password", () => openPasswordResetWizard(user.username), "ghost", true),
              ]),
            );
          },
          isValid: () => isAdmin(),
        },
      ],
      async () => {
        if (role === user.role) {
          return;
        }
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
            host.append(
              field("Role", picker.root),
              failure,
            );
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
      if (sess.username) {
        currentUsername = sess.username;
      }
      if (sess.role) {
        currentUserRole = sess.role;
      }
      addUserBtn.disabled = !isAdmin();

      users = await usersApi.list();
      renderUsers();
      status.textContent = `${users.length} account${users.length === 1 ? "" : "s"}`;
      status.className = "page-head-sub tabular truncate text-neutral-500";
    } catch (err) {
      status.textContent = "Error loading users";
      status.className = "page-head-sub tabular truncate text-rose-400";
      tableContainer.replaceChildren(emptyNote(errorText(err)));
    }
  }

  void load();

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
