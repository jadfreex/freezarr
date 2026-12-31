// Sends a notice by Telegram. The token is part of the address, so no error of here
// may carry it.

import type { Config } from "../config";
import { connect, type Options } from "./http";

const API = "https://api.telegram.org";
/** The longest text that a message takes. */
const LIMIT = 4096;

export function telegram(
  { botToken, chatId }: NonNullable<Config["telegram"]>,
  options: Options & { api?: string } = {},
) {
  const base = `${options.api ?? API}/bot${botToken}`;
  const http = connect("telegram", base, {}, botToken, options);
  return {
    /** Plain text: nothing in it is read as a mark. */
    async send(text: string): Promise<void> {
      const answer = http.object(
        await http.json("POST", "/sendMessage", {
          chat_id: chatId,
          text: text.slice(0, LIMIT),
        }),
        "answer",
      );
      if (answer["ok"] !== true) {
        throw http.bad(http.shorten(answer["description"]));
      }
    },
  };
}

export type Telegram = ReturnType<typeof telegram>;
