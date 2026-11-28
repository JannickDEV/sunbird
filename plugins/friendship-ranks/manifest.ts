export default {
   description: "Profile badges showing how long you've been friends, and an optional friend icon in chat",
   version: "1.0.0",
   author: "JannickDEV",
   warning: "Rank badge images load from equicord.org",
   // `discord` adds the badge to profiles; `http` lets Discord draw its image from equicord.org.
   permissions: ["gateway", "discord", "http"],
} satisfies Phoenix.Manifest;
