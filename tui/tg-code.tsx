import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir, platform } from "node:os";
import { join } from "node:path";
/** @jsxImportSource @opentui/solid */

type BridgeStatus = {
  status: "connecting" | "connected" | "error" | "disconnected";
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
    // ignore
  }
}

function readStatus(): BridgeStatus | null {
  try {
    return JSON.parse(readFileSync(join(configDir(), "status.json"), "utf8")) as BridgeStatus;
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

const tui = async (api: any): Promise<void> => {
  mark(`tui loaded ui=${typeof api?.ui} slot=${typeof api?.ui?.slot} slots=${typeof api?.slots?.register}`);
  let status: BridgeStatus | null = readStatus();
  let lastErrorTs = 0;
  let lastToast = 0;

  const refresh = async (): Promise<void> => {
    const stored = readStatus();
    let next = stored;
    if (stored?.status === "connected" && !(await healthy())) {
      next = { status: "error", error: "daemon unreachable", ts: Date.now() };
    }
    status = next;
    if (!next || next.status !== "error" || next.ts === lastErrorTs) return;
    lastErrorTs = next.ts;
    const now = Date.now();
    if (now - lastToast < 30_000) return;
    lastToast = now;
    const message = String(next.error ?? "Telegram bridge error").slice(0, 160);
    try {
      const toast = api.ui?.toast;
      if (typeof toast === "function") toast({ title: "TG-Code", message, variant: "error" });
      else if (typeof toast?.show === "function") toast.show({ message, variant: "error" });
    } catch {
      // ignore
    }
  };

  void refresh();
  const timer = setInterval(() => void refresh(), 3000);
  try {
    api.lifecycle?.onDispose?.(() => clearInterval(timer));
  } catch {
    // ignore
  }

  const render = () => {
    const state = status?.status ?? "offline";
    const label =
      state === "connected"
        ? "connected"
        : state === "connecting"
          ? "connecting…"
          : state === "error"
            ? "error"
            : "offline";
    const color =
      state === "connected"
        ? "#4ade80"
        : state === "error"
          ? "#f87171"
          : "#fbbf24";
    return (
      <box>
        <text>
          <b>TG-Code</b>
        </text>
        <text fg={color}>• {label}</text>
      </box>
    );
  };

  try {
    if (api.ui?.slot) {
      api.ui.slot({ append: "sidebar.content", render });
      mark("v2 slot registered");
    } else if (api.slots?.register) {
      api.slots.register({ order: 120, slots: { sidebar_content: render } });
      mark("v1 slot registered");
    } else {
      mark("no slot api");
    }
  } catch (error) {
    mark(`slot failed: ${String(error)}`);
  }
};

export default { id: "tg-code.cli", tui };
