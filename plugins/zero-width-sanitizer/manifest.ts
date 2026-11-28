export default {
   description: "Strips zero-width and other invisible characters from the messages you send and edit",
   version: "1.0.0",
   author: "JannickDEV",
   // `messages` cleans sends; `discord` cleans edits on their way out.
   permissions: ["messages", "discord"],
} satisfies Phoenix.Manifest;
