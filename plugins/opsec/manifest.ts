export default {
   description: "Autocorrects your outgoing messages in English and Italian without touching links, mentions, emoji or code",
   version: "1.0.0",
   author: "JannickDEV",
   // `messages` rewrites what you send; `gateway` and `discord` only feed the replied-to message's
   // words to the optional reply-context correction.
   permissions: ["messages", "gateway", "discord"],
} satisfies Phoenix.Manifest;
