// Port of DecodeBase64 from Equicord (GPL-3.0-or-later), rewritten for Sunbird.
import { findDecoded } from "./base64";

const settings = phoenix.settings.define({
  action: {
    type: "select",
    title: "On press",
    description: "What the Decode Base64 message action does",
    options: [
      { value: "view", label: "Show the decoded text, with copy buttons" },
      { value: "copy", label: "Copy the decoded text right away" },
    ],
    default: "view",
  },
});

const show = (decoded: string[]) => {
  const sections: Phoenix.PageSection[] = [
    {
      type: "buttons",
      title: "Copy",
      buttons: decoded.map((text, index) => ({
        label: decoded.length === 1 ? "Copy decoded text" : `Copy decoded text ${index + 1}`,
        icon: "message.actions.copy_text",
        onPress() {
          phoenix.ui.copy(text);
          phoenix.ui.toast("Copied decoded text");
        },
      })),
    },
    ...decoded.map((text, index): Phoenix.PageSection => ({
      type: "code",
      title: decoded.length === 1 ? "Decoded" : `Decoded ${index + 1}`,
      text,
      monospace: true,
      highlight: false,
    })),
  ];
  phoenix.ui.openPage({ title: "Decoded Base64", sections });
};

phoenix.ui.addMessageAction({
  label: "Decode Base64",
  icon: "res://ic_mana_angle_brackets",
  visible: (ctx) => !ctx.message || findDecoded(ctx.message.content ?? "").length > 0,
  onPress(ctx) {
    const decoded = findDecoded(ctx.message?.content ?? "").map((entry) => entry.decoded);
    if (decoded.length === 0) {
      phoenix.ui.toast("No Base64 text in this message");
      return;
    }
    if (settings.action === "copy") {
      phoenix.ui.copy(decoded.join("\n"));
      phoenix.ui.toast(decoded.length === 1 ? "Copied decoded text" : `Copied ${decoded.length} decoded texts`);
      return;
    }
    show(decoded);
  },
});
