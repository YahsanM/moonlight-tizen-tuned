# Moonlight Tizen Tuned

An experimental, independently maintained fork of [Moonlight Tizen](https://github.com/brightcraft/moonlight-tizen) by [BrightCraft](https://github.com/brightcraft), focused on consistent frame pacing, responsive audio and reliable sessions on Samsung TVs. It grew out of an attempt to play console couch co-op through a PC without moving the console. The same client improvements can benefit ordinary Sunshine PC streaming. We build on the final upstream v2.0.0 code and retain its credits and GPL-3.0 license.

It installs next to the original app as **Moonlight Tuned**, with settings and a pairing of its own.

> **Experimental source release candidate.** Tested on one 2020 Samsung TU7000 (Tizen 6.0), with Sunshine on an RTX 5080. Other models, codecs and network configurations are not qualified. Keep the original client installed as a fallback. No prebuilt public TV package is included.

Start with 1080p60 and 20 Mbps on a stable LAN; increase resolution and bitrate only after checking audio, frame pacing and recovery. A 4K stream is not necessarily a native 4K source. The fork improves delivery and presentation, not the game's rendering or capture hardware. See [the engineering journey and qualification notes](ENGINEERING.md) for the full context.

## What is different

**Audio**
- The Web Audio backend can play stereo through AudioWorklet and a shared ring buffer, reducing dependence on the UI thread. It measures the bursts in which the TV fetches audio and compensates for clock drift. Where the TV doesn't support this, and for surround sound, the original scheduler is used.
- The jitter buffer can be set as low as 10 ms. On the TV above, 50 ms worked best.
- 7.1 is mixed down to 5.1 first to address a reported missing-center-channel dialogue issue. This is a code fix, not a guarantee that every cutscene or host audio configuration is corrected.
- The scheduler is designed to prevent lost packets from ratcheting up playback delay.

**Video**
- Frame pacing is based on when frames arrive, rather than carrying a stalled schedule forward.
- Statistics updates are decoupled from video submission.
- The overlay also shows percentiles, the evenness of frame arrival, audio levels, and how much video waits inside the TV. The TV's own counters don't reveal that backlog.

**Reliability**
- Hosts aren't polled while streaming.
- An error in the user interface while a stream ends no longer blocks every later connection.
- Settings share one database connection, and a failed read never overwrites the pairing.

## Measured on that TV

| | Original scheduler, 100 ms buffer | Audio thread, 50 ms buffer |
|---|---|---|
| Audio buffered on the TV | about 135 ms on average | about 75 ms |
| Interruptions | 4 in 80 s | none in 270 s |

These are reported single runs of a 4K60 HEVC stream at 35 Mbps, not a controlled benchmark or a guarantee of uninterrupted playback. The buffer and backend both changed, so their individual effects are not isolated. The approximately 60 ms reduction is audio buffering, not controller-to-screen latency. In a simulation, a 150 ms stall could leave up to 142 ms of video delay with the previous pacing, and none with the new one. Brief interruptions remain possible.

## If a wired stream stops after 10 seconds

On the tested setup, the TV's Ethernet link was 100 Mbps. 4K streams of 30 Mbps and more showed a black picture with sound and then ended with a connection error, although the average was far below 100 Mbps. Burst delivery exceeding the receiving path's buffering is a plausible explanation; it is not established as the cause on all TVs. Two things helped on this setup:

- Lower the bitrate. 20 Mbps worked right away.
- A temporary 100 Mbps full-duplex host link was tested; a 35 Mbps run then completed without reported loss. This is a host-specific diagnostic workaround, not a requirement or default. It limits all PC traffic and may interrupt connectivity; do not change it on a remote or shared system without a recovery plan. Restore the original link settings after testing. Prefer lowering bitrate or addressing network pacing first.

## Build and test

Build it like the original, with the included `Dockerfile` or by following the [Development Guide](https://github.com/brightcraft/moonlight-tizen/wiki/Development-Guide). The tests need Node.js 22 and no TV:

```
node --test tools/tests/*.test.js
```

For installation, build and sign your own package with the appropriate Tizen developer certificates, then add and pair your Sunshine host normally. The upstream installation and update links below refer to the **original** client; they do not install or update this fork. Never share signing keys, pairing certificates or personal host configuration. No port forwarding is required for the local-network use case.

---

The README of the original project follows.

---

# 🌙 Moonlight Tizen

[![Release Version](https://img.shields.io/github/v/release/brightcraft/moonlight-tizen?style=for-the-badge&logo=github)](https://github.com/brightcraft/moonlight-tizen/releases/latest)
[![Build Status](https://img.shields.io/github/actions/workflow/status/brightcraft/moonlight-tizen/release-stable.yml?branch=master&style=for-the-badge&logo=docker)](https://github.com/brightcraft/moonlight-tizen/actions/workflows/release-stable.yml)
[![Total Downloads](https://img.shields.io/github/downloads/brightcraft/moonlight-tizen/total?style=for-the-badge&logo=github)](https://github.com/brightcraft/moonlight-tizen/releases)
[![Discord Community](https://img.shields.io/badge/Discord-Community-7289DA?style=for-the-badge&logo=discord&logoColor=white)](https://discord.gg/vr62ZDH236)

Moonlight Tizen is a port of [Moonlight ChromeOS](https://github.com/moonlight-stream/moonlight-chrome), an open-source client for NVIDIA GameStream and [Sunshine](https://sunshine.lizardbyte.dev). This application allows you to stream your collection of games, programs, or entire desktop from your powerful PC directly to your **Samsung Smart TV**, providing a convenient way to enjoy PC gaming and other desktop applications on a larger screen. By bringing Moonlight to Samsung's Tizen platform, this project provides a **low-latency streaming** experience without requiring an additional streaming device connected to your TV.

> [!IMPORTANT]
>
> **Project Announcement:** Active development and maintenance of Moonlight Tizen have concluded. Please read the [full announcement](https://github.com/brightcraft/moonlight-tizen/blob/master/FINAL_NOTICE.md) for more information about this decision, the current repository status, and the project's future.

---

## ⚙️ Prerequisites

Before proceeding with the installation, please take a moment to ensure that your current hardware, network, and input setup fully meet the necessary requirements described below:

- **Client:** Samsung TV running Tizen 5.5 or newer (model year 2020 onwards). If you have a 2019 TV model running Tizen 5.0, you can try the [community-maintained fork](https://github.com/WMP/moonlight-tizen50) as an alternative.
- **Host:** Gaming PC with a GPU capable of hardware encoding that meets the [system requirements](https://docs.lizardbyte.dev/projects/sunshine/latest/index.html#%EF%B8%8F-system-requirements) for optimal streaming performance.
- **Network:** Mid-range or high-end wireless router with a stable wireless connection (Wi-Fi 5/6) for the TV and a wired gigabit Ethernet connection (CAT5e or better) for the host PC are strongly recommended.
- **Input:** [Supported gamepad](https://github.com/brightcraft/moonlight-tizen/wiki/Frequently-Asked-Questions#which-gamepad-controllers-are-officially-supported-on-samsung-tvs) connected to your TV or directly connected to a nearby PC is highly recommended for the best streaming experience.

---

## 📦 Installation

Preparing Moonlight for installation is a straightforward process, although the exact steps depend on the Tizen version your TV uses and the installation method you choose. To get started, follow the steps below:

- Choose your preferred [installation method](https://github.com/brightcraft/moonlight-tizen/wiki/Installation-Guide) from the provided guide.
- Follow the step-by-step instructions to successfully install the application.
- Once complete, you can launch **Moonlight** and start streaming your games.

---

## 📸 Screenshots

The following screenshots provide an overview of Moonlight Tizen's user interface, showcasing its main views and overall application experience.

<table>
  <tr>
    <th width="50%">Hosts</th>
    <th width="50%">Settings</th>
  </tr>
  <tr>
    <td align="center">
      <a href="./preview/01-Hosts_View.png"><img src="./preview/01-Hosts_View.png" alt="Hosts View"></a>
    </td>
    <td align="center">
      <a href="./preview/02-Settings_View.png"><img src="./preview/02-Settings_View.png" alt="Settings View"></a>
    </td>
  </tr>
  <tr>
    <th width="50%">Apps</th>
    <th width="50%">Streaming</th>
  </tr>
  <tr>
    <td align="center">
      <a href="./preview/03-Apps_View.png"><img src="./preview/03-Apps_View.png" alt="Apps View"></a>
    </td>
    <td align="center">
      <a href="./preview/04-Streaming-View.png"><img src="./preview/04-Streaming-View.png" alt="Streaming View"></a>
    </td>
  </tr>
</table>

---

## 📚 Documentation

For in-depth guides, technical support, and comprehensive documentation, please refer to the [Wiki](https://github.com/brightcraft/moonlight-tizen/wiki) or jump directly to a relevant section below:

- 🧭 Get started with Moonlight Tizen: [Quick Start Guide](https://github.com/brightcraft/moonlight-tizen/wiki/Quick-Start-Guide)
- 🚀 Install the app step-by-step: [Installation Guide](https://github.com/brightcraft/moonlight-tizen/wiki/Installation-Guide)
- 🔄 Update your application version: [Updating Guide](https://github.com/brightcraft/moonlight-tizen/wiki/Updating-Guide)
- ✨ Explore available app features: [Features Overview](https://github.com/brightcraft/moonlight-tizen/wiki/Features-Overview)
- ❓ Common questions and tips: [Frequently Asked Questions](https://github.com/brightcraft/moonlight-tizen/wiki/Frequently-Asked-Questions)
- ⚠️ Review limitations and notes: [Known Issues & Limitations](https://github.com/brightcraft/moonlight-tizen/wiki/Known-Issues-&-Limitations)
- 🔧 Troubleshoot common problems: [Troubleshooting Guide](https://github.com/brightcraft/moonlight-tizen/wiki/Troubleshooting-Guide)
- 🔮 Build instructions and log collection: [Development Guide](https://github.com/brightcraft/moonlight-tizen/wiki/Development-Guide)

---

## 📖 Project History and Independent Development

This project originally started as a **WASM port** for Tizen TVs developed by the [Samsung Developers Forum](https://github.com/SamsungDForum/moonlight-chrome). Their work demonstrated how Moonlight could run on Tizen OS by converting the original Native Client module to WebAssembly, enabling raw TCP/UDP socket access for networking, implementing the video and audio pipelines using the Tizen WASM Player to leverage hardware acceleration, and adapting the application to the Tizen web environment. See their [full article](https://developer.samsung.com/smarttv/develop/extension-libraries/webassembly/game-streaming-on-tizen-tv-with-wasm.html) for further technical details.

Although initially limited to a proof of concept, the project was later adapted by [KyroFrCode](https://github.com/KyroFrCode/moonlight-chrome-tizen) into a **fully installable** Tizen application, simplifying the build and compilation process for users. However, the application eventually became outdated, lacking newer features and retaining several long-standing bugs that affected usability.

In **September 2023**, I began development on my own fork derived from **KyroFrCode's** repository, introducing a **brand-new app logo** alongside extensive improvements focused on delivering a modern, reliable, and user-friendly experience. When the **upstream repository** became inactive and was eventually abandoned, I migrated all my work to this new dedicated repository, establishing an **independently maintained continuation** of the project. This transition provided a cleaner structure, easier maintenance, and greater flexibility for future development.

Since then, the [current repository](https://github.com/brightcraft/moonlight-tizen) has been actively maintained with frequent updates. Over time, I have extensively refactored the codebase, updated core libraries, fixed numerous bugs, refined the UI/UX, and introduced a wide range of new features and improvements. Through several years of dedicated development, Moonlight Tizen has evolved into **one of the most feature-rich Moonlight client** available for Samsung Smart TVs, offering significant enhancements beyond its original implementation.

---

## 📝 Changelogs

See the [CHANGELOG](https://github.com/brightcraft/moonlight-tizen/blob/master/CHANGELOG.md) file for more information about the changes for each version of this project.

---

## 🛠️ Contributing

Contributions have always been welcome and appreciated, but are no longer possible as active development and maintenance have concluded.

However, anyone interested in continuing the development of this project independently is welcome to fork the repository, **provided that proper credit is given** to the original project and its maintainer in recognition of their work and dedication. The **README** should also be updated to reflect the fork's origins and include the appropriate attribution.

The [CONTRIBUTING](https://github.com/brightcraft/moonlight-tizen/blob/master/.github/CONTRIBUTING.md) file, which contains more information about the project's contribution guidelines, remains available for reference.

---

## ❤️ Support

If you find Moonlight Tizen useful, consider leaving a ⭐ to show your support for the project. You can also make a donation to recognize the time and effort dedicated to its development and maintenance over the years. Every contribution is greatly appreciated and means a lot to the maintainer behind this project.

[![Patreon](https://img.shields.io/badge/Support_me_on_Patreon-F96854?style=for-the-badge&logo=patreon&logoColor=white)](https://www.patreon.com/cw/BrightCraft/membership)

---

## ⚖️ License

This project is licensed under the `GNU General Public License v3.0`. See the [LICENSE](https://github.com/brightcraft/moonlight-tizen/blob/master/LICENSE) file for more information.

---

## 🙏 Contributors

This project is made possible thanks to the people who dedicate their time, knowledge, and feedback to making it better.

<a href="https://github.com/brightcraft/moonlight-tizen/graphs/contributors?all=1">
  <img src="https://contrib.rocks/image?repo=brightcraft/moonlight-tizen"/>
</a>

### Special thanks to:

- [Moonlight Game Streaming Project](https://github.com/moonlight-stream) — for creating the core Moonlight implementation, adapting the NVIDIA GameStream protocol, and developing the Moonlight Chrome OS client. Their open-source work made it possible to bring Moonlight streaming support to additional platforms and serves as the foundation for the entire Tizen port.
- [Samsung Developers Forum](https://github.com/SamsungDForum/moonlight-chrome) — for creating the first Tizen OS (WASM) adaptation based on the Moonlight Chrome OS client. Their work brought Moonlight to Samsung Smart TVs by integrating the client with Tizen's WASM environment, including video and audio playback through Tizen WASM Player, platform-specific adjustments, and the initial groundwork required to run Moonlight on Tizen devices.
- [KyroFrCode](https://github.com/KyroFrCode/moonlight-chrome-tizen) and its contributors — for further developing the Tizen implementation by introducing improvements such as a dedicated application build method, 1440p resolution support, a shortcut combination to stop the streaming session, and audio volume control using the remote. My repository originated as a fork of his project and was later migrated to an independent repository, continuing that work as the starting point for my own development and subsequent improvements.
- [OneLiberty](https://github.com/OneLiberty/moonlight-chrome-tizen) and its contributors — for expanding the Tizen implementation in their fork with features such as video codec selection, mouse emulation using the gamepad, Wake-on-LAN (WoL), a new IP address input mode, and other improvements. These changes served as a basis for further development, which were adapted and improved before integrating them into this project.
- [toypoodlegaming](https://github.com/toypoodlegaming/moonlight-chrome-tizen) — for further expanding the functionality in their fork with features such as 5.1 and 7.1 surround sound configuration, performance statistics, and enhanced bitrate calculation. These changes served as a basis for further development, which were adapted and improved before integrating them into this project.
- [eduardomozart](https://github.com/eduardomozart) — for contributing localization support featuring Tizen-first locale detection, HTTP subnet scanning, custom port/IPv6/DNS hostname support, Smart Hub Preview support, and build optimizations, along with numerous fixes and improvements that were further refined and integrated into the application.
- [fophillips](https://github.com/fophillips) — for contributing the integration of the Web Audio backend implementation from [ruanformigoni](https://github.com/ruanformigoni) alongside the existing EMSS backend, including an Audio Backend selection setting for switching between the two renderers.
