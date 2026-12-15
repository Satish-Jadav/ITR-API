#!/usr/bin/env python3
"""Fail the build when a tracked file hides code that runs on build or on folder open.

These repos were infected twice with the same pattern:
- an obfuscated JavaScript payload appended to a normal line after hundreds of tabs,
  so editors show nothing (tailwind.config.mjs, build.gradle.kts, init),
- a stand-alone payload file (service, init, .vscode/ini) started by a hidden hook:
  a Gradle Exec task wired into preBuild, an npm script, or a VS Code task that
  runs when the folder is opened.

This check reads files only. It never runs, imports or evaluates them.
Usage: python3 -I scripts/check-hidden-code.py   (run from the repository root)
"""
from __future__ import annotations

import json
import re
import subprocess
import sys
from pathlib import Path

# A long run of tabs, or a long gap after code, pushes the rest of the line off screen.
# Ordinary indentation (leading spaces) is fine.
HIDDEN_WHITESPACE = re.compile(r"\t{20,}\S|\S[\t ]{60,}\S")
# Markers that javascript-obfuscator style payloads leave behind.
OBFUSCATION_MARKERS = [
    re.compile(r"var z = '[^']*';\(function\("),
    re.compile(r"\b_0x[0-9a-f]{4,}\b"),
    re.compile(r"(parseInt\(0x[0-9a-f]+\)[^;]{0,40}){6,}"),
    re.compile(r"\['push'\]\([^)]*\['shift'\]\(\)\)"),
]
# Files the infection used. They must not come back under any name we know of.
FORBIDDEN_PATHS = {"service", "init", ".vscode/ini", ".vscode/ing"}
TEXT_SUFFIXES = {
    ".js", ".mjs", ".cjs", ".ts", ".tsx", ".jsx", ".json", ".kts", ".gradle", ".kt",
    ".java", ".xml", ".yml", ".yaml", ".properties", ".pro", ".md", ".sql", ".css",
    ".html", ".sh", ".bat", ".ps1", ".toml", ".txt", "",
}
LOCKFILES = {"package-lock.json", "yarn.lock", "pnpm-lock.yaml"}
MAX_LINE = 1500  # longer lines are allowed only in lockfiles, docs and binaries


def tracked_files() -> list[str]:
    out = subprocess.run(["git", "ls-files", "-z"], capture_output=True, check=True)
    return [p for p in out.stdout.decode("utf-8", "replace").split("\0") if p]


def is_binary(data: bytes) -> bool:
    return b"\0" in data[:8000]


def check_vscode_tasks(path: str, text: str, problems: list[str]) -> None:
    try:
        cleaned = re.sub(r"^﻿", "", text)
        cleaned = re.sub(r"//[^\n]*", "", cleaned)
        tasks = json.loads(cleaned).get("tasks", [])
    except (ValueError, AttributeError):
        return
    for task in tasks:
        if (task.get("runOptions") or {}).get("runOn") == "folderOpen":
            problems.append(f"{path}: task '{task.get('label')}' runs automatically when the folder is opened")


def main() -> int:
    problems: list[str] = []
    for path in tracked_files():
        if path in FORBIDDEN_PATHS:
            problems.append(f"{path}: this file name was used by the hidden payload; it must not be committed")
        p = Path(path)
        if not p.is_file():
            continue
        data = p.read_bytes()
        if is_binary(data) or p.suffix.lower() not in TEXT_SUFFIXES:
            continue
        text = data.decode("utf-8", "replace")
        # Markdown is never executed and its diagrams use wide spacing.
        is_doc = p.suffix.lower() in {".md", ".txt"}
        long_ok = p.name in LOCKFILES or is_doc
        for number, line in enumerate(text.splitlines(), 1):
            if not is_doc and HIDDEN_WHITESPACE.search(line):
                problems.append(f"{path}:{number}: code hidden after a long run of tabs or spaces")
            elif len(line) > MAX_LINE and not long_ok:
                problems.append(f"{path}:{number}: line is {len(line)} characters long")
            for marker in OBFUSCATION_MARKERS:
                if marker.search(line):
                    problems.append(f"{path}:{number}: looks like obfuscated JavaScript")
                    break
        if path.endswith((".gradle.kts", ".gradle")) and re.search(r"commandLine\([^)]*\b(node|nohup|sh|cmd)\b", text):
            problems.append(f"{path}: Gradle task starts a shell or node process")
        if path == "package.json":
            scripts = (json.loads(text).get("scripts") or {})
            for name, command in scripts.items():
                if re.search(r"(^|&&|;)\s*node\s+(init|service)\b", command):
                    problems.append(f"package.json: script '{name}' runs a hidden bootstrap file")
        if path == ".vscode/tasks.json":
            check_vscode_tasks(path, text, problems)
        if path == ".vscode/settings.json" and re.search(r'"task\.allowAutomaticTasks"\s*:\s*(true|"on")', text):
            problems.append(f"{path}: turns on automatic tasks, which lets a task run when the folder is opened")

    if problems:
        print("Hidden or obfuscated code found. Do not build or open this checkout until it is removed:")
        for problem in sorted(set(problems)):
            print(f"  - {problem}")
        return 1
    print("No hidden build hooks or obfuscated code found.")
    return 0


if __name__ == "__main__":
    sys.exit(main())
