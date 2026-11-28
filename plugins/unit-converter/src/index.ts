// Port of UnitConverter from Equicord (GPL-3.0-or-later), rewritten for Sunbird.
import { convertUnits } from "./convert";

const settings = phoenix.settings.define({
  myUnits: {
    type: "select",
    title: "My units",
    description: "The units you use, which other units are converted into",
    options: [
      { value: "imperial", label: "Imperial" },
      { value: "metric", label: "Metric" },
    ],
    default: "imperial",
  },
});

// Conversions under messages by id, kept to the most recent 256.
const notes = new Map<string, string>();

const accessory = phoenix.ui.addMessageAccessory({
  render: ({ messageId }) => notes.get(messageId) ?? null,
});

const redraw = (id: string) => accessory.update?.(id);

phoenix.ui.addMessageAction({
  label: "Convert units",
  icon: "res://ic_mana_arrows_repeat",
  visible: (ctx) => notes.has(ctx.messageId) || !ctx.message || convertUnits(ctx.message.content ?? "", settings.myUnits) !== null,
  onPress(ctx) {
    // Pressing it again on a converted message dismisses the conversion.
    if (notes.delete(ctx.messageId)) {
      redraw(ctx.messageId);
      return;
    }
    const converted = convertUnits(ctx.message?.content ?? "", settings.myUnits);
    if (converted === null) {
      phoenix.ui.toast("No units to convert");
      return;
    }
    notes.set(ctx.messageId, `⇄ ${converted}`);
    if (notes.size > 256) notes.delete(notes.keys().next().value!);
    redraw(ctx.messageId);
  },
});
