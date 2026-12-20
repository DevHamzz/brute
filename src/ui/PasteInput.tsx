import React, { useEffect, useRef, useState } from "react";
import { Text, useInput, useStdin } from "ink";
import { C } from "../theme.js";

/** Remove bracketed-paste markers (with or without the ESC that Ink strips) and normalise line endings. */
export function cleanPaste(s: string): string {
  return s
    .replace(/\x1b?\[20[01]~/g, "")
    .replace(/\r\n|\r/g, "\n")
    .replace(/\t/g, "  ")
    // eslint-disable-next-line no-control-regex
    .replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, "");
}

/** Text shown in the box: long pastes are summarised so they don't fill the screen. */
export function previewValue(v: string, max = 600): string {
  if (v.length <= max) return v;
  return `${v.slice(0, max - 200)}\n… [${v.length - max + 100} more characters, all of it will be sent] …\n${v.slice(-100)}`;
}

interface Props {
  value: string;
  onChange: (v: string) => void;
  onSubmit: (v: string) => void;
  placeholder?: string;
}

/**
 * A prompt that survives pasting: whole chunks are inserted at once, newlines stay in the text (Enter on its own
 * submits), terminal paste markers are removed, and Home/End/arrows/Delete/Ctrl+U work.
 */
export function PasteInput({ value, onChange, onSubmit, placeholder }: Props) {
  const [cursor, setCursor] = useState(value.length);
  const v = useRef(value);
  const c = useRef(cursor);
  v.current = value;
  if (c.current > value.length) c.current = value.length;
  const { stdin, isRawModeSupported } = useStdin() as any;

  // Ask the terminal to wrap pastes in markers so a paste is never mistaken for typing + Enter.
  useEffect(() => {
    if (!isRawModeSupported || !process.stdout.isTTY) return;
    process.stdout.write("\x1b[?2004h");
    return () => {
      process.stdout.write("\x1b[?2004l");
    };
  }, [isRawModeSupported, stdin]);

  const set = (next: string, pos: number) => {
    v.current = next;
    c.current = pos;
    setCursor(pos);
    onChange(next);
  };

  useInput((input, key) => {
    const cur = c.current;
    const val = v.current;
    if (key.return && (input === "" || input === "\r" || input === "\n")) return onSubmit(val);
    if (key.ctrl && input === "u") return set(val.slice(cur), 0);
    if (key.ctrl && input === "a") return set(val, 0);
    if (key.ctrl && input === "e") return set(val, val.length);
    if (key.ctrl && input === "w") {
      const left = val.slice(0, cur).replace(/\s*\S+\s*$/, "");
      return set(left + val.slice(cur), left.length);
    }
    if (key.leftArrow) return set(val, Math.max(0, cur - 1));
    if (key.rightArrow) return set(val, Math.min(val.length, cur + 1));
    if (key.backspace) return cur > 0 ? set(val.slice(0, cur - 1) + val.slice(cur), cur - 1) : undefined;
    if (key.delete) {
      // On Windows the Backspace key is often reported as "delete"; treat it as backspace when nothing is to the right.
      if (cur >= val.length) return cur > 0 ? set(val.slice(0, cur - 1), cur - 1) : undefined;
      return set(val.slice(0, cur) + val.slice(cur + 1), cur);
    }
    if (key.upArrow || key.downArrow || key.tab || key.escape || key.pageUp || key.pageDown) return;
    if (key.ctrl || key.meta) return;
    if (!input) return;
    let text = cleanPaste(input);
    if (!text) return;
    // A paste that ends with a newline must not submit by itself.
    if (text.length > 1) text = text.replace(/\n+$/, "");
    set(val.slice(0, cur) + text + val.slice(cur), cur + text.length);
  });

  if (!value) {
    return (
      <Text>
        <Text inverse> </Text>
        <Text color={C.dim}>{placeholder ?? ""}</Text>
      </Text>
    );
  }
  const long = value.length > 600;
  const shown = long ? previewValue(value) : value;
  const pos = long ? shown.length : cursor;
  return (
    <Text color={C.paper}>
      {shown.slice(0, pos)}
      <Text inverse>{shown[pos] && shown[pos] !== "\n" ? shown[pos] : " "}</Text>
      {shown.slice(pos + (shown[pos] && shown[pos] !== "\n" ? 1 : 0))}
    </Text>
  );
}
