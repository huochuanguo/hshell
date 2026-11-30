import { Channel, invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { getCurrentWebview, type DragDropEvent } from "@tauri-apps/api/webview";
import { join } from "@tauri-apps/api/path";
import { open, save } from "@tauri-apps/plugin-dialog";
import {
  createElement,
  Folder,
  File,
  FileCode,
  FileArchive,
  Image,
  Link,
  Upload,
  Download,
  ArrowUp,
  RotateCw,
  FolderPlus,
} from "lucide";
import { UploadPicker } from "./upload-picker";
import { copyText } from "./clipboard";
import { requestAuthentication } from "./auth";
import type { Profile } from "./types";
import { remoteJoin, remoteParent, localBasename, downloadName } from "./paths";

interface Entry {
  name: string;
  directory: boolean;
  symlink: boolean;
  size: number | null;
  modified: number | null;
  owner: string | null;
}
interface BrowserPosition {
  path: string;
  filter: string;
  selected: Set<string>;
  scroll: number;
  limit: number;
}

const activeTask = (task: Task) =>
  ["queued", "running", "pausing"].includes(task.status);

interface Task {
  id: string;
  name: string;
  host: string;
  profileId: string;
  username: string;
  port: number | null;
  direction: "Upload" | "Download";
  local: string;
  remote: string;
  partial: string;
  group: { id: string; remote: string } | null;
  status: string;
  bytes: number;
  total: number;
  verifying: boolean;
  error: string | null;
}
interface TaskSnapshot {
  tasks: Task[];
  uploadLimit: number;
  downloadLimit: number;
}
interface UploadPreview {
  id: string;
  files: number;
  folders: number;
  conflicts: number;
  examples: string[];
  skipped: number;
}
interface UploadReport {
  added: number;
  folders: number;
  skipped: number;
}
type BrowseEvent =
  | { type: "ready" }
  | { type: "entries"; generation: number; entries: Entry[] }
  | {
      type: "listed";
      generation: number;
      path: string | null;
      error: string | null;
    }
  | { type: "changed"; error: string | null }
  | { type: "closed"; error: string }
  | { type: "auth"; request_id: string; prompt: string; confirm: boolean };
type TransferEvent =
  | { type: "task"; task: Task }
  | {
      type: "auth";
      id: string;
      request_id: string;
      prompt: string;
      confirm: boolean;
    };
const escape = (text: string) =>
  text.replace(
    /[&<>"']/g,
    (c) =>
      ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[
        c
      ]!,
  );
const icons = {
  Folder,
  File,
  FileCode,
  FileArchive,
  Image,
  Link,
  Upload,
  Download,
  ArrowUp,
  RotateCw,
  FolderPlus,
};
function icon(name: keyof typeof icons) {
  const [tag, attrs, children] = icons[name];
  return createElement([
    tag,
    { ...attrs, width: 16, height: 16, "aria-hidden": "true" },
    children,
  ]).outerHTML;
}
function size(bytes: number | null) {
  if (bytes === null) return "—";
  let value = bytes;
  for (const unit of ["KiB", "MiB", "GiB", "TiB", "PiB", "EiB"]) {
    if (value < 1024) break;
    value /= 1024;
    if (value < 1024) return `${value.toFixed(1)} ${unit}`;
  }
  return `${bytes} B`;
}

function modifiedTime(seconds: number | null) {
  if (seconds === null) return "—";
  const date = new Date(seconds * 1000);
  const pad = (value: number) => String(value).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}
function kind(entry: Entry): keyof typeof icons {
  if (entry.symlink) return "Link";
  if (entry.directory) return "Folder";
  const ext = entry.name.split(".").at(-1)?.toLowerCase() ?? "";
  if (/^(zip|gz|tgz|bz2|xz|zst|tar|7z|rar|deb|rpm)$/.test(ext))
    return "FileArchive";
  if (/^(png|jpg|jpeg|gif|webp|svg|bmp|ico|avif)$/.test(ext)) return "Image";
  if (
    /^(sh|bash|py|rs|js|ts|jsx|tsx|go|c|h|cpp|java|json|yaml|yml|toml|ini|conf|xml|sql|css|html)$/.test(
      ext,
    )
  )
    return "FileCode";
  return "File";
}

export class FilesPane {
  private profile: Profile | null = null;
  private opened = false;
  private browser = "";
  private opening = Promise.resolve();
  private ready = false;
  private busy = false;
  private generation = 0;
  private directory = ".";
  private listedDirectory = "";
  private entries: Entry[] = [];
  private visibleEntries: Entry[] = [];
  private selection = new Set<Entry>();
  private cursor = -1;
  private anchor = -1;
  private choosingDownload = false;
  private limit = 500;
  private choosingUpload = false;
  private uploadRefresh = false;
  private pointerInFiles = false;
  private tasks = new Map<string, Task>();
  private authAbort = new AbortController();
  private transferAuth = new Map<string, AbortController>();
  private workspace: string | null = null;
  private positions = new Map<string, BrowserPosition>();
  private restorePosition?: BrowserPosition;
  private uploadPicker = new UploadPicker();
  private nameDialog: HTMLDialogElement;

  constructor(
    private root: HTMLElement,
    private notify: (message: string) => void,
    private confirm: (
      title: string,
      message: string,
      action?: string,
    ) => Promise<boolean>,
    private tasksChanged: (total: number, running: number) => void,
  ) {
    root.innerHTML = `
      <div class="file-browser">
      <div class="files-heading"><strong>远程文件</strong><p class="files-host"></p></div>
      <form class="files-path"><button type="button" class="icon-button" data-action="up" aria-label="上一级目录">${icon("ArrowUp")}</button><input aria-label="远程 Unix 目录" placeholder="/home/user" spellcheck="false"><button type="submit" class="icon-button" aria-label="打开远程目录">${icon("RotateCw")}</button></form>
      <div class="files-tools"><div class="files-actions"><button type="button" class="dark-button" data-action="upload" aria-haspopup="dialog" title="选择文件和文件夹，也可拖入或在文件列表粘贴">${icon("Upload")} 上传</button><button class="dark-button" data-action="download">${icon("Download")} 下载</button><button class="icon-button" data-action="mkdir" aria-label="新建远程目录">${icon("FolderPlus")}</button><button class="dark-button" data-action="connect">重新连接</button></div>
      <input class="files-filter" type="search" aria-label="按文件名筛选当前目录" placeholder="筛选文件名" autocomplete="off" spellcheck="false"></div>
      <p class="files-message" role="status"></p>
      <p class="files-message files-filter-result" role="status" hidden></p>
      <div class="files-list-scroll">
        <div class="file-columns" aria-hidden="true"><span>名称</span><span class="file-type">类型</span><span class="file-size">大小</span><span class="file-modified" title="本地时区">修改时间</span><span class="file-owner" title="优先显示远端用户名，没有用户名时显示 UID">所有者</span></div>
        <div class="files-list" role="listbox" aria-label="远程文件，可多选" aria-multiselectable="true" tabindex="0"></div>
      </div>
      <div class="files-paste-menu" popover><button type="button" class="dark-button" data-action="paste-upload">粘贴并上传 <kbd>Ctrl+V</kbd></button></div>
      <div class="files-selection"><button class="dark-button" data-action="copy-path">复制路径</button><button class="dark-button" data-action="rename">重命名</button><button class="dark-button" data-action="remove">删除</button><span></span></div>
      </div>
      <div class="transfers-heading"><strong>传输任务</strong><span class="transfer-limits"></span></div><div class="transfer-list" aria-label="传输任务"></div>
      <p class="files-note">关闭文件标签后传输继续。退出保留断点，重新打开后手动继续。</p>`;
    this.nameDialog = document.createElement("dialog");
    this.nameDialog.className = "file-name-dialog";
    this.nameDialog.innerHTML = `<form><h2></h2><label>远程名称<input required maxlength="255" autocomplete="off" spellcheck="false"></label><p class="form-error" role="alert"></p><div class="dialog-actions"><button type="button" class="secondary">取消</button><button class="primary" type="submit">确定</button></div></form>`;
    document.body.append(this.nameDialog);
    root.addEventListener("click", (event) => {
      const button = (event.target as HTMLElement).closest<HTMLButtonElement>(
        "button[data-action]",
      );
      if (button && !button.disabled)
        void this.action(button.dataset.action!).catch((error) =>
          this.notify(String(error)),
        );
    });
    root.querySelector("form")!.onsubmit = (event) => {
      event.preventDefault();
      void this.list(this.input.value);
    };
    this.filterInput.addEventListener("input", () => {
      this.limit = 500;
      this.clearSelection();
      this.el(".files-list-scroll").scrollTop = 0;
      this.renderEntries();
    });
    const fileArea = this.el(".files-list-scroll");
    const pasteMenu = this.el(".files-paste-menu");
    fileArea.addEventListener(
      "pointerenter",
      () => (this.pointerInFiles = true),
    );
    fileArea.addEventListener(
      "pointerleave",
      () => (this.pointerInFiles = false),
    );
    fileArea.addEventListener("contextmenu", (event) => {
      event.preventDefault();
      if (!this.canUpload()) return;
      pasteMenu.showPopover();
      const { width, height } = pasteMenu.getBoundingClientRect();
      const bounds = fileArea.getBoundingClientRect();
      const x = event.clientX || bounds.left + 8;
      const y = event.clientY || bounds.top + 8;
      pasteMenu.style.left = `${Math.max(0, Math.min(x, innerWidth - width))}px`;
      pasteMenu.style.top = `${Math.max(0, Math.min(y, innerHeight - height))}px`;
      pasteMenu.querySelector("button")!.focus();
    });
    document.addEventListener("keydown", (event) => {
      const target = event.target;
      if (
        event.defaultPrevented ||
        event.isComposing ||
        !event.ctrlKey ||
        event.altKey ||
        event.metaKey ||
        event.key.toLowerCase() !== "v" ||
        !this.canUpload() ||
        document.querySelector("dialog[open]") ||
        (target instanceof HTMLElement &&
          (target.isContentEditable ||
            target.matches("input, textarea, select"))) ||
        !(
          this.pointerInFiles ||
          (target instanceof Node && fileArea.contains(target)) ||
          pasteMenu.matches(":popover-open")
        )
      )
        return;
      event.preventDefault();
      if (!event.repeat)
        void this.pasteUpload().catch((error) => this.notify(String(error)));
    });
    this.el(".files-list").addEventListener("keydown", (event) => {
      if (
        event.target !== this.el(".files-list") ||
        !["ArrowDown", "ArrowUp", "Enter", " "].includes(event.key) ||
        !this.visibleEntries.length
      )
        return;
      event.preventDefault();
      const entry = this.selected;
      if (event.key === "Enter") {
        if (entry && (entry.directory || entry.symlink))
          void this.list(remoteJoin(this.directory, entry.name));
        else if (this.selection.size)
          void this.download().catch((error) => this.notify(String(error)));
        return;
      }
      const next =
        event.key === " "
          ? Math.max(0, this.cursor)
          : Math.max(
              0,
              Math.min(
                this.visibleEntries.length - 1,
                this.cursor + (event.key === "ArrowDown" ? 1 : -1),
              ),
            );
      this.selectRow(
        next,
        event.key === " " || event.ctrlKey || event.metaKey,
        event.shiftKey,
        event.key !== " ",
      );
      if (next >= this.limit) {
        this.limit = next + 1;
        this.renderEntries();
      }
      this.el(".files-list")
        .querySelector<HTMLElement>(`#remote-entry-${next}`)
        ?.scrollIntoView({ block: "nearest" });
    });
  }

  private get selected(): Entry | undefined {
    return this.selection.size === 1
      ? this.selection.values().next().value
      : undefined;
  }

  private clearSelection() {
    this.selection.clear();
    this.cursor = this.anchor = -1;
  }

  private selectRow(
    index: number,
    toggle: boolean,
    range: boolean,
    moving = false,
  ) {
    const entry = this.visibleEntries[index];
    if (!entry) return;
    const previous = this.cursor;
    this.cursor = index;
    if (range) {
      if (this.anchor < 0) this.anchor = Math.max(0, previous);
      if (!toggle) this.selection.clear();
      for (
        let i = Math.min(index, this.anchor);
        i <= Math.max(index, this.anchor);
        i++
      )
        this.selection.add(this.visibleEntries[i]);
    } else if (!moving || !toggle) {
      this.anchor = index;
      if (!toggle) this.selection.clear();
      if (toggle && this.selection.has(entry)) this.selection.delete(entry);
      else this.selection.add(entry);
    }
    this.renderSelection();
  }

  private renderSelection() {
    const list = this.el(".files-list");
    for (const row of list.querySelectorAll<HTMLElement>(
      "[data-entry-index]",
    )) {
      const index = Number(row.dataset.entryIndex);
      row.setAttribute(
        "aria-selected",
        String(this.selection.has(this.visibleEntries[index])),
      );
      row.classList.toggle("file-cursor", index === this.cursor);
    }
    if (this.cursor >= 0 && this.cursor < this.limit)
      list.setAttribute("aria-activedescendant", `remote-entry-${this.cursor}`);
    else list.removeAttribute("aria-activedescendant");
    this.el(".files-selection span").textContent =
      this.selected?.name ??
      (this.selection.size
        ? `已选 ${this.selection.size} 项`
        : "Ctrl 多选 · Shift 连选");
    this.controls();
  }

  private get uploadButton() {
    return this.el<HTMLButtonElement>('[data-action="upload"]');
  }

  private canUpload() {
    return (
      this.opened &&
      this.ready &&
      !this.busy &&
      !this.choosingUpload &&
      !this.choosingDownload &&
      !!this.listedDirectory &&
      this.listedDirectory === this.directory
    );
  }

  private dragDrop(event: DragDropEvent) {
    const active =
      event.type !== "leave" &&
      this.canUpload() &&
      !document.querySelector("dialog[open]") &&
      this.el(".files-list-scroll").contains(
        document.elementFromPoint(
          event.position.x / devicePixelRatio,
          event.position.y / devicePixelRatio,
        ),
      );
    this.root.classList.toggle("drag-upload", active && event.type !== "drop");
    if (event.type === "drop" && active && event.paths.length)
      void this.upload(event.paths).catch((error) =>
        this.notify(String(error)),
      );
  }

  private el<T extends HTMLElement = HTMLElement>(selector: string) {
    return this.root.querySelector<T>(selector)!;
  }
  private get input() {
    return this.el<HTMLInputElement>(".files-path input");
  }
  private get filterInput() {
    return this.el<HTMLInputElement>(".files-filter");
  }

  private message(text: string) {
    this.el(".files-message").textContent = text;
  }

  async boot() {
    // 监听先于快照；已收到终态的任务不能被较旧的快照重新加入。
    let seen: Set<string> | undefined = new Set();
    await listen<TransferEvent>("sftp-transfer", ({ payload }) => {
      if (payload.type === "task") {
        const { task } = payload;
        const previous = this.tasks.get(task.id);
        seen?.add(task.id);
        const uploaded =
          task.direction === "Upload" && task.status === "complete";
        if (uploaded) this.removeTask(task);
        else this.tasks.set(task.id, task);
        if (!["running", "pausing"].includes(payload.task.status)) {
          this.transferAuth.get(payload.task.id)?.abort();
          this.transferAuth.delete(payload.task.id);
        }
        if (!uploaded) {
          if (
            previous?.status === task.status &&
            previous.verifying === task.verifying &&
            previous.error === task.error
          )
            this.updateProgress(task);
          else this.renderTask(task);
        }
        if (previous?.status !== task.status) this.reportTasks();
        if (
          uploaded &&
          this.ready &&
          this.profile?.id === task.profileId &&
          this.profile.host === task.host &&
          this.profile.username === task.username &&
          this.profile.port === task.port &&
          remoteParent(task.remote) === this.directory
        ) {
          this.uploadRefresh = true;
          this.flushUploadRefresh();
        }
      } else {
        let abort = this.transferAuth.get(payload.id);
        if (!abort) {
          abort = new AbortController();
          this.transferAuth.set(payload.id, abort);
        }
        void requestAuthentication(
          {
            name: this.tasks.get(payload.id)?.name ?? "SFTP 传输",
            prompt: payload.prompt,
            confirm: payload.confirm,
          },
          abort.signal,
        )
          .then(async (answer) => {
            if (abort.signal.aborted) return;
            if (answer === null)
              await invoke("sftp_task_action", {
                id: payload.id,
                action: "pause",
              });
            else
              await invoke("sftp_auth", {
                id: payload.id,
                requestId: payload.request_id,
                answer,
                transfer: true,
              });
          })
          .catch((error) => this.notify(String(error)));
      }
    });
    await getCurrentWebview().onDragDropEvent(({ payload }) =>
      this.dragDrop(payload),
    );
    const { tasks, uploadLimit, downloadLimit } =
      await invoke<TaskSnapshot>("sftp_tasks");
    this.el(".transfer-limits").textContent =
      `上传最多 ${uploadLimit} 路 · 下载最多 ${downloadLimit} 路`;
    for (const task of tasks) {
      if (!seen?.has(task.id)) {
        this.tasks.set(task.id, task);
        this.renderTask(task);
      }
    }
    seen = undefined;
    this.reportTasks();
  }

  openWorkspace(id: string, profile: Profile | null) {
    if (this.workspace !== id) {
      if (this.workspace && this.listedDirectory)
        this.positions.set(this.workspace, this.position());
      this.stopBrowser();
      this.workspace = id;
      this.profile = profile ? { ...profile } : null;
      this.restorePosition = this.positions.get(id);
      this.directory = this.restorePosition?.path ?? ".";
      this.input.value = this.directory;
      this.el(".file-browser").hidden = !profile;
      this.root.classList.toggle("transfers-only", !profile);
      if (profile) void this.startBrowser();
    }
    this.setVisible(true);
  }

  setVisible(visible: boolean) {
    this.opened = visible;
    this.root.hidden = !visible;
    this.root.classList.remove("drag-upload");
    if (!visible) {
      this.uploadPicker.close();
      this.el(".files-paste-menu").hidePopover();
      this.pointerInFiles = false;
    }
    this.controls();
    this.flushUploadRefresh();
  }

  forgetWorkspace(id: string) {
    this.positions.delete(id);
    if (this.workspace !== id) return;
    this.workspace = null;
    this.profile = null;
    this.restorePosition = undefined;
    this.stopBrowser();
    this.setVisible(false);
  }

  private position(): BrowserPosition {
    return {
      path: this.directory,
      filter: this.filterInput.value,
      selected: new Set([...this.selection].map((entry) => entry.name)),
      scroll: this.el(".files-list-scroll").scrollTop,
      limit: this.limit,
    };
  }

  private stopBrowser() {
    const id = this.browser;
    this.browser = "";
    this.uploadRefresh = false;
    this.el(".files-paste-menu").hidePopover();
    this.uploadPicker.close();
    this.ready = false;
    this.busy = false;
    this.listedDirectory = "";
    this.root.classList.remove("drag-upload");
    this.authAbort.abort();
    this.authAbort = new AbortController();
    this.filterInput.value = "";
    this.entries = [];
    this.clearSelection();
    this.renderEntries();
    this.controls();
    if (id)
      void invoke("sftp_close", { id }).catch((error) =>
        this.notify(String(error)),
      );
  }

  private async startBrowser() {
    if (this.browser) {
      if (this.listedDirectory) this.restorePosition = this.position();
      this.stopBrowser();
    }
    const profile = this.profile;
    this.el(".files-host").textContent = profile
      ? `${profile.name} · ${profile.username ? `${profile.username}@` : ""}${profile.host}${profile.port ? ` · 端口 ${profile.port}` : ""}`
      : "";
    if (!this.profile) {
      this.message("尚未选择服务器，已有传输任务仍可继续。");
      return;
    }
    const id = crypto.randomUUID();
    this.browser = id;
    const signal = this.authAbort.signal;
    const onEvent = new Channel<BrowseEvent>();
    onEvent.onmessage = (event) => {
      if (this.browser !== id) return;
      if (event.type === "ready") {
        this.ready = true;
        void this.list(this.directory);
      } else if (event.type === "entries") {
        if (event.generation === this.generation)
          this.entries.push(...event.entries);
      } else if (
        event.type === "listed" &&
        event.generation === this.generation
      ) {
        this.busy = false;
        const position = this.restorePosition;
        this.restorePosition = undefined;
        if (event.error) {
          this.entries = [];
          this.message(event.error);
        } else {
          if (this.directory !== event.path) {
            this.filterInput.value = "";
            this.uploadRefresh = false;
          }
          this.directory = event.path!;
          this.listedDirectory = event.path!;
          this.input.value = this.directory;
          this.entries.sort(
            (a, b) =>
              Number(b.directory) - Number(a.directory) ||
              a.name.localeCompare(b.name, "zh-CN", { numeric: true }),
          );
          this.message(
            this.entries.length ? `${this.entries.length} 项` : "目录为空",
          );
          if (position?.path === this.directory) {
            this.filterInput.value = position.filter;
            this.limit = position.limit;
            this.selection = new Set(
              this.entries.filter((entry) => position.selected.has(entry.name)),
            );
          }
        }
        this.renderEntries();
        if (position?.path === this.listedDirectory)
          this.el(".files-list-scroll").scrollTop = position.scroll;
        this.controls();
        this.flushUploadRefresh();
      } else if (event.type === "changed") {
        this.busy = false;
        if (event.error) {
          this.message(event.error);
          this.controls();
          this.flushUploadRefresh();
        } else void this.list(this.directory);
      } else if (event.type === "closed") {
        this.uploadPicker.close();
        this.authAbort.abort();
        this.ready = false;
        this.busy = false;
        this.message(event.error);
        this.controls();
      } else if (event.type === "auth") {
        void requestAuthentication(
          {
            name: this.profile?.name ?? "SFTP",
            prompt: event.prompt,
            confirm: event.confirm,
          },
          signal,
        )
          .then(async (answer) => {
            if (this.browser !== id || signal.aborted) return;
            if (answer === null) {
              this.stopBrowser();
              this.message("已取消 SFTP 连接");
            } else
              await invoke("sftp_auth", {
                id,
                requestId: event.request_id,
                answer,
                transfer: false,
              });
          })
          .catch((error) => this.notify(String(error)));
      }
    };
    this.message("正在连接 SFTP…");
    // 后端只保留一路浏览连接，旧的打开请求不能覆盖较新的标签。
    const opening = this.opening.then(async () => {
      if (this.browser !== id) return;
      await invoke("sftp_open", { id, profile, onEvent });
      if (this.browser !== id) await invoke("sftp_close", { id });
    });
    this.opening = opening.catch(() => {});
    try {
      await opening;
    } catch (error) {
      if (this.browser === id) {
        this.message(String(error));
        this.controls();
      }
    }
  }

  private flushUploadRefresh() {
    if (this.uploadRefresh && this.canUpload())
      void this.list(this.directory, true);
  }

  private async list(path: string, preserveSelection = false) {
    if (
      !this.ready ||
      this.busy ||
      (this.choosingUpload && this.listedDirectory)
    )
      return;
    if (this.workspace && this.listedDirectory) {
      const position = this.position();
      this.positions.set(this.workspace, position);
      if (preserveSelection) this.restorePosition = position;
    }
    const id = this.browser;
    this.uploadRefresh = false;
    this.busy = true;
    this.entries = [];
    this.clearSelection();
    this.listedDirectory = "";
    this.limit = 500;
    this.renderEntries();
    this.controls();
    this.message("正在读取目录…");
    try {
      await invoke("sftp_request", {
        id,
        request: { type: "list", generation: ++this.generation, path },
      });
    } catch (error) {
      if (this.browser !== id) return;
      this.busy = false;
      this.message(String(error));
      this.controls();
    }
  }

  private controls() {
    for (const button of this.root.querySelectorAll<HTMLButtonElement>(
      ".files-actions button, .files-path button, .files-selection button",
    )) {
      const action = button.dataset.action;
      if (action === "upload") {
        button.disabled = !this.canUpload();
        continue;
      }
      button.disabled =
        action === "connect"
          ? !this.profile || this.choosingUpload
          : !this.ready ||
            this.busy ||
            this.choosingUpload ||
            (action === "download" &&
              (this.choosingDownload ||
                ![...this.selection].some(
                  (entry) => !entry.directory && !entry.symlink,
                ))) ||
            (["rename", "remove", "copy-path"].includes(action ?? "") &&
              !this.selected);
    }
    this.input.disabled = !this.ready || this.busy || this.choosingUpload;
    this.filterInput.disabled =
      !this.ready || this.busy || !this.listedDirectory;
  }

  private renderEntries() {
    const list = this.el(".files-list");
    list.replaceChildren();
    const fragment = document.createDocumentFragment();
    const query = this.filterInput.value.trim().toLowerCase();
    const visible = query
      ? this.entries.filter((entry) => entry.name.toLowerCase().includes(query))
      : this.entries;
    this.visibleEntries = visible;
    const summary = this.el(".files-filter-result");
    summary.hidden = !query || !this.listedDirectory;
    summary.textContent = summary.hidden
      ? ""
      : visible.length
        ? `${visible.length} / ${this.entries.length} 项`
        : "没有匹配的文件或目录";
    for (const [index, entry] of visible.slice(0, this.limit).entries()) {
      const row = document.createElement("button");
      const category = kind(entry);
      row.className = `file-row kind-${category.toLowerCase()}`;
      row.type = "button";
      row.setAttribute("role", "option");
      row.id = `remote-entry-${index}`;
      row.dataset.entryIndex = String(index);
      row.tabIndex = -1;
      const type = entry.symlink
        ? "符号链接"
        : entry.directory
          ? "目录"
          : "文件";
      const bytes = entry.directory ? "—" : size(entry.size);
      const modified = modifiedTime(entry.modified);
      const owner = entry.owner ?? "—";
      row.title = `${entry.name}\n类型：${type} · 大小：${bytes}\n修改时间：${modified}\n所有者：${owner}`;
      row.setAttribute("aria-label", row.title);
      row.innerHTML = `<span class="file-name">${icon(category)}<span>${escape(entry.name)}</span></span><small class="file-type">${type}</small><small class="file-size">${bytes}</small><small class="file-modified">${modified}</small><small class="file-owner">${escape(owner)}</small>`;
      row.onclick = (event) => {
        this.selectRow(index, event.ctrlKey || event.metaKey, event.shiftKey);
        list.focus({ preventScroll: true });
      };
      row.ondblclick = (event) => {
        if (event.ctrlKey || event.metaKey || event.shiftKey) return;
        if (entry.directory || entry.symlink)
          void this.list(remoteJoin(this.directory, entry.name));
        else void this.download().catch((error) => this.notify(String(error)));
      };
      fragment.append(row);
    }
    if (visible.length > this.limit) {
      const more = document.createElement("button");
      more.className = "dark-button";
      more.textContent = `显示更多（剩余 ${visible.length - this.limit} 项）`;
      more.onclick = () => {
        this.limit += 500;
        this.renderEntries();
      };
      fragment.append(more);
    }
    list.append(fragment);
    this.renderSelection();
  }

  private updateProgress(task: Task) {
    const row = this.root.querySelector<HTMLElement>(
      `[data-transfer-id="${CSS.escape(task.id)}"]`,
    );
    if (!row) {
      this.renderTask(task);
      return;
    }
    row.querySelector("progress")!.value = task.total
      ? Math.min(100, (task.bytes / task.total) * 100)
      : 0;
    row.querySelector("p")!.textContent =
      `${task.name} · ${size(task.bytes)} / ${size(task.total)}`;
  }

  private reportTasks() {
    const list = this.el(".transfer-list");
    const counts = new Map<
      string,
      { total: number; running: number; paused: number }
    >();
    let active = 0;
    for (const task of this.tasks.values()) {
      if (activeTask(task)) active++;
      if (!task.group) continue;
      const id = task.group.id;
      const count = counts.get(id) ?? { total: 0, running: 0, paused: 0 };
      count.total++;
      if (task.status === "running" || task.status === "pausing")
        count.running++;
      if (task.status === "paused") count.paused++;
      counts.set(id, count);
    }
    for (const group of list.querySelectorAll<HTMLElement>(
      "[data-transfer-group]",
    )) {
      const count = counts.get(group.dataset.transferGroup!);
      if (!count) group.remove();
      else {
        const summary = group.querySelector(".transfer-group-status")!;
        const text = `剩余 ${count.total} 项${count.running ? ` · ${count.running} 进行中` : ""}${count.paused ? ` · ${count.paused} 待处理` : ""}`;
        if (summary.textContent !== text) summary.textContent = text;
      }
    }
    this.tasksChanged(this.tasks.size, active);
    if (!this.tasks.size && !list.querySelector(".files-message")) {
      const empty = document.createElement("p");
      empty.className = "files-message";
      empty.textContent = "暂无传输任务";
      list.append(empty);
    }
  }

  private removeTask(task: Task) {
    this.tasks.delete(task.id);
    this.root
      .querySelector(`[data-transfer-id="${CSS.escape(task.id)}"]`)
      ?.remove();
  }

  private taskContainer(task: Task, list: HTMLElement) {
    if (!task.group) return list;
    const { id, remote } = task.group;
    let group = list.querySelector<HTMLDetailsElement>(
      `[data-transfer-group="${CSS.escape(id)}"]`,
    );
    if (!group) {
      group = document.createElement("details");
      group.className = "transfer-group";
      group.dataset.transferGroup = id;
      group.innerHTML = `<summary>${icon("Folder")}<strong title="${escape(`${task.name} · ${remote}`)}">${escape(remote.split("/").at(-1)!)}</strong><span class="transfer-group-status"></span></summary><div class="transfer-group-files"></div>`;
      list.append(group);
    }
    return group.querySelector<HTMLElement>(".transfer-group-files")!;
  }

  private renderTask(task: Task) {
    const list = this.el(".transfer-list");
    const status: Record<string, string> = {
      queued: "等待传输",
      running: "传输中",
      paused: "已暂停",
      pausing: "正在暂停",
      complete: "已完成",
    };
    const row = document.createElement("div");
    row.className = "transfer-row";
    row.dataset.transferId = task.id;
    const progress = task.total
      ? Math.min(100, (task.bytes / task.total) * 100)
      : 0;
    const filename = task.group
      ? task.remote.slice(task.group.remote.length + 1)
      : task.direction === "Upload"
        ? localBasename(task.local)
        : (task.remote.split("/").at(-1) ?? task.remote);
    row.innerHTML = `<div>${icon(task.direction)}<strong title="${escape(task.local)}">${escape(filename)}</strong><span>${task.verifying ? "校验断点" : (status[task.status] ?? task.status)}</span></div><progress max="100" value="${progress}" aria-label="传输进度"></progress><p>${escape(task.name)} · ${size(task.bytes)} / ${size(task.total)}</p><p class="transfer-error" ${task.error ? "" : "hidden"}></p><div class="transfer-actions"></div>`;
    row.querySelector(".transfer-error")!.textContent = task.error;
    const actions = row.querySelector(".transfer-actions")!;
    if (task.status !== "complete") {
      const button = document.createElement("button");
      button.className = "dark-button";
      const active = ["running", "queued", "pausing"].includes(task.status);
      button.textContent = active ? "暂停" : "继续";
      button.disabled = task.status === "pausing";
      button.onclick = () => {
        void invoke("sftp_task_action", {
          id: task.id,
          action: active ? "pause" : "resume",
        }).catch((error) => this.notify(String(error)));
      };
      actions.append(button);
    }
    const remove = document.createElement("button");
    remove.className = "dark-button";
    remove.textContent = "移除";
    remove.disabled = ["running", "pausing"].includes(task.status);
    remove.onclick = () => {
      void (async () => {
        if (
          task.status !== "complete" &&
          !(await this.confirm(
            "移除此传输任务？",
            `断点记录将删除，临时文件仍保留在：${task.partial}。可按需手动清理。`,
            "移除任务",
          ))
        )
          return;
        await invoke("sftp_task_action", { id: task.id, action: "remove" });
        this.removeTask(task);
        this.reportTasks();
      })().catch((error) => this.notify(String(error)));
    };
    actions.append(remove);
    list.querySelector(".files-message")?.remove();
    const previous = list.querySelector(
      `[data-transfer-id="${CSS.escape(task.id)}"]`,
    );
    if (previous) previous.replaceWith(row);
    else this.taskContainer(task, list).append(row);
  }

  private askName(title: string, initial = ""): Promise<string | null> {
    if (this.nameDialog.open) return Promise.resolve(null);
    const dialog = this.nameDialog,
      input = dialog.querySelector("input")!,
      form = dialog.querySelector("form")!,
      cancel = dialog.querySelector<HTMLButtonElement>(
        'button[type="button"]',
      )!,
      error = dialog.querySelector(".form-error")!;
    dialog.querySelector("h2")!.textContent = title;
    input.value = initial;
    error.textContent = "";
    return new Promise((resolve) => {
      const finish = (name: string | null) => {
        dialog.close();
        resolve(name);
      };
      form.onsubmit = (event) => {
        event.preventDefault();
        if (
          !input.value ||
          [".", ".."].includes(input.value) ||
          /[/\0]/.test(input.value)
        ) {
          error.textContent = "名称不能为空，不能包含斜杠或使用 .、..";
          return;
        }
        finish(input.value);
      };
      cancel.onclick = () => finish(null);
      dialog.oncancel = (event) => {
        event.preventDefault();
        finish(null);
      };
      dialog.showModal();
      input.focus();
      input.select();
    });
  }

  private pasteUpload() {
    this.el(".files-paste-menu").hidePopover();
    return this.upload(async () => {
      const paths = await invoke<string[]>("sftp_clipboard_paths");
      if (!paths.length) this.notify("剪贴板中没有可上传的本地文件或文件夹。");
      return paths;
    });
  }

  private async upload(source?: string[] | (() => Promise<string[]>)) {
    if (!this.canUpload()) return;
    const { browser, directory, generation } = this;
    const current = () =>
      this.opened &&
      this.ready &&
      !this.busy &&
      this.browser === browser &&
      this.generation === generation &&
      this.listedDirectory === directory;
    this.choosingUpload = true;
    this.controls();
    let refresh = false;
    let inspecting = false;
    try {
      const paths =
        typeof source === "function"
          ? await source()
          : (source ?? (await this.uploadPicker.choose(directory)));
      if (!paths.length || !current()) return;
      inspecting = true;
      this.message("正在扫描本地文件并检查远程目标…");
      const preview = await invoke<UploadPreview>("sftp_inspect_upload", {
        id: browser,
        directory,
        paths,
      });
      if (!current()) return;
      const replace =
        preview.conflicts > 0 &&
        (await this.confirm(
          "替换远程同名文件？",
          `${preview.examples.join("、")}${preview.conflicts > preview.examples.length ? ` 等 ${preview.conflicts} 项` : ""}。取消将跳过同名文件，其他文件照常上传。`,
          "替换同名文件",
        ));
      if (!current()) return;
      if (preview.files === 0 && preview.folders === 0) {
        this.notify(
          `没有可上传的项目${preview.skipped ? `，已跳过 ${preview.skipped} 项` : ""}。`,
        );
        return;
      }
      this.message("正在准备远程目录和上传队列…");
      refresh = true;
      const report = await invoke<UploadReport>("sftp_prepare_upload", {
        id: browser,
        plan: preview.id,
        replace,
      });
      this.notify(
        `已加入 ${report.added} 项上传，已创建 ${report.folders} 个文件夹${report.skipped ? `，跳过 ${report.skipped} 项` : ""}。`,
      );
    } finally {
      this.choosingUpload = false;
      this.controls();
      if (current() && refresh) void this.list(directory);
      else if (current() && inspecting)
        this.message(
          this.entries.length ? `${this.entries.length} 项` : "目录为空",
        );
      this.flushUploadRefresh();
    }
  }

  private async download() {
    if (
      this.choosingDownload ||
      !this.profile ||
      !this.listedDirectory ||
      this.busy ||
      !this.ready
    )
      return;
    const { profile, directory, browser, generation } = this;
    const selected = [...this.selection];
    const files = selected.filter(
      (entry) => !entry.directory && !entry.symlink,
    );
    if (!files.length) return;
    const batch = selected.length > 1;
    const current = () =>
      this.ready &&
      !this.busy &&
      this.browser === browser &&
      this.generation === generation &&
      this.listedDirectory === directory;
    this.choosingDownload = true;
    this.controls();
    try {
      if (!batch) {
        const entry = files[0];
        const local = await save({
          title: "保存下载文件（选择已有文件时将替换）",
          defaultPath: downloadName(entry.name),
        });
        if (local && current())
          await invoke("sftp_enqueue", {
            profile,
            direction: "Download",
            local,
            remotePath: remoteJoin(directory, entry.name),
            replace: true,
          });
        return;
      }
      const folder = await open({
        title: "选择批量下载目录（跳过已有文件）",
        multiple: false,
        directory: true,
      });
      if (!folder || !current()) return;
      const names = new Set<string>();
      let skipped = selected.length - files.length;
      let added = 0;
      const failures: string[] = [];
      for (const entry of files) {
        const name = downloadName(entry.name);
        const key = name.toLowerCase();
        if (names.has(key)) {
          skipped++;
          continue;
        }
        names.add(key);
        try {
          const id = await invoke<string | null>("sftp_enqueue", {
            profile,
            direction: "Download",
            local: await join(folder, name),
            remotePath: remoteJoin(directory, entry.name),
            replace: false,
            skipExisting: true,
          });
          if (id === null) skipped++;
          else added++;
        } catch (error) {
          failures.push(String(error));
        }
      }
      this.notify(
        `已加入 ${added} 项下载${skipped ? `，跳过 ${skipped} 项` : ""}${failures.length ? `，失败 ${failures.length} 项：${failures[0]}` : "。"}`,
      );
    } finally {
      this.choosingDownload = false;
      this.controls();
      this.flushUploadRefresh();
    }
  }

  private async action(action: string) {
    if (action === "connect") {
      await this.startBrowser();
      return;
    }
    if (!this.ready || this.busy || this.choosingUpload) return;
    if (action === "up") {
      await this.list(remoteParent(this.directory));
      return;
    }
    if (action === "paste-upload") return this.pasteUpload();
    if (action === "upload") {
      try {
        await this.upload();
      } finally {
        if (
          !this.uploadButton.disabled &&
          (document.activeElement === document.body ||
            this.uploadPicker.hasFocus())
        )
          this.uploadButton.focus();
      }
      return;
    }
    const entry = this.selected;
    if (action === "copy-path" && entry) {
      await copyText(remoteJoin(this.directory, entry.name));
      this.notify("已复制远程路径。");
      return;
    }
    if (action === "download") return this.download();
    let request: object | undefined;
    const id = this.browser;
    if (action === "mkdir") {
      const name = await this.askName("新建远程目录");
      if (name) request = { type: "mkdir", path: this.directory, name };
    }
    if (action === "rename" && entry) {
      const name = await this.askName("重命名远程文件", entry.name);
      if (name && name !== entry.name)
        request = {
          type: "rename",
          path: remoteJoin(this.directory, entry.name),
          name,
        };
    }
    if (
      action === "remove" &&
      entry &&
      (await this.confirm(
        "删除远程项目？",
        `将永久删除 ${remoteJoin(this.directory, entry.name)}${entry.directory ? "（仅支持空目录）" : ""}。`,
        "删除",
      ))
    )
      request = {
        type: "remove",
        path: remoteJoin(this.directory, entry.name),
        directory: entry.directory && !entry.symlink,
      };
    if (request && this.browser === id) {
      this.busy = true;
      this.controls();
      this.message("正在执行文件操作…");
      try {
        await invoke("sftp_request", { id, request });
      } catch (error) {
        if (this.browser !== id) return;
        this.busy = false;
        this.controls();
        throw error;
      }
    }
  }

  async shutdown() {
    this.stopBrowser();
    for (const controller of this.transferAuth.values()) controller.abort();
    await invoke("sftp_shutdown");
  }
}
