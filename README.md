# Artenas Client

A custom Minecraft launcher for Artenas Network with Fabric mod support, Modrinth mod search, and one-click access to game folders.

## Build on Windows

1. Install Node.js 22 and GitHub Desktop.
2. Open this folder in a terminal and run `npm ci`.
3. Run `npm run build` to create the Windows installer.

The launcher checks for new releases at [lumraxreal/Artenas-Client](https://github.com/lumraxreal/Artenas-Client/releases).

## Publish an update

Update the version in `package.json` and `package-lock.json`, push the change, then create and push a tag such as `v1.1.1`. GitHub Actions builds and publishes the Windows installer for that tag. The launcher update check opens the latest release page so the user can download and run the new installer.

ArteMod is currently bundled for Minecraft 1.20.1. Fabric API and other Fabric mods are installed into the selected instance.
