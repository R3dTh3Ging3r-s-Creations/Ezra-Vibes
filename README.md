# Ezra Vibes

Ezra Vibes is a browser-based music and audiobook player for your own server. Point it at two folders, scan your files, and start listening. A listener can build playlists, start stations, and pick up an audiobook in the chapter where they left off. The owner creates accounts and chooses whether visitors can listen as guests.

**[Install Ezra Vibes](docs/self-host.md)** · [Backup and recovery](docs/self-host.md#backup-and-restore) · [Run the synthetic browser test](tests/self-host/README.md)

The self-host edition builds locally from source. It needs a Linux server, Docker Compose, and read access to your media. Accounts and listening history are stored in your PostgreSQL database. HTTPS is served by Caddy. You supply the media and passwords.

Ezra Vibes is available under the [MIT License](LICENSE). See [third-party notices](THIRD-PARTY.md) and [qualification results](docs/qualification.md).
