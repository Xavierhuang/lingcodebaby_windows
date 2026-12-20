# Releasing LingCodeBaby

How to cut a release: build the installers, sign them for auto-update, publish the
feed. Covers Windows (x64 + arm64), Linux, auto-updates, and code-signing.

## 0. One-time setup

**Updater signing keys** are already generated:
- Public key — committed in `src-tauri/tauri.conf.json` → `plugins.updater.pubkey`.
- Private key — `C:\Users\Xavier\.lingcodebaby-updater.key` (password: `<YOUR_KEY_PASSWORD>`).
  **Keep this file + password secret and backed up.** If you lose them, existing
  installs can never auto-update (you'd have to ship a new pubkey + manual download).

Builds read the key from environment variables:
```powershell
$env:TAURI_SIGNING_PRIVATE_KEY      = Get-Content "C:\Users\Xavier\.lingcodebaby-updater.key" -Raw
$env:TAURI_SIGNING_PRIVATE_KEY_PASSWORD = "<YOUR_KEY_PASSWORD>"
```

## 1. Bump the version

Update the version in **all three** files so they match:
- `package.json` → `"version"`
- `src-tauri/Cargo.toml` → `version`
- `src-tauri/tauri.conf.json` → `"version"`

(e.g. `1.0.0` → `1.0.1`). The updater compares this against the feed.

## 2. Build the signed installers

**First** freeze the bundled Quinny CLI so `tauri build` picks it up via
`bundle.resources → binaries/quinny/**/*`:
```powershell
pwsh -File scripts\build-quinny-windows.ps1
```
This installs PyInstaller + quinny into a temp venv, freezes an onedir bundle,
and drops `quinny.exe` + `_internal\` into `src-tauri\binaries\quinny\`. Skip it
only if you're intentionally shipping the app without Quinny (locate() returns
None, all Quinny UI surfaces a "not found" alert). Env vars:
- `$env:QUINNY_SOURCE` — path to a checkout of the patched Q/ tree that carries
  the WAF-neutral User-Agent + `ANTHROPIC_AUTH_TOKEN` support. Without it, the
  script `pip install quinny` from PyPI — safe only once those patches ship
  upstream. See `src-tauri/binaries/quinny/README.md` for the full context.
- `$env:PYTHON` — override the python executable (default: `python`).

**Then** build the Tauri installers with the signing env vars from step 0:
```powershell
cd desktop
# x64 — most Windows PCs
npm run tauri build -- --target x86_64-pc-windows-msvc
# arm64 — Windows-on-ARM (reuses the x64 quinny.exe under WoA x64 emulation;
# PyInstaller can't cross-freeze to native arm64 from x64).
npm run tauri build -- --target aarch64-pc-windows-msvc
```
Each produces, under `src-tauri/target/<triple>/release/bundle/nsis/`:
- `LingCodeBaby_<ver>_<arch>-setup.exe`  ← the installer users download
- `LingCodeBaby_<ver>_<arch>-setup.exe.sig`  ← updater signature (from your private key)

> If `.sig` files are missing, the signing env vars weren't set — see step 0.

## 3. Generate the update feed

```powershell
./release/make-manifest.ps1 -Version 1.0.1 -Notes "What changed in this release"
```
Writes `release/latest.json` listing each platform's URL + signature.

## 4. Publish

Upload to `https://lingcode.dev/lingcodebaby/`:
- both `*-setup.exe` installers,
- `latest.json`.

The endpoint URL the app polls is set in `tauri.conf.json` →
`plugins.updater.endpoints`. On next launch, installed apps check it, and
**Check for Updates…** (app menu) triggers it on demand.

## 5. Code signing (required: Smart App Control blocks unsigned builds)

Unsigned, the installer and the app are **blocked outright** by Smart App
Control on new Windows 11 PCs ("Smart App Control blocked an app that may be
unsafe", with no "Run anyway"). Elsewhere, SmartScreen shows "Unknown
publisher". Smart App Control checks every `.exe` and `.dll` a process loads,
not only the installer, so the app exe, the uninstaller, NSIS plugins and the
bundled Quinny binaries all need signatures.

CI signs with **Azure Artifact Signing** (formerly Trusted Signing). This is
separate from the updater key in section 0.

### One-time Azure setup (owner)

1. **Subscription:** a paid Azure subscription (free/trial/sponsored ones are
   refused). Register the `Microsoft.CodeSigning` resource provider.
2. **Signing account:** create an *Artifact Signing account* (Basic tier is
   enough). Note its region; the endpoint must match it, e.g.
   `https://eus.codesigning.azure.net` for East US.
3. **Identity validation:** create a *Public Trust* identity validation on the
   account. Individuals: US/Canada only, billing account type "Individual".
   Organizations: more countries; Microsoft verifies the business. This can
   take days. Nothing can be signed until it is approved.
4. **Certificate profile:** create a *Public Trust* certificate profile linked
   to that validation. Note its name.
5. **CI identity:** create an app registration (Entra ID). Add a federated
   credential for GitHub Actions: organization `Xavierhuang`, repository
   `lingcodebaby_windows`, entity type **Environment**, name `release`. The
   build job runs in that environment, so one credential covers every tag.
   Azure can't match a tag wildcard.
6. **Permission:** on the signing account, give that app registration the role
   **Artifact Signing Certificate Profile Signer**.
7. **Repo variables** (Settings → Secrets and variables → Actions → Variables,
   *not* secrets): `AZURE_CLIENT_ID`, `AZURE_TENANT_ID`,
   `AZURE_SIGNING_ENDPOINT`, `AZURE_SIGNING_ACCOUNT`, `AZURE_SIGNING_PROFILE`.

That's all. No certificate or password lives in GitHub; the job logs in with
OIDC.

### What the workflow does

Each Windows release job requires all five Azure variables above. It then performs the following steps.
1. Logs in to Azure (OIDC).
2. Installs .NET 10 and the `Microsoft.ArtifactSigning.Client` signtool plugin.
3. Signs every not-yet-signed `.exe`/`.dll`/`.pyd` under
   `src-tauri/binaries/{quinny,claude}`. `claude.exe` and the Python DLL are
   already signed and are left alone.
4. Hands Tauri a CI-only `signCommand` (`scripts/sign-windows.ps1`), so the app
   exe, NSIS plugins, uninstaller and installer are signed during the build.
   The updater `.sig` is then computed over the signed bytes.
5. Fails if any shipped binary isn't validly signed. The release stays a draft.

To test the configuration, run `gh workflow run release.yml --ref main -f signing_only=true`.
The check signs a temporary DLL and verifies its publisher signature and timestamp
on Windows. It creates no draft or release assets. For an Azure 403, check the
[account region](https://learn.microsoft.com/azure/trusted-signing/how-to-signing-integrations),
[profile status and signer role](https://learn.microsoft.com/azure/trusted-signing/faq).
Local builds still use the unsigned development configuration.

### Check a downloaded installer

```powershell
Get-AuthenticodeSignature .\LingCodeBaby_<ver>_x64-setup.exe | Format-List Status, SignerCertificate
```

`Status` must be `Valid`. To test against Smart App Control's rules without its
reputation lookup, use Microsoft's evaluation-mode policy ("Test your app with
Smart App Control" on Microsoft Learn).

## Linux build (run on Linux or WSL — not possible from Windows)

Linux bundles link against `webkit2gtk`, so they must be built on a Linux host.
Freeze the Linux Quinny binary first, then build:
```bash
./scripts/build-quinny-linux.sh
TAURI_SIGNING_PRIVATE_KEY="$(cat ~/.lingcodebaby-updater.key)" \
TAURI_SIGNING_PRIVATE_KEY_PASSWORD="<YOUR_KEY_PASSWORD>" \
./release/build-linux.sh
```
Produces `.deb`, `.rpm`, and `.AppImage` (+ `.AppImage.sig` for auto-update) under
`src-tauri/target/release/bundle/`. The AppImage is the updater payload for the
`linux-x86_64` platform key.

## CI: build everything at once (recommended)

`.github/workflows/release.yml` builds **Windows (x64 + arm64) and Linux
(deb/rpm/AppImage)** on GitHub-hosted runners and publishes a **draft GitHub
Release** with all installers and a merged `latest.json` (via `tauri-action`'s
`includeUpdaterJson`).

Setup (one-time):
1. Push this project to a GitHub repo (the workflow assumes the repo root holds
   `package.json` + `src-tauri/`; if it's nested, set `projectPath` on the
   tauri-action step).
2. Add repo secrets: `TAURI_SIGNING_PRIVATE_KEY` (contents of the updater key
   file) and `TAURI_SIGNING_PRIVATE_KEY_PASSWORD`.
3. **Optional:** `QUINNY_SOURCE_REPO` — a git URL of a Quinny fork carrying the
   WAF-neutral User-Agent + `ANTHROPIC_AUTH_TOKEN` patches. When set, CI clones
   it and freezes from there; when empty, CI freezes from stock PyPI (only safe
   once the patches are upstream).

Release: bump the version (step 1), then push a tag:
```bash
git tag v1.0.1 && git push origin v1.0.1
```
CI freezes Quinny natively per platform (Windows x64, Linux x64) into
`src-tauri/binaries/quinny/`, then builds Tauri, attaches all installers to a
draft release, and generates `latest.json`. Windows arm64 reuses the x64
`quinny.exe` (WoA runs it under x64 emulation). Publish the draft. If your
updater endpoint stays `https://lingcode.dev/lingcodebaby/latest.json`, copy
the release's `latest.json` + installers there (or repoint the endpoint at the
GitHub release URLs).
