# Artenas Client

A custom Minecraft launcher for Artenas Network with Fabric mod support, Modrinth mod search, and one-click access to game folders.

## Build on Windows

1. Install Node.js 22 and GitHub Desktop.
2. Open this folder in a terminal and run `npm ci`.
3. Run `npm run build` to create the Windows installer.

The packaged Windows launcher checks GitHub Releases at startup and every six hours. It downloads newer releases in the background, installs them when the launcher closes, and also offers a “Şimdi yeniden başlat ve kur” button after a download finishes. The Windows build uses NSIS so electron-updater can install updates.

## Publish an update

Update the version in `package.json` and `package-lock.json`, commit and push the change, then push a matching version tag such as `v1.1.18`. The GitHub Actions release workflow builds the NSIS installer and publishes its `latest.yml` metadata and installer to GitHub Releases. The launcher downloads and installs future releases automatically. The first updater-enabled NSIS setup must be installed once manually; older Inno Setup installs do not have the updater.

ArteMod is currently bundled for Minecraft 1.20.1. Fabric API and other Fabric mods are installed into the selected instance.
