# Ezra Vibes

Turn two folders on your server into a music collection and an audiobook shelf. Start a station from the records you own, save a playlist for the drive home, or pick up a book on another device at the exact chapter and time you left it.

**[Install v0.9.0](docs/self-host.md#quick-start)** · [Upgrade from v0.1.2](docs/self-host.md#upgrade-from-v012) · [Release notes](docs/releases/v0.9.0.md) · [Back up and restore](docs/self-host.md#backup-and-restore) · [Roadmap](ROADMAP.md)

![The Vibes album browser with twelve albums and locally drawn sleeves](docs/images/albums.png)

## Find something to play

Browse artists, albums and songs, or let **Ezra Picks** build a mix from your collection. Start a station by mood, genre, artist or playlist. For an 80s pop mix, pick **Genre → Pop**, select **1980s**, then preview, save or play. Your library determines which choices have tracks.

<p>
  <img src="docs/images/stations.png" width="73%" alt="Station choices for six moods and four Ezra Picks" />
  <img src="docs/images/mobile.png" width="23%" alt="The 80s Pop station playing in a phone-sized browser" />
</p>

## Keep your place

Search by title, author, narrator or series. Jump between chapters, change speed, set a sleep timer and save named bookmarks. Sign in with the same account on another browser to resume. Embedded art and cover files appear alongside covers Vibes draws for books without artwork.

![Audiobook shelves with chapter counts, author names and title search](docs/images/books.png)

## Run it yourself

Use **x86-64 Linux, Docker Engine and Compose v2**. The [install guide](docs/self-host.md) starts with loopback HTTPS and walks through creating an owner, scanning your folders and playing the first track. The app mounts your files read-only. PostgreSQL holds accounts, playlists, history and progress. The backup tool also saves the two SQLite review databases and guest signing key. Back up your media separately.

- **Share on your terms.** Create local accounts and manage guest access. **New installs allow guests by default.** Turn guests off before opening the server to other people if you want named accounts only.
- **Grow the collection.** Start a [library scan](docs/scanner.md) in Admin, close the tab and check progress later. Review uncertain audiobook groupings and correct book credits and series.
- **Fill in missing information.** Use local song identification and owner corrections. [Optional services](docs/optional-services.md) add acoustic fingerprint lookup, genre enrichment and owner-requested welcome emails. They are off by default.

All screenshots show the running app with generated audio and fictional catalog entries. [See the sign-in screen](docs/images/login.png) or [try a synthetic library](tests/self-host/README.md).

## Roadmap

See the [full roadmap](ROADMAP.md) for the planned releases through 1.0 and beyond. Next up are family uploads with owner review, followed by guided Windows and Linux setup and clients for Windows, iPhone and Android.

Optional Ezra Vibes Connect, an encrypted relay, customizable themes, MCP administration, a DJ station and offline listening are future work. Version 0.9.0 offers System, Light and Dark appearance settings.

[What we tested and the limits](docs/qualification.md) · [MIT license](LICENSE) · [Third-party notices](THIRD-PARTY.md)
