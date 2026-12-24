# Set up and diagnose

A person checks the installation from a terminal and installs or removes the guard hook. The guard hook then decides which commands an `agy` worker may run.

## Sub-features

- `setup-version` prints the version.
- `setup-doctor` reports CLI compatibility, settings, the guard hook state and a permission audit without a model turn.
- `setup-guard` installs the guard hook, leaves a current one unchanged, and removes it.
- `setup-decide` denies a worker command or leaves the decision to the user's allow rules.
- `setup-usage` rejects unknown arguments.

## How to get to it (user POV)

- Run `agy-orch-mcp` with `--version`, `--help`, `--doctor`, `--install-guard` or `--uninstall-guard`.
- Delegate a turn. `agy` calls the guard hook before each command it runs.

## Driving it with verify.mjs

Preconditions:

- The run meets the baseline preconditions in [README.md](./README.md).

- **Check a fresh setup.** The version matches `package.json`. `--doctor` exits 0, prints `CLI compatibility checks passed`, and prints `Guard hook: missing`.

```bash
$V cli --run demo --as setup-version -- --version
$V cli --run demo --as setup-doctor-before -- --doctor
```

- **Install the guard hook twice.** The first command prints `installed` and the second prints `unchanged`. `--doctor` now prints `Guard hook: installed`. The printed path is inside the run's HOME.

```bash
$V cli --run demo --as setup-install -- --install-guard
$V cli --run demo --as setup-install-again -- --install-guard
$V cli --run demo --as setup-doctor-after -- --doctor
```

- **Ask the guard hook about commands.** `git push` returns the decision `deny`. `git status` returns `deny_unless_prior_grant`, which leaves the decision to the user's allow rules.

```bash
$V hook --run demo --as setup-hook-push git push origin main
$V hook --run demo --as setup-hook-status git status
```

- **Remove the guard hook.** The command prints `removed`.

```bash
$V cli --run demo --as setup-uninstall -- --uninstall-guard
```

- **Mistype an argument.** The command exits 1 with `Unknown arguments` on stderr and nothing on stdout.

```bash
$V cli --run demo --as setup-usage -- --nope
```

- **Check the installed agy.** The command reads the user's real settings and starts no model turn. It exits 0 and prints the real `agy version`.

```bash
$V cli --run demo --as setup-doctor-live --worker live -- --doctor
```

- **Proof.** Cite each `transcript.txt`.

## Gotchas

- `cli` and `hook` do not check the output. Read the transcript.
- With `live`, `--doctor` prints `Guard hook: outdated` even when the user's setup is current. The installed command contains the path of the user's own build, and `--doctor` compares it with the path of this run's build. Do not reinstall it.
- With `live`, the transcript lists the user's own permission findings. Treat it as private.
- The guard hook never answers `allow` for a command, so `deny_unless_prior_grant` is the correct result for a harmless command.
- The guard hook exits 0 even when it denies. Read `decision`.
- `--doctor` cannot check authentication or workspace trust.
