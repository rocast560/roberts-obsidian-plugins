import { PluginSettingTab, Setting, type App } from "obsidian";
import type FlowPathPlugin from "./main";
import type { Direction, MapLayout, ViewMode } from "./types";
import { VIEW_MODES } from "./types";
import { LAYOUT_CHOICES, MODE_LABELS, layoutChoice } from "./ui";

export interface FlowPathSettings {
  openInWindow: boolean;
  popoutWidth: number;
  popoutHeight: number;
  defaultView: ViewMode;
  /** Map arrangement for charts without a saved one. */
  defaultLayout: MapLayout;
  /** Direction for tree/flow layouts on charts without a saved one. */
  defaultDir: Direction;
  embedOpenButton: boolean;
  /** Note side panel: open when a chart window opens (remembers the last state). */
  notePanelOpen: boolean;
  /** Note side panel width in px. */
  notePanelWidth: number;
  /** Note side panel shows the note as an editor (live preview) or read-only. */
  notePanelMode: "edit" | "read";
}

export const DEFAULT_SETTINGS: FlowPathSettings = {
  openInWindow: true,
  popoutWidth: 1200,
  popoutHeight: 800,
  defaultView: "map",
  defaultLayout: "tree",
  defaultDir: "TB",
  embedOpenButton: true,
  notePanelOpen: false,
  notePanelWidth: 420,
  notePanelMode: "edit",
};

/** Map state as stored in plugin data (zoom null = not positioned yet). */
export interface SavedMapState {
  /** Missing in data saved before 0.3.0: falls back to settings.defaultLayout. */
  layout?: MapLayout;
  dir: Direction;
  collapsed: string[];
  zoom: number | null;
  panX: number;
  panY: number;
}

export interface FlowPathData {
  settings: FlowPathSettings;
  mapStates: Record<string, SavedMapState>;
  modes: Record<string, ViewMode>;
}

export class FlowPathSettingTab extends PluginSettingTab {
  constructor(app: App, private plugin: FlowPathPlugin) {
    super(app, plugin);
  }

  display(): void {
    const { containerEl } = this;
    containerEl.empty();
    const s = this.plugin.settings;
    const save = () => void this.plugin.saveAll();

    new Setting(containerEl)
      .setName("Open charts in a separate window")
      .setDesc("Clicking a node link opens (or reuses) a pop-out window, so your notes stay put.")
      .addToggle((t) => t.setValue(s.openInWindow).onChange((v) => { s.openInWindow = v; save(); }));

    new Setting(containerEl)
      .setName("Pop-out width")
      .addText((t) => t.setValue(String(s.popoutWidth)).onChange((v) => {
        const n = parseInt(v, 10);
        if (n >= 400) { s.popoutWidth = n; save(); }
      }));
    new Setting(containerEl)
      .setName("Pop-out height")
      .addText((t) => t.setValue(String(s.popoutHeight)).onChange((v) => {
        const n = parseInt(v, 10);
        if (n >= 300) { s.popoutHeight = n; save(); }
      }));

    new Setting(containerEl)
      .setName("Default view")
      .setDesc("Used for charts you haven't opened before.")
      .addDropdown((d) => {
        for (const m of VIEW_MODES) d.addOption(m, MODE_LABELS[m]);
        d.setValue(s.defaultView).onChange((v) => { s.defaultView = v as ViewMode; save(); });
      });

    new Setting(containerEl)
      .setName("Default map layout")
      .setDesc("How the map arranges charts you haven't opened before. Each chart remembers its own layout after that.")
      .addDropdown((d) => {
        for (const c of LAYOUT_CHOICES) d.addOption(`${c.layout}:${c.dir}`, c.label);
        const cur = layoutChoice(s.defaultLayout, s.defaultDir);
        d.setValue(`${cur.layout}:${cur.dir}`).onChange((v) => {
          const [layout, dir] = v.split(":") as [MapLayout, Direction];
          s.defaultLayout = layout;
          s.defaultDir = dir;
          save();
        });
      });

    new Setting(containerEl)
      .setName("Note panel shows")
      .setDesc("The side panel next to the chart can show each step's note as an editor or read-only.")
      .addDropdown((d) => {
        d.addOption("edit", "Editor (live preview)").addOption("read", "Reading view");
        d.setValue(s.notePanelMode).onChange((v) => { s.notePanelMode = v as "edit" | "read"; save(); });
      });

    new Setting(containerEl)
      .setName("Show \"Open in window\" in embeds")
      .addToggle((t) => t.setValue(s.embedOpenButton).onChange((v) => { s.embedOpenButton = v; save(); }));
  }
}
