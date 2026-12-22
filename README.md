# GarminMusic

The server accepts YouTube Music URLs at `GET /gmusic/upload?url=...` and saves the
resulting MP3 files in `YTM_OUTPUT_DIR`. It also exposes that folder as a
read-only music library for a Garmin Connect IQ provider.

## Library sync API

All endpoints require the `X-API-Key` header set to the same value as
`YTM_SECRET`.

- `GET /gmusic/tracks` returns `{ "tracks": [...] }`. Each track has a stable
  `id`, display `name`, `filename`, byte `size`, `modifiedAt`, and relative
  `downloadUrl`.
- `GET /gmusic/tracks/{id}` streams the MP3 with its filename and content length.

On sync, the provider should fetch the library, compare each track `id` against
the IDs it has stored on the watch, and download only tracks whose IDs are
missing. The ID changes if a file's name, size, or modification time changes.

The server binds to `127.0.0.1` by default. To sync over the internet, put it
behind an HTTPS reverse proxy and configure the proxy to forward the API
requests; do not expose the unencrypted server directly. See `_.env.example`
for configuration.
