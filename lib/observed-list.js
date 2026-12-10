const observedFiles = require("./observed-files");

module.exports = class ObservedFilesList {
  constructor(window, services = {}) {
    this.window = window ?? lumine.workspace.getFocusedWindow() ?? lumine.workspace.getMainWindow();
    this.services = services;
    this.items = [];

    this.selectListHost = lumine.workspace.addSelectList(
      {
        emptyMessage: "No files observed for format-on-save",
        placeholderText: "Observed format-on-save files...",
        getItemId: (item) => item.filePath,
        source: { mode: "snapshot", load: () => this.loadItems() },
        search: { getFilterText: (item) => item.displayPath },
        renderItem: (item, { filterKey, highlight }) => {
          return {
            primary: highlight(filterKey),
            didRender: (element) => {
              return lumine.icons.applyTo(
                element.querySelector(".primary-line"),
                {
                  path: item.filePath,
                  context: "code-format-observed-files",
                  hints: { directory: false },
                },
                { setData: false },
              );
            },
          };
        },
        commands: {
          "code-format:open-selected-file": {
            description: "Open the selected observed file, reusing its pane if it is already open.",
            didDispatch: (event) => this.openSelectedFile(event.detail.item),
          },
          "code-format:open": {
            description: "Choose how and where to open the selected observed file.",
            didDispatch: (event) => this.performPathAction(event.detail, "choose-opener"),
          },
          "code-format:open-external": {
            description: "Open the observed file in the configured external application.",
            didDispatch: (event) => this.performPathAction(event.detail, "open-external"),
          },
          "code-format:show-in-folder": {
            description: "Reveal the observed file in the system file manager.",
            didDispatch: (event) => this.performPathAction(event.detail, "show-in-folder"),
          },
          "code-format:unobserve-selected-file": {
            description: "Stop formatting the selected file on save and drop it from this list.",
            didDispatch: ({ detail }) => this.unobserveSelectedFile(detail.item, detail),
          },
        },
        actions: [
          {
            command: "code-format:open-selected-file",
            context: "item",
            primary: true,
            group: "File",
            disposition: "close",
            dispatch: "local",
          },
          {
            command: "code-format:open",
            context: "item",
            group: "File",
            disposition: "push",
            dispatch: "local",
          },
          {
            command: "code-format:open-external",
            context: "item",
            group: "File",
            disposition: "close",
            dispatch: "local",
          },
          {
            command: "code-format:show-in-folder",
            context: "item",
            group: "File",
            disposition: "close",
            dispatch: "local",
          },
          {
            command: "code-format:unobserve-selected-file",
            context: "item",
            group: "File",
            disposition: "stay",
            dispatch: "local",
          },
          {
            command: "code-format:clear-all-observed-files",
            context: "dialog",
            when: () => this.items.length > 0,
            group: "All Files",
            tone: "danger",
            disposition: "stay",
            dispatch: "workspace",
          },
        ],
      },
      { window, className: "code-format-observed-files-list", crumb: "Observed Files" },
    );
    this.selectList = this.selectListHost.getModel();
  }

  buildItems() {
    return observedFiles.getObservedFiles().map((filePath) => ({
      filePath,
      displayPath: this.displayPath(filePath),
    }));
  }

  displayPath(filePath) {
    const [projectPath, relativePath] = lumine.project.relativizePath(filePath);
    if (projectPath && relativePath) {
      return relativePath;
    }
    return filePath;
  }

  loadItems() {
    this.items = this.buildItems();
    return this.items;
  }

  update() {
    try {
      return this.selectList.setItems(this.loadItems(), {
        selection: { mode: "preserve-position" },
      });
    } catch (error) {
      return Promise.reject(error);
    }
  }

  openSelectedFile(item = null) {
    item ??= this.selectList.getSelectedItem();
    if (!item) {
      return;
    }

    return lumine.workspace.open(item.filePath, {
      pane: this.window?.getEditorContainer().getActivePane(),
      pending: lumine.config.get("core.allowPendingPaneItems"),
      searchAllPanes: true,
    });
  }

  performPathAction(context, mode) {
    const filePath = (context.item ?? this.selectList.getSelectedItem())?.filePath;
    if (!filePath) return;
    context.signal?.throwIfAborted();
    if (mode === "choose-opener") {
      const launcher = this.services.getLauncher?.();
      if (!launcher) throw new Error("The Launcher package is not available.");
      return launcher.open({
        path: filePath,
        pane: this.window.getEditorContainer().getActivePane(),
      });
    }
    const openExternal = this.services.getOpenExternal?.();
    if (!openExternal) throw new Error("The Open External service is not available.");
    return mode === "open-external"
      ? openExternal.openExternal(filePath)
      : openExternal.showInFolder(filePath);
  }

  async unobserveSelectedFile(item = this.selectList.getSelectedItem(), context) {
    if (!item) {
      return;
    }

    observedFiles.setObserved(item.filePath, false);
    lumine.notifications.addHint("Stopped observing the file", {
      detail: `Path: ${item.filePath}`,
    });

    await this.update();
    if (this.items.length === 0) {
      this.selectList.requestDisposition("close", { context });
    }
  }

  show() {
    return this.selectListHost.show();
  }

  toggle() {
    return this.selectListHost.toggle();
  }

  destroy() {
    return this.selectListHost.destroy();
  }
};
