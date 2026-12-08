import argparse
import getpass
import ipaddress
import json
import pathlib
import re
import subprocess
import tomllib
import urllib.parse

AF = "/usr/local/bin/kripl-af"
BACKEND = "kripl-local"

def run(*args, cwd=None, capture=False):
    return subprocess.run(args, cwd=cwd, check=True, text=True, stdout=subprocess.PIPE if capture else None).stdout

def local_endpoint(value):
    url = urllib.parse.urlsplit(value)
    if url.scheme not in ("http", "https") or url.username or url.password or url.query or url.fragment or not url.port or url.path.rstrip("/") != "/v1":
        raise SystemExit("Use an explicit local OpenAI-compatible URL ending in /v1.")
    if url.hostname != "localhost":
        host = ipaddress.ip_address(url.hostname)
        networks = [ipaddress.ip_network(item) for item in ("127.0.0.0/8", "10.0.0.0/8", "172.16.0.0/12", "192.168.0.0/16", "::1/128")]
        if not any(host in network for network in networks):
            raise SystemExit("Only loopback or a private LAN/WSL address is accepted.")
    return value.rstrip("/")

def write_private(path, value):
    with path.open("x", encoding="utf-8") as handle:
        path.chmod(0o600)
        json.dump(value, handle, ensure_ascii=False, indent=2)

def provider(args):
    endpoint = local_endpoint(args.endpoint)
    if not 1024 <= args.output < args.context <= 1048576:
        raise SystemExit("Invalid context/output limits.")
    sdk = pathlib.Path(args.sdk).expanduser().resolve(strict=True)
    package = json.loads((sdk.parent.parent / "package.json").read_text())
    if package.get("version") != "1.4.0" or package.get("name") != "@earendil-works/pi-coding-agent":
        raise SystemExit("Expected the pinned Pi SDK 1.4.0 dist/index.js.")
    profile = pathlib.Path(args.profile).expanduser().resolve()
    profile.mkdir(parents=True, mode=0o700, exist_ok=False)
    key = getpass.getpass("Local endpoint API key (blank for lm-studio): ") or "lm-studio"
    model = {
        "id": args.model, "name": args.model, "api": "openai-completions",
        "baseUrl": endpoint, "input": ["text"], "reasoning": args.effort != "off",
        "thinkingLevelMap": {args.effort: args.effort},
        "cost": {"input": 0, "output": 0, "cacheRead": 0, "cacheWrite": 0},
        "contextWindow": args.context, "maxTokens": args.output,
    }
    write_private(profile / "models.json", {"providers": {BACKEND: {"api": "openai-completions", "baseUrl": endpoint, "models": [model]}}})
    write_private(profile / "auth.json", {BACKEND: {"type": "api_key", "key": key}})
    run(AF, "provider", "setup", BACKEND, "--kind", "pi", "--backend", BACKEND, "--auth-dir", str(profile), "--sdk-entrypoint", str(sdk))
    run(AF, "provider", "models", BACKEND, "--json")

def replace_once(text, pattern, replacement):
    result, count = re.subn(pattern, lambda _: replacement, text, flags=re.MULTILINE)
    if count != 1:
        raise RuntimeError("Unexpected upstream template: " + pattern)
    return result

def catalog(args):
    repo = pathlib.Path(args.repo).expanduser().resolve(strict=True)
    if pathlib.Path(run("git", "-C", str(repo), "rev-parse", "--show-toplevel", capture=True).strip()).resolve() != repo:
        raise SystemExit("Choose the repository root.")
    if run("git", "-C", str(repo), "status", "--porcelain", capture=True).strip() or (repo / ".af").exists():
        raise SystemExit("Use a clean dedicated checkout with no existing .af authority.")
    if not args.allow_shared_model:
        raise SystemExit("This setup uses independent sessions of one model; pass --allow-shared-model explicitly.")
    if args.tokens < 6000000 or args.verification_tokens < 2000000 or args.verification_tokens >= args.tokens:
        raise SystemExit("Use total >= 6000000 and verification >= 2000000, strictly below total.")
    run(AF, "onboard", "--repo", str(repo), "--tasks", "--runner", "codex", "--gate", args.gate, "--apply")
    root = repo / ".af"
    catalog_path = root / "task-catalog.toml"
    original = catalog_path.read_text()
    parsed = tomllib.loads(original)
    workers = ["implementer", "bugs", "correctness", "evaluator"]
    changed = {}
    for worker in workers:
        name = "onboard/" + worker
        package = repo / parsed["packages"][name]["path"]
        manifest = package / "worker.toml"
        source = manifest.read_text()
        source = replace_once(source, r'^provider_kind = "[^"]+"$', 'provider_kind = "pi"')
        source = replace_once(source, r'^model = "[^"]+"$', "model = " + json.dumps(args.model, ensure_ascii=False))
        source = replace_once(source, r'^effort = "[^"]+"$', "effort = " + json.dumps(args.effort))
        tomllib.loads(source)
        manifest.write_text(source)
        changed[name] = package
        original = replace_once(original, r'^"' + re.escape(name) + r'" = "[^"]+"$', '"' + name + '" = "' + BACKEND + '"')
    for name in ("onboard/implementation-reviewed", "onboard/review-code"):
        package = repo / parsed["packages"][name]["path"]
        manifest = package / "pipeline.toml"
        source = manifest.read_text()
        source = replace_once(source, r'^max_parallel = [0-9]+$', "max_parallel = 1")
        tomllib.loads(source)
        manifest.write_text(source)
        changed[name] = package
    original = replace_once(original, r'^distinct_models = true$', "distinct_models = false")
    for name, package in changed.items():
        old = parsed["packages"][name]["digest"]
        digest = run(AF, "catalog", "digest", str(package), cwd=repo, capture=True).strip()
        if not re.fullmatch(r"sha256:[0-9a-f]{64}", digest):
            raise RuntimeError("Invalid native package digest.")
        original = replace_once(original, r'^digest = "' + re.escape(old) + r'"$', 'digest = "' + digest + '"')
    configured = tomllib.loads(original)
    if set(configured["providers"].values()) != {BACKEND}:
        raise RuntimeError("Unexpected provider bindings; do not commit.")
    catalog_path.write_text(original)
    config_path = root / "af.toml"
    config = config_path.read_text()
    config = replace_once(config, r'^tokens = 6000000$', "tokens = " + str(args.tokens))
    config = replace_once(config, r'^tokens = 2000000$', "tokens = " + str(args.verification_tokens))
    tomllib.loads(config)
    config_path.write_text(config)
    print("Inspect every generated .af file and required gate. Commit the reviewed authority yourself. No task has been started.")

def main():
    parser = argparse.ArgumentParser()
    commands = parser.add_subparsers(dest="command", required=True)
    p = commands.add_parser("provider")
    p.add_argument("--endpoint", required=True)
    p.add_argument("--model", required=True)
    p.add_argument("--sdk", required=True)
    p.add_argument("--profile", default="~/.local/share/kripl-afactory/pi-profile")
    p.add_argument("--context", type=int, required=True)
    p.add_argument("--output", type=int, required=True)
    p.add_argument("--effort", choices=["off", "low", "medium", "high"], default="off")
    c = commands.add_parser("catalog")
    c.add_argument("--repo", required=True)
    c.add_argument("--model", required=True)
    c.add_argument("--effort", choices=["off", "low", "medium", "high"], default="off")
    c.add_argument("--gate", required=True)
    c.add_argument("--tokens", type=int, required=True)
    c.add_argument("--verification-tokens", type=int, required=True)
    c.add_argument("--allow-shared-model", action="store_true")
    args = parser.parse_args()
    if args.command == "provider":
        provider(args)
    else:
        catalog(args)

if __name__ == "__main__":
    main()
