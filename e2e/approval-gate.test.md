# Approval Gate E2E Testing Analysis

## Current Coverage

The existing e2e tests (`run-e2e.ts`) cover:
- **(b) Code edit blocked in headless mode**: Tests that code edits are blocked when no UI is available (`ctx.hasUI === false`)
- **(c-1) Protected-paths blocks write**: Tests that writes to protected paths are blocked
- **(c-2) Protected-paths blocks mutating bash**: Tests that bash commands targeting protected paths are blocked

## Interactive Approval Path Testing

### What needs testing
1. **Approve flow**: User selects "Approve this run" → agent proceeds
2. **Reject with feedback flow**: User selects "Reject with feedback" → agent gets feedback message and can retry
3. **Abort flow**: User selects "Abort" → agent terminates

### Technical challenge

The interactive approval flow uses `ctx.ui.select()` which is part of Pi's internal RPC system:

```typescript
const choice = await ctx.ui.select(
  `Agent wants to start changing files.\n\nPLAN:\n${lastPlan}\n\nFIRST CHANGE:\n${change}\n\nApprove?`,
  ["Approve this run", "Reject with feedback", "Abort"]
);
```

This requires:
1. Pi running in RPC mode (`--mode rpc` or interactive terminal)
2. An RPC client that can respond to UI prompts
3. No standard HTTP endpoint to mock

### Why mock provider is insufficient

The mock provider (`mock-provider.ts`) mocks the LLM API (OpenAI-compatible chat completions), but `ctx.ui.select()` is part of Pi's core runtime, not the LLM provider interface. The UI methods are:
- `ctx.ui.select(prompt, options)` - multiple choice
- `ctx.ui.editor(prompt, initialContent)` - text input
- `ctx.ui.notify(message, level)` - notifications

These are handled by Pi's RPC server when running in `--mode rpc`, which requires a connected RPC client.

### Options for testing

1. **Unit test the approval-gate logic directly** (implemented in existing tests)
   - Test that the gate calls `ctx.ui.select()` with correct parameters
   - Test that it handles each choice correctly
   - This is a mockable surface

2. **Integration test with Pi's RPC mode** (not implemented)
   - Requires implementing an RPC client that can programmatically respond
   - Pi's RPC protocol would need to be documented and stable
   - Higher maintenance burden

3. **Manual testing protocol** (documented)
   - Run `pi --mode rpc` with the extension loaded
   - Trigger a code edit
   - Verify the approval prompt appears
   - Test each option

### Recommendation

The interactive approval path is best tested through:
1. **Unit tests** of the approval-gate extension (covered by existing config and loader tests)
2. **Manual testing** for the full RPC flow (documented below)

The existing e2e coverage of "headless fails closed" provides confidence that the gate is active.

## Manual Testing Protocol

```bash
# 1. Start Pi in RPC mode with the harness extension
cd your-project-with-harness-json
pi -e /path/to/pi-harness/src/extensions/index.ts --mode rpc

# 2. In another terminal, send a prompt that would trigger a code edit
# (Use Pi's RPC client or the web UI)

# 3. When the approval prompt appears:
#    - Test "Approve this run" → verify file is written
#    - Test "Reject with feedback" → verify agent receives feedback
#    - Test "Abort" → verify agent stops

# 4. Expected behavior:
#    - Plan writes to docs/plans/ should NOT trigger approval
#    - First code write should trigger approval
#    - After approval, subsequent writes should proceed
```
