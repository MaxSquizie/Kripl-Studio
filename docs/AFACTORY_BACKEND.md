# Afactory backend preview (Windows / WSL2)

The experimental engine delegates orchestration to the complete native Afactory Rust CLI, pinned to upstream commit [59d0705](https://github.com/PakhomovAlexander/afactory/tree/59d0705017e02ab21e3af065abc0d199acd47f4e), Apache-2.0. No second TypeScript scheduler or copied upstream implementation is used. The existing native Kripl backend and database remain unchanged.

## Prerequisites

Install WSL2 and a supported Linux distribution. Inside it, install Git, the upstream pinned Rust toolchain, build prerequisites, and Node >=22.19 for Pi. Run the checked-in install script from WSL after reviewing it. It installs the pinned build as /usr/local/bin/kripl-af, without altering your existing af executable. The install is explicit, not performed by Electron.

Configure a private Pi 1.4.0 SDK profile and register its actual backend with afactory. See the [pinned provider guide](https://github.com/PakhomovAlexander/afactory/blob/59d0705017e02ab21e3af065abc0d199acd47f4e/docs/providers.md). Use a local OpenAI-compatible catalog entry pointing to LM Studio or Unsloth reachable from WSL. Windows localhost is not necessarily WSL localhost; [Microsoft networking documentation](https://learn.microsoft.com/windows/wsl/networking) explains NAT and mirrored networking. Verify the endpoint from WSL. Do not expose it to untrusted networks. Kripl does not transfer model credentials or manufacture provider bindings. The current installed Kripl Pi 0.85.1 is not interchangeable with AF's required 1.4.0.

Prepare a clean Linux Git checkout and a reviewed, committed .af Task catalog and policy with explicit local Pi bindings, an implementation pipeline and finite project task limits. Follow the [upstream Task guide](https://github.com/PakhomovAlexander/afactory/blob/59d0705017e02ab21e3af065abc0d199acd47f4e/docs/tasks.md) and provider guide; default onboarding may select commercial providers, so inspect it before committing. A task inherits these limits and pipeline from the project. This preview does not implement unlimited native AF budgets, Director-driven multi-task project decomposition or automatic model/catalog setup.

## Workflow

Select Factory, then Backend: Kripl → Afactory. Enter the WSL distribution, absolute Linux repository path, unique task ID, goal and acceptance criteria. Run Doctor, Capture plan, inspect the native plan JSON, then Run / resume. By default criteria are appended to the goal because the upstream default onboarding pipeline does not declare the structured acceptance port. Only enable Structured native acceptance for a catalog which declares that port. Goal criteria remain semantic requirements; they are not automatically individual executable checks. The host checks that the exact captured plan ID is used, asks for explicit authorization and passes the native command as argv, not through a shell. Status uses the native store, Report renders the native report, Cancel invokes native cancellation, and Deliver requests a local branch and new worktree. No external publication command is exposed. To resume after an app restart, use Inspect saved task to recover the plan ID from the native Store, then Run / resume. Retry gate invokes the native gate-only retry. Capture continuation with a fresh ID invokes the native reviewed-candidate continuation (without --execute), retaining the earlier findings. Native limits still apply; not all outcomes are resumable. No arbitrary next_action string is executed. Existing task results remain in the native AF store.

During foreground native execution, the desktop's shared inference exclusion and sleep prevention apply. The adapter does not pretend an exit code alone verifies a task; it exposes the native outcome. A terminated WSL wrapper with unknown state quarantines desktop inference; use native status and cancel to resolve before restarting Kripl. Native leases remain authoritative. There is no cross-application resource arbitration or guaranteed process-tree containment.

## Security boundary and limits

This is an external WSL runtime, not Kripl's confined Pi host. Its configured providers and commands can access whatever the WSL account and sandbox permit. Kripl's local-only routing/tool policy is not automatically inherited. Explicit operator approval and an online network setting are required to start work; configure a dedicated isolated environment and reviewed local-only bindings before supplying private code. Upstream trusted_local is not OS isolation. No remote publication, login or provider setup is automated. The user must verify local inference and real checks before an overnight run.

Current compatibility is a CLI adapter preview, not yet a qualified replacement: upstream build on WSL2, Qwen inference, and a real end-to-end Task must pass acceptance. The TypeScript tests exercise exact argument construction, validation and plan identity; they do not simulate proof of a real native run.


## Local Pi bootstrap (experimental)

`scripts/configure-afactory-wsl.py` prepares a private data-only Pi profile and adapts the upstream onboarding catalog to one explicitly selected local model. It requires Python 3.11+, a pinned native AF and the Pi SDK. It accepts loopback/private WSL addresses, asks for the local API key in the terminal, generates distinct worker packages from the native templates, re-pins changed packages with the native digest command, serializes the review slots, and keeps mandatory gates. It does not commit anything. Use a fresh disposable Linux clone; if preparation fails inspect its partial .af directory before using it. Same-model verification is an explicit choice, not independent model diversity. This bootstrap is not yet qualified against a live Pi/Qwen endpoint.

Example after installing the native engine, with values chosen from the local server:

```bash
npm install --prefix "$HOME/.local/share/kripl-afactory/pi-sdk" @earendil-works/pi-coding-agent@1.4.0
python3 scripts/configure-afactory-wsl.py provider --endpoint http://127.0.0.1:1234/v1 --model EXACT_MODEL_ID --context 32768 --output 4096 --sdk "$HOME/.local/share/kripl-afactory/pi-sdk/node_modules/@earendil-works/pi-coding-agent/dist/index.js"
python3 scripts/configure-afactory-wsl.py catalog --repo /home/user/dedicated-clone --model EXACT_MODEL_ID --gate 'verify=npm test' --tokens 10000000 --verification-tokens 3000000 --allow-shared-model
```

Replace the endpoint, model, context, output and gate with actual values; the example is not a measured Qwen configuration. The gate must be runnable in a clean WSL checkout, with dependencies prepared by trusted checks. Review the catalog, commit the authority in the dedicated clone, then use Doctor and Capture plan. Do not select any unintended provider or approve a plan that references an external model. The adapter does not independently enforce local network isolation.
