import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { parseHTML } from "linkedom";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { setLocale } from "../src/i18n.js";

const mocks = vi.hoisted(() => ({
  state: {
    configured: true,
    appVersionCode: 0,
    platform: "desktop",
    appVersion: "1.9.0",
    activeVersion: "1.9.7",
    activeAt: 0,
    serverBasePath: "builtin",
  },
  progress: { phase: "idle" } as { phase: string; error?: string; version?: string },
  listeners: new Set<() => void>(),
}));

vi.mock("../src/client-assets.js", () => ({
  clientAssets: {
    subscribe: (listener: () => void) => { mocks.listeners.add(listener); return () => mocks.listeners.delete(listener); },
    snapshot: () => mocks.progress,
    check: async () => {
      mocks.progress = { phase: "idle", error: "up_to_date", version: "1.9.7" };
      for (const listener of mocks.listeners) listener();
      return { ok: false, error: "up_to_date" };
    },
    status: async () => mocks.state,
    rollback: async () => true,
    activate: async () => true,
  },
  clientAssetsAvailable: async () => ({ available: true, state: mocks.state }),
}));

import { ClientAssetsUpdates } from "../src/ClientAssetsUpdates.js";

let root: Root;
let container: HTMLElement;

beforeEach(() => {
  const dom = parseHTML("<html><body><div id='root'></div></body></html>");
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("window", dom.window);
  vi.stubGlobal("document", dom.document);
  vi.stubGlobal("Node", dom.Node);
  vi.stubGlobal("HTMLElement", dom.HTMLElement);
  setLocale("zh");
  mocks.progress = { phase: "idle" };
  mocks.listeners.clear();
  container = document.getElementById("root")!;
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  vi.unstubAllGlobals();
});

it("shows the current interface and confirms when a manual check finds it already up to date", async () => {
  await act(async () => root.render(createElement(ClientAssetsUpdates)));
  expect(container.textContent).toContain("当前界面：1.9.7");
  expect(container.textContent).toContain("界面资源会在启动后自动检查更新；也可点击下方按钮手动检查。");
  const button = container.querySelector("button")!;
  expect(button.textContent).toBe("检查界面更新");
  await act(async () => { button.click(); });
  expect(container.textContent).toContain("当前界面已是最新");
});
