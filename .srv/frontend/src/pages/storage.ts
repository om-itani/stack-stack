/**
 * Storage page.
 *
 * Lists the physical block devices and lets an unmounted disk be formatted and
 * mounted. Every destructive action goes through a confirmation that names the
 * exact device, and the backend re-validates it: a device that is mounted, backs
 * the root filesystem, or is not a disk or partition is refused there as well.
 */

import { storageApi } from "../api";
import type { BlockDevice, StorageState } from "../api";
import {
  badge,
  btn,
  confirmDialog,
  button,
  bytes,
  collapsible,
  dangerButton,
  dropdown,
  el,
  emptyNote,
  field,
  openModal,
  pageHead,
  rowLine,
  textInput,
} from "../ui";

export interface PageHandle {
  root: HTMLElement;
  onShow?: () => void;
}

/** Mount points the backend accepts; the suggestion field is a starting point. */
const MOUNT_PREFIX = "/mnt/";

/** The `dmesg`-style set the backend refuses to unmount; mirrored for the UI. */
const PROTECTED_MOUNTS = ["/", "/boot", "/etc", "/usr", "/var", "/sys", "/proc", "/dev", "/run"];

/** Idle spindown choices, in minutes. Kept in one place for the sleep modal. */
const SLEEP_CHOICES: { value: string; label: string }[] = [
  { value: "0", label: "Never" },
  { value: "5", label: "After 5 minutes idle" },
  { value: "10", label: "After 10 minutes idle" },
  { value: "15", label: "After 15 minutes idle" },
  { value: "30", label: "After 30 minutes idle" },
  { value: "60", label: "After 1 hour idle" },
  { value: "120", label: "After 2 hours idle" },
];

export function createStoragePage(): PageHandle {
  const root = el("div", { class: "flex min-h-0 flex-1 flex-col gap-3 p-4" });

  const head = pageHead("Storage", "");
  const status = head.sub;

  const reload = btn("refresh", () => void load());
  head.actions.append(reload);

  const host = el("div", { class: "flex flex-col" });
  root.append(head.root, host);

  let busy = false;

  function setStatus(text: string, tone: "muted" | "error" | "ok" = "muted"): void {
    status.textContent = text;
    status.className =
      tone === "error"
        ? "page-head-sub tabular truncate text-rose-400"
        : tone === "ok"
          ? "page-head-sub tabular truncate text-emerald-400"
          : "page-head-sub tabular truncate text-neutral-500";
  }

  async function load(): Promise<void> {
    if (busy) {
      return;
    }
    setStatus("loading…");
    try {
      const state = await storageApi.state();
      render(state);
      setStatus("");
    } catch (err) {
      host.replaceChildren(emptyNote(`could not read the disk list: ${errorText(err)}`));
      setStatus(errorText(err), "error");
    }
  }

  function render(state: StorageState): void {
    host.replaceChildren();
    if (state.devices.length === 0) {
      host.append(emptyNote("No physical disks were reported."));
      return;
    }
    for (const device of state.devices) {
      host.append(diskSection(device, state));
    }
  }

  /** A collapsible per disk: a one-line summary that opens to the device rows. */
  function diskSection(disk: BlockDevice, state: StorageState): HTMLElement {
    const section = collapsible(disk.path);
    section.meta.textContent = diskSummary(disk);

    const rows = el("div", { class: "flex flex-col" });
    rows.append(deviceRow(disk, state, disk.children.length === 0, false));
    for (const child of disk.children) {
      rows.append(deviceRow(child, state, true, true));
    }
    section.body.append(rows);
    return section.root;
  }

  /** The right-aligned summary under the collapsible heading. */
  function diskSummary(disk: BlockDevice): string {
    const parts = [bytes(disk.size_bytes)];
    if (disk.fstype) {
      parts.push(disk.fstype);
    } else if (disk.children.length > 0) {
      parts.push(`${disk.children.length} partition${disk.children.length === 1 ? "" : "s"}`);
    } else if (isOptical(disk)) {
      parts.push("optical drive");
    } else {
      parts.push("unformatted");
    }
    if (disk.mountpoint) {
      parts.push(`mounted at ${disk.mountpoint}`);
    }
    if (disk.spindown_timeout !== undefined && disk.spindown_timeout !== null) {
      parts.push(disk.spindown_timeout > 0 ? `sleeps after ${disk.spindown_timeout} min` : "never sleeps");
    }
    return parts.join(" · ");
  }

  /** One device line with its state badges and the actions it may offer. */
  function deviceRow(
    device: BlockDevice,
    state: StorageState,
    actionsAllowed: boolean,
    indented: boolean,
  ): HTMLElement {
    const mounted = Boolean(device.mountpoint);
    const isRoot = state.root_device === device.path;
    const optical = isOptical(device);
    const isPartitionedDisk = device.kind === "disk" && device.children.length > 0;

    const tags: (Node | string)[] = [
      el("span", { class: "tabular text-[11px] text-neutral-500", text: bytes(device.size_bytes) }),
    ];
    if (device.fstype) {
      tags.push(badge(device.fstype, "muted"));
    } else if (optical) {
      tags.push(badge("empty", "muted"));
    } else if (isPartitionedDisk) {
      tags.push(badge("partitioned", "muted"));
    } else if (device.kind === "disk" || device.kind === "part") {
      tags.push(badge("unformatted", "warn"));
    }
    if (mounted) {
      tags.push(badge(`mounted at ${device.mountpoint}`, "ok"));
    }
    if (device.label) {
      tags.push(el("span", { class: "text-neutral-600", text: device.label }));
    }
    if (isRoot) {
      tags.push(badge("root filesystem", "err"));
    }

    // A rotational disk reports whether it is currently spinning. The badge is
    // filled in asynchronously so a slow drive probe never blocks the page. The
    // sleep editor belongs to the whole disk, so it stays on the top-level row.
    const spinnable =
      !indented &&
      !optical &&
      (Boolean(device.rotational) || (device.kind === "disk" && device.name.startsWith("sd")));
    let powerBadge: HTMLElement | null = null;
    if (spinnable) {
      powerBadge = badge("checking…", "muted");
      tags.push(powerBadge);
    }

    const actions: (Node | string)[] = [];
    if (spinnable) {
      actions.push(btn("edit", () => openSleepModal(device, powerBadge), "ghost", true));
    }
    if (actionsAllowed) {
      const canFormat =
        !mounted &&
        !isRoot &&
        !optical &&
        !hasMountedDescendant(device) &&
        (device.kind === "part" || (device.kind === "disk" && device.children.length === 0));
      if (canFormat) {
        actions.push(btn("format…", () => openFormat(device, state), "ghost", true));
      }
      if (!mounted && !isRoot && device.fstype && !hasMountedDescendant(device)) {
        actions.push(btn("mount…", () => openMount(device), "ghost", true));
      }
      if (mounted && !isProtected(device.mountpoint ?? "")) {
        actions.push(btn("unmount", () => void unmount(device), "ghost", true));
      }
    }

    const line = rowLine({
      name: device.path,
      sub: device.model ?? device.kind,
      tags,
      actions,
    });
    if (indented) {
      line.classList.add("pl-4");
    }

    if (powerBadge) {
      void storageApi
        .powerStatus(device.path)
        .then((res) => {
          if (res.state.includes("unsupported")) {
            powerBadge?.remove();
          } else if (res.state.includes("standby") || res.state.includes("sleep")) {
            powerBadge!.textContent = "standby (sleeping)";
            powerBadge!.className =
              "rounded border border-sky-500/30 bg-sky-500/10 px-1.5 py-0.5 text-[10px] text-sky-400";
          } else {
            powerBadge!.textContent = "active / spinning";
            powerBadge!.className =
              "rounded border border-emerald-500/30 bg-emerald-500/10 px-1.5 py-0.5 text-[10px] text-emerald-400";
          }
        })
        .catch(() => {
          powerBadge!.textContent = "rotational HDD";
        });
    }

    return line;
  }

  /** Per-disk sleep settings, opened from the row's edit button. */
  function openSleepModal(disk: BlockDevice, powerBadge: HTMLElement | null): void {
    const modal = openModal(`Sleep settings · ${disk.path}`, "max-w-md");

    let minutes = disk.spindown_timeout ?? 0;
    const picker = dropdown(
      String(minutes),
      SLEEP_CHOICES,
      async (value) => {
        minutes = Number.parseInt(value, 10) || 0;
        try {
          const res = await storageApi.spindown(disk.path, minutes);
          disk.spindown_timeout = minutes;
          setStatus(res.message, "ok");
        } catch (err) {
          setStatus(errorText(err), "error");
        }
      },
      "Choose a timeout",
    );

    modal.body.append(
      field(
        "Sleep after",
        picker.root,
        "Spin the disk down after this much idle time. It wakes automatically on the next access.",
      ),
    );

    const feedback = el("div", { class: "tabular text-[11px] text-neutral-500" });
    const sleepNow = button(
      "sleep now",
      "text-sky-400 border border-sky-500/20 hover:bg-sky-500/10",
      async () => {
        try {
          const res = await storageApi.standby(disk.path);
          setStatus(res.message, "ok");
          if (powerBadge) {
            powerBadge.textContent = "standby (sleeping)";
            powerBadge.className =
              "rounded border border-sky-500/30 bg-sky-500/10 px-1.5 py-0.5 text-[10px] text-sky-400";
          }
          feedback.textContent = "put to sleep";
        } catch (err) {
          feedback.className = "tabular text-[11px] text-rose-400";
          feedback.textContent = errorText(err);
          setStatus(errorText(err), "error");
        }
      },
    );

    const close = button("close", "", () => modal.close());
    modal.body.append(el("div", { class: "flex flex-wrap items-center gap-2" }, [sleepNow, close, feedback]));
  }

  function openFormat(device: BlockDevice, state: StorageState): void {
    const modal = openModal("format disk", "max-w-md");
    let fs = state.formats[0] ?? "ext4";
    let confirmation = "";

    modal.body.append(
      el("div", {
        class: "border border-rose-500/30 bg-rose-500/10 px-3 py-2 text-[11px] text-rose-300",
        text:
          `This erases everything on ${device.path} (${bytes(device.size_bytes)}` +
          `${device.model ? `, ${device.model}` : ""}). There is no undo.`,
      }),
    );
    const fsPicker = dropdown(
      fs,
      state.formats.map((name) => ({ value: name, label: name })),
      (value) => {
        fs = value;
      },
      "Choose a filesystem",
    );
    modal.body.append(field("filesystem", fsPicker.root));

    const typed = textInput(
      "",
      (value) => {
        confirmation = value;
      },
      { placeholder: device.path },
    );
    modal.body.append(
      field(`type ${device.path} to confirm`, typed),
    );

    const feedback = el("div", { class: "tabular text-[11px] text-neutral-500" });
    const confirm = dangerButton("Format Disk");
    const cancel = button("cancel", "", () => modal.close());
    confirm.addEventListener("click", async () => {
      if (confirmation.trim() !== device.path) {
        feedback.className = "tabular text-[11px] text-amber-400";
        feedback.textContent = `type ${device.path} exactly to confirm`;
        return;
      }
      confirm.disabled = true;
      busy = true;
      feedback.className = "tabular text-[11px] text-neutral-500";
      feedback.textContent = "formatting…";
      try {
        const result = await storageApi.format(device.path, fs);
        modal.close();
        setStatus(result.message, "ok");
      } catch (err) {
        feedback.className = "tabular text-[11px] text-rose-400";
        feedback.textContent = errorText(err);
      } finally {
        busy = false;
        confirm.disabled = false;
      }
      await load();
    });
    modal.body.append(el("div", { class: "flex flex-wrap items-center gap-2" }, [confirm, cancel, feedback]));
  }

  function openMount(device: BlockDevice): void {
    const modal = openModal("mount disk", "max-w-md");
    let path = `${MOUNT_PREFIX}${device.name}`;
    let persist = true;

    modal.body.append(
      el("div", {
        class: "text-[11px] text-neutral-400",
        text: `${device.path} (${device.fstype ?? "unknown"}) will be mounted and can be shown on the dashboard.`,
      }),
    );
    modal.body.append(
      field(
        "mount point",
        textInput(path, (value) => {
          path = value;
        }, { placeholder: "/mnt/disk1" }),
      ),
    );
    modal.body.append(
      el("div", { class: "text-[10px] text-neutral-600", text: `must be under ${MOUNT_PREFIX}` }),
    );

    const persistLabel = el("label", { class: "flex items-center gap-2 text-[11px] text-neutral-400" });
    const persistBox = document.createElement("input");
    persistBox.type = "checkbox";
    persistBox.checked = true;
    persistBox.addEventListener("change", () => {
      persist = persistBox.checked;
    });
    persistLabel.append(persistBox, el("span", { text: "add to /etc/fstab so it mounts at boot" }));
    modal.body.append(persistLabel);

    const feedback = el("div", { class: "tabular text-[11px] text-neutral-500" });
    const confirm = button("mount", "text-emerald-400 hover:border-emerald-500");
    const cancel = button("cancel", "", () => modal.close());
    confirm.addEventListener("click", async () => {
      confirm.disabled = true;
      busy = true;
      feedback.textContent = "mounting…";
      try {
        const result = await storageApi.mount(device.path, path.trim(), persist);
        modal.close();
        setStatus(result.message, "ok");
      } catch (err) {
        feedback.className = "tabular text-[11px] text-rose-400";
        feedback.textContent = errorText(err);
      } finally {
        busy = false;
        confirm.disabled = false;
      }
      await load();
    });
    modal.body.append(el("div", { class: "flex flex-wrap items-center gap-2" }, [confirm, cancel, feedback]));
  }

  async function unmount(device: BlockDevice): Promise<void> {
    const mountpoint = device.mountpoint ?? device.path;
    const confirmed = await confirmDialog({
      title: "Unmount drive",
      message:
        `${mountpoint} will be unmounted. Any program reading or writing it right now will hit an I/O error, so stop those first.`,
      confirmLabel: "Unmount",
    });
    if (!confirmed) {
      return;
    }
    busy = true;
    setStatus(`unmounting ${mountpoint}…`);
    try {
      const result = await storageApi.unmount(mountpoint);
      setStatus(result.message, "ok");
    } catch (err) {
      setStatus(errorText(err), "error");
    } finally {
      busy = false;
    }
    await load();
  }

  return {
    root,
    onShow: () => void load(),
  };
}

function isOptical(device: BlockDevice): boolean {
  return (
    device.kind === "rom" ||
    device.name.startsWith("sr") ||
    device.name.startsWith("cdrom") ||
    device.name.startsWith("dvd") ||
    device.path.includes("/sr")
  );
}

function hasMountedDescendant(device: BlockDevice): boolean {
  if (device.mountpoint) {
    return true;
  }
  return device.children.some(hasMountedDescendant);
}

function isProtected(mountpoint: string): boolean {
  const normalized = mountpoint.replace(/\/+$/, "") || "/";
  return PROTECTED_MOUNTS.includes(normalized);
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
