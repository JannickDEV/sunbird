export default {
   description: "Edits a message without the edited tag by sending the new text as a new message and deleting the old one",
   version: "1.0.0",
   author: "JannickDEV",
   // `discord` catches the edit and posts and deletes; `gateway` reads which message a reply
   // pointed at from Phoenix's cache.
   permissions: ["discord", "gateway"],
} satisfies Phoenix.Manifest;
