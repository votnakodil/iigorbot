import type { StoredAction, StoredEvent } from "../interactions.ts";
import type { AdminEvent, AdminResponse } from "./commands.ts";

export type { BusinessConnection } from "../interactions.ts";
export type ModeEvent = StoredEvent | AdminEvent;
export type InlineAction = StoredAction | AdminResponse;
