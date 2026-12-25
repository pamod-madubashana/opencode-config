/** @jsxImportSource @opentui/solid */

import type { TuiPlugin, TuiPluginModule } from "@opencode-ai/plugin/tui";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir, platform } from "node:os";
import { join } from "node:path";
import { createSignal } from "solid-js";

type BridgeStatus = {
  status: "connecting" | "connected" | "question" | "permission" | "error" | "disconnected";
  error?: string;
  ts: number;
};

function configDir(): string {
  if (platform() === "win32" && process.env.APPDATA) {
    return join(process.env.APPDATA, "tg-code");
  }
  return join(homedir(), ".config", "tg-code");
}

function mark(message: string): void {
  try {
    const dir = configDir();
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "tui-debug.log"), `${new Date().toISOString()} ${message}\n`, {
      flag: "a",
    });
  } catch {
  }
}

type StatusFile = {
  plugin?: BridgeStatus;
  sessions?: Record<string, BridgeStatus>;
};

function readStatus(sessionId?: string): BridgeStatus | null {
  try {
    const file = JSON.parse(readFileSync(join(configDir(), "status.json"), "utf8")) as StatusFile;
    return (sessionId ? file.sessions?.[sessionId] : file.plugin) ?? null;
  } catch {
    return null;
  }
}

async function healthy(): Promise<boolean> {
  try {
    const lock = JSON.parse(
      readFileSync(join(configDir(), "daemon.json"), "utf8"),
    ) as { port: number; token: string };
    if (!lock.port || !lock.token) return false;
    const res = await fetch(`http://127.0.0.1:${lock.port}/health`, {
      signal: AbortSignal.timeout(1000),
    });
    return res.ok;
  } catch {
    return false;
  }
}

const tui: TuiPlugin = async (api) => {
  mark("loaded");
  const [version, setVersion] = createSignal(0);
  let currentSessionId = "";
  let current: BridgeStatus | null = null;
  let lastErrorTs = 0;
  let lastToast = 0;

  const refresh = async (sessionId: string): Promise<void> => {
    const stored = readStatus(sessionId);
    let next = stored;
    if (stored?.status === "connected" && !(await healthy())) {
      next = { status: "error", error: "daemon unreachable", ts: Date.now() };
    }
    current = next;
    setVersion((value) => value + 1);
    if (!next || next.status !== "error" || next.ts === lastErrorTs) return;
    lastErrorTs = next.ts;
    const now = Date.now();
    if (now - lastToast < 30_000) return;
    lastToast = now;
    const message = String(next.error ?? "Telegram bridge error").slice(0, 160);
    const toast = api.ui.toast as any;
    if (typeof toast === "function") {
      toast({ title: "TG-Code", message, variant: "error", duration: 5000 });
    } else if (typeof toast?.show === "function") {
      toast.show({ title: "TG-Code", message, variant: "error", duration: 5000 });
    }
    void api.attention?.notify?.({ title: "TG-Code", message });
  };

  void refresh(currentSessionId);
  const timer = setInterval(() => void refresh(currentSessionId), 3000);
  const dispose = () => clearInterval(timer);
  try {
    api.lifecycle?.onDispose?.(dispose);
  } catch {
  }

  api.slots.register({
    order: 150,
    slots: {
      sidebar_content: (_ctx: any, props: { session_id?: string }) => {
        const nextSessionId = props.session_id ?? "";
        if (nextSessionId !== currentSessionId) {
          currentSessionId = nextSessionId;
          void refresh(currentSessionId);
        }
        version();
        const state = current?.status ?? "offline";
        const label =
          state === "question"
            ? "question"
            : state === "permission"
              ? "permission"
              : state === "connected"
                ? "connected"
                : state === "connecting"
                  ? "connecting…"
                  : state === "error"
                    ? "error"
                    : "offline";
        const theme = (api.theme?.current ?? api.theme) as unknown as Record<string, any>;
        const color = (name: string) => theme?.[name];
        const activeColor =
          state === "connected"
            ? color("success")
            : state === "question"
              ? color("warning")
              : state === "permission"
                ? color("accent")
                : state === "connecting"
                  ? color("warning")
                  : color("error");
        const labelColor = state === "connected" ? color("textMuted") : activeColor;
        return (
          <box flexDirection="column">
            <text style={{ fg: color("text") }}>Telegram</text>
            <box flexDirection="row">
              <text style={{ fg: activeColor }}>• </text>
              <text style={{ fg: labelColor }}>{label}</text>
            </box>
          </box>
        );
      },
    },
  });
};

const plugin: TuiPluginModule & { id: string } = {
  id: "tg-code-sidebar",
  tui,
};

export default plugin;
