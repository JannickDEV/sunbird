export default {
   description: "Logs joins, leaves, moves, mutes, cameras, screenshares, soundboard and activities in your voice channel",
   version: "1.0.0",
   author: "JannickDEV",
   // `gateway` for voice events and the cache; `discord` reads who is signed in and activity names.
   permissions: ["gateway", "discord"],
} satisfies Phoenix.Manifest;
