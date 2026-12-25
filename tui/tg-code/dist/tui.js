import { effect as _$effect } from "@opentui/solid";
import { insert as _$insert } from "@opentui/solid";
import { createTextNode as _$createTextNode } from "@opentui/solid";
import { insertNode as _$insertNode } from "@opentui/solid";
import { setProp as _$setProp } from "@opentui/solid";
import { createElement as _$createElement } from "@opentui/solid";
/** @jsxImportSource @opentui/solid */

import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir, platform } from "node:os";
import { join } from "node:path";
import { createSignal } from "solid-js";
function configDir() {
  if (platform() === "win32" && process.env.APPDATA) {
    return join(process.env.APPDATA, "tg-code");
  }
  return join(homedir(), ".config", "tg-code");
}
function mark(message) {
  try {
    const dir = configDir();
    mkdirSync(dir, {
      recursive: true
    });
    writeFileSync(join(dir, "tui-debug.log"), `${new Date().toISOString()} ${message}\n`, {
      flag: "a"
    });
  } catch {}
}
function readStatus(sessionId) {
  try {
    const file = JSON.parse(readFileSync(join(configDir(), "status.json"), "utf8"));
    return (sessionId ? file.sessions?.[sessionId] : file.plugin) ?? null;
  } catch {
    return null;
  }
}
async function healthy() {
  try {
    const lock = JSON.parse(readFileSync(join(configDir(), "daemon.json"), "utf8"));
    if (!lock.port || !lock.token) return false;
    const res = await fetch(`http://127.0.0.1:${lock.port}/health`, {
      signal: AbortSignal.timeout(1000)
    });
    return res.ok;
  } catch {
    return false;
  }
}
const tui = async api => {
  mark("loaded");
  const [version, setVersion] = createSignal(0);
  let currentSessionId = "";
  let current = null;
  let lastErrorTs = 0;
  let lastToast = 0;
  const refresh = async sessionId => {
    const stored = readStatus(sessionId);
    let next = stored;
    if (stored?.status === "connected" && !(await healthy())) {
      next = {
        status: "error",
        error: "daemon unreachable",
        ts: Date.now()
      };
    }
    current = next;
    setVersion(value => value + 1);
    if (!next || next.status !== "error" || next.ts === lastErrorTs) return;
    lastErrorTs = next.ts;
    const now = Date.now();
    if (now - lastToast < 30_000) return;
    lastToast = now;
    const message = String(next.error ?? "Telegram bridge error").slice(0, 160);
    const toast = api.ui.toast;
    if (typeof toast === "function") {
      toast({
        title: "TG-Code",
        message,
        variant: "error",
        duration: 5000
      });
    } else if (typeof toast?.show === "function") {
      toast.show({
        title: "TG-Code",
        message,
        variant: "error",
        duration: 5000
      });
    }
    void api.attention?.notify?.({
      title: "TG-Code",
      message
    });
  };
  void refresh(currentSessionId);
  const timer = setInterval(() => void refresh(currentSessionId), 3000);
  const dispose = () => clearInterval(timer);
  try {
    api.lifecycle?.onDispose?.(dispose);
  } catch {}
  api.slots.register({
    order: 150,
    slots: {
      sidebar_content: (_ctx, props) => {
        const nextSessionId = props.session_id ?? "";
        if (nextSessionId !== currentSessionId) {
          currentSessionId = nextSessionId;
          void refresh(currentSessionId);
        }
        version();
        const state = current?.status ?? "offline";
        const label = state === "question" ? "question" : state === "permission" ? "permission" : state === "connected" ? "connected" : state === "connecting" ? "connecting…" : state === "error" ? "error" : "offline";
        const theme = api.theme?.current ?? api.theme;
        const color = name => theme?.[name];
        const activeColor = state === "connected" ? color("success") : state === "question" ? color("warning") : state === "permission" ? color("accent") : state === "connecting" ? color("warning") : color("error");
        const labelColor = state === "connected" ? color("textMuted") : activeColor;
        return (() => {
          var _el$ = _$createElement("box"),
            _el$2 = _$createElement("text"),
            _el$4 = _$createElement("box"),
            _el$5 = _$createElement("text"),
            _el$7 = _$createElement("text");
          _$insertNode(_el$, _el$2);
          _$insertNode(_el$, _el$4);
          _$setProp(_el$, "flexDirection", "column");
          _$insertNode(_el$2, _$createTextNode(`Telegram`));
          _$insertNode(_el$4, _el$5);
          _$insertNode(_el$4, _el$7);
          _$setProp(_el$4, "flexDirection", "row");
          _$insertNode(_el$5, _$createTextNode(`• `));
          _$setProp(_el$5, "style", {
            fg: activeColor
          });
          _$setProp(_el$7, "style", {
            fg: labelColor
          });
          _$insert(_el$7, label);
          _$effect(_$p => _$setProp(_el$2, "style", {
            fg: color("text")
          }, _$p));
          return _el$;
        })();
      }
    }
  });
};
const plugin = {
  id: "tg-code-sidebar",
  tui
};
export default plugin;