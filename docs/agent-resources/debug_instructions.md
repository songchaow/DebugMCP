# DebugMCP - Debugging Instructions Guide

## Workflow

1. `add_breakpoint` — set breakpoint(s) at strategic starting points
2. `start_debugging` — launch the debug session (stops at first breakpoint)
3. Step, inspect, and evaluate — navigate code, check variables, evaluate expressions
4. Find the **root cause** — don't stop at symptoms; trace backwards until you understand *why*
5. `restart_debugging` if you need another pass with new breakpoints
6. Clean all breakpoints when done

## Root Cause Analysis

**Never stop at symptoms.** A symptom is *what* is wrong (e.g., "variable is null"); the root cause is *why* (e.g., "upstream function skips initialization when config is missing").

**Process:** Observe symptom → ask "why?" → set breakpoint deeper → restart session → repeat until you reach the origin. You're done when fixing the cause would prevent the symptom and you can explain the full chain.

**Signs you stopped too early:** You found a bad value but didn't trace where it came from.

## Breakpoint Rules

- Place breakpoints **inside function bodies**, not on signature/definition lines (e.g., not on `def` or `function` lines)
- Only on **executable lines** — never on comments or blank lines
- Good locations: before loops/conditionals, at variable assignments, at function entry, around error-prone or critical operations
- Use **conditional breakpoints** for high-iteration loops

## Common Mistakes

- Starting a session without any breakpoints — always set at least one first
- Stepping over a problematic line without investigating — instead, stop the session, add a breakpoint there, and restart
