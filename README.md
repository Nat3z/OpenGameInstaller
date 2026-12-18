<p align="center">
  <img src="https://github.com/user-attachments/assets/f1725eb8-930b-4fca-a2dd-3fdef22dbef1" alt="ogi logo (courtesy of hoyoverse)" />
</p>

<p align="center">
  <a href="https://ogi.nat3z.com">website</a>
  •
  <a href="https://ogi.nat3z.com/docs/">documentation</a>
  •
  <a href="https://ogi.nat3z.com/community/">addons list</a>
</p>

# OpenGameInstaller

A game installation and management platform built with developers in mind.

**Using third-party addons is your responsibility. We at OpenGameInstaller are not responsible for the content you download with our utility. Please download responsibly.**

# How To Install

Go to the [latest release](https://github.com/Nat3z/OpenGameInstaller/releases/latest) and download the "OpenGameInstaller-Setup.exe" file (x86_64 only). This will install the auto-updater to keep the application up-to-date.

# Screenshots

<p float="left" align="center">
  <img width="45%" height="45%" src="https://github.com/user-attachments/assets/ce39e775-d78b-494c-a936-68a0623dd533" alt="Library View" />
  <img width="45%" height="45%" src="https://github.com/user-attachments/assets/baf3660e-5182-47ac-b013-f30f8deb21bf" alt="Store View" />
  <img width="45%" height="45%" src="https://github.com/user-attachments/assets/21df7d7c-44df-42c4-9c9c-f404e74a271c" alt="Discover View" />
  <img width="45%" height="45%" src="https://github.com/user-attachments/assets/90af26d1-bc24-43d7-a8bc-51117f06c0cb" alt="About View" />
</p>

# What is this repository?

This is the npm workspace which stores all of the packages required for OpenGameInstaller, including the front-facing GUI `application`, a web-interface for docs `web`, a library to interface with the Real-Debrid API `packages/real-debrid`, a library to interface with the AllDebrid API `packages/all-debrid`, a library to execute addons `packages/executor`, a package to run the addon server `packages/addon-server`, a package to interact with the server as a client `packages/client-kit`, and a library to interface with OpenGameInstaller's addons platform `packages/ogi-addon`.

# How do I build a frontend?

Try the [terminal frontend](examples/frontend) against the desktop app or a
standalone Bun host. The [client SDK](packages/client-kit) exposes live
library, downloads and connection subscriptions. See the
[host guide](docs/client-protocol.md) and [maintenance guide](docs/maintaining-core.md)
when adding features.

# How do I build addons?

Follow the [Building your first addon](https://ogi.nat3z.com/docs/first-addon) guide to learn how you can create awesome addons that expand OpenGameInstaller!

**READMEs are in each package to describe how to use them.**

The LICENSE of each package are in their directories.

_logo is Firefly by Hoyoverse's Honkai Star Rail. We do not claim ownership of this image nor the character, we just love the game._
