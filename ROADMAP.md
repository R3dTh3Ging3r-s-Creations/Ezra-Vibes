# Ezra Vibes roadmap

**[0.9.0 is available](https://github.com/R3dTh3Ging3r-s-Creations/Ezra-Vibes/releases/tag/v0.9.0).** All later versions below are planning targets. The order and scope may change as we test with listeners and server owners.

| Version | Status | Focus |
| --- | --- | --- |
| [0.9.0](#090--available-now) | Released | Self-hosted music, stations and audiobooks in a browser |
| [0.9.1](#091--family-uploads) | Planned | Private submissions and owner approval |
| [0.9.2](#092--guided-setup-and-clients) | Planned | Guided hosting on Windows and Linux, with Windows, iPhone and Android clients |
| [0.9.2.1](#0921--ezra-vibes-connect) | Planned | Optional server discovery and a personal HTTPS address |
| [0.9.2.2](#0922--encrypted-relay) | Planned | A fallback when a direct connection fails |
| [0.9.3](#093--performance-and-administration) | Planned | Faster playback, owner controls, themes and MCP administration |
| [0.9.4 to 1.0](#094-to-10--listening-improvements) | Planned | Stations, an optional DJ, identification, audiobooks and release testing |
| [After 1.0](#after-10--offline-listening) | Planned | Downloads for personal devices |

## 0.9.0 · Available now

[Install from source](docs/self-host.md#quick-start) on x86-64 Linux with Docker Compose. The server reads your folders, keeps local accounts and lets you decide whether guests can listen. Listeners can save playlists and stations, bookmark chapters and resume a book in another browser.

Owners can run scans that recover after interruption, review song matches, correct audiobook details and back up the installation. [External lookup and welcome email](docs/optional-services.md) are optional. The current appearance choices are System, Light and Dark. See [what we verified](docs/qualification.md) for host, browser and provider limits.

## 0.9.1 · Family uploads

Let family members submit songs and ordered audiobook chapters for review. Keep submissions private until an administrator approves and publishes them. Test interrupted transfers, retries, rejected submissions and cleanup so a retry never publishes a second copy.

## 0.9.2 · Guided setup and clients

**Keep self-hosting independent.** Each server will manage its own accounts, library, media and listening history. Home-network and owner-domain setups should work without an Ezra account, activation or a connection to an Ezra service.

- **Windows** — Offer a point-and-click installer with **Host on this PC** and **Connect to a server**.
- **Linux** — Package the server with a browser-based setup wizard. Provide a single install command for machines without a desktop.
- **First listen** — Check dependencies, folder permissions and port conflicts. Set up the database and automatic startup. Walk the owner through creating an account, picking folders, scanning and playing a track.
- **At home** — Default to home-network access only. Show a local address and QR code. Let Windows, iPhone and Android clients connect by URL or QR code. Check sign-in, playback, background controls and audiobook resume.
- **Away from home** — Guide owners through using their own domain, DNS records, router settings and HTTPS renewal. Test local and remote access separately, explain failures and offer a retry. Keep local playback working while remote access is being fixed. A separate VPN should be optional.

Test fresh installations, restarts and upgrades on both host platforms with all Ezra services blocked. Verify account creation, invitations and library scans. Check that clients can still connect, play music and resume books. Verify that disabling remote access leaves local listening available.

## 0.9.2.1 · Ezra Vibes Connect

Connect is a proposed **opt-in** way for invited listeners to find their household server. Explain who operates the service, what information it uses and any costs before registration.

- Give participating servers a personal HTTPS address. Keep sign-in on the household server and keep libraries out of public directories.
- Prefer a direct connection between the listener and the server. Show the owner when direct access fails.
- Let owners turn off Connect locally, even during an outage. Close its routes immediately and retire the registration and address when the service is reachable. Preserve accounts, media, progress and independent access.

## 0.9.2.2 · Encrypted relay

When a direct connection fails, let the home server open an outbound relay connection. The goal is remote listening without buying a domain, forwarding ports or installing a separate VPN app.

The design calls for end-to-end encryption, with keys held by the listening device and home server. The relay should store no media. Show whether playback is local, direct or relayed, display bandwidth use and let the owner limit or disable relay traffic. Test network changes and the switch back to direct playback.

## 0.9.3 · Performance and administration

- **Playback and large libraries** — Measure time to the next audible song after a skip or automatic transition, both during scans and while idle. Check search, browsing, artwork, queues, memory and storage under load.
- **Setup and account controls** — Watch first-time owners install a server and get a listener playing on a phone without coaching. Make invitations, permissions, resets and session changes easier to understand. Bring library, scan, correction, upload, backup and recovery controls into Admin.
- **Connect controls** — Let owners inspect and revoke paired devices. Limit log retention, add abuse reporting and rate limits, and allow a misused Connect route to be suspended while independent hosting stays available.

### Customizable appearance

Start with the standard Vibes design. Let owners change server colors, themes, logos and icons. Give each library the option to inherit those choices or use its own. Let owners preview desktop and phone layouts and check text contrast before saving. Preserve settings through upgrades. Restoring the stock design should leave media and listener data untouched.

### MCP administration

Let owners grant and revoke specific actions per library through the Model Context Protocol (MCP). An authorized assistant could compare recordings, suggest edition and chapter groupings, start or resume scans and explain failures. Leave uncertain matches for review and preserve existing corrections, progress and bookmarks.

Preview bulk changes and deletions, require administrator approval and record the outcome. Keep DJ access limited to playback.

## 0.9.4 to 1.0 · Listening improvements

| Target | Planned work |
| --- | --- |
| 0.9.4.1 · Stations | Make genre and artist stations easier to find, including Dubstep, Trance and Lo-fi. Clarify favorites and listening history. Let owners build a Christian music channel from Christian, worship, gospel and CCM tags, supplement it with a playlist and see when it needs more songs. |
| 0.9.4.1.1 · DJ station | Let a listener invite an MCP assistant to choose the next song for one station. Honor skips, votes and queue changes. Ignore late selections after a station change. Resume ordinary playback if the assistant disconnects or takes too long. |
| 0.9.4.2 · Song identification | Make it easier to compare recordings, correct a match and see when a retry will run. |
| 0.9.4.3 · Audiobooks | Refine chapter navigation, playback controls, bookmarks and conversion messages. |

Before 1.0, use listener feedback to prioritize accessibility, reliability and performance fixes. Verify each supported client against Windows and Linux hosts, including listening over cellular.

Before 1.0 or a public Connect launch, review privacy, copyright, terms and complaint handling. Test household isolation, encryption, revocation, simultaneous relay streams and service outages. Repeat the independent hosting checks with Ezra services blocked.

## After 1.0 · Offline listening

Let listeners download music and audiobooks to personal devices, remove them, renew access and recover interrupted downloads. Test low storage, device cleanup, expiry, account changes and revoked access on physical devices.
