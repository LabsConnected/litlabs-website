/**
 * Composer input during the settle window — the "first keystroke after an
 * answer is lost" bug.
 *
 * Root cause (measured with LITT_INPUT_DEBUG=1 against the real cockpit):
 *
 *   settle() marks the turn terminal immediately (holoState COMPLETE) and
 *   schedules the return to IDLE ~1.5s later, so `disabled` — which is
 *   `isProcessing || holoState is a working phase` — stays TRUE across that
 *   whole window. Meanwhile runtimeState is already "completed", and
 *   isBusyState("completed") is false. The composer's gate
 *   `disabled && !isBusyState(runtime)` therefore discarded keys typed in
 *   that window: the trace showed
 *     useInput input="o" … disabled=true value=""   → no normalized event
 *   and the draft became "k thanks" instead of "ok thanks".
 *
 * The runtime state is the single copy authority (see runtime-state.ts), and
 * typing during a run is supported by design (Enter queues). Only a pending
 * approval owns the keyboard. These tests pin exactly that:
 *
 *   run state        disabled   typing
 *   ---------------  ---------  ------
 *   completed        true       ACCEPTED   ← the regression
 *   failed/cancelled true       ACCEPTED
 *   idle             false      ACCEPTED
 *   running          true       ACCEPTED
 *   approval         any        REFUSED
 */

import React, { useState, useCallback } from "react";
import { PassThrough } from "node:stream";
import { render, Box } from "ink";
import { describe, it, expect } from "vitest";
import { Composer } from "../ink/shell/composer.js";
import type { RuntimeState } from "../ink/runtime-state.js";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const ESC = String.fromCharCode(0x1b);
const stripAnsi = (s: string) =>
  s
    .replace(new RegExp(`${ESC}\\]${"[^\\u0007]*"}\\u0007`, "g"), "")
    .replace(new RegExp(`${ESC}\\[[0-9;?]*[ -/]*[@-~]`, "g"), "");

interface Harness {
  send: (data: string) => Promise<void>;
  value: () => string;
  cleanup: () => void;
}

async function mountComposer(opts: {
  disabled: boolean;
  runtimeState: RuntimeState;
}): Promise<Harness> {
  const stdin = new PassThrough() as PassThrough & {
    isTTY?: boolean;
    setRawMode?: (v: boolean) => void;
    ref?: () => void;
    unref?: () => void;
  };
  stdin.isTTY = true;
  stdin.setRawMode = () => {};
  stdin.ref = () => {};
  stdin.unref = () => {};

  let out = "";
  const stdout = new PassThrough() as PassThrough & {
    columns?: number;
    rows?: number;
    isTTY?: boolean;
  };
  stdout.columns = 100;
  stdout.rows = 30;
  stdout.isTTY = true;
  stdout.on("data", (c: Buffer) => {
    out += c.toString();
  });

  let current = "";
  const submits: string[] = [];

  function Wrapper(): React.ReactElement {
    const [value, setValue] = useState("");
    current = value;
    const onSubmit = useCallback((text: string) => {
      submits.push(text);
      setValue("");
    }, []);
    return (
      <Box>
        <Composer
          value={value}
          onChange={setValue}
          onSubmit={onSubmit}
          onNavigateHistory={() => null}
          onOpenPalette={() => {}}
          onOpenContext={() => {}}
          disabled={opts.disabled}
          runtimeState={opts.runtimeState}
        />
      </Box>
    );
  }

  const instance = render(<Wrapper />, {
    stdin: stdin as unknown as NodeJS.ReadStream,
    stdout: stdout as unknown as NodeJS.WriteStream,
    exitOnCtrlC: false,
    patchConsole: false,
    interactive: true,
  });

  // Ink probes for kitty-keyboard support for ~200ms on mount.
  await sleep(320);

  return {
    async send(data: string) {
      stdin.write(data);
      await sleep(80);
    },
    value: () => current,
    cleanup: () => {
      instance.unmount();
      stdin.end();
    },
  };
}

describe("Composer — input is accepted during the settle window", () => {
  it("accepts the FIRST keystroke typed while a completed turn is still settling (disabled=true)", async () => {
    const h = await mountComposer({ disabled: true, runtimeState: "completed" });
    try {
      for (const ch of "ok thanks") await h.send(ch);
      // The whole draft must be present — the pre-fix bug lost the "o" and
      // left "k thanks", so an exact match is the regression signal.
      expect(h.value()).toBe("ok thanks");
    } finally {
      h.cleanup();
    }
  });

  it("accepts input after a failed turn", async () => {
    const h = await mountComposer({ disabled: true, runtimeState: "failed" });
    try {
      for (const ch of "retry") await h.send(ch);
      expect(h.value()).toBe("retry");
    } finally {
      h.cleanup();
    }
  });

  it("accepts input after a cancelled turn", async () => {
    const h = await mountComposer({ disabled: true, runtimeState: "cancelled" });
    try {
      for (const ch of "again") await h.send(ch);
      expect(h.value()).toBe("again");
    } finally {
      h.cleanup();
    }
  });

  it("accepts input in the idle state", async () => {
    const h = await mountComposer({ disabled: false, runtimeState: "idle" });
    try {
      for (const ch of "hello") await h.send(ch);
      expect(h.value()).toBe("hello");
    } finally {
      h.cleanup();
    }
  });

  it("accepts input while a turn is running (the draft is typed, Enter queues)", async () => {
    const h = await mountComposer({ disabled: true, runtimeState: "running" });
    try {
      for (const ch of "next") await h.send(ch);
      expect(h.value()).toBe("next");
    } finally {
      h.cleanup();
    }
  });

  it("refuses input while an approval owns the keyboard", async () => {
    const h = await mountComposer({ disabled: true, runtimeState: "waiting_for_approval" });
    try {
      for (const ch of "abc") await h.send(ch);
      expect(h.value()).toBe("");
    } finally {
      h.cleanup();
    }
  });
});
