#!/usr/bin/env python3
"""
Renders real screenshots of the BRUTE terminal UI for the README.

It runs the actual TUI inside a pseudo-terminal, drives it with keystrokes, reads the screen with a
terminal emulator (pyte), and paints the cells to PNG in a neubrutalist window frame.
A scripted demo model (scripts/demo-llm.mjs) stands in for the LLM so the output is reproducible.

Needs: pip install pyte pillow     Run from the repo root: python3 scripts/make-screenshots.py
"""
import fcntl
import os
import pty
import select
import shutil
import struct
import subprocess
import sys
import tempfile
import termios
import time

import pyte
from PIL import Image, ImageDraw, ImageFont

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
OUT = os.path.join(ROOT, "docs", "images")
COLS, ROWS = 104, 48
PORT = 8799

FONT_PATHS = [
    "/usr/share/fonts/truetype/dejavu/DejaVuSansMono.ttf",
    "C:/Windows/Fonts/consola.ttf",
    "/System/Library/Fonts/Menlo.ttc",
]
FONT_BOLD_PATHS = [
    "/usr/share/fonts/truetype/dejavu/DejaVuSansMono-Bold.ttf",
    "C:/Windows/Fonts/consolab.ttf",
    "/System/Library/Fonts/Menlo.ttc",
]

TERM_BG = (10, 10, 10)  # deep black
TERM_FG = (245, 240, 225)  # paper
PAPER = (245, 240, 225)
YELLOW = (242, 183, 5)
RED = (193, 18, 31)
BLACK = (10, 10, 10)

NAMED = {
    "black": (10, 10, 10), "red": (193, 18, 31), "green": (21, 128, 61), "brown": (242, 183, 5),
    "blue": (29, 78, 216), "magenta": (170, 60, 170), "cyan": (40, 160, 170), "white": (229, 229, 229),
}


def first_existing(paths):
    for p in paths:
        if os.path.exists(p):
            return p
    sys.exit("No monospace font found; edit FONT_PATHS in this script.")


FONT_SIZE = 20
font = ImageFont.truetype(first_existing(FONT_PATHS), FONT_SIZE)
font_bold = ImageFont.truetype(first_existing(FONT_BOLD_PATHS), FONT_SIZE)
ascent, descent = font.getmetrics()
CELL_W = int(round(font.getlength("M")))
CELL_H = ascent + descent  # exact line height so block and box characters touch


def color(value, default):
    if value in ("default", None):
        return default
    if value in NAMED:
        return NAMED[value]
    if len(value) == 6:
        try:
            return tuple(int(value[i:i + 2], 16) for i in (0, 2, 4))
        except ValueError:
            pass
    return default


class Term:
    def __init__(self, env, entry="src/index.tsx"):
        self.screen = pyte.Screen(COLS, ROWS)
        self.stream = pyte.ByteStream(self.screen)
        master, slave = pty.openpty()
        fcntl.ioctl(slave, termios.TIOCSWINSZ, struct.pack("HHHH", ROWS, COLS, 0, 0))
        self.proc = subprocess.Popen(
            [os.path.join(ROOT, "node_modules", ".bin", "tsx"), entry],
            cwd=ROOT, env=env, stdin=slave, stdout=slave, stderr=slave, close_fds=True,
        )
        os.close(slave)
        self.master = master

    def pump(self, seconds):
        end = time.time() + seconds
        while time.time() < end:
            r, _, _ = select.select([self.master], [], [], 0.05)
            if r:
                try:
                    data = os.read(self.master, 65536)
                except OSError:
                    return
                if not data:
                    return
                self.stream.feed(data)

    def text(self):
        return "\n".join(self.screen.display)

    def wait_for(self, needle, timeout=40):
        end = time.time() + timeout
        while time.time() < end:
            self.pump(0.2)
            if needle in self.text():
                self.pump(0.6)  # let the frame finish painting
                return
        raise TimeoutError(f"Timed out waiting for {needle!r}\n{self.text()}")

    def type(self, s, delay=0.01):
        for ch in s:
            os.write(self.master, ch.encode())
            self.pump(delay)

    def press(self, s):
        os.write(self.master, s.encode())
        self.pump(0.3)

    def close(self):
        self.proc.terminate()
        try:
            self.proc.wait(timeout=5)
        except subprocess.TimeoutExpired:
            self.proc.kill()


def paint(screen, path, title):
    rows = [y for y in range(ROWS) if any(screen.buffer[y][x].data.strip() for x in range(COLS))]
    last = (max(rows) if rows else 0) + 1
    pad = 18
    w, h = COLS * CELL_W + pad * 2, last * CELL_H + pad * 2
    term = Image.new("RGB", (w, h), TERM_BG)
    d = ImageDraw.Draw(term)
    for y in range(last):
        for x in range(COLS):
            ch = screen.buffer[y][x]
            fg = color(ch.fg, TERM_FG)
            bg = color(ch.bg, TERM_BG)
            if ch.reverse:
                fg, bg = bg, fg
            px, py = pad + x * CELL_W, pad + y * CELL_H
            if bg != TERM_BG:
                d.rectangle([px, py, px + CELL_W - 1, py + CELL_H - 1], fill=bg)
            if ch.data.strip():
                d.text((px, py), ch.data, font=font_bold if ch.bold else font, fill=fg)

    # Neubrutalist window frame: paper backdrop, thick black border, hard offset shadow, title bar.
    bar, border, margin, shadow = 44, 5, 40, 14
    W, H = w + border * 2 + margin * 2 + shadow, h + bar + border * 2 + margin * 2 + shadow
    img = Image.new("RGB", (W, H), PAPER)
    d = ImageDraw.Draw(img)
    x0, y0 = margin, margin
    x1, y1 = x0 + w + border * 2, y0 + bar + h + border * 2
    d.rectangle([x0 + shadow, y0 + shadow, x1 + shadow, y1 + shadow], fill=BLACK)
    d.rectangle([x0, y0, x1, y1], fill=BLACK)
    d.rectangle([x0 + border, y0 + border, x1 - border, y0 + border + bar], fill=YELLOW)
    d.line([x0 + border, y0 + border + bar, x1 - border, y0 + border + bar], fill=BLACK, width=border)
    cy = y0 + border + bar // 2
    for i, c in enumerate([RED, (255, 255, 255), (21, 128, 61)]):
        cx = x0 + border + 26 + i * 34
        d.ellipse([cx - 11, cy - 11, cx + 11, cy + 11], fill=c, outline=BLACK, width=3)
    d.text((x0 + border + 26 + 3 * 34 + 14, cy - 12), title, font=font_bold, fill=BLACK)
    img.paste(term, (x0 + border, y0 + border + bar + border // 2))
    os.makedirs(os.path.dirname(path), exist_ok=True)
    img.save(path)
    print("wrote", os.path.relpath(path, ROOT), img.size)


def main():
    home = tempfile.mkdtemp(prefix="brute-shot-home-")
    env = {
        **os.environ,
        "HOME": home, "USERPROFILE": home,
        "PROVIDER": "groq", "API_KEY": "demo",
        "BASE_URL": f"http://127.0.0.1:{PORT}/v1",
        "MODEL": "llama-3.3-70b-versatile", "DAILY_TOKEN_BUDGET": "20000", "ROUTER": "off",
        "TERM": "xterm-256color", "COLORTERM": "truecolor", "FORCE_COLOR": "3",
        "COLUMNS": str(COLS), "LINES": str(ROWS),
    }
    llm = subprocess.Popen(["node", os.path.join(ROOT, "scripts", "demo-llm.mjs"), str(PORT)],
                           stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    time.sleep(1)
    try:
        # 1) Home screen
        t = Term(env)
        t.wait_for("COMMAND")
        paint(t.screen, os.path.join(OUT, "home.png"), "BRUTE  ~  terminal agent")

        # 2) A working session with tool calls
        t.type("what's in the src folder and what time is it?")
        t.press("\r")
        t.wait_for("It is ", timeout=60)
        t.wait_for("COMMAND")
        paint(t.screen, os.path.join(OUT, "session.png"), "BRUTE  ~  tools in action")
        t.close()

        # 3) Confirmation panel for a dangerous action (fresh session so the screen is clean)
        t = Term(env)
        t.wait_for("COMMAND")
        t.type("tell Mum on whatsapp I'm on my way")
        t.press("\r")
        t.wait_for("once", timeout=60)
        paint(t.screen, os.path.join(OUT, "confirm.png"), "BRUTE  ~  asks before it acts")
        t.press("n")
        t.close()

        # 3b) Plan mode: one approval for a whole task
        t = Term(env)
        t.wait_for("COMMAND")
        t.type("/plan tidy my downloads")
        t.press("\r")
        t.wait_for("once", timeout=60)
        paint(t.screen, os.path.join(OUT, "plan.png"), "BRUTE  ~  approve a plan once")
        t.press("n")
        t.close()

        # 3c) The skeuomorphic theme, a few tokens already used so the TOK chip and /usage show
        os.makedirs(os.path.join(home, ".brute"), exist_ok=True)
        with open(os.path.join(home, ".brute", "settings.json"), "w") as f:
            f.write('{"remote":{"enabled":false,"allow":[]},"telegram":{},"theme":"skeuo","speak":false}')
        t = Term(env)
        t.wait_for("COMMAND")
        t.type("what's in the src folder and what time is it?")
        t.press("\r")
        t.wait_for("It is ", timeout=60)
        t.wait_for("COMMAND")
        t.type("/usage")
        t.press("\r")
        t.wait_for("Today", timeout=20)
        paint(t.screen, os.path.join(OUT, "skeuo.png"), "BRUTE  ~  skeuomorphic theme + usage")
        t.close()
        with open(os.path.join(home, ".brute", "settings.json"), "w") as f:
            f.write('{"remote":{"enabled":false,"allow":[]},"telegram":{},"theme":"brute","speak":false}')

        # 4) Linking WhatsApp: the standard QR code. demo-app.tsx fakes the WhatsApp socket so no phone is needed.
        globals()["ROWS"] = 52  # the QR code is tall; give it a window it fits in
        env["LINES"] = "52"
        t = Term(env, entry="scripts/demo-app.tsx")
        t.wait_for("COMMAND")
        t.type("/wa")
        t.press("\r")
        t.wait_for("LINK WHATSAPP", timeout=40)
        t.pump(1.0)
        paint(t.screen, os.path.join(OUT, "qr.png"), "BRUTE  ~  link WhatsApp")
        t.close()
    finally:
        llm.terminate()
        shutil.rmtree(home, ignore_errors=True)


if __name__ == "__main__":
    main()
