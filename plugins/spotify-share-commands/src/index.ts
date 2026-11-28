// Port of SpotifyShareCommands from Vencord (GPL-3.0-or-later), rewritten for Sunbird.

interface SpotifyActivity {
  type?: number;
  name?: string;
  sync_id?: string;
  details?: string;
  state?: string;
  party?: { id?: string };
  assets?: { large_text?: string };
  metadata?: { album_id?: string; artist_ids?: string[] };
}

// Phoenix keeps no Spotify store a plugin can read, but your own sessions carry the Spotify
// activity Discord shows on your profile, so the last one seen stands for what is playing.
let current: SpotifyActivity | null = null;

const isSpotify = (a: SpotifyActivity) =>
  a?.type === 2 && (a.name === "Spotify" || (typeof a.party?.id === "string" && a.party.id.startsWith("spotify:")));

function readSessions(sessions: unknown) {
  if (!Array.isArray(sessions)) return;
  const all = sessions.find((s) => s?.session_id === "all") ?? sessions[0];
  const activities: SpotifyActivity[] = Array.isArray(all?.activities) ? all.activities : [];
  current = activities.find(isSpotify) ?? null;
}

const { gateway } = phoenix;
const sessionsReplace = gateway.sessionsReplace;
if (sessionsReplace) phoenix.on(sessionsReplace, readSessions);
phoenix.on(gateway.ready, (ready) => readSessions((ready as unknown as { sessions?: unknown }).sessions));

const search = (query: string) => `https://open.spotify.com/search/${encodeURIComponent(query)}`;

type Format = (a: SpotifyActivity & { sync_id: string }) => string | undefined;

// Discord shares album and artist ids in the activity's metadata; without them a search for the
// name is the closest link.
const commands: [string, string, Format][] = [
  ["track", "res://ic_mana_spotify_brand", (a) => `https://open.spotify.com/track/${a.sync_id}`],
  [
    "album",
    "res://ic_mana_music_album",
    (a) =>
      a.metadata?.album_id
        ? `https://open.spotify.com/album/${a.metadata.album_id}`
        : a.assets?.large_text && search(a.assets.large_text),
  ],
  [
    "artist",
    "res://ic_mana_music_artist",
    (a) => {
      const id = a.metadata?.artist_ids?.[0];
      if (id) return `https://open.spotify.com/artist/${id}`;
      const name = a.state?.split(";")[0]?.trim();
      return name ? search(name) : undefined;
    },
  ],
];

for (const [name, icon, format] of commands) {
  phoenix.commands.register({
    name,
    description: `Share your current Spotify ${name} in chat`,
    icon,
    execute(args, ctx) {
      const track = current;
      if (!track) {
        ctx.reply("You're not listening to any music.");
        return;
      }
      // Local files have no Spotify id.
      if (!track.sync_id) {
        ctx.reply("Failed to find the track on spotify.");
        return;
      }
      const link = format(track as SpotifyActivity & { sync_id: string });
      if (!link) {
        ctx.reply(`Discord did not share this ${name}.`);
        return;
      }
      const message = args.trim();
      return message ? `${message} ${link}` : link;
    },
  });
}
