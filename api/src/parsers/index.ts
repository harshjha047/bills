import { airtel } from "./airtel.js";
import { ctrls } from "./ctrls.js";
import { extreme } from "./extreme.js";
import { pioneer } from "./pioneer.js";
import type { Parser } from "./types.js";

/** Registry: add a vendor by adding its file and listing it here. First match wins. */
export const parsers: Parser[] = [airtel, pioneer, ctrls, extreme];

export const findParser = (text: string) => parsers.find((p) => p.detect(text)) ?? null;
